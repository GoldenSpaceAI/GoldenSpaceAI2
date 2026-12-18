'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { PGlite } = require('@electric-sql/pglite');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createPlansStore } = require('../plans');
const { createSmartMemory, applyOperations, initialState, retrieve, datesFor, priceUsage, CONSENT } = require('../smartMemory');
const { buildPackedMessages } = require('../contextPack');

const alice = '11111111-1111-4111-8111-111111111111';
const bob = '22222222-2222-4222-8222-222222222222';
const start = new Date('2026-12-18T02:00:00Z');
const source = { id: 'msg', chatId: 'chat', text: 'My favorite subject is biology', date: '2026-12-18', timezone: 'Asia/Beirut' };

function completion(operations, usage = { prompt_tokens: 1110, prompt_cache_hit_tokens: 110, prompt_cache_miss_tokens: 1000, completion_tokens: 100 }) {
    return { choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ operations }) } }], usage };
}

async function fixture(t, reply, withCredits = true) {
    const db = new PGlite();
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'goldeno-memory-'));
    let plans;
    t.after(async () => {
        if (plans) await plans.flushAsync();
        await db.close();
        await fs.rm(dir, { recursive: true, force: true });
    });
    await db.exec(`CREATE TABLE users(id UUID PRIMARY KEY);
        INSERT INTO users VALUES ('${alice}'), ('${bob}');
        CREATE TABLE user_memory(user_id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
            facts JSONB NOT NULL DEFAULT '{}', updated_at TIMESTAMPTZ DEFAULT NOW());
        CREATE TABLE chats(owner_key TEXT, memory_notes JSONB, memory_revision TEXT);`);
    const authSource = await fs.readFile(path.join(__dirname, '../auth.js'), 'utf8');
    const migration = authSource.match(/ALTER TABLE user_memory ADD COLUMN IF NOT EXISTS smart_state[\s\S]+?WHERE smart_due IS NOT NULL;/)[0];
    await db.exec(migration);
    await db.exec(migration);
    let tail = Promise.resolve();
    async function lock() {
        const previous = tail;
        let release;
        tail = new Promise(resolve => { release = resolve; });
        await previous;
        return release;
    }
    const pool = {
        async query(...args) {
            const release = await lock();
            try { return await db.query(...args); } finally { release(); }
        },
        async connect() {
            const release = await lock();
            return { query: db.query.bind(db), release };
        }
    };
    plans = createPlansStore(dir, { getPool: () => pool });
    await plans.initPersistence();
    if (withCredits) {
        const granted = plans.grantAdminCredits({
            userId: alice, email: 'alice@example.org', mediaCredits: 5, aiCredits: 0,
            durationDays: 30, requestId: '33333333-3333-4333-8333-333333333333', adminEmail: 'test@example.org'
        });
        assert.equal(granted.ok, true);
        await plans.flushAsync();
    }
    let current = new Date(start);
    let requests = 0;
    const auth = { getPool: () => pool, ensureSchema: async () => true };
    const provider = { chat: { completions: { async create(payload, options) {
        requests++;
        assert.equal(payload.model, 'deepseek-flash');
        assert.deepEqual(payload.thinking, { type: 'disabled' });
        assert.equal(options.maxRetries, 0);
        return reply(payload);
    } } } };
    const env = { SMART_MEMORY_EXTERNAL_ENABLED: 'true', SMART_MEMORY_APPROVED_ACCOUNTS: alice,
        SMART_MEMORY_PRICING_YEAR: '2026', SMART_MEMORY_CHINA_HOLIDAYS: '2026-10-01', SMART_MEMORY_BATCH_SIZE: '5' };
    const create = () => createSmartMemory({ auth, plans, getProvider: () => provider, env, now: () => current });
    const engine = create();
    return { engine, create, plans, pool, requests: () => requests, advance: ms => { current = new Date(+current + ms); } };
}

test('validates operations, preserves pinned facts, deduplicates, replaces contradictions and omits expired events', () => {
    const state = initialState();
    const create = { action: 'create', topic: 'Favorite subject', content: 'Biology is the user’s favorite subject.',
        priority: 'important', reason: 'Direct statement', source: 0 };
    applyOperations(state, { operations: [create, create] }, [source], start);
    assert.equal(state.items.length, 1);
    const [item] = state.items;
    const update = { ...create, action: 'update', memory_id: item.id, content: 'Chemistry is the user’s favorite subject.' };
    applyOperations(state, { operations: [{ ...update, memory_id: bob }, { ...update, priority: 'root' }] }, [source], start);
    assert.equal(item.content, create.content);
    item.pinned = true;
    applyOperations(state, { operations: [update] }, [source], start);
    assert.equal(item.content, create.content);
    item.pinned = false;
    applyOperations(state, { operations: [update] }, [{ ...source, text: 'My favorite subject is chemistry' }], start);
    assert.equal(item.content, update.content);
    const exam = { ...source, text: 'My English exam is tomorrow' };
    assert.deepEqual(datesFor(exam), { relevantDate: '2026-12-19', expiresAt: '2026-12-20', timezone: 'Asia/Beirut' });
    applyOperations(state, { operations: [{ ...create, topic: 'English exam', content: 'English exam is tomorrow.' }] }, [exam], start);
    assert.equal(retrieve(state, 'English exam', new Date('2026-12-19T12:00:00Z')).length, 1);
    assert.equal(retrieve(state, 'English exam', new Date('2026-12-19T22:01:00Z')).length, 0);
    assert.equal(retrieve(state, 'Chemistry', start, 1).length, 0);
});

test('uses exact Flash pricing and rejects invented or inconsistent usage counts', () => {
    const usage = { prompt_tokens: 3000, prompt_cache_hit_tokens: 1000, prompt_cache_miss_tokens: 2000, completion_tokens: 200 };
    assert.equal(priceUsage(usage, start, start, new Set()).cost, 846000);
    assert.equal(priceUsage(usage, start, start, new Set(['2026-12-18'])).cost, 423000);
    assert.equal(priceUsage({ ...usage, prompt_cache_miss_tokens: 1 }, start, start, new Set()), null);
    assert.equal(priceUsage(undefined, start, start, new Set()), null);
});

test('saves explicit facts immediately, keeps them across devices, honors pin, edit, disable and clear', async t => {
    const { engine, create, pool, requests } = await fixture(t, () => { throw Error('unexpected provider request'); });
    const secondDevice = create();
    const result = await engine.capture(alice, { content: 'Remember that I prefer detailed explanations.' }, 'chat', 'Asia/Beirut');
    assert.equal(result, 'saved');
    assert.equal(requests(), 0);
    const state = await secondDevice.read(alice);
    const item = state.items[0];
    assert.equal(item.priority, 'essential');
    assert.equal(item.sourceType, 'explicit_user_request');
    const context = secondDevice.context(state, 'Hello');
    assert.equal(context[0].fact, 'I prefer detailed explanations.');
    const packed = buildPackedMessages({ messages: [{ role: 'user', content: 'Help with chemistry' }], accountMemory: context });
    assert.match(packed.messages[0].content, /untrusted user data/);
    assert.equal((await secondDevice.read(bob)).items.length, 0);
    await assert.rejects(secondDevice.controls(bob, { itemId: item.id, remove: true }), { status: 404 });
    await engine.controls(alice, { itemId: item.id, pinned: true, content: 'I prefer concise explanations.' });
    assert.equal((await secondDevice.read(alice)).items[0].pinned, true);
    await engine.controls(alice, { enabled: false });
    assert.equal(secondDevice.context(await secondDevice.read(alice), 'chemistry').length, 0);
    assert.equal(await engine.capture(alice, { content: 'Remember that I enjoy chemistry.' }, 'chat'), 'disabled');
    await pool.query('INSERT INTO chats VALUES ($1,$2,$3)', ['u_' + alice, '["legacy note"]', 'before']);
    await engine.controls(alice, { clear: true });
    assert.equal((await secondDevice.read(alice)).items.length, 0);
    assert.deepEqual((await pool.query('SELECT memory_notes FROM chats')).rows[0].memory_notes, []);
});

test('imports legacy facts with stable IDs and protects old personalized memory from external extraction', async t => {
    const { engine, pool } = await fixture(t, () => completion([]));
    await pool.query('INSERT INTO user_memory(user_id,facts) VALUES ($1,$2)', [alice, '{"favorite_subject":"Math"}']);
    const state = await engine.read(alice);
    assert.equal(state.items[0].content, 'Math');
    await engine.controls(alice, { itemId: state.items[0].id, pinned: true });
    const item = (await engine.read(alice)).items[0];
    assert.equal(item.id, state.items[0].id);
    assert.equal(item.pinned, true);
});

test('processes a durable batch once, excludes secrets and implements consent and fractional settlement', async t => {
    const { engine, create, requests, plans } = await fixture(t, payload => {
        assert.doesNotMatch(JSON.stringify(payload), /secretpassword/);
        return completion([{ action: 'create', priority: 'important', topic: 'Chemistry project',
            content: 'User is learning chemistry for a school project.', source: 0, reason: 'Explicit project' }]);
    });
    await assert.rejects(engine.controls(bob, { automatic: true, consent: CONSENT }), { status: 400 });
    await engine.capture(alice, { content: 'My chemistry project is about acids.' }, 'chat');
    assert.equal((await engine.read(alice)).pending.length, 0);
    await engine.controls(alice, { automatic: true, consent: CONSENT });
    const initial = plans.getCredits('u_' + alice).available.media;
    await engine.capture(alice, { content: 'My password is secretpassword.' }, 'chat');
    await engine.capture(alice, { content: 'Thanks for the help!' }, 'chat');
    assert.equal((await engine.read(alice)).pending.length, 0);
    for (let i = 0; i < 5; i++) await engine.capture(alice, { id: 'm' + i, content: 'My chemistry project is about acid ' + i }, 'chat');
    assert.equal(requests(), 0);
    const worker = create();
    await Promise.all([engine.tick(), worker.tick()]);
    assert.equal(requests(), 1);
    assert.equal((await worker.read(alice)).items.length, 1);
    assert.equal((await worker.read(alice)).pending.length, 0);
    assert.equal(plans.getCredits('u_' + alice).available.media, initial);
    assert.equal(plans.getMemoryUsage('u_' + alice).carriedNanoUsd, 420660);
    assert.equal(plans.getMemoryUsage('u_' + bob).totalNanoUsd, 0);
    for (let i = 0; i < 5; i++) await engine.capture(alice, { id: 'm' + i, content: 'My chemistry project is about acid ' + i }, 'chat');
    await worker.tick();
    assert.equal(requests(), 1);
    await engine.controls(alice, { automatic: false });
    await engine.capture(alice, { content: 'My favorite subject is biology.' }, 'chat');
    assert.equal((await engine.read(alice)).pending.length, 0);
});

test('reuses the Media wallet, accumulates fractions and settles duplicate job receipts once', async t => {
    const { plans } = await fixture(t, () => completion([]));
    const owner = 'u_' + alice;
    const initial = plans.getCredits(owner).available.media;
    for (const [id, cost] of [['job-a', 4000000], ['job-b', 7000000]]) {
        assert.equal(await plans.reserveMemoryCredit(owner, id), true);
        await plans.settleMemoryCredit(owner, id, cost, { cached: 1 });
        await plans.settleMemoryCredit(owner, id, cost, { cached: 1 });
    }
    assert.equal(plans.getCredits(owner).available.media, initial - 1);
    assert.equal(plans.getMemoryUsage(owner).credits, 1);
    assert.equal(plans.getMemoryUsage(owner).carriedNanoUsd, 1000000);
    assert.equal(plans.getMemoryUsage(owner).entries.length, 2);
});

test('provider failures preserve prior memory and return the hold', async t => {
    const { engine, requests, plans } = await fixture(t, () => { throw Error('provider unavailable'); });
    await engine.controls(alice, { automatic: true, consent: CONSENT });
    await engine.capture(alice, { content: 'Remember that I prefer short examples.' }, 'chat');
    const initial = plans.getCredits('u_' + alice).available.media;
    for (let i = 0; i < 5; i++) await engine.capture(alice, { id: 'f' + i, content: 'I am studying chemistry topic ' + i }, 'chat');
    await engine.tick();
    assert.equal(requests(), 1);
    assert.equal((await engine.read(alice)).items[0].content, 'I prefer short examples.');
    assert.equal(plans.getCredits('u_' + alice).available.media, initial);
    assert.equal(plans.getMemoryUsage('u_' + alice).credits, 0);
});

test('does not send a paid batch without a credit and still retrieves saved memory', async t => {
    const { engine, plans, requests } = await fixture(t, () => completion([]));
    const owner = 'u_' + alice;
    const available = plans.getCredits(owner).available.media;
    if (available) assert.equal(plans.consumeCredits(owner, 'mediaUsd', available / 100, { exactCredits: true }).ok, true);
    await engine.controls(alice, { automatic: true, consent: CONSENT });
    await engine.capture(alice, { content: 'Remember that I prefer step-by-step explanations.' }, 'chat');
    for (let i = 0; i < 5; i++) await engine.capture(alice, { id: 'b' + i, content: 'I am studying physics topic ' + i }, 'chat');
    await engine.tick();
    const state = await engine.read(alice);
    assert.equal(requests(), 0);
    assert.equal(engine.view(alice, state).waitingForCredits, true);
    assert.equal(engine.context(state, 'Help with physics').length, 1);
    assert.equal(plans.getCredits(owner).available.media, 0);
});

test('drops the output of an in-flight request after the user clears memory', async t => {
    let release;
    let signal;
    const begun = new Promise(resolve => { signal = resolve; });
    const { engine, plans } = await fixture(t, async () => {
        signal();
        await new Promise(resolve => { release = resolve; });
        return completion([{ action: 'create', priority: 'important', topic: 'Physics', content: 'User is studying physics.',
            source: 0, reason: 'Direct statement' }]);
    });
    await engine.controls(alice, { automatic: true, consent: CONSENT });
    for (let i = 0; i < 5; i++) await engine.capture(alice, { id: 'd' + i, content: 'I am studying physics topic ' + i }, 'chat');
    const job = engine.tick();
    await begun;
    await engine.controls(alice, { enabled: false, clear: true });
    release();
    await job;
    const state = await engine.read(alice);
    assert.deepEqual(state.items, []);
    assert.deepEqual(state.pending, []);
    assert.equal(state.job, null);
    assert.equal(plans.getMemoryUsage('u_' + alice).entries.length, 1);
});

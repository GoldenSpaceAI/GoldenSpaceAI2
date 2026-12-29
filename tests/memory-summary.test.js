'use strict';

const { PGlite } = require('@electric-sql/pglite');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createSmartMemory } = require('../smartMemory');
const { createMemorySummary } = require('../memorySummary');
const { buildPackedMessages } = require('../contextPack');

const alice = '11111111-1111-4111-8111-111111111111';
const bob = '22222222-2222-4222-8222-222222222222';
const prior = { heading: 'Learning', paragraphs: ['You enjoy chemistry.'] };
const sample = { heading: 'Communication preferences', paragraphs: ['You prefer worked examples.'] };
const excerpts = ['I prefer worked examples.', 'My goal is to learn linear equations.', 'I enjoy chemistry labs.'];
const choice = (sections, reply = '') => ({
    choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ changed: true, sections, reply }) } }],
    usage: { prompt_tokens: 1000, prompt_cache_hit_tokens: 100, completion_tokens: 180 }
});

async function fixture(t, responder, settings = {}) {
    const db = new PGlite();
    t.after(() => db.close());
    await db.exec([
        'CREATE TABLE user_memory (user_id UUID PRIMARY KEY, facts JSONB DEFAULT \'{}\', updated_at TIMESTAMPTZ DEFAULT NOW(),',
        'smart_state JSONB, smart_due TIMESTAMPTZ, summary_due TIMESTAMPTZ);',
        'CREATE TABLE chats (owner_key TEXT, chat_id TEXT, messages JSONB, memory_enabled BOOL DEFAULT TRUE,',
        'memory_notes JSONB DEFAULT \'[]\', memory_revision TEXT, PRIMARY KEY(owner_key,chat_id));'
    ].join(' '));
    let tail = Promise.resolve();
    async function lock() {
        let release;
        const previous = tail;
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
    let clock = new Date('2026-12-18T02:00:00Z');
    const now = () => clock;
    const calls = [], charges = new Map(), holds = new Set();
    const plans = {
        getPersistenceInfo: () => ({ pg: true }),
        getMemoryUsage: () => ({ credits: 0 }),
        async reserveMemoryCredit(_owner, id) { holds.add(id); return true; },
        async settleMemoryCredit(_owner, id, cost) {
            if (holds.delete(id)) charges.set(id, cost);
            return true;
        }
    };
    const env = {
        SMART_MEMORY_EXTERNAL_ENABLED: 'true', SMART_MEMORY_APPROVED_ACCOUNTS: alice + ',' + bob,
        SMART_MEMORY_PRICING_YEAR: '2026', SMART_MEMORY_CHINA_HOLIDAYS: '2026-10-01', ...settings
    };
    const auth = { ensureSchema: async () => true, getPool: () => pool };
    const provider = { chat: { completions: { async create(body, options) {
        assert.equal(body.model, 'deepseek-flash');
        assert.equal(body.thinking.type, 'disabled');
        assert.equal(options.maxRetries, 0);
        const input = JSON.parse(body.messages[1].content);
        calls.push(input);
        return responder(input);
    } } } };
    const legacy = createSmartMemory({ auth, plans, now, getProvider: () => provider, env });
    const create = () => createMemorySummary({ auth, plans, legacy, now, getProvider: () => provider, env });
    const engine = create();
    const controls = async (id, body) => engine.controls(id, { version: (await engine.get(id)).version, ...body });
    const enqueue = async (id, body) => engine.enqueue(id, { version: (await engine.get(id)).version, ...body });
    async function chat(id, chatId, values, enabled = true) {
        const messages = values.map(content => ({ role: 'user', content, timestamp: now().toISOString() }));
        await pool.query('INSERT INTO chats(owner_key,chat_id,messages,memory_enabled) VALUES($1,$2,$3,$4)',
            ['u_' + id, chatId, JSON.stringify(messages), enabled]);
        return messages;
    }
    return { engine, create, legacy, controls, enqueue, pool, calls, charges, chat, now,
        advance: ms => { clock = new Date(+clock + ms); } };
}

test('migrates existing facts into a document and imports only approved historical excerpts', async t => {
    const f = await fixture(t, () => choice([sample, prior]));
    await f.pool.query('INSERT INTO user_memory(user_id,facts) VALUES($1,$2)', [alice, JSON.stringify({ study: 'The user enjoys chemistry.' })]);
    assert.match((await f.engine.get(alice)).sections[0].paragraphs[0], /You enjoy chemistry/);
    await f.chat(alice, 'original-chat', [...excerpts, 'My password is chemistry-password.']);
    await f.chat(alice, 'private_hidden', ['I prefer private details.']);
    await f.chat(alice, 'disabled-chat', ['I enjoy secret disabled details.'], false);
    await f.chat(bob, 'separate-chat', ['I prefer a separate account.']);
    await f.controls(alice, { allowAI: true, automatic: true, scanHistory: true });
    await Promise.all([f.engine.tick(), f.create().tick()]);
    assert.equal(f.calls.length, 1);
    assert.deepEqual(f.calls[0].excerpts, excerpts);
    const summary = await f.create().get(alice);
    assert.deepEqual(summary.sections, [sample, prior]);
    assert.equal(summary.lastOptimizedAt, f.now().toISOString());
    assert.deepEqual((await f.create().get(bob)).sections, []);
    assert.equal(f.charges.size, 1);
    const state = await f.legacy.read(alice);
    const pack = buildPackedMessages({ messages: [{ role: 'user', content: 'Explain chemistry' }],
        accountMemory: f.engine.context(state, 'Explain chemistry') });
    assert.match(JSON.stringify(pack.messages), /worked examples/);
});

test('automatically checks after 12 hours or the request threshold, with meaningful new information', async t => {
    const f = await fixture(t, () => choice([sample]), { MEMORY_SUMMARY_REQUEST_THRESHOLD: '4' });
    await f.controls(alice, { allowAI: true, automatic: true });
    const messages = await f.chat(alice, 'math-chat', excerpts);
    for (const turn of messages) await f.engine.countReply(alice, 'math-chat', turn);
    await f.engine.tick();
    assert.equal(f.calls.length, 0);
    f.advance(12 * 3600000);
    await f.engine.tick();
    assert.equal(f.calls.length, 1);
    const next = await f.chat(alice, 'follow-up', ['I enjoy graphing lines.', 'My project is a graph plotter.', 'I prefer short algebra drills.']);
    for (const turn of next) await f.engine.countReply(alice, 'follow-up', turn);
    await f.engine.countReply(alice, 'follow-up', { content: 'Thanks.' });
    await f.engine.tick();
    assert.equal(f.calls.length, 2);
    assert.deepEqual(f.calls[1].summary, [sample]);
    assert.deepEqual(f.calls[1].excerpts, next.map(x => x.content));
});

test('answers are read-only, edits are versioned, and clear prevents a history replay', async t => {
    const f = await fixture(t, (input) => choice(input.mode === 'ask' ? [{ heading: 'Wrong', paragraphs: ['You love irrelevant things.'] }] : [sample], 'Memory response.'));
    await f.controls(alice, { sections: [prior], allowAI: true });
    const original = await f.engine.get(alice);
    await f.enqueue(alice, { prompt: 'What do you remember about me?' });
    await f.engine.tick();
    assert.deepEqual((await f.engine.get(alice)).sections, [prior]);
    f.advance(4000);
    await f.enqueue(alice, { prompt: 'Remove everything about my old project.' });
    await f.engine.tick();
    assert.deepEqual((await f.engine.get(alice)).sections, [sample]);
    await assert.rejects(f.engine.controls(alice, { version: original.version, sections: [prior] }), { status: 409 });
    await f.controls(alice, { enabled: false });
    assert.deepEqual(f.engine.context(await f.legacy.read(alice), 'worked examples'), []);
    await assert.rejects(f.enqueue(alice, { prompt: 'What is my memory?' }), { status: 403 });
    await f.controls(alice, { clear: true });
    assert.deepEqual((await f.engine.get(alice)).sections, []);
    await assert.rejects(f.controls(alice, { enabled: true, automatic: true, allowAI: true, scanHistory: true }), { status: 400 });
});

test('rate-limit retries and concurrent edits never overwrite newer memory', async t => {
    let count = 0, release, sent;
    const started = new Promise(resolve => { sent = resolve; });
    const blocked = new Promise(resolve => { release = resolve; });
    const f = await fixture(t, async () => {
        if (++count === 1) throw Object.assign(new Error('Rate limited'), { status: 429 });
        sent();
        await blocked;
        return choice([sample]);
    });
    await f.controls(alice, { allowAI: true, sections: [prior] });
    await f.enqueue(alice, { prompt: 'Change my response preferences.' });
    await f.engine.tick();
    await f.engine.tick();
    assert.equal(count, 1);
    f.advance(30000);
    const running = f.engine.tick();
    await started;
    await f.controls(alice, { sections: [{ heading: 'Goals', paragraphs: ['You are studying functions.'] }] });
    release();
    await running;
    assert.equal((await f.engine.get(alice)).sections[0].heading, 'Goals');
    assert.equal(f.charges.size, 1);
});

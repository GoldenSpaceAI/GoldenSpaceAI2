const test = require('node:test');
const assert = require('node:assert/strict');
const { mkdtemp, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const path = require('node:path');
const express = require('express');
const { PGlite } = require('@electric-sql/pglite');
const { createPlansStore } = require('../plans');
const { mountPublications, validate, MAX_HTML_BYTES } = require('../studioPublications');

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const html = '<!doctype html><html><body><button onclick="this.textContent=\'Playing\'">Play</button></body></html>';
const frameHeaders = { 'sec-fetch-dest': 'iframe', 'sec-fetch-site': 'same-origin' };
const game = { title: 'Pocket Game <3', description: 'A quick browser game.', html };

async function setup() {
    const db = new PGlite();
    const directory = await mkdtemp(path.join(tmpdir(), 'studio-game-tests-'));
    const query = (sql, args) => args ? db.query(sql, args) : db.exec(sql).then(results => results.at(-1));
    const pool = { query, connect: async () => ({ query, release() {} }) };
    await query(`CREATE TABLE users(id UUID PRIMARY KEY); INSERT INTO users VALUES ('${A}'),('${B}');`);
    const setupWallet = createPlansStore(directory, { getPool: () => pool });
    await setupWallet.initPersistence();
    await query(`UPDATE plans_store SET payload=jsonb_set(payload,'{credits}',$1::jsonb)`, [JSON.stringify({
        ['u_' + A]: {
            studioCustomLots: [{ id: 'a', amountUsd: 4, face: 400, funded: 300, service: 300 }]
        }
    })]);
    const wallet = createPlansStore(directory, { getPool: () => pool });
    await wallet.initPersistence();
    const balance = user => wallet.getCredits('u_' + user).available.studioAi;
    let reviews = 0;
    const app = express();
    app.use(express.json({ limit: '2mb' }));
    const publicationStore = mountPublications(app, {
        getPool: () => pool,
        getSecret: () => 'local-test-secret',
        getUser: req => req.headers['x-test-user'] ? { id: req.headers['x-test-user'], name: 'Alex Example' } : null,
        review: async content => {
            reviews++;
            return content.title !== 'Declined game';
        },
        withCreditWrite: wallet.withStudioPublicationWrite,
        charge: (client, user, credits, check) => wallet.commitStudioPublication(client, 'u_' + user, credits, check)
    });
    const server = app.listen(0, '127.0.0.1');
    await new Promise(resolve => server.once('listening', resolve));
    const base = 'http://127.0.0.1:' + server.address().port;
    async function api(route, method = 'GET', user = A, body, headers = {}) {
        const res = await fetch(base + route, {
            method, headers: { 'content-type': 'application/json', ...(user ? { 'x-test-user': user } : {}), ...headers },
            body: body ? JSON.stringify(body) : undefined
        });
        const raw = await res.text();
        let data = raw;
        if (res.headers.get('content-type')?.includes('application/json')) data = JSON.parse(raw);
        return { res, data };
    }
    return { pool, api, balance, publicationStore, reviews: () => reviews, close: async () => {
        await new Promise(resolve => server.close(resolve));
        await wallet.flushAsync();
        await db.close();
        await rm(directory, { recursive: true, force: true });
    } };
}

test('publish for exactly 30 Studio credits, retry without another charge, and update the same link for free', async () => {
    const env = await setup();
    try {
        const before = env.balance(A);
        assert.equal((await env.api('/api/studio/publications', 'POST', null, game)).res.status, 401);
        const created = await env.api('/api/studio/publications', 'POST', A, game);
        assert.equal(created.res.status, 201, JSON.stringify(created.data));
        const pub = created.data.publication;
        assert.ok(Math.abs(Date.parse(pub.expiresAt) - Date.now() - 30 * 86400 * 1000) < 5000);
        assert.equal(env.balance(A), before - 30);
        const persisted = await env.pool.query("SELECT payload->'credits' AS credits FROM plans_store WHERE id='main'");
        assert.equal(persisted.rows[0].credits['u_' + A].studioCustomLots[0].amountUsd, 3.70);

        const retry = await env.api('/api/studio/publications', 'POST', A, game);
        assert.equal(retry.data.publication.path, pub.path);
        assert.equal(env.balance(A), before - 30);
        assert.equal(env.reviews(), 1);
        const gallery = await env.api('/games', 'GET', null);
        assert.match(gallery.data, /Pocket Game &lt;3/);
        assert.equal(pub.showCreator, false);
        assert.doesNotMatch(gallery.data, /By Alex/);
        assert.doesNotMatch((await env.api('/games?q=Alex', 'GET', null)).data, /Pocket Game/);
        assert.doesNotMatch(gallery.data, /Alex Example/);

        const play = await env.api(pub.path, 'GET', null);
        assert.equal(play.res.status, 200);
        assert.doesNotMatch(play.data, /Alex|class="byline"/);
        assert.match(play.data, /sandbox="allow-scripts"/);
        assert.doesNotMatch(play.data, /allow-same-origin/);
        assert.ok(play.res.headers.get('content-security-policy').includes(pub.path + '/content'));
        assert.equal((await env.api(pub.path + '/content', 'GET', null)).res.status, 403);
        const frame = await env.api(pub.path + '/content', 'GET', null, null, frameHeaders);
        assert.ok(frame.data.endsWith(html));
        assert.match(frame.res.headers.get('content-security-policy'), /connect-src 'none'/);
        assert.match(frame.res.headers.get('cache-control'), /no-store/);

        const list = await env.api('/api/studio/publications');
        assert.equal(list.data.publications[0].html, undefined);
        assert.equal((await env.api('/api/studio/publications/' + pub.id, 'PUT', B, game)).res.status, 404);
        const changed = await env.api('/api/studio/publications/' + pub.id, 'PUT', A, { ...game, title: 'New name', showCreator: true });
        assert.equal(changed.res.status, 200, JSON.stringify(changed.data));
        assert.equal(changed.data.publication.path, pub.path);
        assert.equal(changed.data.publication.expiresAt, pub.expiresAt);
        assert.equal(env.balance(A), before - 30);
        assert.equal(env.reviews(), 2);
        assert.equal(changed.data.publication.showCreator, true);
        assert.match((await env.api('/games?q=Alex', 'GET', null)).data, /By Alex/);
        assert.match((await env.api(pub.path, 'GET', null)).data, /class="byline"[^\n]*Alex/);
        const hidden = await env.api('/api/studio/publications/' + pub.id, 'PUT', A, {...game, showCreator:false});
        assert.equal(hidden.data.publication.showCreator, false);
        assert.doesNotMatch((await env.api(pub.path, 'GET', null)).data, /Alex/);
        assert.equal(env.balance(A), before - 30);
    } finally { await env.close(); }
});

test('review, static safety checks, and low balance prevent publication', async () => {
    const env = await setup();
    try {
        const before = env.balance(A), poor = env.balance(B);
        const decline = await env.api('/api/studio/publications', 'POST', A, { ...game, title: 'Declined game' });
        assert.equal(decline.res.status, 422);
        const input = '<!doctype html><html><body><input type="email" aria-label="Your email"></body></html>';
        assert.equal((await env.api('/api/studio/publications', 'POST', A, { ...game, html: input })).res.status, 422);
        assert.equal(env.reviews(), 1);
        assert.equal(env.balance(A), before);
        const funds = await env.api('/api/studio/publications', 'POST', B, game);
        assert.equal(funds.res.status, 402, JSON.stringify(funds.data));
        assert.equal(env.balance(B), poor);
        const rows = await env.pool.query('SELECT COUNT(*) AS count FROM studio_publications');
        assert.equal(Number(rows.rows[0].count), 0);
        assert.equal((await env.api('/api/studio/publications', 'POST', A, game,
            { origin: 'https://unrelated.example' })).res.status, 403);
        assert.throws(() => validate({ ...game, html: 'hello' }), /complete game/);
        assert.throws(() => validate({ ...game, html: '<!doctype html>' + 'é'.repeat(MAX_HTML_BYTES) }), /1 MB/);
    } finally { await env.close(); }
});

test('expired copies are deleted, Studio keeps the game, and republishing issues a different link', async () => {
    const env = await setup();
    try {
        const before = env.balance(A);
        const created = await env.api('/api/studio/publications', 'POST', A, game);
        assert.equal(created.res.status, 201, JSON.stringify(created.data));
        const pub = created.data.publication;
        await env.pool.query("UPDATE studio_game_links SET expires_at=NOW()-INTERVAL '1 second'");
        await env.publicationStore.purgeExpired();
        const links = await env.pool.query('SELECT COUNT(*) AS count FROM studio_game_links');
        assert.equal(Number(links.rows[0].count), 0);
        const originalNow = Date.now;
        try {
            Date.now = () => Date.parse(pub.expiresAt) + 1;
            const old = await env.api(pub.path, 'GET', null);
            assert.equal(old.res.status, 410);
            assert.match(old.data, /This game has expired/);
        } finally { Date.now = originalNow; }

        const saved = (await env.api('/api/studio/publications')).data.publications[0];
        assert.equal(saved.hasSavedCode, true);
        assert.equal(saved.active, false);
        const edited = await env.api('/api/studio/publications/' + saved.id, 'PUT', A, game);
        assert.equal(edited.res.status, 200);
        assert.equal(edited.data.publication.active, false);
        assert.equal(env.balance(A), before - 30);
        const republication = '/api/studio/publications/' + saved.id + '/publish';
        const newGame = await env.api(republication, 'POST', A, { title: game.title, description: game.description });
        assert.equal(newGame.res.status, 201, JSON.stringify(newGame.data));
        assert.notEqual(newGame.data.publication.path, pub.path);
        assert.equal(env.balance(A), before - 60);
        assert.equal((await env.api('/api/studio/publications/' + pub.id, 'DELETE', B)).res.status, 404);
        assert.equal((await env.api('/api/studio/publications/' + pub.id, 'DELETE')).res.status, 200);
        assert.equal((await env.api(newGame.data.publication.path, 'GET', null)).res.status, 404);
        assert.equal((await env.api('/api/studio/publications')).data.publications[0].hasSavedCode, true);
    } finally { await env.close(); }
});

test('an account can have at most ten live games', async () => {
    const env = await setup();
    try {
        for (let i = 0; i < 10; i++) {
            const htmlForGame = html.replace('Play</button>', 'Play ' + i + '</button>');
            await env.publicationStore.save({ id: A }, { ...game, html: htmlForGame }, undefined, true);
        }
        await assert.rejects(env.publicationStore.save({ id: A }, game, undefined, true), { code: 'publication_limit' });
        assert.equal((await env.publicationStore.list(A)).length, 10);
        assert.equal((await env.publicationStore.list(B)).length, 0);
    } finally { await env.close(); }
});

test('gallery previews run the reviewed game in the same sandbox without counting a play', async () => {
    const env = await setup();
    try {
        const created = await env.api('/api/studio/publications', 'POST', A, game);
        assert.equal(created.res.status, 201, JSON.stringify(created.data));
        const link = created.data.publication.path;
        const gallery = await env.api('/games', 'GET', null);
        assert.ok(gallery.data.includes(`data-preview="${link}/content?preview=1&amp;v=1"`));
        assert.match(gallery.res.headers.get('content-security-policy'), /frame-src 'self'/);

        const preview = await env.api(link + '/content?preview=1&v=1', 'GET', null, undefined, frameHeaders);
        assert.equal(preview.res.status, 200);
        assert.match(preview.res.headers.get('content-security-policy'), /^sandbox allow-scripts;/);
        assert.ok(preview.data.includes('goldeno-preview-ready') && preview.data.includes(html));
        assert.equal((await env.api(link + '/content?preview=1&v=1', 'GET', null)).res.status, 403);

        const normal = await env.api(link + '/content?v=1', 'GET', null, undefined, frameHeaders);
        assert.ok(!normal.data.includes('goldeno-preview-ready'));
        assert.match(normal.res.headers.get('cache-control'), /no-store/);
        const listed = await env.api('/api/studio/publications');
        assert.equal(listed.data.publications[0].plays, 0);
    } finally { await env.close(); }
});

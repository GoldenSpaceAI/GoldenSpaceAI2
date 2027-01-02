const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const { PGlite } = require('@electric-sql/pglite');
const core = require('../public/artifacts-core');
const fs = require('node:fs');
const path = require('node:path');
const { mountArtifacts, requestFrom, instructions, cleanHtml, requestLane } = require('../artifacts');
const { createOfficeDocument } = require('../documentExport');
const { renderStudioVideo } = require('../studioVideo');

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const VIDEO = 'vid_33333333-3333-4333-8333-333333333333';
const MODEL = '44444444-4444-4444-8444-444444444444';
const IMAGE = 'https://images.example.test/cat.jpg';
const doc = { type: 'document', title: 'Solar', content: '# Solar\n\n## Why\nSun.\n- cheap' };

async function setup() {
    const db = new PGlite();
    const query = (sql, args) => args ? db.query(sql, args) : db.exec(sql).then(results => results.at(-1));
    await query(`CREATE TABLE users(id UUID PRIMARY KEY); INSERT INTO users VALUES ('${A}'),('${B}');
        CREATE TABLE studio_videos(id TEXT PRIMARY KEY, owner_key TEXT, content BYTEA);
        CREATE TABLE studio_models(id UUID PRIMARY KEY, owner_key TEXT, content BYTEA);
        CREATE TABLE profile_generated_images(owner_key TEXT, url TEXT, created_at TIMESTAMPTZ DEFAULT NOW());`);
    await query('INSERT INTO studio_videos VALUES ($1,$2,$3)', [VIDEO, 'u_' + A, Buffer.from('0123456789')]);
    await query('INSERT INTO studio_models VALUES ($1,$2,$3)', [MODEL, 'u_' + A, Buffer.from('glTF')]);
    await query('INSERT INTO profile_generated_images(owner_key,url) VALUES ($1,$2)', ['u_' + A, IMAGE]);
    const fetched = [];
    const reviewed = [];
    const app = express();
    app.use(express.json({ limit: '5mb' }));
    mountArtifacts(app, {
        getPool: () => ({ query }),
        getUser: req => req.headers['x-test-user'] ? { id: req.headers['x-test-user'] } : null,
        review: async item => { reviewed.push(item); return item.title !== 'Declined'; },
        fetchImpl: async url => { fetched.push(url); return new Response(Buffer.from('picture'), { headers: { 'content-type': 'image/jpeg' } }); }
    });
    const server = app.listen(0, '127.0.0.1');
    await new Promise(resolve => server.once('listening', resolve));
    const base = 'http://127.0.0.1:' + server.address().port;
    async function api(route, method = 'GET', user = A, body, headers = {}) {
        const res = await fetch(base + route, {
            method, redirect: 'manual', headers: { 'content-type': 'application/json', ...(user ? { 'x-test-user': user } : {}), ...headers },
            body: body ? JSON.stringify(body) : undefined
        });
        const raw = await res.text();
        return { res, status: res.status, data: res.headers.get('content-type')?.includes('application/json') ? JSON.parse(raw) : raw };
    }
    return { api, fetched, reviewed, close: async () => { await new Promise(resolve => server.close(resolve)); await db.close(); } };
}
const run = body => async () => { const env = await setup(); try { await body(env); } finally { await env.close(); } };

test('saving is private to its owner', run(async ({ api }) => {
    assert.equal((await api('/api/artifacts', 'POST', null, doc)).status, 401);
    const made = await api('/api/artifacts', 'POST', A, doc);
    assert.equal(made.status, 201, JSON.stringify(made.data));
    const path = '/api/artifacts/' + made.data.artifact.id;
    assert.equal((await api(path)).data.artifact.content, doc.content);
    for (const [route, method, body] of [[path, 'GET'], [path, 'PUT', doc], [path, 'DELETE', {}], [path + '/share', 'POST', {}], [path + '/media', 'GET']]) {
        assert.equal((await api(route, method, B, body)).status, 404, method + ' ' + route);
    }
    assert.equal((await api('/api/artifacts', 'GET', B)).data.artifacts.length, 0);
    assert.equal((await api('/api/artifacts')).data.artifacts.length, 1);
    assert.equal((await api('/api/artifacts', 'POST', A, { ...doc, type: 'nope' })).status, 400);
    assert.equal((await api('/api/artifacts', 'POST', A, { ...doc, content: ' ' })).status, 400);
    assert.equal((await api('/api/artifacts', 'POST', A, { ...doc, content: 'x'.repeat(1024 * 1024 + 1) })).status, 413);
    assert.equal((await api('/api/artifacts', 'POST', A, doc, { origin: 'https://evil.example' })).status, 403);
    assert.equal((await api('/api/artifacts', 'POST', A, doc, { 'sec-fetch-site': 'cross-site' })).status, 403);
}));

test('a link shows the checked copy until it is updated, and stops working when sharing stops', run(async ({ api, reviewed }) => {
    const id = (await api('/api/artifacts', 'POST', A, doc)).data.artifact.id, path = '/api/artifacts/' + id;
    const first = (await api(path + '/share', 'POST', A, {})).data.artifact;
    assert.match(first.sharePath, /^\/a\/[a-f0-9]{32}$/);
    assert.notEqual(first.sharePath, '/a/' + id);
    assert.equal(first.shareOutdated, false);
    assert.equal(reviewed.length, 1);
    const page = await api(first.sharePath, 'GET', null);
    assert.equal(page.status, 200);
    assert.match(page.data, /Solar · GoldenoAI/);
    assert.match(page.data, /Don’t enter passwords/);
    assert.ok(!page.data.includes(A), 'the owner id is not on the page');
    assert.match(page.res.headers.get('x-robots-tag'), /noindex/);

    const edited = (await api(path, 'PUT', A, { title: 'Solar 2', content: '# Solar 2' })).data.artifact;
    assert.equal(edited.shareOutdated, true);
    assert.deepEqual((await api(first.sharePath + '/data', 'GET', null)).data, doc);
    const again = (await api(path + '/share', 'POST', A, {})).data.artifact;
    assert.equal(again.sharePath, first.sharePath);
    assert.equal(again.shareOutdated, false);
    assert.equal((await api(first.sharePath + '/data', 'GET', null)).data.title, 'Solar 2');

    assert.equal((await api(path + '/share', 'DELETE', A, {})).data.artifact.sharePath, null);
    for (const tail of ['', '/data', '/content', '/media']) assert.equal((await api(first.sharePath + tail, 'GET', null)).status, 404);
}));

test('work that fails the safety check, or carries contact details in its title, gets no link', run(async ({ api }) => {
    for (const title of ['Declined', 'Write to me at someone@example.com']) {
        const id = (await api('/api/artifacts', 'POST', A, { ...doc, title })).data.artifact.id;
        assert.equal((await api('/api/artifacts/' + id + '/share', 'POST', A, {})).status, 422);
        assert.equal((await api('/api/artifacts/' + id)).data.artifact.sharePath, null);
    }
}));

test('shared designs run in a locked box', run(async ({ api }) => {
    const content = '<!doctype html><title>x</title><script src="https://evil.example/x.js"></script><iframe src="https://evil.example"></iframe><meta http-equiv="refresh" content="0;url=https://evil.example"><p onclick="1">Hi</p><script>document.title="ok"</script>';
    const id = (await api('/api/artifacts', 'POST', A, { type: 'html', title: '<b>Card</b>', content })).data.artifact.id;
    const link = (await api('/api/artifacts/' + id + '/share', 'POST', A, {})).data.artifact.sharePath;
    const page = await api(link, 'GET', null);
    assert.ok(!page.data.includes('<b>Card</b>'));
    assert.match(page.data, /sandbox="allow-scripts"/);
    assert.match(page.res.headers.get('content-security-policy'), new RegExp('frame-src http://127\\.0\\.0\\.1:\\d+' + link + '/content'));
    const frame = await api(link + '/content', 'GET', null, undefined, { 'sec-fetch-dest': 'iframe' });
    const policy = frame.res.headers.get('content-security-policy');
    for (const rule of ['sandbox allow-scripts;', "connect-src 'none'", "form-action 'none'", "default-src 'none'"]) assert.ok(policy.includes(rule), rule);
    assert.ok(!policy.includes('allow-same-origin'));
    assert.ok(!/evil\.example/.test(frame.data));
    assert.match(frame.data, /document\.title="ok"/);
    const direct = await api(link + '/content', 'GET', null, undefined, { 'sec-fetch-dest': 'document' });
    assert.equal(direct.status, 302);
    assert.equal(cleanHtml('<template><iframe src=x></iframe></template>').includes('iframe'), false);
}));

test('pictures, videos and 3D files must come from the account that saves them', run(async ({ api, fetched }) => {
    for (const [type, source] of [['image', IMAGE], ['video', '/api/studio/videos/' + VIDEO], ['glb', '/api/studio/3d-models/' + MODEL]]) {
        assert.equal((await api('/api/artifacts', 'POST', B, { type, title: 'Mine', source })).status, 404, type);
    }
    for (const source of ['http://169.254.169.254/latest', 'https://images.example.test/other.jpg', 'file:///etc/passwd']) {
        assert.equal((await api('/api/artifacts', 'POST', A, { type: 'image', title: 'x', source })).status, 404);
    }
    assert.deepEqual(fetched, [], 'nothing was downloaded for refused addresses');

    const picture = (await api('/api/artifacts', 'POST', A, { type: 'image', title: 'Cat', source: IMAGE })).data.artifact;
    assert.equal((await api('/api/artifacts', 'POST', A, { type: 'image', title: 'Cat again', source: IMAGE })).data.artifact.id, picture.id);
    assert.equal((await api('/api/artifacts/' + picture.id + '/media')).data, 'picture');
    assert.equal((await api('/api/artifacts/' + picture.id)).data.artifact.source, IMAGE);

    const clip = (await api('/api/artifacts', 'POST', A, { type: 'video', title: 'Clip', source: 'https://www.goldenoai.com/api/studio/videos/' + VIDEO })).data.artifact;
    const link = (await api('/api/artifacts/' + clip.id + '/share', 'POST', A, {})).data.artifact.sharePath;
    const part = await api(link + '/media', 'GET', null, undefined, { range: 'bytes=2-4' });
    assert.deepEqual([part.status, part.data, part.res.headers.get('content-range')], [206, '234', 'bytes 2-4/10']);
    const model = (await api('/api/artifacts', 'POST', A, { type: 'glb', title: 'Robot', source: MODEL })).data.artifact;
    const modelLink = (await api('/api/artifacts/' + model.id + '/share', 'POST', A, {})).data.artifact.sharePath;
    assert.equal((await api(modelLink + '/media', 'GET', null)).data, 'glTF');
}));

test('panel requests are recognised, and the side chat never writes in the panel', () => {
    assert.equal(requestFrom({ artifact: { type: 'image' } }), null);
    assert.equal(requestFrom({ sideChat: true, artifact: { type: 'document' } }), null);
    assert.match(instructions(requestFrom({ artifact: { type: 'model3d' } })), /pos is the CENTRE/);
    assert.match(instructions(requestFrom({ artifact: { type: 'document', current: { title: 'T', content: 'OLD WORK' } } })), /OLD WORK/);
});

test('a side-chat question runs beside the main request, and only as a small one', () => {
    const side = { sideChat: true, mode: 'normal', webSearch: false, messages: [{ role: 'user', content: 'hi there, why?' }] };
    const plain = { surface: 'chat', hasImage: false };
    assert.equal(requestLane('a', side, plain), 'a:side');
    for (const body of [{ mode: 'normal' }, { ...side, mode: 'expert' }, { ...side, mode: 'smart' }, { ...side, webSearch: true }, { ...side, artifact: { type: 'html' } }, { ...side, sideChat: 'yes' }]) {
        assert.equal(requestLane('a', body, plain), 'a');
    }
    assert.equal(requestLane('a', side, { surface: 'studio' }), 'a');
    assert.equal(requestLane('a', side, { surface: 'chat', hasImage: true }), 'a');

    // Finishing one of them must not free the other one's place.
    const source = fs.readFileSync(path.join(__dirname, '../server.js'), 'utf8');
    const start = source.indexOf('function holdUsage('), end = source.indexOf('\nfunction messagesTextForEstimate', start);
    const busy = new Set(['a', 'a:side']);
    const debits = [];
    const store = { recordSpend: () => ({}), getServiceCredits: () => 100, debitAiModelUsage: (...args) => { debits.push(args); return { ok: true }; } };
    const holdUsage = new Function('plansStore', 'activeAiCreditRequests', source.slice(start, end) + ';return holdUsage;')(store, busy);
    const main = holdUsage('a', 'fast', { sharedAi: true, lane: 'a' }), question = holdUsage('a', 'fast', { sharedAi: true, lane: 'a:side' });
    question.commit({ costUsd: .001 });
    assert.deepEqual([...busy], ['a']);
    main.rollback();
    assert.deepEqual([...busy], []);
    assert.deepEqual(debits, [['a', 'fast', .001]], 'the side question is paid by the same account');
});

test('model code never stays in the chat, even when the AI forgets the tags', () => {
    const old = ['# car', 'box "floor" pos=0,0,5 size=100,100,10 color=#333333', 'box "door left" pos=-30,0,50 size=40,4,80 color=#aaaaaa', 'box "door right" pos=30,0,50 size=40,4,80 color=#aaaaaa', 'sphere "lamp" pos=0,0,95 size=5 color=#ffff00'].join('\n');
    const spilled = 'Both door sets now meet at the centre.\n\n```\n# --- car ---\n\n' + old + '\n```\nTell me if you want more.';
    const parsed = core.parseWork(spilled, 'model3d');
    assert.deepEqual([parsed.found, parsed.implied, parsed.before.trim(), parsed.after.trim()], [true, true, 'Both door sets now meet at the centre.', 'Tell me if you want more.']);
    assert.equal(core.scene(parsed.body).shapes.length, 4);
    for (let end = 1; end <= spilled.length; end++) {
        const shown = core.parseWork(spilled.slice(0, end), 'model3d').before;
        assert.ok(!/box|pos=|# ---/.test(shown), 'code is never shown while it streams: ' + shown.slice(-40));
    }
    // Without a fence, and with words after it.
    const bare = core.parseWork('Done.\n' + old + '\nAnything else?\n', 'model3d');
    assert.deepEqual([bare.before.trim(), core.scene(bare.body).shapes.length, bare.after.trim()], ['Done.', 4, 'Anything else?']);
    // Only the changed shapes came back: the others stay.
    const patched = core.scene(core.patchScene(old, 'box "door left" pos=-20,0,50 size=40,4,80 color=#aaaaaa\nbox "sill" pos=0,0,1 size=80,4,2 color=#111111')).shapes;
    assert.deepEqual(patched.map(shape => shape.name), ['floor', 'door left', 'door right', 'lamp', 'sill']);
    assert.deepEqual(patched[1].pos, [-20, 0, 50]);
    // Ordinary answers are left alone.
    for (const text of ['Use a box of size 3.', 'Here:\n```js\nconst box = 1;\n```', '# Title\ntext']) {
        const plain = core.parseWork(text, 'model3d');
        assert.deepEqual([plain.found, plain.before], [false, text]);
    }
});

test('any other message in a chat with work in it lets the AI decide', () => {
    const current = { title: 'Lift', content: 'box "a" pos=0,0,0 size=1,1,1' };
    const request = requestFrom({ artifact: { type: 'model3d', optional: true, current } });
    assert.equal(request.optional, true);
    assert.match(instructions(request), /only a question, a comment or another subject, answer normally/);
    assert.match(instructions(request), /return ALL of it/);
    assert.equal(requestFrom({ artifact: { type: 'model3d', optional: true } }), null);
    assert.doesNotMatch(instructions(requestFrom({ artifact: { type: 'model3d', current } })), /First decide/);
});

test('what the panel writes opens as real Word, PowerPoint and PDF files', async () => {
    const deck = core.exportable('presentation', 'Mars', '# Mars\nRed planet\n## Cold\n**-63°C**\naverage\n## Voice\n> Go — Buzz\n## Both\n### Earth\n- one\n### Mars\n- two\n## End\n- bye');
    const text = core.exportable('document', 'Solar', '# Solar\n## Cost\n| A | B |\n|---|---|\n| 1 | 2 |\n' + '- point\n'.repeat(20));
    for (const [artifact, format] of [[deck, 'pptx'], [deck, 'pdf'], [text, 'docx'], [text, 'pdf']]) {
        const file = await createOfficeDocument(artifact, format);
        assert.ok(Buffer.from(file.buffer || file.content || file).length > 1000, format);
    }
});

test('a picture is sent to the video service as the starting image', async () => {
    const sent = [];
    const mp4 = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypisom'), Buffer.alloc(64)]);
    const fetchImpl = async (url, options = {}) => {
        if (options.method === 'POST') { sent.push(JSON.parse(options.body)); return Response.json({ request_id: 'r1' }); }
        if (String(url).includes('/v1/videos/r1')) return Response.json({ status: 'done', video: { url: 'https://vidgen.x.ai/a.mp4' } });
        return new Response(mp4, { headers: { 'content-type': 'video/mp4', 'content-length': String(mp4.length) } });
    };
    const base = { apiKey: 'test', prompt: 'wave', quality: '480p', duration: 5, format: '16:9', model: 'lite' };
    const hooks = { fetchImpl, sleep: async () => {}, onSubmitted() {}, onDownload() {}, onAssembly() {} };
    for (const options of [{ ...base, imageUrl: IMAGE }, base]) await renderStudioVideo(options, hooks).catch(() => {});
    assert.deepEqual(sent[0].image, { url: IMAGE });
    assert.equal('aspect_ratio' in sent[0], false);
    assert.equal(sent[1].aspect_ratio, '16:9');
    assert.equal('image' in sent[1], false);
});

test('requests are sorted to the right tool', () => {
    for (const [text, kind] of [
        ['Create a word document about water', 'document'], ['make a presentation about Mars', 'presentation'],
        ['design a birthday card for Sara', 'html'], ['make a 3d model of a chair', 'model3d'], ['make this photo move', 'animate'],
        ['create a photo of a moving train', 'image'], ['make a card with a picture of my dog', 'html'],
        ['make a snake game', null], ['make flashcards about cells', null], ['what is a presentation?', null], ['hello', null]
    ]) assert.equal(core.intent(text), kind, text);
});

test('3D models stand on a measured graph', () => {
    const chair = core.ruler([-225, -225, 0], [225, 225, 900]);
    assert.deepEqual([chair.step, chair.unit, chair.caption], [200, 'cm', 'Width 45 · Depth 45 · Height 90 cm']);
    assert.deepEqual(chair.marks[2].map(mark => mark.text), ['20', '40', '60', '80', '100']);
    assert.equal(core.ruler([0, 0, 0], [1600, 1400, 2400]).unit, 'm');
    assert.equal(core.ruler([0, 0, 0], [20, 20, 20]).unit, 'mm');
    for (const top of [0, .01, 1, 1e6]) assert.ok(core.ruler([0, 0, 0], [top, 0, 0]).marks.every(list => list.length >= 1 && list.length <= 10));
});

test('short follow-ups change what was just made', () => {
    for (const text of ['more detailed', 'longer', 'make it blue', 'a bit simpler please', 'in Arabic', 'ok now add a chimney', 'i want it more colorful', 'too long', 'more slides']) {
        assert.equal(core.isEdit(text), true, text);
    }
    for (const text of ['hello', 'what is solar power?', 'more or less the same as what?', 'thanks', 'why is the sky blue', 'in Paris what should I see']) {
        assert.equal(core.isEdit(text), false, text);
    }
});

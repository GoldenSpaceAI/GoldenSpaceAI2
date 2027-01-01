'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const vm = require('node:vm');
const crypto = require('node:crypto');
const express = require('express');
const { renderStudioVideo, videoWaitBudgetMs, VIDEO_MODEL_COSTS } = require('../studioVideo');

const binary = require('@ffmpeg-installer/ffmpeg').path;
const run = promisify(execFile);
const defaults = { apiKey: 'mock-key', prompt: 'A moving shadow', quality: '480p', format: '16:9', model: 'lite' };

test('requests four supported scenes and joins a 60-second video', async t => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'video-contract-'));
    t.after(() => fs.rm(dir, { recursive: true, force: true }));
    const scene = path.join(dir, 'fixture.mp4');
    await run(binary, ['-nostdin', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=gray:s=32x32:r=2',
        '-t', '15', '-an', '-c:v', 'libx264', scene]);
    const fixture = await fs.readFile(scene);
    const requests = [];
    let assembled = 0;
    const result = await renderStudioVideo({ ...defaults, duration: 60 }, {
        sleep: async () => {},
        onAssembly: () => assembled++,
        async fetchImpl(url, options) {
            if (options.method === 'POST') {
                const body = JSON.parse(options.body);
                requests.push(body);
                return Response.json({ request_id: 'task-' + requests.length });
            }
            if (url.startsWith('https://api.x.ai/')) {
                return Response.json({ status: 'done', video: { url: 'https://cdn.example/video.mp4' } });
            }
            return new Response(fixture);
        }
    });
    assert.deepEqual(requests.map(request => request.duration), [15, 15, 15, 15]);
    assert.match(requests[3].prompt, /Scene 4 of 4/);
    assert.ok(requests.every(request => request.model === 'grok-imagine-video-1.5-lite'));
    assert.equal(assembled, 1);
    assert.equal(VIDEO_MODEL_COSTS.lite['480p:60'], 1.2);
    assert.ok(videoWaitBudgetMs(60) > videoWaitBudgetMs(30));
    const output = path.join(dir, 'result.mp4');
    await fs.writeFile(output, result);
    const info = await run(binary, ['-nostdin', '-i', output, '-c', 'copy', '-f', 'null', '-']);
    assert.match(info.stderr, /Duration: 00:01:00\.00/);
});

test('retries temporary status failures without resubmitting a paid scene', async () => {
    let submissions = 0;
    let polls = 0;
    const mp4 = Buffer.from('0000ftyp0000');
    const data = await renderStudioVideo({ ...defaults, duration: 8 }, {
        sleep: async () => {},
        async fetchImpl(url, options) {
            if (options.method === 'POST') {
                submissions++;
                return Response.json({ request_id: 'task' });
            }
            if (url.startsWith('https://api.x.ai/')) {
                polls++;
                if (polls === 1) return new Response(null, { status: 503 });
                if (polls === 2) throw new TypeError('Connection dropped');
                return Response.json({ status: 'done', video: { url: 'https://cdn.example/video.mp4' } });
            }
            return new Response(mp4);
        }
    });
    assert.deepEqual(data, mp4);
    assert.equal(submissions, 1);
    assert.equal(polls, 3);
});

test('reports provider billing rejection without exposing response text or retrying', async () => {
    let calls = 0;
    await assert.rejects(renderStudioVideo({ ...defaults, duration: 5 }, {
        sleep: async () => {},
        async fetchImpl() {
            calls++;
            return Response.json({ error: { code: 'insufficient_credits', message: 'Sensitive provider details' } }, { status: 402 });
        }
    }), {
        message: 'Video provider submit failed: provider_balance',
        videoFailure: 'provider_balance',
        providerStatus: 402
    });
    assert.equal(calls, 1);
});

test('recovers a generated video when the first link expires and the next download drops', async () => {
    let submissions = 0;
    let downloads = 0;
    const polled = [];
    const accepted = [];
    const asset = Buffer.from('0000ftyp0000');
    const result = await renderStudioVideo({ ...defaults, duration: 15 }, {
        sleep: async () => {},
        onSubmitted: (id, index) => accepted.push([id, index]),
        async fetchImpl(url, options) {
            if (options.method === 'POST') {
                submissions++;
                return Response.json({ request_id: 'accepted-video' });
            }
            if (url.startsWith('https://api.x.ai/')) {
                polled.push(url);
                return Response.json({ status: 'done', video: { url: 'https://cdn.example/video-' + polled.length + '.mp4' } });
            }
            downloads++;
            if (downloads === 1) return new Response(null, { status: 403 });
            if (downloads === 2) throw new TypeError('Connection dropped');
            return new Response(asset);
        }
    });
    assert.deepEqual(result, asset);
    assert.equal(submissions, 1);
    assert.equal(downloads, 3);
    assert.deepEqual(accepted, [['accepted-video', 0]]);
    assert.deepEqual(polled, Array(3).fill('https://api.x.ai/v1/videos/accepted-video'));
});

test('distinguishes an incomplete provider download from a generation failure', async () => {
    let submissions = 0;
    await assert.rejects(renderStudioVideo({ ...defaults, duration: 5 }, {
        sleep: async () => {},
        async fetchImpl(url, options) {
            if (options.method === 'POST') {
                submissions++;
                return Response.json({ request_id: 'accepted-video' });
            }
            if (url.startsWith('https://api.x.ai/')) {
                return Response.json({ status: 'done', video: { url: 'https://cdn.example/video.mp4' } });
            }
            return new Response(Buffer.from('0000ftyp0000'), { headers: { 'Content-Length': '24' } });
        }
    }), { stage: 'download', videoFailure: 'asset_incomplete' });
    assert.equal(submissions, 1);
});

async function videoRoutes(t, { failSave = false, failFirstFlush = false, generationPaused = false } = {}) {
    const app = express();
    app.use(express.json());
    const data = new Map();
    const calls = { render: 0, save: 0, debit: 0, refund: 0, flush: 0 };
    const mp4 = Buffer.from('0000ftyp0000');
    let activeApp = app;
    const pool = {
        async query(statement, params) {
            const sql = typeof statement === 'string' ? statement : statement.text;
            const [id, owner, start, size] = params || statement.values || [];
            if (/^(\s*CREATE|ALTER)/.test(sql)) return { rows: [] };
            const row = data.get(id);
            if (sql.startsWith('INSERT')) {
                calls.save++;
                if (failSave) throw Object.assign(new Error('database connection dropped'), { code: 'ECONNRESET' });
                if (!row) data.set(id, { owner, content: start });
                if (calls.save === 1) throw Object.assign(new Error('reply was lost after commit'), { code: 'ECONNRESET' });
                return { rows: [] };
            }
            if (!row || row.owner !== owner) return { rows: [] };
            if (sql.includes('octet_length')) return { rows: [{ size: row.content.length }] };
            if (sql.includes('substring')) return { rows: [{ content: row.content.subarray(start - 1, start - 1 + size) }] };
            return { rows: [row] };
        }
    };
    const source = await fs.readFile(path.join(__dirname, '../server.js'), 'utf8');
    const start = source.indexOf('const { VIDEO_MODEL_COSTS, renderStudioVideo');
    const end = source.indexOf("app.post('/api/studio/generate-image'", start);
    const mount = (target, paused) => vm.runInNewContext(source.slice(start, end), {
        app: target, crypto, console: { info() {}, error() {} },
        process: { env: paused ? { XAI_API_KEY: 'mock' } : { XAI_API_KEY: 'mock', VIDEO_GENERATION_PAUSED: 'false' } },
        auth: { getPool: () => pool },
        studioAccount: req => req.get('X-Test-Owner') ? { ownerKey: req.get('X-Test-Owner'), mediaLevel: req.get('X-Test-Level') || 'max' } : null,
        mediaAccess: require('../mediaAccess'),
        isBlockedStudioMediaPrompt: () => false,
        plansStore: {
            consumeCredits() { calls.debit++; return { ok: true, requiredCredits: 10 }; },
            refundCredits() { calls.refund++; },
            async flushAsync() { calls.flush++; return !failFirstFlush || calls.flush > 1; },
            recordFeatureUsage() {}
        },
        setTimeout: (callback, wait) => setTimeout(callback, wait > 60000 ? wait : 0),
        require: name => name === './studioModel' ? { mount() {} } : {
            VIDEO_MODEL_COSTS, videoWaitBudgetMs, videoAssemblerAvailable: () => true,
            async renderStudioVideo() { calls.render++; return mp4; }
        }
    });
    mount(app, generationPaused);
    const server = require('node:http').createServer((req, res) => activeApp(req, res));
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => server.close(resolve)));
    const request = (url, options = {}, owner = 'test-owner') => fetch('http://127.0.0.1:' + server.address().port + url, {
        ...options, headers: { 'X-Test-Owner': owner, ...options.headers }
    });
    const jobId = 'vid_' + crypto.randomUUID();
    const startJob = () => request('/api/studio/generate-video', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jobId, prompt: 'A moving shadow', quotedCredits: 10 })
    });
    const getStatus = async expected => {
        for (let attempt = 0; attempt < 50; attempt++) {
            const response = await request('/api/studio/video-status/' + jobId);
            const result = await response.json();
            if (expected(result)) return result;
            await new Promise(resolve => setTimeout(resolve, 10));
        }
        assert.fail('Video job did not reach the expected status');
    };
    return {
        calls, startJob, getStatus, request, mp4,
        restart(paused = generationPaused) { activeApp = express(); mount(activeApp, paused); }
    };
}

test('save retries keep one video and one debit, with private playback after restart', async t => {
    const { calls, startJob, getStatus, request, mp4, restart } = await videoRoutes(t);
    const responses = await Promise.all([startJob(), startJob()]);
    assert.ok(responses.every(response => response.ok));
    const completed = await getStatus(result => result.status === 'completed');
    restart();
    await getStatus(result => result.status === 'completed');
    const head = await request(completed.videoUrl, { method: 'HEAD' });
    assert.equal(head.headers.get('content-length'), String(mp4.length));
    const range = await request(completed.videoUrl, { headers: { Range: 'bytes=4-7' } });
    assert.equal(range.status, 206);
    assert.equal(await range.text(), 'ftyp');
    const download = await request(completed.videoUrl + '?download=1');
    assert.match(download.headers.get('content-disposition'), /^attachment/);
    assert.deepEqual(Buffer.from(await download.arrayBuffer()), mp4);
    assert.equal((await request(completed.videoUrl, {}, 'other-owner')).status, 404);
    assert.deepEqual(calls, { render: 1, save: 2, debit: 1, refund: 0, flush: 1 });
});

test('a permanently failed video save refunds a single Media credit debit', async t => {
    const { calls, startJob, getStatus } = await videoRoutes(t, { failSave: true });
    assert.ok((await startJob()).ok);
    const failed = await getStatus(result => result.creditStatus === 'returned');
    assert.equal(failed.status, 'failed');
    assert.match(failed.error, /video was generated.*Media credits were returned/i);
    assert.deepEqual(calls, { render: 1, save: 7, debit: 1, refund: 1, flush: 2 });
});

test('an unconfirmed debit never starts a paid provider request', async t => {
    const { calls, startJob, getStatus } = await videoRoutes(t, { failFirstFlush: true });
    assert.ok((await startJob()).ok);
    const failed = await getStatus(result => result.creditStatus === 'returned');
    assert.match(failed.error, /was not sent to the provider/);
    assert.deepEqual(calls, { render: 0, save: 0, debit: 1, refund: 1, flush: 2 });
});

test('pausing video generation blocks new requests before debiting and keeps saved videos accessible', async t => {
    const { calls, startJob, getStatus, request, restart, mp4 } = await videoRoutes(t);
    const available = await request('/api/studio/video-availability');
    assert.deepEqual(await available.json(), { paused: false });
    assert.ok((await startJob()).ok);
    const completed = await getStatus(result => result.status === 'completed');
    restart(true);
    const availability = await request('/api/studio/video-availability');
    assert.equal(availability.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await availability.json(), { paused: true });
    const paused = await startJob();
    assert.equal(paused.status, 503);
    assert.equal((await paused.json()).code, 'video_generation_paused');
    assert.deepEqual(calls, { render: 1, save: 2, debit: 1, refund: 0, flush: 1 });
    const playback = await request(completed.videoUrl);
    assert.deepEqual(Buffer.from(await playback.arrayBuffer()), mp4);
});

test('a locked clip is refused before any credits or provider request', async t => {
    const { calls, request } = await videoRoutes(t);
    const send = (body, level) => request('/api/studio/generate-video', {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Test-Level': level },
        body: JSON.stringify({ prompt: 'A moving shadow', quotedCredits: 10, ...body })
    });
    for (const [body, level, requiredPlan] of [[{}, 'free', 'plus'], [{ quality: '1080p' }, 'plus', 'pro'], [{ model: 'heavy' }, 'pro', 'max']]) {
        const response = await send(body, level);
        assert.equal(response.status, 403);
        const result = await response.json();
        assert.deepEqual([result.code, result.requiredPlan], ['plan_required', requiredPlan]);
    }
    assert.deepEqual([calls.debit, calls.render], [0, 0]);
    assert.ok((await send({}, 'plus')).ok);
});

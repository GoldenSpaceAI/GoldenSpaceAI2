'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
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

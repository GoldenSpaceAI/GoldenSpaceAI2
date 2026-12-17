'use strict';

const assert = require('node:assert/strict');
const dns = require('node:dns');
const { test } = require('node:test');
const { promisify } = require('node:util');
const { generateTripoModel, lookupPublicAsset } = require('../studioModel');

const taskId = '12345678-1234-4321-9876-123456789abc';
const apiSuccess = data => Response.json({ code: 0, data });

function glbFixture() {
    const json = Buffer.from('{"asset":{"version":"2.0"}} ');
    const glb = Buffer.alloc(20 + json.length);
    glb.write('glTF');
    glb.writeUInt32LE(2, 4);
    glb.writeUInt32LE(glb.length, 8);
    glb.writeUInt32LE(json.length, 12);
    glb.writeUInt32LE(0x4e4f534a, 16);
    json.copy(glb, 20);
    return glb;
}

test('refreshes a signed model URL and follows a CDN redirect without generating twice', async () => {
    let submissions = 0;
    let polls = 0;
    const glb = glbFixture();
    const progress = [];
    const api = async (url, options) => {
        assert.equal(options.headers.Authorization, 'Bearer test-key');
        if (options.method === 'POST') {
            submissions++;
            assert.equal(JSON.parse(options.body).texture, false);
            return apiSuccess({ task_id: taskId });
        }
        assert.ok(url.endsWith('/tasks/' + taskId));
        polls++;
        if (polls === 1) return apiSuccess({ status: 'running', progress: 64 });
        return apiSuccess({ status: 'success', progress: 100, output: {
            model_url: 'https://provider-assets.example/atom.glb?signature=' + polls
        } });
    };
    const asset = async (url, options) => {
        assert.equal(options.headers, undefined);
        assert.equal(options.redirect, 'manual');
        if (url.endsWith('signature=2')) return new Response(null, { status: 403 });
        if (url.endsWith('signature=3')) {
            return Response.redirect('https://alternate-cdn.example/atom.glb', 307);
        }
        assert.equal(url, 'https://alternate-cdn.example/atom.glb');
        return new Response(glb);
    };
    assert.deepEqual(await generateTripoModel('test-key', 'An atom', false,
        value => progress.push(value), api, async () => {}, asset), glb);
    assert.equal(submissions, 1);
    assert.equal(polls, 3);
    assert.deepEqual(progress, [64, 100]);
});

test('rejects redirects to IP literals before contacting them', async () => {
    const api = async (url, options) => options.method === 'POST'
        ? apiSuccess({ task_id: taskId })
        : apiSuccess({ status: 'success', output: { model_url: 'https://cdn.example/model.glb' } });
    let assetCalls = 0;
    await assert.rejects(generateTripoModel('test-key', 'An atom', false, () => {}, api, async () => {}, async () => {
        assetCalls++;
        return Response.redirect('https://127.0.0.1/model.glb', 302);
    }), { reason: 'unexpected_asset_origin' });
    assert.equal(assetCalls, 1);
});

test('pins connections to public DNS answers and rejects private-only hosts', async t => {
    const lookup = promisify(lookupPublicAsset);
    const dnsLookup = t.mock.method(dns, 'lookup', (_host, _options, callback) => {
        callback(null, [{ address: '10.0.0.1', family: 4 }, { address: '8.8.8.8', family: 4 }]);
    });
    assert.deepEqual(await lookup('cdn.example', { all: true }), [{ address: '8.8.8.8', family: 4 }]);
    dnsLookup.mock.mockImplementation((_host, _options, callback) => {
        callback(null, [{ address: '169.254.169.254', family: 4 }]);
    });
    await assert.rejects(lookup('cdn.example', { all: true }), { reason: 'unexpected_asset_origin' });
});

test('waits past the old cutoff and retries failed status checks for the same paid task', async () => {
    let now = 0;
    let submissions = 0;
    let polls = 0;
    const api = async (_url, options) => {
        if (options.method === 'POST') {
            submissions++;
            return apiSuccess({ task_id: taskId });
        }
        polls++;
        if (polls === 1) return new Response(null, { status: 503 });
        if (polls === 2) throw new TypeError('Temporary connection loss');
        if (now < 8 * 60000) return apiSuccess({ status: 'running', progress: 64 });
        return apiSuccess({ status: 'success', output: { model_url: 'https://cdn.example/atom.glb' } });
    };
    const glb = glbFixture();
    const model = await generateTripoModel('test-key', 'An atom', false, () => {},
        api, async ms => { now += ms; }, async () => new Response(glb), () => now);
    assert.deepEqual(model, glb);
    assert.equal(submissions, 1);
    assert.ok(now >= 8 * 60000);
});

test('keeps a firm deadline and records the original provider task for follow-up', async () => {
    let now = 0;
    const api = async (_url, options) => options.method === 'POST'
        ? apiSuccess({ task_id: taskId })
        : apiSuccess({ status: 'queued', progress: 0 });
    await assert.rejects(generateTripoModel('test-key', 'An atom', false, () => {},
        api, async ms => { now += ms; }, undefined, () => now), {
        reason: 'task_timeout', detail: { taskId, lastStatus: 'queued', progress: 0, pollFailures: 0 }
    });
    assert.equal(now, 20 * 60000);
});

'use strict';

const dns = require('node:dns');
const https = require('node:https');
const { BlockList, isIP } = require('node:net');
const { Readable } = require('node:stream');
const { randomUUID } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');

const { modelPlan, includes, lockedError } = require('./mediaAccess');

const TIERS = Object.freeze({
    lite: Object.freeze({ texture: false, costUsd: 0.10 }),
    heavy: Object.freeze({ texture: true, costUsd: 0.20 })
});
const TRIPO_API = 'https://openapi.tripo3d.ai/v3';
const GENERATION_TIMEOUT_MS = 20 * 60 * 1000;
const MAX_BYTES = 64 * 1024 * 1024;
// Signed URLs come from the authenticated task response. Pin each HTTPS
// connection to a public address, including after a CDN redirect.
const nonPublicAssets = new BlockList();
for (const [network, bits] of [
    ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
    ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
    ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24],
    ['203.0.113.0', 24], ['224.0.0.0', 3]
]) nonPublicAssets.addSubnet(network, bits);

function lookupPublicAsset(host, options, callback) {
    dns.lookup(host, { family: 4, all: true }, (error, addresses) => {
        if (error) return callback(error);
        const publicAddresses = addresses.filter(({ address }) => !nonPublicAssets.check(address));
        if (!publicAddresses.length) return callback(new ModelError('unexpected_asset_origin', { host }));
        if (options.all) return callback(null, publicAddresses);
        callback(null, publicAddresses[0].address, 4);
    });
}

function fetchPublicAsset(value, { signal }) {
    return new Promise((resolve, reject) => {
        const request = https.get(value, {
            lookup: lookupPublicAsset, family: 4, agent: false, signal
        }, incoming => resolve({
            status: incoming.statusCode,
            ok: incoming.statusCode >= 200 && incoming.statusCode < 300,
            headers: new Headers(incoming.headers),
            body: Readable.toWeb(incoming)
        }));
        request.on('error', reject);
    });
}

class ModelError extends Error {
    constructor(reason, detail) {
        super(reason);
        this.reason = reason;
        this.detail = detail;
    }
}

async function generateTripoModel(key, prompt, texture, onProgress, fetchImpl = fetch, wait = delay, assetFetch = fetchImpl === fetch ? fetchPublicAsset : fetchImpl, clock = Date.now) {
    const headers = { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' };
    async function request(path, options) {
        const response = await fetchImpl(TRIPO_API + path, { ...options, headers, redirect: 'error', signal: AbortSignal.timeout(15000) }).catch(error => {
            const code = error.cause?.code || error.code || error.name;
            const reason = ['CERT_HAS_EXPIRED', 'CERT_NOT_YET_VALID', 'ERR_TLS_CERT_ALTNAME_INVALID', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'SELF_SIGNED_CERT_IN_CHAIN'].includes(code)
                ? 'provider_certificate' : 'provider_connection';
            throw new ModelError(reason, { stage: options?.method === 'POST' ? 'submit' : 'poll', code });
        });
        const body = await response.json().catch(() => null);
        if (!response.ok || body?.code !== 0 || !body.data) {
            throw new ModelError(options?.method === 'POST' ? 'submit_rejected' : 'poll_rejected',
                { status: response.status, code: Number.isInteger(body?.code) ? body.code : undefined });
        }
        return body.data;
    }
    const task = await request('/generation/text-to-model', {
        method: 'POST',
        body: JSON.stringify({ model: 'v3.1-20260211', prompt, texture, pbr: false,
            ...(texture ? { texture_quality: 'standard' } : {}) })
    });
    if (!/^[a-f0-9-]{36}$/i.test(task.task_id || '')) throw new ModelError('missing_task_id');
    const taskId = task.task_id;
    const path = '/tasks/' + encodeURIComponent(taskId);
    const deadline = clock() + GENERATION_TIMEOUT_MS;
    let lastStatus;
    let progress = 0;
    let pollFailures = 0;
    while (clock() < deadline) {
        const interval = lastStatus === 'queued' || progress > 0 ? 5000 : 2500;
        await wait(Math.min(deadline - clock(), 30000, interval * 2 ** Math.min(pollFailures, 4)));
        if (clock() >= deadline) break;
        let status;
        try {
            status = await request(path);
        } catch (error) {
            const http = error.detail?.status;
            if (error.reason !== 'provider_connection' &&
                !(error.reason === 'poll_rejected' && (http === 408 || http === 429 || http >= 500))) {
                if (error instanceof ModelError) error.detail = { ...error.detail, taskId };
                throw error;
            }
            pollFailures++;
            continue;
        }
        pollFailures = 0;
        lastStatus = status.status;
        progress = Math.max(progress, Math.min(99, Number(status.progress) || 0));
        if (status.status !== 'success') onProgress(progress);
        if (status.status === 'success') {
            onProgress(100);
            let completed = status;
            for (let attempt = 0; ; attempt++) {
                try {
                    return await downloadModel(completed.output?.model_url, assetFetch);
                } catch (error) {
                    if (attempt >= 2 || !['asset_connection', 'asset_http'].includes(error.reason)) {
                        if (error instanceof ModelError) {
                            error.detail = { ...error.detail, taskId: task.task_id };
                        }
                        throw error;
                    }
                    await wait(1000 * (attempt + 1));
                    completed = await request(path);
                }
            }
        }
        if (['failed', 'cancelled', 'expired', 'banned'].includes(status.status)) {
            throw new ModelError('task_' + status.status,
                { taskId, code: Number.isInteger(status.error_code) ? status.error_code : undefined });
        }
    }
    throw new ModelError('task_timeout', { taskId, lastStatus, progress, pollFailures });
}

async function downloadModel(value, fetchImpl) {
    let url;
    try { url = new URL(value); } catch (_) { throw new ModelError('missing_asset_url'); }
    let response;
    for (let hop = 0; hop <= 3; hop++) {
        if (url.protocol !== 'https:' || url.port || url.username || url.password ||
            (!url.hostname.includes('.') || isIP(url.hostname))) {
            // Never log the signed query string or use the provider API credentials here.
            throw new ModelError('unexpected_asset_origin', { host: url.hostname.slice(0, 253), hop });
        }
        response = await fetchImpl(url.href, { redirect: 'manual', signal: AbortSignal.timeout(25000) })
            .catch(error => {
                if (error instanceof ModelError) throw error;
                throw new ModelError('asset_connection', { code: error.cause?.code || error.code || error.name });
            });
        if (![301, 302, 303, 307, 308].includes(response.status)) break;
        const next = response.headers.get('location');
        await response.body?.cancel();
        if (!next || hop === 3) throw new ModelError('asset_redirect');
        try { url = new URL(next, url); } catch (_) { throw new ModelError('asset_redirect'); }
    }
    if ([403, 408, 429, 500, 502, 503, 504].includes(response.status)) {
        await response.body?.cancel();
        throw new ModelError('asset_http', { status: response.status });
    }
    if (!response.ok || !response.body || Number(response.headers.get('content-length')) > MAX_BYTES) {
        await response.body?.cancel();
        throw new ModelError('asset_unavailable_or_large', { status: response.status });
    }
    let length = 0;
    const chunks = [];
    try {
        for await (const chunk of response.body) {
            length += chunk.length;
            if (length > MAX_BYTES) throw new ModelError('asset_too_large');
            chunks.push(Buffer.from(chunk));
        }
    } catch (error) {
        if (error instanceof ModelError) throw error;
        throw new ModelError('asset_connection', { code: error.cause?.code || error.name });
    }
    const glb = Buffer.concat(chunks, length);
    if (length < 20 || glb.toString('ascii', 0, 4) !== 'glTF' ||
        glb.readUInt32LE(4) !== 2 || glb.readUInt32LE(8) !== length ||
        glb.readUInt32LE(16) !== 0x4e4f534a) throw new ModelError('asset_invalid_glb');
    const jsonLength = glb.readUInt32LE(12);
    if (jsonLength > length - 20) throw new ModelError('asset_invalid_metadata');
    let model;
    try { model = JSON.parse(glb.toString('utf8', 20, 20 + jsonLength)); }
    catch (_) { throw new ModelError('asset_invalid_metadata'); }
    if ([...(model.images || []), ...(model.buffers || [])].some(item => item.uri != null)) {
        throw new ModelError('asset_external_dependencies');
    }
    return glb;
}

function mount(app, { getPool, studioAccount, plansStore, debitStudioMedia, sendStudioMediaDebitError, isBlockedStudioMediaPrompt }) {
    const jobs = new Map();
    const activeOwners = new Set();
    let schema;
    function storage() {
        const pool = getPool();
        if (!pool) throw new Error('Model storage unavailable');
        if (!schema) {
            schema = pool.query(`CREATE TABLE IF NOT EXISTS studio_models (
                id UUID PRIMARY KEY, owner_key TEXT NOT NULL, content BYTEA NOT NULL
            )`).catch(error => { schema = null; throw error; });
        }
        return schema.then(() => pool);
    }

    app.post('/api/studio/generate-3d', async (req, res) => {
        const account = studioAccount(req);
        if (!account) return res.status(401).json({ error: 'Sign in to generate a 3D model.' });
        const { ownerKey } = account;
        const tier = req.body?.tier ?? 'lite';
        if (typeof tier !== 'string' || !Object.hasOwn(TIERS, tier)) {
            return res.status(400).json({ error: 'Choose with or without texture.' });
        }
        const requiredPlan = modelPlan(tier);
        if (!includes(account.mediaLevel, requiredPlan)) {
            return res.status(403).json(lockedError(requiredPlan, tier === 'heavy' ? 'A 3D model with texture' : '3D model generation'));
        }
        const { texture, costUsd } = TIERS[tier];
        const key = process.env.TRIPO_API_KEY?.trim();
        const prompt = typeof req.body?.prompt === 'string' ? req.body.prompt.trim() : '';
        if (prompt.length < 3 || prompt.length > 1000 || isBlockedStudioMediaPrompt(prompt)) {
            return res.status(400).json({ error: 'Enter a supported model description between 3 and 1,000 characters.' });
        }
        if (!key) return res.status(503).json({ error: '3D generation is currently unavailable.' });
        if (!Number.isSafeInteger(req.body?.quotedCredits) || req.body.quotedCredits < 0) {
            return res.status(400).json({ error: 'Confirm the current Media credit quote first.' });
        }
        if (activeOwners.has(ownerKey) || activeOwners.size >= 4) {
            return res.status(429).json({ error: 'A 3D model is already generating or the queue is full. Try again shortly.' });
        }
        activeOwners.add(ownerKey);
        let pool, debit;
        try {
            pool = await storage();
            debit = debitStudioMedia(ownerKey, costUsd, req.body.quotedCredits);
            if (!debit.ok) {
                activeOwners.delete(ownerKey);
                return sendStudioMediaDebitError(res, debit, 'this 3D model');
            }
        } catch (error) {
            activeOwners.delete(ownerKey);
            console.error('3D setup:', error.name);
            return res.status(503).json({ error: 'Could not start 3D generation.' });
        }
        const id = randomUUID();
        const job = { ownerKey, status: 'generating', progress: 0, startedAt: Date.now() };
        jobs.set(id, job);
        res.status(202).json({ id });
        void (async () => {
            try {
                const model = await generateTripoModel(key, prompt, texture, progress => { job.progress = progress; });
                await pool.query('INSERT INTO studio_models (id, owner_key, content) VALUES ($1, $2, $3)', [id, ownerKey, model]);
                job.status = 'completed';
            } catch (error) {
                console.warn('3D generation failed:', error.reason || error.code || error.name, error.detail || {});
                job.status = 'failed';
                try {
                    plansStore.refundCredits(ownerKey, 'mediaUsd', costUsd, debit);
                    const detail = error.detail;
                    let explanation = 'The 3D model could not be generated.';
                    if (error.reason === 'provider_certificate') explanation = 'Tripo’s HTTPS certificate could not be verified. Try again once Tripo restores service.';
                    else if (error.reason === 'provider_connection') explanation = 'GoldenoAI could not connect to Tripo. Try again later.';
                    else if (detail?.code === 2010 || detail?.status === 402) explanation = 'Tripo could not start the job. Its account balance may need attention.';
                    else if (error.reason === 'submit_rejected' && detail?.status === 401) explanation = 'The 3D provider rejected its authentication.';
                    else if (detail?.status === 429) explanation = 'The 3D provider is busy. Try again shortly.';
                    else if (error.reason === 'task_timeout') explanation = 'Tripo did not finish within 20 minutes.';
                    else if (error.reason?.startsWith('asset_') || error.reason === 'unexpected_asset_origin') {
                        explanation = 'The model was generated, but its download could not be saved.';
                    }
                    job.error = explanation + ' Your Media credits were returned.';
                } catch (refundError) {
                    console.error('3D refund failed:', refundError.name);
                    job.error = 'The 3D model could not be generated. Contact support if your Media balance changed.';
                }
            } finally {
                activeOwners.delete(ownerKey);
                setTimeout(() => jobs.delete(id), 15 * 60 * 1000).unref();
            }
        })();
    });

    app.get('/api/studio/3d-status/:id', (req, res) => {
        res.set('Cache-Control', 'private, no-store');
        const account = studioAccount(req);
        const job = jobs.get(req.params.id);
        if (!account || !job || job.ownerKey !== account.ownerKey) return res.sendStatus(404);
        return res.json({ status: job.status, progress: job.progress, error: job.error,
            takingLonger: job.status === 'generating' && job.progress < 100 && Date.now() - job.startedAt >= 240000,
            url: job.status === 'completed' ? '/api/studio/3d-models/' + req.params.id : undefined });
    });

    app.get('/api/studio/3d-models/:id', async (req, res) => {
        const account = studioAccount(req);
        const id = req.params.id;
        if (!account || !/^[a-f0-9-]{36}$/i.test(id)) return res.sendStatus(404);
        try {
            const pool = await storage();
            const result = await pool.query('SELECT content FROM studio_models WHERE id::text = $1 AND owner_key = $2', [id, account.ownerKey]);
            if (!result.rows.length) return res.sendStatus(404);
            return res.set({ 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' })
                .type('model/gltf-binary').send(result.rows[0].content);
        } catch (error) {
            console.error('3D download:', error.name);
            return res.sendStatus(503);
        }
    });
}

module.exports = { TIERS, mount, generateTripoModel, lookupPublicAsset };

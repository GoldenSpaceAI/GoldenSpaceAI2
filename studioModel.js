'use strict';

const { randomUUID } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');

const TIERS = Object.freeze({
    lite: Object.freeze({ costUsd: 0.04, keyEnv: 'TO3D_API_KEY' }),
    heavy: Object.freeze({ costUsd: 0.20, keyEnv: 'TRIPO_API_KEY' })
});
const BASE = 'https://openapi.tripo3d.ai/v3';
const MAX_BYTES = 64 * 1024 * 1024;
const ASSET_ORIGINS = new Set(['https://cdn.tripo3d.ai', 'https://tripo-data.rg1.data.tripo3d.com', 'https://storage.to3d.app']);

class ModelError extends Error {
    constructor(reason, detail) {
        super(reason);
        this.reason = reason;
        this.detail = detail;
    }
}

async function generateModel(key, prompt, onProgress, fetchImpl = fetch, wait = delay, texture = true) {
    const headers = { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' };
    async function request(path, options) {
        const response = await fetchImpl(BASE + path, { ...options, headers, redirect: 'error', signal: AbortSignal.timeout(15000) });
        const body = await response.json().catch(() => null);
        const code = Number.isSafeInteger(body?.code) ? body.code : undefined;
        if (!response.ok || code !== 0 || !body?.data) {
            throw new ModelError(options?.method === 'POST' ? 'submit_rejected' : 'poll_rejected',
                { status: response.status, code });
        }
        return body.data;
    }
    const start = await request('/generation/text-to-model', {
        method: 'POST',
        body: JSON.stringify({ model: 'v3.1-20260211', prompt, texture, ...(texture ? { texture_quality: 'standard' } : {}), pbr: false })
    });
    if (!/^[a-f0-9-]{36}$/i.test(start.task_id || '')) throw new ModelError('missing_task_id');

    const deadline = Date.now() + 240000;
    while (Date.now() < deadline) {
        await wait(2500);
        const task = await request('/tasks/' + start.task_id);
        onProgress(Math.max(0, Math.min(100, Number(task.progress) || 0)));
        if (['failed', 'cancelled', 'expired', 'banned'].includes(task.status)) throw new ModelError('task_' + task.status, { code: Number.isSafeInteger(task.error_code) ? task.error_code : undefined });
        if (task.status === 'success') return downloadModel(task.output?.model_url, fetchImpl);
    }
    throw new ModelError('task_timeout');
}

async function generateTrellisModel(key, prompt, onProgress, fetchImpl = fetch, wait = delay) {
    const base = 'https://api.to3d.app/api/trellis/tasks';
    const headers = { 'x-api-key': key, 'Content-Type': 'application/json' };
    async function request(url, options) {
        const response = await fetchImpl(url, { ...options, headers, redirect: 'error', signal: AbortSignal.timeout(15000) });
        const task = await response.json().catch(() => null);
        if (!response.ok || !task) {
            throw new ModelError(options?.method === 'POST' ? 'submit_rejected' : 'poll_rejected',
                { status: response.status });
        }
        return task;
    }
    const task = await request(base, {
        method: 'POST',
        body: JSON.stringify({ task_type: 'text-to-3d', input: { prompt } })
    });
    if (typeof task.id !== 'string' || !/^[a-z0-9_-]{1,100}$/i.test(task.id)) throw new ModelError('missing_task_id');
    const deadline = Date.now() + 240000;
    while (Date.now() < deadline) {
        await wait(5000);
        const status = await request(base + '/' + encodeURIComponent(task.id));
        if (status.status === 'succeeded') {
            onProgress(100);
            return downloadModel(status.output?.model_file, fetchImpl);
        }
        if (status.status === 'failed' || status.status === 'canceled') {
            throw new ModelError('task_' + status.status);
        }
    }
    throw new ModelError('task_timeout');
}

async function downloadModel(value, fetchImpl) {
    let url;
    try { url = new URL(value); } catch (_) { throw new ModelError('missing_asset_url'); }
    let response;
    for (let hop = 0; hop <= 3; hop++) {
        if (!ASSET_ORIGINS.has(url.origin) || url.username || url.password) {
            throw new ModelError('unexpected_asset_origin');
        }
        response = await fetchImpl(url.href, { redirect: 'manual', signal: AbortSignal.timeout(30000) });
        if (![301, 302, 303, 307, 308].includes(response.status)) break;
        const next = response.headers.get('location');
        await response.body?.cancel();
        if (!next || hop === 3) throw new ModelError('asset_redirect');
        try { url = new URL(next, url); } catch (_) { throw new ModelError('asset_redirect'); }
    }
    if (!response.ok || !response.body || Number(response.headers.get('content-length')) > MAX_BYTES) {
        await response.body?.cancel();
        throw new ModelError('asset_unavailable_or_large', { status: response.status });
    }
    let length = 0;
    const chunks = [];
    for await (const chunk of response.body) {
        length += chunk.length;
        if (length > MAX_BYTES) throw new ModelError('asset_too_large');
        chunks.push(Buffer.from(chunk));
    }
    const glb = Buffer.concat(chunks, length);
    if (length < 20 || glb.toString('ascii', 0, 4) !== 'glTF' ||
        glb.readUInt32LE(4) !== 2 || glb.readUInt32LE(8) !== length ||
        glb.readUInt32LE(16) !== 0x4e4f534a) throw new ModelError('asset_invalid_glb');
    const jsonLength = glb.readUInt32LE(12);
    if (jsonLength > length - 20) throw new ModelError('asset_invalid_metadata');
    const model = JSON.parse(glb.toString('utf8', 20, 20 + jsonLength));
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
        const tier = req.body?.tier ?? 'heavy';
        if (typeof tier !== 'string' || !Object.hasOwn(TIERS, tier)) {
            return res.status(400).json({ error: 'Choose Lite or Heavy.' });
        }
        const { costUsd, keyEnv } = TIERS[tier];
        const key = process.env[keyEnv]?.trim();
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
        const job = { ownerKey, status: 'generating', progress: 0 };
        jobs.set(id, job);
        res.status(202).json({ id });
        void (async () => {
            try {
                const generate = tier === 'lite' ? generateTrellisModel : generateModel;
                const model = await generate(key, prompt, progress => { job.progress = progress; });
                await pool.query('INSERT INTO studio_models (id, owner_key, content) VALUES ($1, $2, $3)', [id, ownerKey, model]);
                job.status = 'completed';
            } catch (error) {
                console.warn('3D generation failed:', error.reason || error.code || error.name, error.detail || {});
                job.status = 'failed';
                try {
                    plansStore.refundCredits(ownerKey, 'mediaUsd', costUsd, debit);
                    const detail = error.detail;
                    let explanation = 'The 3D model could not be generated.';
                    if (detail?.code === 2010) explanation = 'The 3D provider has insufficient balance.';
                    else if (error.reason === 'submit_rejected' && detail?.status === 401) explanation = 'The 3D provider rejected its authentication.';
                    else if (detail?.status === 429) explanation = 'The 3D provider is busy. Try again shortly.';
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

module.exports = { TIERS, mount, generateModel, generateTrellisModel };

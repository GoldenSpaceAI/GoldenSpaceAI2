'use strict';

const { randomUUID } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');

const TIERS = Object.freeze({
    lite: Object.freeze({ costUsd: 0.10, texture: false }),
    heavy: Object.freeze({ costUsd: 0.20, texture: true })
});
const BASE = 'https://openapi.tripo3d.ai/v3';
const MAX_BYTES = 25 * 1024 * 1024;

async function generateModel(key, prompt, onProgress, fetchImpl = fetch, wait = delay, texture = true) {
    const headers = { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' };
    async function request(path, options) {
        const response = await fetchImpl(BASE + path, { ...options, headers, redirect: 'error', signal: AbortSignal.timeout(15000) });
        if (!response.ok) throw new Error('Tripo HTTP ' + response.status);
        const body = await response.json();
        if (body.code !== 0 || !body.data) throw new Error('Tripo API rejected the request');
        return body.data;
    }
    const start = await request('/generation/text-to-model', {
        method: 'POST',
        body: JSON.stringify({ model: 'v3.1-20260211', prompt, texture, ...(texture ? { texture_quality: 'standard' } : {}), pbr: false })
    });
    if (!/^[a-f0-9-]{36}$/i.test(start.task_id || '')) throw new Error('Tripo returned no usable task ID');

    const deadline = Date.now() + 240000;
    while (Date.now() < deadline) {
        await wait(2500);
        const task = await request('/tasks/' + start.task_id);
        onProgress(Math.max(0, Math.min(100, Number(task.progress) || 0)));
        if (['failed', 'cancelled', 'expired', 'banned'].includes(task.status)) throw new Error('Tripo task ' + task.status);
        if (task.status === 'success') return downloadModel(task.output?.model_url, fetchImpl);
    }
    throw new Error('Tripo task timed out');
}

async function downloadModel(value, fetchImpl) {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.username || url.password ||
        !url.hostname.endsWith('.tripo3d.ai')) throw new Error('Unexpected Tripo asset host');
    const response = await fetchImpl(url.href, { redirect: 'error', signal: AbortSignal.timeout(30000) });
    if (!response.ok || !response.body || Number(response.headers.get('content-length')) > MAX_BYTES) {
        throw new Error('GLB unavailable or too large');
    }
    let length = 0;
    const chunks = [];
    for await (const chunk of response.body) {
        length += chunk.length;
        if (length > MAX_BYTES) throw new Error('GLB too large');
        chunks.push(Buffer.from(chunk));
    }
    const glb = Buffer.concat(chunks, length);
    if (length < 20 || glb.toString('ascii', 0, 4) !== 'glTF' ||
        glb.readUInt32LE(4) !== 2 || glb.readUInt32LE(8) !== length ||
        glb.readUInt32LE(16) !== 0x4e4f534a) throw new Error('Invalid GLB');
    const jsonLength = glb.readUInt32LE(12);
    if (jsonLength > length - 20) throw new Error('Invalid GLB metadata');
    const model = JSON.parse(glb.toString('utf8', 20, 20 + jsonLength));
    if ([...(model.images || []), ...(model.buffers || [])].some(item => item.uri != null)) {
        throw new Error('The GLB contains external assets');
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
        const { costUsd, texture } = TIERS[tier];
        const key = process.env.TO3D_API_KEY;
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
                const model = await generateModel(key, prompt, progress => { job.progress = progress; }, fetch, delay, texture);
                await pool.query('INSERT INTO studio_models (id, owner_key, content) VALUES ($1, $2, $3)', [id, ownerKey, model]);
                job.status = 'completed';
            } catch (error) {
                console.warn('3D generation failed:', error.name);
                job.status = 'failed';
                try {
                    plansStore.refundCredits(ownerKey, 'mediaUsd', costUsd, debit);
                    job.error = 'The 3D model could not be generated. Your Media credits were returned.';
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

module.exports = { TIERS, mount, generateModel };

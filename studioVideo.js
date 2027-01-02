'use strict';

const fs = require('node:fs/promises');
const { accessSync, constants } = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { setTimeout: delay } = require('node:timers/promises');

const runFile = promisify(execFile);
const DURATIONS = [5, 8, 15, 30, 60];
// Provider output rates per second, in the wallet's charge units.
const VIDEO_MODELS = {
    lite: { apiModel: 'grok-imagine-video-1.5-lite', rates: { '480p': 2, '720p': 3, '1080p': 14 } },
    heavy: { apiModel: 'grok-imagine-video-1.5', rates: { '480p': 8, '720p': 14, '1080p': 25 } }
};
const VIDEO_MODEL_COSTS = Object.fromEntries(Object.entries(VIDEO_MODELS).map(([tier, model]) => [
    tier, Object.fromEntries(Object.entries(model.rates).flatMap(([quality, rate]) =>
        DURATIONS.map(duration => [quality + ':' + duration, rate * duration / 100])
    ))
]));
const VIDEO_COSTS = VIDEO_MODEL_COSTS.lite;
const MAX_BYTES = 64 * 1024 * 1024;

function videoAssemblerAvailable() {
    try {
        accessSync(require('@ffmpeg-installer/ffmpeg').path, constants.X_OK);
        return true;
    } catch (_) {
        return false;
    }
}

const SCENE_MAX_SECONDS = 15;
const SCENE_POLL_LIMIT = 120;
const SCENE_POLL_INTERVAL_MS = 4000;

function sceneDurations(duration) {
    return Array.from({ length: Math.ceil(duration / SCENE_MAX_SECONDS) },
        (_, index) => Math.min(SCENE_MAX_SECONDS, duration - index * SCENE_MAX_SECONDS));
}

function videoWaitBudgetMs(duration) {
    return sceneDurations(duration).length * 13 * 60000 + 5 * 60000;
}

function providerError(stage, response, data) {
    const status = response.status;
    const detail = data?.error;
    const code = String(detail?.code || data?.code || '');
    const reason = String(typeof detail === 'string' ? detail : detail?.message || data?.message || '');
    const diagnostic = (code + ' ' + reason).slice(0, 1000);
    let kind = 'rejected';
    if (status === 401 || status === 403 && /api key|authenticat/i.test(diagnostic)) kind = 'authentication';
    else if (status === 402 || /insufficient.*(?:credit|fund|balance)|spending limit|billing|payment required/i.test(diagnostic)) kind = 'provider_balance';
    else if (status === 429) kind = 'rate_limit';
    else if (status >= 500) kind = 'provider_unavailable';
    else if (status === 404 || /model.*(?:not found|not available|not supported|access)/i.test(diagnostic)) kind = 'model_unavailable';
    else if (/moderation|content policy|content filter|safety filter/i.test(diagnostic)) kind = 'content_rejected';
    else if (status === 400 || status === 422) kind = 'invalid_settings';
    else if (response.ok && stage === 'submit') kind = 'no_request_id';
    return Object.assign(new Error('Video provider ' + stage + ' failed: ' + kind), {
        videoFailure: kind, stage, providerStatus: status,
        providerCode: /^[a-z0-9_-]{1,48}$/i.test(code) ? code : undefined
    });
}

const RETRYABLE_POLL_STATUS = new Set([408, 429, 500, 502, 503, 504]);

async function submitScene({ apiKey, prompt, quality, duration, format, model, imageUrl, fetchImpl }) {
    const headers = { Authorization: 'Bearer ' + apiKey };
    // A submission may already have incurred a charge when its response is lost.
    // Retry only status reads for a known request ID.
    let start;
    try {
        start = await fetchImpl('https://api.x.ai/v1/videos/generations', {
            method: 'POST',
            headers: { ...headers, 'Content-Type': 'application/json' },
            body: JSON.stringify({
                model: VIDEO_MODELS[model].apiModel,
                prompt, duration, resolution: quality,
                // A picture that is being animated keeps its own shape.
                ...(imageUrl ? { image: { url: imageUrl } } : { aspect_ratio: format })
            }),
            signal: AbortSignal.timeout(30000)
        });
    } catch (error) {
        throw Object.assign(new Error('Video provider connection failed during submission.', { cause: error }), {
            videoFailure: 'provider_unavailable', stage: 'submit'
        });
    }
    const job = await start.json().catch(() => ({}));
    if (!start.ok || typeof job.request_id !== 'string' || !job.request_id.trim()) throw providerError('submit', start, job);
    return job.request_id;
}

async function pollScene(requestId, { apiKey, fetchImpl, sleep }, limit = SCENE_POLL_LIMIT) {
    const deadline = Date.now() + limit * SCENE_POLL_INTERVAL_MS;
    const headers = { Authorization: 'Bearer ' + apiKey };
    for (let attempt = 0; attempt < limit && Date.now() < deadline; attempt++) {
        await sleep(SCENE_POLL_INTERVAL_MS);
        let result;
        try {
            result = await fetchImpl('https://api.x.ai/v1/videos/' + encodeURIComponent(requestId), {
                headers, signal: AbortSignal.timeout(15000)
            });
        } catch (_) {
            continue;
        }
        if (RETRYABLE_POLL_STATUS.has(result.status)) {
            await result.body?.cancel().catch(() => {});
            continue;
        }
        const state = await result.json().catch(() => ({}));
        if (result.ok && state.status === 'done' && state.video?.url) return state.video.url;
        if (!result.ok || ['failed', 'expired', 'cancelled'].includes(state.status) || state.error) {
            throw providerError('poll', result, state);
        }
    }
    throw Object.assign(new Error('Video rendering timed out.'), { videoFailure: 'timeout', stage: 'poll' });
}

function assetError(kind, status) {
    return Object.assign(new Error('Video asset: ' + kind), {
        videoFailure: kind, stage: 'download', providerStatus: status
    });
}

async function downloadMp4(url, fetchImpl) {
    let address;
    try { address = new URL(url); } catch (_) { throw assetError('asset_invalid'); }
    if (address.protocol !== 'https:' || address.username || address.password) throw assetError('asset_invalid');
    const download = await fetchImpl(address.href, { signal: AbortSignal.timeout(45000) });
    if (!download.ok || !download.body) {
        await download.body?.cancel().catch(() => {});
        throw assetError('asset_unavailable', download.status);
    }
    const length = Number(download.headers.get('content-length')) || 0;
    if (length > MAX_BYTES) {
        await download.body.cancel().catch(() => {});
        throw assetError('asset_too_large');
    }
    const chunks = [];
    let size = 0;
    for await (const chunk of download.body) {
        size += chunk.byteLength;
        if (size > MAX_BYTES) throw assetError('asset_too_large');
        chunks.push(chunk);
    }
    const content = Buffer.concat(chunks, size);
    if (length && !download.headers.has('content-encoding') && size !== length) throw assetError('asset_incomplete');
    if (size < 12 || content.toString('ascii', 4, 8) !== 'ftyp') throw assetError('asset_invalid');
    return content;
}

async function renderScene(options, index, onSubmitted, onDownload) {
    const requestId = await submitScene(options);
    onSubmitted(requestId, index);
    let url = await pollScene(requestId, options);
    onDownload();
    for (let attempt = 0; ; attempt++) {
        try {
            return await downloadMp4(url, options.fetchImpl);
        } catch (error) {
            if (error.videoFailure === 'asset_too_large') throw error;
            if (attempt === 3) throw error.stage ? error : assetError('asset_unavailable');
            // Re-read the same paid job when its download fails. Keep the prior URL
            // if the status service is temporarily unavailable.
            if (attempt === 1 || [401, 403, 404, 410].includes(error.providerStatus)) {
                url = await pollScene(requestId, options, 3).catch(() => url);
            } else {
                await options.sleep(2000 * (attempt + 1));
            }
        }
    }
}

async function renderStudioVideo(options, {
    fetchImpl = fetch, sleep = delay, onAssembly = () => {}, onSubmitted = () => {}, onDownload = () => {}
} = {}) {
    const { duration, prompt, model = 'lite' } = options;
    if (!Object.hasOwn(VIDEO_MODEL_COSTS, model) || !Object.hasOwn(VIDEO_MODEL_COSTS[model], options.quality + ':' + duration)) {
        throw new Error('Unsupported video settings.');
    }
    const settings = { ...options, model };
    const scenes = sceneDurations(duration);
    if (scenes.length === 1) {
        return renderScene({ ...settings, fetchImpl, sleep }, 0, onSubmitted, onDownload);
    }
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'goldeno-video-'));
    try {
        for (const [index, seconds] of scenes.entries()) {
            const instruction = index === 0
                ? 'Establish the subjects, setting, and visual style.'
                : index === scenes.length - 1
                    ? 'Bring the action to its ending. Keep the same subjects, setting, and style.'
                    : 'Advance the action. Keep the same subjects, setting, and style.';
            const direction = 'Scene ' + (index + 1) + ' of ' + scenes.length + ': ' + instruction;
            const content = await renderScene({ ...settings, prompt: prompt + '\n' + direction, duration: seconds, fetchImpl, sleep }, index, onSubmitted, onDownload);
            await fs.writeFile(path.join(dir, 'scene' + index + '.mp4'), content);
        }
        onAssembly();
        await fs.writeFile(path.join(dir, 'scenes.txt'), scenes.map((_, index) => "file 'scene" + index + ".mp4'").join('\n') + '\n');
        await runFile(require('@ffmpeg-installer/ffmpeg').path, [
            '-nostdin', '-loglevel', 'error', '-f', 'concat', '-safe', '1',
            '-i', 'scenes.txt', '-c', 'copy', '-movflags', '+faststart', 'video.mp4'
        ], { cwd: dir, timeout: 60000 });
        const file = path.join(dir, 'video.mp4');
        const { size } = await fs.stat(file);
        if (size > MAX_BYTES) throw assetError('asset_too_large');
        return await fs.readFile(file);
    } catch (error) {
        if (error.stage) throw error;
        throw Object.assign(new Error('Could not assemble the generated scenes.', { cause: error }), {
            stage: 'assembly', videoFailure: 'assembly_failed'
        });
    } finally {
        await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
    }
}

module.exports = { VIDEO_COSTS, VIDEO_MODEL_COSTS, renderStudioVideo, videoAssemblerAvailable, videoWaitBudgetMs };

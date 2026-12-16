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

function sceneDurations(duration) {
    return duration <= 15 ? [duration] : [duration / 2, duration / 2];
}

async function requestScene({ apiKey, prompt, quality, duration, format, model, fetchImpl, sleep }) {
    const headers = { Authorization: 'Bearer ' + apiKey };
    const start = await fetchImpl('https://api.x.ai/v1/videos/generations', {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({
            model: VIDEO_MODELS[model].apiModel,
            prompt, duration, resolution: quality, aspect_ratio: format, generate_audio: true
        }),
        signal: AbortSignal.timeout(30000)
    });
    const job = await start.json().catch(() => ({}));
    if (!start.ok || !job.request_id) throw new Error('Video provider could not start the scene.');

    for (let attempt = 0; attempt < 120; attempt++) {
        await sleep(4000);
        const result = await fetchImpl('https://api.x.ai/v1/videos/' + encodeURIComponent(job.request_id), {
            headers, signal: AbortSignal.timeout(15000)
        });
        const state = await result.json().catch(() => ({}));
        if (state.status === 'done' && state.video?.url) return state.video.url;
        if (!result.ok || ['failed', 'expired', 'cancelled'].includes(state.status) || state.error) {
            throw new Error('Video provider could not complete the scene.');
        }
    }
    throw new Error('Video rendering timed out.');
}

async function downloadMp4(url, fetchImpl) {
    if (new URL(url).protocol !== 'https:') throw new Error('Video provider returned an invalid download.');
    const download = await fetchImpl(url, { signal: AbortSignal.timeout(60000) });
    if (!download.ok || !download.body) throw new Error('Could not download the generated scene.');
    const chunks = [];
    let size = 0;
    for await (const chunk of download.body) {
        size += chunk.byteLength;
        if (size > MAX_BYTES) throw new Error('The generated scene is too large to save.');
        chunks.push(chunk);
    }
    const content = Buffer.concat(chunks, size);
    if (size < 12 || content.toString('ascii', 4, 8) !== 'ftyp') throw new Error('Video provider returned an invalid MP4.');
    return content;
}

async function renderStudioVideo(options, { fetchImpl = fetch, sleep = delay, onAssembly = () => {} } = {}) {
    const { duration, prompt, model = 'lite' } = options;
    if (!Object.hasOwn(VIDEO_MODEL_COSTS, model) || !Object.hasOwn(VIDEO_MODEL_COSTS[model], options.quality + ':' + duration)) {
        throw new Error('Unsupported video settings.');
    }
    const settings = { ...options, model };
    const scenes = sceneDurations(duration);
    if (scenes.length === 1) {
        return downloadMp4(await requestScene({ ...settings, fetchImpl, sleep }), fetchImpl);
    }
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'goldeno-video-'));
    try {
        for (const [index, seconds] of scenes.entries()) {
            const direction = index === 0
                ? 'Scene 1 of 2: set up the action. Establish the subjects, setting, and visual style.'
                : 'Scene 2 of 2: advance the action toward its ending. Preserve the described subjects, setting, and style.';
            const url = await requestScene({ ...settings, prompt: prompt + '\n' + direction, duration: seconds, fetchImpl, sleep });
            await fs.writeFile(path.join(dir, 'scene' + index + '.mp4'), await downloadMp4(url, fetchImpl));
        }
        onAssembly();
        await fs.writeFile(path.join(dir, 'scenes.txt'), "file 'scene0.mp4'\nfile 'scene1.mp4'\n");
        await runFile(require('@ffmpeg-installer/ffmpeg').path, [
            '-nostdin', '-loglevel', 'error', '-f', 'concat', '-safe', '1',
            '-i', 'scenes.txt', '-c', 'copy', '-movflags', '+faststart', 'video.mp4'
        ], { cwd: dir, timeout: 60000 });
        const file = path.join(dir, 'video.mp4');
        const { size } = await fs.stat(file);
        if (size > MAX_BYTES) throw new Error('The finished video is too large to save.');
        return fs.readFile(file);
    } finally {
        await fs.rm(dir, { recursive: true, force: true });
    }
}

module.exports = { VIDEO_COSTS, VIDEO_MODEL_COSTS, renderStudioVideo, videoAssemblerAvailable };

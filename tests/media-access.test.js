'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { createPlansStore } = require('../plans');
const { videoPlan, modelPlan, mediaLevel, includes, lockedError } = require('../mediaAccess');
const { VIDEO_MODEL_COSTS } = require('../studioVideo');

const DAY = 86400000;
function storeAt(t, data) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'media-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    if (data) fs.writeFileSync(path.join(dir, 'plans.json'), JSON.stringify(data));
    return createPlansStore(dir, { getPool: () => null });
}
function travel(t, ms) {
    const now = Date.now;
    Date.now = () => now() + ms;
    t.after(() => { Date.now = now; });
    return () => { Date.now = now; };
}

test('each plan unlocks the right clips', () => {
    assert.equal(videoPlan('lite', '480p', 5), 'plus');
    assert.equal(videoPlan('lite', '720p', 15), 'plus');
    assert.equal(videoPlan('lite', '1080p', 5), 'pro');
    assert.equal(videoPlan('lite', '720p', 30), 'pro');
    assert.equal(videoPlan('lite', '480p', 60), 'max');
    assert.equal(videoPlan('heavy', '480p', 5), 'max');
    assert.equal(modelPlan('lite'), 'plus');
    assert.equal(modelPlan('heavy'), 'pro');
});

test('free accounts have no video, and bought credits open the Pro tools without giving Max away', () => {
    assert.equal(includes(mediaLevel('free'), 'plus'), false);
    assert.equal(mediaLevel('free', true), 'pro');
    assert.equal(mediaLevel('plus', true), 'pro');
    assert.equal(mediaLevel('custom'), 'pro');
    assert.equal(mediaLevel('max', true), 'max');
    assert.equal(mediaLevel('unknown'), 'free');
    assert.match(lockedError('pro', '1080p video').error, /Pro and above.*No credits were used/);
    assert.match(lockedError('max', 'The Heavy video model').error, /included with Max\./);
});

test('free Media credits arrive once and never renew, while AI credits renew monthly', t => {
    const store = storeAt(t);
    const owner = 'u_free';
    assert.deepEqual(store.getCredits(owner).available, { studioAi: 10, media: 20 });
    assert.ok(store.consumeCredits(owner, 'mediaUsd', 0.02).ok);
    assert.ok(store.consumeCredits(owner, 'studioUsd', 0.04).ok);
    assert.deepEqual(store.getCredits(owner).available, { studioAi: 6, media: 18 });
    travel(t, 40 * DAY);
    assert.deepEqual(store.getCredits(owner).available, { studioAi: 10, media: 18 });
});

test('a failed generation returns one-time credits even after the month changes', t => {
    const store = storeAt(t);
    const receipt = store.consumeCredits('u_refund', 'mediaUsd', 0.02);
    travel(t, 40 * DAY);
    store.refundCredits('u_refund', 'mediaUsd', 0.02, receipt);
    assert.equal(store.getCredits('u_refund').available.media, 20);
});

test('existing free accounts keep their balance and are not given a second gift', t => {
    const month = new Date().toISOString().slice(0, 7);
    const wallet = { creditScheduleVersion: 2, freeStudioAi: 3, freeMedia: 4, freeCreditWeek: month, studioPeriod: '', studioPlan: 'free' };
    const store = storeAt(t, { credits: { u_old: wallet } });
    assert.equal(store.getCredits('u_old').available.media, 4);
    travel(t, 40 * DAY);
    assert.deepEqual(store.getCredits('u_old').available, { studioAi: 10, media: 4 });
});

test('bought credits are recognised until they are spent', t => {
    const store = storeAt(t);
    const userId = '11111111-1111-4111-8111-111111111111';
    assert.equal(store.hasBoughtMediaCredits('u_' + userId), false);
    store.grantAdminCredits({ userId, email: 'a@example.org', aiCredits: 0, mediaCredits: 5, durationDays: 30,
        requestId: '22222222-2222-4222-8222-222222222222', adminEmail: 'b@example.org' });
    assert.equal(store.hasBoughtMediaCredits('u_' + userId), true);
    assert.ok(store.consumeCredits('u_' + userId, 'mediaUsd', 0.05).ok);
    assert.equal(store.hasBoughtMediaCredits('u_' + userId), false);
});

test('no clip costs more than the credits charged for it', () => {
    for (const prices of Object.values(VIDEO_MODEL_COSTS)) for (const usd of Object.values(prices)) {
        assert.ok(Math.ceil(usd * 100 - 0.000001) / 100 >= usd - 1e-9);
    }
    assert.ok(Math.round(VIDEO_MODEL_COSTS.lite['720p:5'] * 100) * 6 <= 100, 'Plus: 6 short videos');
    assert.ok(Math.round(VIDEO_MODEL_COSTS.lite['720p:5'] * 100) * 20 <= 300, 'Pro: 20 short videos');
    assert.ok(Math.round(VIDEO_MODEL_COSTS.lite['720p:5'] * 100) * 33 <= 500, 'Max: 33 short videos');
});

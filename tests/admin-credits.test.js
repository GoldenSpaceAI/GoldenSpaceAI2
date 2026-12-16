'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createPlansStore } = require('../plans');
const { mount } = require('../adminMediaCredits');

test('admin credit grant is durable, expires, and cannot double-credit a retry', t => {
  assert.equal(typeof mount, 'function');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'goldeno-admin-credits-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const userId = '11111111-1111-4111-8111-111111111111';
  const owner = 'u_' + userId;
  const input = {
    userId, email: 'test@example.org', aiCredits: 50, mediaCredits: 25,
    durationDays: 480, requestId: '22222222-2222-4222-8222-222222222222',
    adminEmail: 'admin@example.org'
  };
  const store = createPlansStore(dir, { getPool: () => null });
  const before = store.getCredits(owner).available;
  const first = store.grantAdminCredits(input);
  assert.equal(first.ok, true);
  assert.equal(first.credits.available.studioAi, before.studioAi + 50);
  assert.equal(first.credits.available.media, before.media + 25);
  const retry = store.grantAdminCredits(input);
  assert.equal(retry.already, true);
  assert.deepEqual(retry.credits.available, first.credits.available);
  assert.equal(store.grantAdminCredits({ ...input, aiCredits: 51 }).ok, false);
  const saved = JSON.parse(fs.readFileSync(path.join(dir, 'plans.json'), 'utf8'));
  const grant = saved.creditGrants['admin_credit_' + input.requestId];
  assert.equal(grant.durationDays, 480);
  assert.equal(saved.credits[owner].studioCustomLots.length, 1);
  assert.equal(saved.credits[owner].mediaCustomLots.length, 1);
  assert.equal(saved.credits[owner].studioCustomLots[0].expiresAt, grant.expiresAt);
  assert.equal(saved.credits[owner].mediaCustomLots[0].expiresAt, grant.expiresAt);
  const reloaded = createPlansStore(dir, { getPool: () => null });
  assert.equal(reloaded.grantAdminCredits(input).already, true);
  assert.equal(reloaded.getCredits(owner).available.studioAi, before.studioAi + 50);
});

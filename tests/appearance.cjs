const assert = require('node:assert/strict');
const fs = require('node:fs');
const {announcementEmail} = require('../mail');
const html = announcementEmail('Hi','Sample','Go & see','https://example.org/a?x=1&y=2','https://www.goldenoai.com/api/email/unsubscribe?uid=test');
assert.ok(html.includes('href="https://example.org/a?x=1&amp;y=2"'));
assert.ok(html.includes('Go &amp; see') && html.includes('unsubscribe?uid=test'));
assert.throws(()=>announcementEmail('Hi','Text','Go','javascript:void(0)','#'));
const plans = require('../plans').createPlansStore(fs.mkdtempSync(require('node:path').join(require('node:os').tmpdir(),'wa-check-')));
for (const [id,period,days,expected] of [['a','monthly',null,30],['b','yearly',null,365],['c','monthly',3,3],['d','monthly',480,480]]) {
 const args = {userId:id,email:id+'@example.org',plan:'plus',billingPeriod:period,customDurationDays:days,requestId:id};
 const r=plans.activateWhatsAppPlan(args);
 assert.ok(r.ok,r.error);
 assert.equal(Date.parse(r.payment.endsAt)-Date.parse(r.payment.startsAt),expected*86400000);
 assert.ok(plans.activateWhatsAppPlan(args).already);
 assert.equal(plans.activateWhatsAppPlan({...args,customDurationDays:0}).ok,false);
 const queued=plans.activateWhatsAppPlan({...args,requestId:id+'2',customDurationDays:7});
 assert.equal(queued.payment.startsAt,r.payment.endsAt);
 assert.equal(Date.parse(queued.payment.endsAt)-Date.parse(queued.payment.startsAt),7*86400000);
}
const now=Date.now;
Date.now=()=>now()+11*86400000;
assert.equal(plans.getEffectivePlan('u_c').plan,'free');
Date.now=now;
console.log('Mail and plan checks passed');

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const read = file => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');

test('guests can reach pricing from the chat header', () => {
    const header = read('public/index.html').match(/id="phone-page-links-0"[\s\S]*?<\/div>/)[0];
    assert.match(header, /href="\/upgrade">Pricing</);
});

test('guests see a settled plan and a log in link instead of loading placeholders', () => {
    assert.match(read('public/upgrade.html'), /if \(ok\) loadStatus\(\);\s*else [^\n]*'Free plan'/);
    assert.match(read('public/theme.js'), /badge\.textContent='Log in';badge\.href='\/login'/);
});

test('advertised image counts match the charged price', () => {
    const cost = Number(read('server.js').match(/STUDIO_IMAGE_COST_USD = ([\d.]+)/)[1]) * 100;
    const upgrade = read('public/upgrade.html');
    const plans = [...upgrade.matchAll(/\+ (\d+) Media credits per month', ok: true \},\s*\{ text: 'Media credits cover up to (\d+) images'/g)];
    assert.equal(plans.length, 3);
    for (const [, credits, images] of plans) assert.equal(Number(credits) / cost, Number(images));
});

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
    const plans = [...upgrade.matchAll(/\+ (\d+) Media credits per month', ok: true \},\s*\{ text: 'Up to (\d+) images or (\d+) short videos'/g)];
    assert.equal(plans.length, 3);
    // A short video is the cheapest HD clip: five seconds at 720p.
    const video = Math.round(require('../studioVideo').VIDEO_MODEL_COSTS.lite['720p:5'] * 100);
    for (const [, credits, images, videos] of plans) {
        assert.equal(Number(credits) / cost, Number(images));
        assert.equal(Math.floor(Number(credits) / video), Number(videos));
    }
});

test('the offline page loads nothing from the network', () => {
    assert.doesNotMatch(read('public/offline.html'), /<link\b|<script[^>]*\bsrc=|<img\b/);
});

test('standalone public pages use the shared GoldenoAI brand shell', () => {
    for (const page of ['features', 'studio-info', 'contact']) {
        const html = read(`public/${page}.html`);
        assert.match(html, /<body class="[^"]*\bgsa-brand\b/, page);
        assert.match(html, /href="\/brand\.css/, page);
        assert.match(html, /<header class="topnav">/, page);
    }
});

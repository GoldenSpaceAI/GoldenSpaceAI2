'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

test('completed chat videos render links and never request an inline video', () => {
    const source = fs.readFileSync(require.resolve('../public/native-work.js'), 'utf8');
    const renderer = source.slice(source.indexOf('function renderGeneratedWorkMedia'), source.indexOf('function renderWorkMedia'));
    const context = vm.createContext({ URL, location: { origin: 'https://goldenoai.example' }, escapeAttr: value => value.replaceAll('"', '&quot;') });
    vm.runInContext(renderer, context);
    const url = '/api/studio/videos/vid_abc';
    const video = context.renderGeneratedWorkMedia({ kind: 'video', duration: 60, quality: '720p' }, url);
    assert.match(video, /href="\/api\/studio\/videos\/vid_abc" target="_blank" rel="noopener noreferrer">Open video/);
    assert.match(video, /href="https:\/\/goldenoai\.example\/api\/studio\/videos\/vid_abc\?download=1" download>Download video/);
    assert.doesNotMatch(video, /<video\b|<source\b|\bsrc=|\bpreload=/);
    const image = context.renderGeneratedWorkMedia({ kind: 'image' }, 'https://example.test/image.png');
    assert.match(image, /<img loading="lazy"/);
    assert.match(image, /Open preview/);
});

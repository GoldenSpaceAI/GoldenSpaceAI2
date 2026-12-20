'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { PDFParse } = require('pdf-parse');
const JSZip = require('jszip');
const { createOfficeDocument } = require('../documentExport');

test('opens the reported exam request and normalizes a structured answer key', () => {
    const html = fs.readFileSync(require.resolve('../public/index.html'), 'utf8');
    const context = vm.createContext({});
    for (const name of ['studyExamRequested','studyArtifactPayload','normalizeStudyExamQuestions','requestedDocumentFormats']) {
        const fn = html.match(new RegExp('^        function ' + name + '\\([\\s\\S]*?^        }', 'm'));
        assert.ok(fn, name);
        vm.runInContext(fn[0], context);
    }
    assert.equal(context.studyExamRequested([{ role:'user', content:'Give me an exam for.3d.prining' }]), true);
    assert.equal(context.studyExamRequested([{ role:'user', content:'Helll' }]), false);
    const response = JSON.stringify({ text:'Ready', exam:{ questions:[null,
        { question:'Which part melts filament?', options:['Nozzle','Bed'], correctIndex:0 },
        { prompt:'The bed supports the print.', type:'true-false', answer:true }
    ] } });
    const parsed = context.studyArtifactPayload(response,'exam');
    assert.equal(parsed.visible,'Ready');
    assert.deepEqual(Array.from(context.normalizeStudyExamQuestions(parsed.data), item => item.answer), ['Nozzle','True']);
    assert.deepEqual(Array.from(context.requestedDocumentFormats('Create a PDF exam on printing')), ['pdf']);
    assert.equal(context.requestedDocumentFormats('Write a summary of this PDF'), null);
});

test('exports readable PDF, Word and PowerPoint files from the same content', async () => {
    const data = { title:'3D Printing', slides:[{ title:'Layer by layer', body:'A nozzle deposits filament. Résumé of FDM.' }] };
    const pdf = await createOfficeDocument(data,'pdf');
    const parser = new PDFParse({ data:new Uint8Array(pdf) });
    try {
        const result = await parser.getText();
        assert.equal(result.total, 1);
        assert.match(result.text, /3D Printing/);
        assert.match(result.text, /Résumé of FDM/);
    } finally { await parser.destroy(); }
    for (const [format, name] of [['docx','word/document.xml'],['pptx','ppt/slides/slide1.xml']]) {
        const zip = await JSZip.loadAsync(await createOfficeDocument(data,format));
        assert.match(await zip.file(name).async('string'), /Layer by layer/);
    }
});

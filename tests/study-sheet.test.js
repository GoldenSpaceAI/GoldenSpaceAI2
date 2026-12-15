const assert = require('node:assert/strict');
const test = require('node:test');
const lessons = require('../public/lesson-tools');
const sheets = require('../public/study-sheet');
const fixture = require('./study-sheet-fixture.cjs');

test('validates a model-authored sheet and keeps the author’s block order', () => {
    const envelope = { type: 'interactive_visualization', visualizations: [fixture] };
    const raw = 'Here is a guide.\n\n```interactive-json\n' + JSON.stringify(envelope) + '\n```';
    const lesson = lessons.parse(lessons.finalize(raw, 'Create a study sheet for linear equations'));
    assert.equal(lesson.visualizations.length, 1);
    assert.deepEqual(lesson.visualizations[0].blocks.map(block => block.kind), ['text', 'example', 'drawing', 'visual']);
    assert.equal(lesson.visualizations[0].checks.length, 2);
});

test('retests only missed skills and restores the graded state', () => {
    const validated = lessons.clean(fixture);
    const result = sheets.evaluate(validated.checks, { answers: [1, 0], submitted: true, retest: [1], graded: true });
    assert.equal(result.missed.length, 1);
    assert.match(result.missed[0].check.reviewByOption[result.missed[0].answer], /swapped/);
    assert.match(result.targeted[0].question, /3x/);
    assert.equal(result.progress.graded, true);
    assert.equal(result.targeted[0].correctIndex, result.progress.retest[0]);
    assert.match(lessons.render({ ...validated, progress: result.progress }), /1\/1 correct on targeted practice/);
});

test('filters invalid marks and prevents recursion and HTML injection', () => {
    const input = structuredClone(fixture);
    input.title = '<img onerror="bad()">';
    input.blocks[2].marks.push({ kind: 'line', points: [[0, 0], [900, 3]] });
    input.blocks.push({ kind: 'visual', visual: { type: 'study_sheet', title: 'Nested' } });
    const validated = lessons.clean(input);
    assert.equal(validated.blocks.length, 4);
    assert.equal(validated.blocks[2].marks.length, 3);
    assert.doesNotMatch(lessons.render(validated), /<img/);
});

test('preserves valid teaching content if the diagnostic questions fail validation', () => {
    const input = structuredClone(fixture);
    input.checks[0].followUp.question = input.checks[0].question;
    input.checks[1].reviewByOption = [];
    const validated = lessons.clean(input);
    assert.equal(validated.checks.length, 0);
    assert.match(lessons.render(validated), /The y-intercept is where x = 0/);
    assert.match(lessons.render(validated), /This sheet has the lesson/);
});

test('normal explanation requests automatically qualify for a study guide', () => {
    assert.ok(sheets.shouldGuide('Can u explain chemical bonding simply'));
    assert.ok(sheets.shouldGuide('How does blood circulation work?'));
    assert.ok(sheets.shouldGuide('What are linear equations?'));
    assert.ok(!sheets.shouldGuide('Explain chemical bonding in plain text'));
    assert.ok(!sheets.shouldGuide('How do I open the chat settings?'));
    assert.ok(!sheets.shouldGuide('Hi'));
});

test('a plain answer to the reported bonding prompt still gets an adaptive guide', () => {
    const prompt = 'Can u explain chemical bonding simply';
    const plain = 'Ionic bonds involve electron transfer.';
    const answer = lessons.parse(lessons.finalize(plain, prompt, () => {}, true));
    assert.equal(answer.text, plain);
    assert.equal(answer.visualizations[0].title, 'Chemical bonding');
    assert.equal(answer.visualizations[0].checks.length, 2);
    assert.equal(answer.visualizations[0].blocks[1].visual.type, 'diagram');
    const ordinaryAnswer = lessons.finalize(plain, prompt, () => {}, false);
    assert.equal(ordinaryAnswer, plain);
});

test('sketch and showcase language selects visual-first teaching without requiring a quiz', () => {
    for (const prompt of ['scketch how an engine works', 'Showcase hwo this works', 'Draw a diagram of a pulley']) {
        assert.ok(sheets.wantsShowcase(prompt), prompt);
        assert.ok(sheets.shouldGuide(prompt), prompt);
    }
    assert.ok(!sheets.wantsShowcase('Explain ionic bonding simply'));
    assert.ok(!sheets.shouldGuide('Sketch how an engine works in plain text'));
    const outcome = lessons.parse(lessons.finalize('A piston turns a crankshaft.', 'Sketch how an engine works', () => {}, true));
    const sheet = outcome.visualizations[0];
    assert.equal(sheet.showcase, true);
    assert.equal(sheet.blocks[0].kind, 'drawing');
    assert.equal(sheet.blocks[2].visual.stages.length, 4);
    assert.equal(sheet.checks.length, 0);
    assert.doesNotMatch(lessons.render(sheet), /Ask for a guided practice sheet/);
    assert.equal(sheets.fallback('Sketch how a jet engine works'), null);
});

test('keeps drawing labels away from the edge of a white-page illustration', () => {
    const input = structuredClone(fixture);
    input.blocks[2].marks.push({ kind: 'text', x: 599, y: 180, label: 'Edge label' });
    const html = lessons.render(input);
    assert.match(html, /<text x="436" y="171"[^>]+>Edge label<\/text>/);
    assert.match(html, /viewBox="-12 -12 624 204"/);
});

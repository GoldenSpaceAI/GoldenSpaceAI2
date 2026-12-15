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

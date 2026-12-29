'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { createStudyStore } = require('../study');

const multipleChoice = (prompt, options, answer) => ({ type: 'multiple_choice', prompt, options, answer });
const store = createStudyStore(os.tmpdir());

test('rejects unrelated and absurd distractors in direct arithmetic', () => {
    const prompt = 'What is 2 plus 2?';
    const checked = options => store.validateQuestions([multipleChoice(prompt, options, '4')]);
    assert.match(checked(['4', 'elephant', '11 million', 'a noise']).error, /numeric choices/);
    assert.match(checked(['4', '5', '3', '11 million']).error, /far outside the scale/);
    assert.match(checked(['4', '4.0', '3', '5']).error, /equivalent choices/);
    assert.equal(checked(['4', '5', '3', '6']).ok, true);
});

test('accepts applied questions, preserves free response and rejects duplicate prompts or wrong keys', () => {
    const question = multipleChoice(
        'A phone plan costs $12 plus $3 per GB, and another costs $6 plus $5 per GB. At what usage do they cost the same?',
        ['2 GB', '3 GB', '6 GB', '9 GB'], '3 GB'
    );
    const written = { type: 'open_answer', prompt: 'Explain which plan will cost less at 8 GB.', answer: 'First: $36 versus $46. Both totals and the conclusion earn credit.' };
    assert.equal(store.validateQuestions([question, written]).ok, true);
    assert.match(store.validateQuestions([question, question]).error, /repeats/);
    assert.match(store.validateQuestions([multipleChoice('What is 2 + 2?', ['3', '4', '5', '6'], '5')]).error, /incorrect calculation/);
});

test('grades exact answer choices for capitalization questions', async t => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'exam-quality-'));
    t.after(() => fs.rm(directory, { recursive: true, force: true }));
    const exams = createStudyStore(directory);
    const result = exams.create({
        ownerKey: 'test-owner', chatId: 'test-chat',
        questions: [multipleChoice('Which capitalization is correct for the city name?', ['paris', 'Paris', 'pAris', 'PARis'], 'Paris')]
    });
    assert.equal(result.ok, true);
    assert.equal(exams.grade(result.exam, [{ id: 'q1', answer: 'paris' }]).score, 0);
    assert.equal(exams.grade(result.exam, [{ id: 'q1', answer: 'Paris' }]).score, 1);
});

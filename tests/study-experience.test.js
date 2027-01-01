'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { createStudyStore } = require('../study');
const { tabulate } = require('../academic');
const lessons = require('../public/lesson-tools');
const sheet = require('../public/study-sheet');
const { streak, suggest } = require('../public/academic-dashboard');
const { direction } = require('../public/text-direction');

const question = { type: 'multiple_choice', prompt: 'Which organelle makes ATP?', options: ['Mitochondrion', 'Ribosome'], answer: 'Mitochondrion' };
function newExam(t, minutes = 20) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'exam-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const store = createStudyStore(dir);
    return { store, exam: store.create({ ownerKey: 'u_1', chatId: 'c', title: 'Cells', durationMinutes: minutes, questions: [question] }).exam };
}

test('the exam clock starts when the student starts, not when the exam is created', t => {
    const { store, exam } = newExam(t);
    assert.equal(exam.expiresAt, null);
    const nextDay = Date.now() + 86400000;
    assert.equal(store.expireIfNeeded(exam, nextDay).status, 'issued');
    store.start(exam, nextDay);
    assert.equal(Date.parse(exam.expiresAt) - nextDay, 20 * 60000);
    const deadline = exam.expiresAt;
    store.start(exam, nextDay + 60000);
    assert.equal(exam.expiresAt, deadline, 'starting again must not add time');
});

test('answers sent as time runs out are accepted, late ones are not', t => {
    const { store, exam } = newExam(t, 5);
    store.start(exam);
    const end = Date.parse(exam.expiresAt);
    assert.equal(store.expireIfNeeded(exam, end + 5000).status, 'in_progress');
    assert.equal(store.expireIfNeeded(exam, end + 60000).status, 'expired');
});

test('exams created before this change keep their original deadline', t => {
    const { store, exam } = newExam(t);
    const expiresAt = new Date(Date.now() + 600000).toISOString();
    Object.assign(exam, { durationMinutes: undefined, expiresAt });
    store.start(exam);
    assert.equal(exam.expiresAt, expiresAt);
});

test('a reply without an envelope type is shown as text, not JSON', () => {
    const raw = '{"text":"391","visualizations":[]}';
    assert.equal(lessons.hasPayload(raw), true);
    assert.equal(lessons.parse(raw).text, '391');
    assert.equal(lessons.finalize(raw, 'What is 17 x 23?', () => {}, true), '391');
    const reversed = '{"visualizations":[],"text":"Hello"}';
    assert.equal(lessons.parse(reversed).text, 'Hello');
    // JSON that a person asked for is left alone.
    assert.equal(lessons.hasPayload('{"text":"hello","size":3}'), false);
});

test('quick questions skip the study guide and real lessons keep it', () => {
    for (const prompt of ['What is 17 x 23? Answer in one line.', 'what is 12 * (4 + 3)?', "What's 5+5", 'What is osmosis? Just the answer.']) {
        assert.equal(sheet.shouldGuide(prompt), false, prompt);
    }
    for (const prompt of ['What is osmosis?', 'Explain photosynthesis step by step with an example.', 'How does a battery work?', 'What is a derivative?']) {
        assert.equal(sheet.shouldGuide(prompt), true, prompt);
    }
});

test('streaks count local days and survive an unfinished today', () => {
    const now = new Date(2027, 0, 10, 9);
    const at = (d, h = 20) => new Date(2027, 0, d, h).toISOString();
    assert.equal(streak([at(7), at(8), at(9)], now).length, 3);
    assert.equal(streak([at(8), at(9), at(10, 8)], now).length, 3);
    assert.equal(streak([at(7), at(8)], now).length, 0);
    assert.deepEqual(streak([at(9)], now).week, [false, false, false, false, false, true, false]);
});

test('the next step resumes an exam, then the weakest topic, then a challenge', () => {
    const topics = [{ topic: 'Slope', accuracy: 40 }, { topic: 'Area', accuracy: 95 }];
    assert.equal(suggest({ topics }, [{ token: 'x' }]).kind, 'resume');
    assert.equal(suggest({ topics }, []).topic.topic, 'Slope');
    assert.equal(suggest({ topics: [topics[1]] }, []).kind, 'stretch');
    assert.equal(suggest({ topics: [] }, []), null);
});

test('activity for the streak ignores the selected period', () => {
    const now = new Date();
    const entry = days => ({ kind: 'quiz', at: new Date(+now - days * 86400000).toISOString(), score: 1, maximum: 2, mistakes: [], classification: { subject: 'Biology', topic: 'Cells' } });
    const view = tabulate([entry(1), entry(20)], {}, 'week', now);
    assert.equal(view.totals.attempts, 1);
    assert.equal(view.activity.length, 2);
});

test('replies follow the direction of their own language', () => {
    assert.equal(direction('القوة تساوي الكتلة × التسارع (F = m × a)'), 'rtl');
    assert.equal(direction('The word كتاب means book.'), 'ltr');
    assert.equal(direction('12 + 5'), '');
});

test('provider account errors never reach a customer', () => {
    const source = fs.readFileSync(path.join(__dirname, '../server.js'), 'utf8');
    const block = source.slice(source.indexOf('// Messages written by this app'), source.indexOf('// ==================== FILE EXTRACT'));
    const logs = [];
    const map = new Function('console', block + ';return mapApiError;')({ error: (...parts) => logs.push(parts.join(' ')) });
    const secret = '403 "Your team 4d936420-9c6f has either used all available credits or reached its monthly spending limit.';
    const shown = map({ status: 403, message: secret }, 'grok');
    assert.doesNotMatch(shown, /team|4d936420|403|Grok/);
    assert.match(shown, /weren’t charged/);
    assert.match(logs[0], /ACTION NEEDED: Grok/);
    assert.doesNotMatch(map({ message: 'internal path /srv/app failed' }, 'deepseek'), /srv/);
    assert.match(map({ message: 'The model stopped before finishing its reply. Tap Retry to try again.' }), /stopped before finishing/);
});

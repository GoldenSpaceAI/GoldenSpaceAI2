'use strict';

const { PGlite } = require('@electric-sql/pglite');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const { createAcademicStore, classify, assessmentRows, tabulate } = require('../academic');

const today = new Date();
const recent = new Date(+today - 86400000).toISOString();
const older = new Date(+today - 15 * 86400000).toISOString();
const quizMessage = {
    role: 'ai', timestamp: recent, practiceUpdatedAt: recent,
    quiz: { title: 'Slope quiz', classification: { subject: 'math', topic: 'Slope' },
        questions: [{ options: ['2', '4'], correctIndex: 0, objective: 'Rise over run' },
            { options: ['3', '5'], correctIndex: 1, objective: 'Rise over run' }], answers: [1, 0] }
};
function exam(status = 'submitted') {
    return {
        token: 'A'.repeat(32), classification: { subject: 'Mathematics', topic: 'Slope' },
        status, title: 'Slope exam', createdAt: older, submittedAt: status === 'submitted' ? older : null,
        questions: [{ id: 'q1', objective: 'Rise over run' }], score: status === 'submitted' ? 8 : null, maxScore: 10,
        perQuestionFeedback: [{ id: 'q1', score: 8, maxScore: 10 }]
    };
}

test('normalizes multilingual subjects and derives practice scores from the answer key', () => {
    assert.equal(classify({ subject: 'الرياضيات' }).subject, 'Mathematics');
    assert.equal(classify({ subject: 'Civics', difficulty: 'challenge' }).difficulty, 'Challenge');
    const [quiz] = assessmentRows([quizMessage]);
    assert.deepEqual([quiz.score, quiz.maximum], [0, 2]);
    assert.deepEqual(quiz.mistakes, ['Rise over run', 'Rise over run']);
    assert.equal(assessmentRows([{ ...quizMessage, role: 'user' }]).length, 0);
});

test('date filters and totals distinguish flashcard mastery from practice scores', () => {
    const [quiz] = assessmentRows([quizMessage]);
    const old = { ...quiz, at: older, score: 2, mistakes: [] };
    const deck = { ...quiz, kind: 'flashcards', score: 1, maximum: 4, mistakes: [] };
    const week = tabulate([old, quiz, deck], { mathematics: 'Math club' }, 'week', today);
    assert.deepEqual([week.totals.accuracy, week.totals.attempts, week.flashcards.accuracy], [0, 1, 25]);
    assert.equal(week.subjects[0].subject, 'Math club');
    assert.equal(week.repeatedMistakes[0].count, 2);
    assert.equal(tabulate([old, quiz, deck], {}, 'month', today).totals.accuracy, 50);
});

test('database keeps practice private, deduplicates chat sync and prevents score replay after deletion', async t => {
    const db = new PGlite();
    t.after(() => db.close());
    const schema = await fs.readFile(require.resolve('../auth'), 'utf8');
    await db.exec(schema.match(/CREATE TABLE IF NOT EXISTS academic_preferences[\s\S]+?ON academic_activity\(owner_key, happened_at DESC\);/)[0]);
    const pool = { query: db.query.bind(db), async connect() { return { query: db.query.bind(db), release() {} }; } };
    const store = createAcademicStore({ ensureSchema: async () => true, getPool: () => pool });
    await store.putExam('u_alice', exam('issued'));
    assert.equal((await store.dashboard('u_alice', 'all')).stats.exams, 0);
    await store.putExam('u_alice', exam());
    await store.collect('u_alice', 'chat', [quizMessage]);
    await store.collect('u_alice', 'chat', [quizMessage]);
    const view = await store.dashboard('u_alice', 'all');
    assert.deepEqual([view.stats.exams, view.stats.totals.attempts, view.stats.totals.accuracy], [1, 2, 67]);
    assert.equal((await store.getExam('u_alice', exam().token)).score, 8);
    assert.equal(await store.getExam('u_bob', exam().token), null);
    assert.equal((await store.dashboard('u_bob', 'all')).stats.totals.attempts, 0);
    assert.ok(await store.learningHint('u_alice', 'Make an exam on Slope'));
    await store.update('u_alice', { personalization: false, rename: { from: 'Maths', to: 'Algebra' } });
    assert.equal((await store.dashboard('u_alice', 'all')).stats.subjects[0].subject, 'Algebra');
    assert.equal(await store.learningHint('u_alice', 'Make an exam on Slope'), null);
    await store.update('u_alice', { clear: true });
    await store.collect('u_alice', 'chat', [quizMessage]);
    assert.equal(await store.putExam('u_alice', exam()), false);
    assert.equal((await store.dashboard('u_alice', 'all', [exam()])).stats.totals.attempts, 0);
});

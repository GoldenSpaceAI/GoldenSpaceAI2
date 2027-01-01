const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const QUESTION_TYPES = new Set(['true_false', 'multiple_choice', 'open_answer', 'paragraph_answer', 'long_answer']);
const MAX_QUESTIONS = 100;
// Answers sent as the clock reaches zero still need time to arrive.
const SUBMIT_GRACE_MS = 30000;
const ASSESSMENT_QUALITY = [
    'Match the requested difficulty, grade and curriculum. Without an explicit level, infer it from the topic or study material and make the assessment moderately challenging.',
    'Keep basic recall to a short warm-up. Most questions should require applying a concept, interpreting evidence, comparing explanations or identifying the mistake in a worked example. Increase the reasoning demand across the assessment, using new examples instead of repeating the same exercise.',
    'For multiple choice, write one unambiguously correct answer and three plausible distractors unless the student requests a different number. Base each distractor on a realistic mistake or misconception.',
    'Keep choices parallel in category, units, format, precision, and approximate detail. For calculations, derive wrong values from plausible steps such as a sign error, inverted ratio, or missing conversion. Never use jokes, unrelated terms, absurd quantities, or filler as distractors.',
    'Do not reveal the answer through wording, length, grammar, or repeated position. Vary the position of correct choices. Check the key, resolve any equivalent choices, and include all facts or data needed to solve each question.'
].join(' ');

const arithmeticExpression = /^(?:(?:what is|calculate|compute|evaluate|find)\s+)?(-?\d+(?:\.\d+)?)\s*(\+|[-−]|[×*]|[÷/]|plus|minus|times|divided by)\s*(-?\d+(?:\.\d+)?)\s*[?=.]?$/i;

function numericChoice(value) {
    const text = value.replace(/−/g, '-').replace(/(?<=\d),(?=\d{3}(?:\D|$))/g, '');
    const match = /^([+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:e[+-]?\d+)?)(?:\s*(thousand|million|billion|%))?$/i.exec(text);
    if (!match) return NaN;
    const units = { thousand: 1000, million: 1000000, billion: 1000000000, '%': 0.01 };
    return Number(match[1]) * (units[match[2]?.toLowerCase()] ?? 1);
}

function checkArithmetic(question) {
    const expression = arithmeticExpression.exec(question.prompt);
    if (!expression) return '';
    const [, first, operator, second] = expression;
    const a = Number(first), b = Number(second);
    const operation = { '+': a + b, plus: a + b, '-': a - b, '−': a - b, minus: a - b, '×': a * b, '*': a * b, times: a * b, '÷': a / b, '/': a / b, 'divided by': a / b };
    const expected = operation[operator.toLowerCase()];
    if (!Number.isFinite(expected)) return '';
    const options = question.options.map(numericChoice);
    if (options.some(value => !Number.isFinite(value))) return 'needs numeric choices that each represent a possible calculation result.';
    if (new Set(options).size !== options.length) return 'has mathematically equivalent choices.';
    const keyed = numericChoice(question.answer);
    if (Math.abs(keyed - expected) > 1e-10 * Math.max(1, Math.abs(expected))) return 'has an incorrect calculation in its answer key.';
    const scale = Math.max(1, Math.abs(a), Math.abs(b), Math.abs(expected));
    if (options.some(value => Math.abs(value) > 1000 * scale)) return 'has a choice far outside the scale of the calculation.';
    return '';
}

function keyedOption(options, answer) {
    if (typeof answer !== 'string' || !answer) return '';
    if (options.includes(answer)) return answer;
    const matches = options.filter(option => option.toLowerCase() === answer.toLowerCase());
    return matches.length === 1 ? matches[0] : '';
}

function createStudyStore(dataDir) {
    const file = path.join(dataDir, 'study-exams.json');
    function read() {
        try { const value = JSON.parse(fs.readFileSync(file, 'utf8')); return value && typeof value === 'object' ? value : {}; }
        catch (_) { return {}; }
    }
    function write(value) {
        fs.mkdirSync(dataDir, { recursive: true });
        const tmp = file + '.tmp';
        fs.writeFileSync(tmp, JSON.stringify(value, null, 2));
        fs.renameSync(tmp, file);
    }
    function cleanQuestion(q, index) {
        if (!q || typeof q !== 'object') return null;
        const type = String(q.type || '').toLowerCase();
        if (!QUESTION_TYPES.has(type)) return null;
        const prompt = String(q.prompt || q.question || '').trim().slice(0, 4000);
        if (!prompt) return null;
        const options = Array.isArray(q.options) ? q.options.map(v => String(v).trim().slice(0, 500)).filter(Boolean).slice(0, 8) : [];
        const answer = q.answer == null ? '' : String(q.answer).trim().slice(0, 1000);
        return { id: String(q.id || `q${index + 1}`).slice(0, 80), type, prompt, options, answer,
            explanation: typeof q.explanation === 'string' ? q.explanation.trim().slice(0, 1200) : '',
            objective: typeof q.objective === 'string' ? q.objective.trim().slice(0, 120) : '',
            points: Math.max(1, Math.min(20, Number(q.points) || 1)) };
    }
    function validateQuestions(input) {
        if (!Array.isArray(input) || input.length < 1 || input.length > MAX_QUESTIONS) return { ok: false, error: 'Provide between 1 and 100 questions.' };
        const questions = input.map(cleanQuestion).filter(Boolean);
        if (questions.length !== input.length) return { ok: false, error: 'Every question needs a supported type and prompt.' };
        const prompts = new Set();
        for (const [index, question] of questions.entries()) {
            const issue = detail => ({ ok: false, error: `Question ${index + 1} ${detail}` });
            const prompt = question.prompt.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ');
            if (prompts.has(prompt)) return issue('repeats an earlier question.');
            prompts.add(prompt);
            if (!question.answer) return issue('needs an answer key or grading rubric.');
            if (question.type !== 'multiple_choice' && question.type !== 'true_false') continue;
            const options = question.options.map(option => option.normalize('NFKC').replace(/\s+/g, ' '));
            if (options.length < 2 || new Set(options).size !== options.length) return issue('needs distinct answer choices.');
            question.answer = keyedOption(question.options, question.answer);
            if (!question.answer) return issue('needs one correct answer that matches a choice.');
            if (question.type === 'true_false' && (options.length !== 2 ||
                !['true', 'false'].every(value => options.some(option => option.toLowerCase() === value)))) {
                return issue('needs both True and False choices.');
            }
            if (question.type === 'multiple_choice') {
                const error = checkArithmetic(question);
                if (error) return issue(error);
            }
        }
        return { ok: true, questions };
    }
    function create({ ownerKey, chatId, questions, title, durationMinutes, classification }) {
        const checked = validateQuestions(questions);
        if (!checked.ok) return checked;
        const token = crypto.randomBytes(24).toString('base64url');
        const minutesByType = {true_false: 0.5, multiple_choice: 1, open_answer: 2, paragraph_answer: 5, long_answer: 12};
        const estimatedMinutes = 3 + checked.questions.reduce((sum, question) => sum + minutesByType[question.type], 0);
        const proposedMinutes = Number(durationMinutes);
        const minutes = Math.max(5, Math.min(180, Math.round(Number.isFinite(proposedMinutes) && proposedMinutes > 0 ? proposedMinutes : estimatedMinutes)));
        const createdAt = new Date();
        const exam = { token, ownerKey, chatId: String(chatId), classification, title: String(title || 'Interactive exam').slice(0, 160), createdAt: createdAt.toISOString(), durationMinutes: minutes, startedAt: null, expiresAt: null, status: 'issued', questions: checked.questions, userAnswers: null, score: null, maxScore: checked.questions.reduce((sum, q) => sum + q.points, 0), perQuestionFeedback: null, submittedAt: null };
        const all = read(); all[token] = exam; write(all); return { ok: true, exam };
    }
    function get(token) { return read()[String(token)] || null; }
    function save(exam) { const all = read(); all[exam.token] = exam; write(all); return exam; }
    // The clock belongs to the student: it starts when they press Start, not when the exam is written.
    function start(exam, now = Date.now()) {
        if (!exam || exam.status !== 'issued') return exam;
        exam.status = 'in_progress';
        exam.startedAt = new Date(now).toISOString();
        // Exams created before durationMinutes existed keep the deadline they were given.
        if (exam.durationMinutes) exam.expiresAt = new Date(now + exam.durationMinutes * 60 * 1000).toISOString();
        return save(exam);
    }
    function expireIfNeeded(exam, now = Date.now()) {
        if (exam && (exam.status === 'issued' || exam.status === 'in_progress') && exam.expiresAt && now >= Date.parse(exam.expiresAt) + SUBMIT_GRACE_MS) { exam.status = 'expired'; save(exam); }
        return exam;
    }
    function grade(exam, answers, rubricGrades) {
        const userAnswers = Array.isArray(answers) ? answers : [];
        const rubric = rubricGrades && typeof rubricGrades === 'object' ? rubricGrades : {};
        const feedback = [];
        let score = 0;
        for (const q of exam.questions) {
            const raw = userAnswers.find(a => a && String(a.id) === q.id)?.answer;
            const answer = raw == null ? '' : String(raw).trim();
            let earned = 0; let note = 'Keep reviewing this question.';
            if (q.type === 'true_false' || q.type === 'multiple_choice') {
                const expected = keyedOption(q.options || [], q.answer);
                const correct = expected
                    ? keyedOption(q.options || [], answer) === expected
                    : q.answer && answer.toLowerCase() === q.answer.toLowerCase();
                earned = correct ? q.points : 0; note = correct ? 'Correct.' : `Expected: ${q.answer || 'the keyed answer'}.`;
                if (q.explanation) note += ' ' + q.explanation;
            } else {
                const ai = rubric[q.id];
                if (ai && Number.isFinite(Number(ai.score))) {
                    earned = Math.max(0, Math.min(q.points, Math.round(Number(ai.score))));
                    note = String(ai.feedback || (earned === q.points ? 'Strong answer.' : 'Add more specific evidence.')).slice(0, 1200);
                } else {
                    const expected = String(q.answer || '').toLowerCase().split(/[^a-z0-9]+/).filter(w => w.length > 3);
                    const actual = answer.toLowerCase();
                    const hits = expected.filter(w => actual.includes(w)).length;
                    const ratio = expected.length ? hits / expected.length : (answer.length >= 40 ? 1 : answer.length ? 0.5 : 0);
                    earned = Math.round(q.points * Math.min(1, ratio));
                    note = earned === q.points ? 'Strong answer.' : (earned ? 'Good start; add more specific evidence.' : 'Add a clearer explanation and supporting details.');
                }
            }
            score += earned; feedback.push({ id: q.id, score: earned, maxScore: q.points, feedback: note });
        }
        exam.userAnswers = userAnswers; exam.score = score; exam.perQuestionFeedback = feedback; exam.status = 'submitted'; exam.submittedAt = new Date().toISOString(); save(exam); return exam;
    }
    function latestResult(ownerKey, chatId) {
        if (!ownerKey || !chatId) return null;
        return Object.values(read())
            .filter(exam => exam && exam.ownerKey === ownerKey && exam.chatId === chatId && exam.status === 'submitted')
            .sort((a, b) => Date.parse(b.submittedAt) - Date.parse(a.submittedAt))[0] || null;
    }
    function completed(ownerKey) {
        return Object.values(read()).filter(exam => exam?.ownerKey === ownerKey && exam.status === 'submitted');
    }
    function clearCompleted(ownerKey) {
        const all = read();
        for (const [id, exam] of Object.entries(all)) {
            if (exam?.ownerKey === ownerKey && exam.status === 'submitted') delete all[id];
        }
        write(all);
    }
    return { create, get, save, start, expireIfNeeded, grade, validateQuestions, latestResult, completed, clearCompleted };
}

module.exports = { createStudyStore, QUESTION_TYPES, ASSESSMENT_QUALITY };

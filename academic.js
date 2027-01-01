'use strict';

const { createHash } = require('node:crypto');

const CLASSIFICATION_JSON = '"classification":{"subject":"subject","topic":"topic","subtopic":"subtopic","level":"academic level","difficulty":"Foundation|Standard|Advanced|Challenge","objectives":["learning objective"]}';
const DIFFICULTIES = ['Foundation', 'Standard', 'Advanced', 'Challenge'];
const ALIASES = new Map([
    ['math', 'Mathematics'], ['maths', 'Mathematics'], ['mathematics', 'Mathematics'], ['رياضيات', 'Mathematics'], ['الرياضيات', 'Mathematics'],
    ['biology', 'Biology'], ['الأحياء', 'Biology'], ['احياء', 'Biology'], ['chemistry', 'Chemistry'], ['الكيمياء', 'Chemistry'],
    ['physics', 'Physics'], ['الفيزياء', 'Physics'], ['history', 'History'], ['التاريخ', 'History'], ['english', 'English'], ['الإنجليزية', 'English']
]);

function label(value, max = 120) {
    return typeof value === 'string' ? value.normalize('NFKC').replace(/[\p{Cc}\p{Cf}<>]/gu, '').trim().replace(/\s+/g, ' ').slice(0, max) : '';
}

function classify(input, fallback) {
    const raw = input && typeof input === 'object' ? input : {};
    const subject = label(raw.subject, 70);
    return {
        subject: ALIASES.get(subject.toLowerCase()) || subject || 'Uncategorized',
        topic: label(raw.topic || fallback) || 'General practice',
        subtopic: label(raw.subtopic),
        level: label(raw.level, 55),
        difficulty: DIFFICULTIES.find(option => option.toLowerCase() === label(raw.difficulty).toLowerCase()) || '',
        objectives: Array.isArray(raw.objectives) ? raw.objectives.map(value => label(value)).filter(Boolean).slice(0, 6) : []
    };
}

function assessmentRows(messages) {
    const entries = [];
    for (const msg of messages || []) {
        if (msg?.role !== 'ai') continue;
        const at = msg.practiceUpdatedAt;
        if (typeof at !== 'string' || !Number.isFinite(Date.parse(at)) || Date.parse(at) > Date.now() + 300000) continue;
        const key = msg.timestamp;
        if (typeof key !== 'string' || key.length > 40 || !Number.isFinite(Date.parse(key))) continue;
        if (msg.quiz?.questions?.length && msg.quiz.questions.length <= 100) {
            const { quiz } = msg;
            const answers = quiz.answers;
            if (!Array.isArray(answers) || !quiz.questions.every((q, idx) =>
                q && Array.isArray(q.options) && Number.isInteger(q.correctIndex) && q.correctIndex >= 0 &&
                q.correctIndex < q.options.length && Number.isInteger(answers[idx]) && answers[idx] >= 0 && answers[idx] < q.options.length)) continue;
            entries.push({ key, kind: 'quiz', at, title: label(quiz.title) || 'Quiz',
                classification: classify(quiz.classification, quiz.title), maximum: quiz.questions.length,
                score: quiz.questions.filter((q, idx) => q.correctIndex === answers[idx]).length,
                mistakes: quiz.questions.flatMap((q, idx) => q.correctIndex === answers[idx] ? [] :
                    [label(q.objective || quiz.classification?.subtopic || quiz.classification?.topic || quiz.title)]).filter(Boolean) });
        } else if (msg.studyArtifact?.type === 'flashcards' && Array.isArray(msg.studyArtifact.cards)) {
            const artifact = msg.studyArtifact;
            entries.push({ key, kind: 'flashcards', at, title: label(artifact.title) || 'Flashcards',
                classification: classify(artifact.classification, artifact.title),
                score: artifact.cards.filter(card => card?.mastered === true).length,
                maximum: artifact.cards.length, mistakes: [] });
        }
    }
    return entries.slice(-100);
}

function examResult(exam) {
    const classification = classify(exam.classification, exam.title);
    const questions = new Map(exam.questions.map(question => [question.id, question]));
    return {
        key: exam.token, kind: 'exam', at: exam.submittedAt || exam.createdAt,
        title: label(exam.title), classification,
        score: exam.score, maximum: exam.maxScore,
        mistakes: (exam.perQuestionFeedback || []).flatMap(item =>
            item.score < item.maxScore ? [label(questions.get(item.id)?.objective || classification.subtopic || classification.topic)] : []
        ).filter(Boolean)
    };
}

const day = 86400000;
function tabulate(rows, aliases, period = 'all', time = new Date()) {
    const cutoff = period === 'week' ? +time - 7 * day : period === 'month' ? +time - 30 * day : -Infinity;
    const entries = rows.filter(row => Date.parse(row.at) >= cutoff).map(row => {
        const subject = row.classification.subject;
        const resolved = Object.hasOwn(aliases, subject.toLowerCase()) ? aliases[subject.toLowerCase()] : subject;
        return { ...row, classification: { ...row.classification, subject: resolved } };
    });
    const practice = entries.filter(row => row.kind !== 'flashcards' && row.maximum > 0);
    const aggregate = (list, key, format) => {
        const groups = new Map();
        for (const record of list) {
            const group = key(record);
            if (!groups.has(group)) groups.set(group, []);
            groups.get(group).push(record);
        }
        return [...groups.entries()].map(([keyName, group]) => format(keyName, group));
    };
    const tally = list => {
        const score = list.reduce((sum, row) => sum + Number(row.score || 0), 0);
        const maximum = list.reduce((sum, row) => sum + Number(row.maximum || 0), 0);
        return { score, maximum, accuracy: maximum ? Math.round(score / maximum * 100) : null, attempts: list.length };
    };
    const subjects = aggregate(practice, row => row.classification.subject, (subject, group) => ({ subject, ...tally(group) }));
    const topics = aggregate(practice, row => JSON.stringify([row.classification.subject, row.classification.topic]), (_key, group) => {
        const { subject, topic, level } = group[0].classification;
        return { subject, topic, level, ...tally(group) };
    }).sort((a, b) => a.accuracy - b.accuracy || b.attempts - a.attempts);
    const mistakes = new Map();
    for (const row of practice) for (const topic of row.mistakes) {
        const key = JSON.stringify([row.classification.subject, topic]);
        mistakes.set(key, (mistakes.get(key) || 0) + 1);
    }
    return {
        // Every day with practice, whatever period is selected, so a streak does not change with the filter.
        activity: [...new Set(rows.map(row => row.at).filter(at => Date.parse(at) >= +time - 400 * day))].sort().slice(-400),
        totals: tally(practice), exams: practice.filter(row => row.kind === 'exam').length,
        flashcards: tally(entries.filter(row => row.kind === 'flashcards')),
        subjects, topics, repeatedMistakes: [...mistakes.entries()].sort((a, b) => b[1] - a[1]).slice(0, 12).map(([key, count]) => {
            const [subject, topic] = JSON.parse(key);
            return { subject, topic, count };
        }),
        timeline: aggregate(practice, row => row.at.slice(0, 10), (date, group) => ({ date, ...tally(group) }))
            .sort((a, b) => a.date.localeCompare(b.date)),
        history: practice.filter(row => row.kind === 'exam').map(({ key, title, classification, at, score, maximum }) =>
            ({ key, title, classification, at, score, maximum })).sort((a, b) => b.at.localeCompare(a.at)).slice(0, 100)
    };
}

function createAcademicStore(auth) {
    async function database() {
        if (!(await auth.ensureSchema()) || !auth.getPool()) throw new Error('Practice storage is unavailable.');
        return auth.getPool();
    }

    async function readPreferences(owner) {
        const { rows } = await (await database()).query('SELECT preferences, cleared_at FROM academic_preferences WHERE owner_key=$1', [owner]);
        return { personalization: true, goals: '', aliases: {}, ...(rows[0]?.preferences || {}), clearedAt: rows[0]?.cleared_at || null };
    }

    async function lockAccount(owner, action) {
        const client = await (await database()).connect();
        try {
            await client.query('BEGIN');
            await client.query('INSERT INTO academic_preferences(owner_key) VALUES($1) ON CONFLICT DO NOTHING', [owner]);
            const { rows } = await client.query('SELECT preferences FROM academic_preferences WHERE owner_key=$1 FOR UPDATE', [owner]);
            const result = await action(client, rows[0]?.preferences || {});
            await client.query('COMMIT');
            return result;
        } catch (error) {
            await client.query('ROLLBACK').catch(() => {});
            throw error;
        } finally { client.release(); }
    }

    async function putExam(owner, exam) {
        const result = await lockAccount(owner, db => db.query([
            'INSERT INTO academic_activity(owner_key, activity_key, kind, happened_at, data, exam)',
            "SELECT $1,$2,'exam',$3,$4,$5 WHERE NOT EXISTS (SELECT 1 FROM academic_preferences WHERE owner_key=$1 AND cleared_at >= $3)",
            'ON CONFLICT(owner_key,activity_key) DO UPDATE SET happened_at=EXCLUDED.happened_at,data=EXCLUDED.data,exam=EXCLUDED.exam',
            "WHERE academic_activity.exam->>'status' NOT IN ('submitted','expired')",
            'RETURNING activity_key'
        ].join(' '), [owner, 'exam:' + exam.token, exam.submittedAt || exam.createdAt, JSON.stringify(examResult(exam)), JSON.stringify(exam)]));
        return result.rows.length > 0;
    }

    async function getExam(owner, token) {
        const { rows } = await (await database()).query('SELECT exam FROM academic_activity WHERE owner_key=$1 AND activity_key=$2',
            [owner, 'exam:' + token]);
        return rows[0]?.exam || null;
    }

    async function collect(owner, chatId, messages) {
        const entries = assessmentRows(messages);
        if (!entries.length) return;
        const batch = entries.map(({ key, ...data }) => ({
            key: createHash('sha256').update(JSON.stringify([chatId, data.kind, key])).digest('hex'),
            at: data.at, kind: data.kind, data
        }));
        await lockAccount(owner, db => db.query([
            'INSERT INTO academic_activity(owner_key, activity_key, kind, happened_at, data)',
            'SELECT $1,item.key,item.kind,item.at,item.data FROM jsonb_to_recordset($2::jsonb) item(key TEXT,kind TEXT,at TIMESTAMPTZ,data JSONB)',
            'WHERE NOT EXISTS (SELECT 1 FROM academic_preferences WHERE owner_key=$1 AND cleared_at >= item.at)',
            'ON CONFLICT(owner_key,activity_key) DO UPDATE SET happened_at=EXCLUDED.happened_at,data=EXCLUDED.data',
            'WHERE academic_activity.happened_at < EXCLUDED.happened_at'
        ].join(' '), [owner, JSON.stringify([...new Map(batch.map(entry => [entry.key, entry])).values()])]));
    }

    async function dashboard(owner, period, previousExams = []) {
        const db = await database();
        const prefs = await readPreferences(owner);
        const { rows } = await db.query([
            'SELECT data FROM academic_activity WHERE owner_key=$1',
            "AND (kind <> 'exam' OR exam->>'status'='submitted')",
            'ORDER BY happened_at DESC'
        ].join(' '), [owner]);
        const current = rows.map(row => row.data);
        const keys = new Set(current.filter(item => item.kind === 'exam').map(item => item.key));
        if (!prefs.clearedAt) current.push(...previousExams.filter(exam => !keys.has(exam.token)).map(examResult));
        return { stats: tabulate(current, prefs.aliases, period), preferences: prefs, openExams: await openExams(owner) };
    }

    async function openExams(owner) {
        const { rows } = await (await database()).query([
            "SELECT exam->>'token' AS token, exam->>'title' AS title, exam->>'status' AS status, exam->>'expiresAt' AS expires_at,",
            "exam->>'durationMinutes' AS minutes, jsonb_array_length(exam->'questions') AS questions",
            "FROM academic_activity WHERE owner_key=$1 AND kind='exam' AND exam->>'status' IN ('issued','in_progress')",
            'ORDER BY happened_at DESC LIMIT 20'
        ].join(' '), [owner]);
        return rows.filter(row => !row.expires_at || Date.parse(row.expires_at) > Date.now()).slice(0, 3).map(row => ({
            token: row.token, title: label(row.title) || 'Practice exam', started: row.status === 'in_progress',
            expiresAt: row.expires_at || null, minutes: Number(row.minutes) || null, questions: Number(row.questions) || 0
        }));
    }

    async function update(owner, input) {
        return lockAccount(owner, async (client, prefs) => {
            if (typeof input.personalization === 'boolean') prefs.personalization = input.personalization;
            if (typeof input.goals === 'string') prefs.goals = label(input.goals, 500);
            if (input.rename) {
                const from = classify({ subject: input.rename.from }).subject;
                const to = classify({ subject: input.rename.to }).subject;
                if (from && to && label(input.rename.from) && label(input.rename.to)) {
                    const aliases = prefs.aliases || {};
                    if (Object.keys(aliases).length < 200 || Object.hasOwn(aliases, from.toLowerCase())) {
                        for (const key of Object.keys(aliases)) if (aliases[key] === from) aliases[key] = to;
                        Object.defineProperty(aliases, from.toLowerCase(), { value: to, enumerable: true, configurable: true, writable: true });
                        prefs.aliases = aliases;
                    }
                }
            }
            if (input.clear === true) {
                await client.query("DELETE FROM academic_activity WHERE owner_key=$1 AND (kind <> 'exam' OR exam->>'status'='submitted')", [owner]);
                await client.query('UPDATE academic_preferences SET cleared_at=NOW() WHERE owner_key=$1', [owner]);
                prefs.goals = '';
                prefs.aliases = {};
            }
            await client.query('UPDATE academic_preferences SET preferences=$2 WHERE owner_key=$1', [owner, JSON.stringify(prefs)]);
        });
    }

    async function learningHint(owner, latestPrompt) {
        const db = await database();
        const { rows } = await db.query([
            'SELECT a.data FROM academic_activity a JOIN academic_preferences p USING(owner_key)',
            'WHERE a.owner_key=$1 AND p.preferences->>\'personalization\' IS DISTINCT FROM \'false\'',
            "AND (a.kind='quiz' OR a.exam->>'status'='submitted')",
            'ORDER BY a.happened_at DESC LIMIT 30'
        ].join(' '), [owner]);
        const topicText = String(latestPrompt || '').toLowerCase();
        const results = tabulate(rows.map(row => row.data), {}, 'month').topics;
        const related = results.find(item => (item.topic.length >= 4 && topicText.includes(item.topic.toLowerCase())) ||
            (item.subject !== 'Uncategorized' && item.subject.length >= 4 && topicText.includes(item.subject.toLowerCase())));
        if (!related) return null;
        return { topic: related.topic, subject: related.subject,
            difficulty: related.accuracy < 60 ? 'Foundation' : related.accuracy >= 85 && related.attempts >= 2 ? 'Advanced' : 'Standard' };
    }
    return { putExam, getExam, collect, dashboard, update, readPreferences, learningHint };
}

module.exports = { createAcademicStore, classify, examResult, assessmentRows, tabulate, CLASSIFICATION_JSON };

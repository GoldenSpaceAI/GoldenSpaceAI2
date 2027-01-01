'use strict';

(() => {
    const day = 86400000;

    function localDay(value) {
        const date = new Date(value);
        return [date.getFullYear(), date.getMonth() + 1, date.getDate()].map(part => String(part).padStart(2, '0')).join('-');
    }

    /** Consecutive days of practice in the student's own time zone. Today still counts while it is unfinished. */
    function streak(activity, now = new Date()) {
        const days = new Set(activity.map(localDay));
        const cursor = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 12);
        const week = Array.from({ length: 7 }, (_, index) => days.has(localDay(new Date(+cursor - (6 - index) * day))));
        if (!days.has(localDay(cursor))) cursor.setDate(cursor.getDate() - 1);
        let length = 0;
        while (days.has(localDay(cursor))) { length++; cursor.setDate(cursor.getDate() - 1); }
        return { length, week };
    }

    /** One suggestion, chosen from the student's own results. */
    function suggest(stats, openExams) {
        if (openExams?.length) return { kind: 'resume', exam: openExams[0] };
        const weakest = stats.topics.find(row => row.accuracy < 80);
        if (weakest) return { kind: 'practise', topic: weakest };
        const strongest = stats.topics.at(-1);
        return strongest ? { kind: 'stretch', topic: strongest } : null;
    }

    if (typeof module === 'object' && module.exports) { module.exports = { streak, suggest }; return; }

    const $ = id => document.getElementById(id);
    const status = $('dashboardStatus');
    const fields = $('examForm').elements;
    let revision = 0;
    let preferences;
    let arrived = false;
    let allExams = false;
    let latest;

    async function request(patch) {
        const response = await fetch('/api/academic/dashboard?period=' + encodeURIComponent($('period').value), {
            cache: 'no-store', credentials: 'same-origin',
            ...(patch ? { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(patch) } : {})
        });
        if (response.status === 401) {
            location.assign('/login?next=%2Fdashboard');
            throw new Error('Sign in to see practice results.');
        }
        const data = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(data.error || 'Practice results are unavailable.');
        return data;
    }

    function make(tag, className, ...content) {
        const element = document.createElement(tag);
        if (className) element.className = className;
        element.append(...content.filter(part => part !== undefined && part !== null && part !== ''));
        return element;
    }
    function own(tag, className, text) {
        const element = make(tag, className, text);
        element.dataset.userContent = '';
        return element;
    }
    // Numbers and words sit in separate nodes so the interface language can change around them.
    const count = (value, one, many) => make('span', '', String(value), ' ', make('span', '', value === 1 ? one : many));
    const percent = value => value == null ? '—' : value + '%';
    const shortDate = value => new Date(value).toLocaleDateString(document.documentElement.lang || undefined, { month: 'short', day: 'numeric' });

    function row({ name, meta, side, bar }) {
        const item = make('li', '', own('span', 'name', name));
        if (meta) item.append(make('span', 'meta', ...[].concat(meta)));
        if (side) item.append(make('span', 'side', ...[].concat(side)));
        if (bar != null) {
            const fill = document.createElement('i');
            fill.style.width = bar + '%';
            const track = make('span', 'bar', fill);
            track.setAttribute('aria-hidden', 'true');
            item.append(track);
        }
        return item;
    }
    function list(id, rows, empty) {
        $(id).replaceChildren(...(rows.length ? rows : [make('li', 'empty', empty)]));
    }

    function chart(rows) {
        // One result is a number, not a trend.
        $('trendCard').hidden = rows.length < 2;
        $('trend').replaceChildren();
        $('chartDetail').textContent = '';
        if (rows.length < 2) return;
        const shown = rows.slice(-60);
        const scale = make('div', 'scale', ...[100, 50, 0].map(value => {
            const mark = make('span', '', value + '%');
            mark.style.top = 100 - value + '%';
            return mark;
        }));
        const plot = make('div', 'plot', ...shown.map(entry => {
            const bar = document.createElement('i');
            bar.style.height = entry.accuracy + '%';
            const button = make('button', '', bar);
            const text = shortDate(entry.date + 'T12:00:00') + ' · ' + entry.accuracy + '% · ' + entry.score + '/' + entry.maximum;
            button.type = 'button';
            button.title = text;
            button.setAttribute('aria-label', text);
            button.setAttribute('aria-pressed', 'false');
            const select = () => {
                plot.querySelectorAll('button').forEach(other => other.setAttribute('aria-pressed', String(other === button)));
                $('chartDetail').textContent = text;
            };
            button.addEventListener('click', select);
            button.addEventListener('pointerenter', select);
            button.addEventListener('focus', select);
            return button;
        }));
        const ends = make('div', 'days', make('span', '', shortDate(shown[0].date + 'T12:00:00')), make('span', '', shortDate(shown.at(-1).date + 'T12:00:00')));
        // Keep the axis as wide as its bars, so each date sits under its own bar.
        const canvas = make('div', '', plot, ends);
        canvas.style.maxWidth = shown.length * 66 + 'px';
        const scroll = make('div', 'scroll', canvas);
        $('trend').append(scale, scroll);
        scroll.scrollLeft = scroll.scrollWidth;
    }

    function openBuilder() {
        $('examSetup').scrollIntoView({ block: 'start', behavior: matchMedia('(prefers-reduced-motion:reduce)').matches ? 'auto' : 'smooth' });
        fields.topic.focus({ preventScroll: true });
    }
    function practise(topic, difficulty) {
        fields.topic.value = topic.topic;
        fields.subject.value = topic.subject === 'Uncategorized' ? '' : topic.subject;
        fields.level.value = topic.level || '';
        fields.difficulty.value = difficulty || (topic.accuracy < 60 ? 'Foundation' : 'Standard');
        openBuilder();
    }
    function practiseButton(topic, label, className, difficulty) {
        const button = make('button', className, label);
        button.type = 'button';
        button.addEventListener('click', () => practise(topic, difficulty));
        return button;
    }
    function link(href, label, className) {
        const anchor = make('a', className, label);
        anchor.href = href;
        return anchor;
    }

    function renderNext(next) {
        $('nextStep').hidden = !next;
        if (!next) return;
        const copy = {
            resume: () => ['Pick up where you left off', next.exam.title,
                [count(next.exam.questions, 'question', 'questions'), ' · ', make('span', '', next.exam.started ? 'The timer is running' : 'Not started yet')],
                link('/exam/' + encodeURIComponent(next.exam.token), next.exam.started ? 'Continue exam' : 'Open exam', 'button primary')],
            practise: () => ['Work on this next', next.topic.topic, [make('span', '', 'Your score so far:'), ' ', percent(next.topic.accuracy)],
                practiseButton(next.topic, 'Practise this topic', 'primary')],
            stretch: () => ['Ready for something harder?', next.topic.topic, [make('span', '', 'Your score so far:'), ' ', percent(next.topic.accuracy)],
                practiseButton(next.topic, 'Try a challenge', 'primary', 'Challenge')]
        }[next.kind]();
        $('nextLabel').textContent = copy[0];
        $('nextTitle').textContent = copy[1];
        $('nextDetail').replaceChildren(...copy[2]);
        $('nextAction').replaceChildren(copy[3]);
    }

    function render(data) {
        latest = data;
        const s = data.stats;
        preferences = data.preferences;
        const started = s.activity.length > 0;
        $('results').hidden = !started;
        $('howItWorks').hidden = started || data.openExams?.length > 0;
        renderNext(suggest(s, data.openExams));

        $('practiceScore').textContent = percent(s.totals.accuracy);
        $('practiceNotes').textContent = s.totals.attempts ? s.totals.score + '/' + s.totals.maximum : '';
        $('examsCount').textContent = s.exams;
        $('mastery').textContent = s.flashcards.attempts ? s.flashcards.score : '—';
        $('flashcardNotes').textContent = s.flashcards.attempts ? s.flashcards.score + '/' + s.flashcards.maximum : '';
        const run = streak(s.activity);
        $('streak').textContent = run.length;
        $('week').replaceChildren(...run.week.map(active => make('i', active ? 'on' : '')));

        chart(s.timeline);
        list('subjects', s.subjects.map(item => row({ name: item.subject, meta: count(item.attempts, 'session', 'sessions'), side: percent(item.accuracy), bar: item.accuracy })),
            'Complete an exam or quiz to see your subjects.');
        list('weakTopics', s.topics.filter(item => item.accuracy < 80).slice(0, 5).map(item =>
            row({ name: item.topic, meta: own('span', '', item.subject), side: [percent(item.accuracy), practiseButton(item, 'Practise', 'small')] })),
            'Nothing below 80% in this period. Well done.');
        list('strongTopics', s.topics.filter(item => item.accuracy >= 80).slice(-5).reverse().map(item =>
            row({ name: item.topic, meta: own('span', '', item.subject), side: percent(item.accuracy) })), 'Score 80% or more on a topic to see it here.');
        list('mistakes', s.repeatedMistakes.filter(item => item.count > 1).slice(0, 5).map(item =>
            row({ name: item.topic, meta: own('span', '', item.subject), side: count(item.count, 'miss', 'misses') })), 'No repeated mistakes in this period.');
        list('examHistory', s.history.slice(0, allExams ? undefined : 5).map(item => row({ name: item.title, meta: [own('span', '', item.classification.subject), ' · ', shortDate(item.at)],
            side: [item.score + '/' + item.maximum, link('/exam/' + encodeURIComponent(item.key), 'Review', 'button small')] })), 'No completed exams in this period.');

        $('moreExams').hidden = allExams || s.history.length <= 5;

        $('goals').value = preferences.goals;
        $('personalization').checked = preferences.personalization;
        $('renameSubject').hidden = !s.subjects.length;
        $('renameFrom').replaceChildren(...s.subjects.map(item => new Option(item.subject, item.subject)));
        $('clearPractice').hidden = !started;

        if (!arrived) {
            arrived = true;
            if (location.hash === '#examSetup') openBuilder();
        }
    }

    async function refresh(patch, confirmation) {
        const ticket = ++revision;
        try {
            const data = await request(patch);
            if (ticket !== revision) return;
            render(data);
            status.textContent = confirmation || '';
            if (confirmation) status.scrollIntoView({ block: 'center' });
        } catch (error) {
            if (ticket !== revision) return;
            status.textContent = error.message;
        }
    }

    /** Hand a ready-made request to the chat, which creates it straight away. */
    function sendToChat(text) {
        try {
            sessionStorage.setItem('goldeno_exam_draft', text);
            sessionStorage.setItem('goldeno_exam_send', '1');
            location.assign('/');
        } catch (_) { status.textContent = 'Your browser is blocking site storage. Allow it and try again.'; }
    }

    $('startForm').addEventListener('submit', event => {
        event.preventDefault();
        const topic = $('startTopic').value.trim();
        if (!topic) return;
        const action = event.submitter?.value || 'explain';
        if (action === 'exam') {
            fields.topic.value = topic;
            fields.subject.value = '';
            return openBuilder();
        }
        const language = ' Use the same language as the topic name.';
        sendToChat(action === 'flashcards' ? 'Make 10 flashcards about ' + topic + '.' + language : 'Explain ' + topic + ' step by step with an example.' + language);
    });

    document.querySelectorAll('[name=length]').forEach(input => input.addEventListener('change', () => {
        [fields.count.value, fields.time.value] = input.value.split(',');
    }));
    for (const name of ['count', 'time']) fields[name].addEventListener('input', () => {
        const match = fields.count.value + ',' + fields.time.value;
        document.querySelectorAll('[name=length]').forEach(input => { input.checked = input.value === match; });
    });
    // A hidden field cannot show its own validation message.
    $('examForm').addEventListener('invalid', event => { if (event.target.closest('details')) $('moreOptions').open = true; }, true);
    $('examForm').addEventListener('submit', event => {
        event.preventDefault();
        const values = new FormData(event.currentTarget);
        const types = values.getAll('types');
        const text = name => String(values.get(name) || '').trim();
        $('examError').hidden = types.length > 0;
        if (!types.length) {
            $('moreOptions').open = true;
            $('examError').textContent = 'Select at least one question type.';
            return;
        }
        sendToChat('Create a timed practice exam on ' + text('topic') + '.\n' +
            (text('subject') ? 'Subject: ' + text('subject') + '.\n' : '') +
            (text('level') ? 'Academic level: ' + text('level') + '.\n' : '') +
            'Difficulty: ' + text('difficulty') + '. ' + text('count') + ' questions, ' + text('time') +
            ' minutes. Use these question types: ' + types.join(', ') + '. Write it in the same language as the topic name.');
    });

    $('period').addEventListener('change', () => refresh());
    $('preferences').addEventListener('submit', event => {
        event.preventDefault();
        if (preferences) void refresh({ personalization: $('personalization').checked, goals: $('goals').value }, 'Settings saved.');
    });
    $('renameSubject').addEventListener('submit', event => {
        event.preventDefault();
        if ($('renameFrom').value && $('renameTo').value.trim()) void refresh({
            rename: { from: $('renameFrom').value, to: $('renameTo').value.trim() }
        }, 'Subject name saved.');
    });
    $('clearPractice').addEventListener('click', () => {
        $('clearDialog').returnValue = '';
        $('clearDialog').showModal();
    });
    $('clearDialog').addEventListener('close', () => {
        if ($('clearDialog').returnValue === 'confirm') void refresh({ clear: true }, 'Practice records deleted.');
    });
    $('moreExams').addEventListener('click', () => { allExams = true; render(latest); });
    // Dates are written in the interface language.
    document.addEventListener('change', event => { if (event.target.id === 'siteLanguage' && latest) setTimeout(() => render(latest)); });
    // Coming back from an exam should show the new score.
    window.addEventListener('pageshow', event => { if (event.persisted) void refresh(); });
    void refresh();
})();

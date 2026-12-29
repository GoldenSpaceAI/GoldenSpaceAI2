'use strict';

(() => {
    const $ = id => document.getElementById(id);
    const status = $('dashboardStatus');
    let revision = 0;
    let preferences;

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

    function buildRow(text, detail, action) {
        const item = document.createElement('li');
        const title = document.createElement('span');
        title.textContent = text;
        title.dir = 'auto';
        const meta = document.createElement('small');
        meta.textContent = detail;
        item.append(title, action || meta);
        if (action) item.prepend(meta);
        return item;
    }

    function list(id, rows, empty) {
        $(id).replaceChildren(...(rows.length ? rows : [buildRow(empty, '')]));
    }

    function chart(rows) {
        const wrap = $('trend'), detail = $('chartDetail');
        wrap.replaceChildren();
        detail.textContent = '';
        $('chartStatus').textContent = rows.length ? 'Select a day to see its score.' : 'Complete practice to start your progress chart.';
        for (const row of rows.slice(-60)) {
            const tile = document.createElement('div'), button = document.createElement('button');
            const bar = document.createElement('span'), day = document.createElement('small');
            const date = new Date(row.date + 'T12:00:00').toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
            bar.className = 'bar';
            bar.style.height = row.accuracy + '%';
            day.textContent = date;
            button.type = 'button';
            button.setAttribute('aria-label', date + ', ' + row.accuracy + ' percent');
            button.onclick = () => { detail.textContent = date + ' · ' + row.score + ' of ' + row.maximum + ' points · ' + row.attempts + ' practice sessions'; };
            button.append(bar);
            tile.append(button, day);
            wrap.append(tile);
        }
    }

    function practiceButton(topic) {
        const button = document.createElement('button');
        button.type = 'button';
        button.textContent = 'Practise';
        button.onclick = () => {
            const fields = $('examForm').elements;
            fields.subject.value = topic.subject;
            fields.topic.value = topic.topic;
            fields.level.value = topic.level || '';
            fields.difficulty.value = topic.accuracy < 60 ? 'Foundation' : 'Standard';
            fields.topic.focus();
        };
        return button;
    }

    function render(data) {
        const s = data.stats;
        preferences = data.preferences;
        const percent = value => value == null ? '—' : value + '%';
        $('practiceScore').textContent = percent(s.totals.accuracy);
        $('practiceNotes').textContent = s.totals.attempts ? s.totals.score + ' of ' + s.totals.maximum + ' points' : '';
        $('examsCount').textContent = s.exams;
        $('mastery').textContent = percent(s.flashcards.accuracy);
        $('flashcardNotes').textContent = s.flashcards.attempts ? s.flashcards.score + ' of ' + s.flashcards.maximum + ' cards mastered' : '';
        chart(s.timeline);
        list('subjects', s.subjects.map(row => buildRow(row.subject, percent(row.accuracy) + ' · ' + row.attempts + ' sessions')), 'No subject scores for this period.');
        list('weakTopics', s.topics.filter(row => row.accuracy < 80).slice(0, 5).map(row =>
            buildRow(row.subject + ' · ' + row.topic, percent(row.accuracy), practiceButton(row))), 'No topics below 80% in this period.');
        list('strongTopics', s.topics.filter(row => row.accuracy >= 80).slice(-5).reverse().map(row =>
            buildRow(row.subject + ' · ' + row.topic, percent(row.accuracy))), 'No topics at 80% or higher yet.');
        list('mistakes', s.repeatedMistakes.filter(row => row.count > 1).map(row =>
            buildRow(row.subject + ' · ' + row.topic, row.count + ' missed questions')), 'No repeated mistakes for this period.');
        list('examHistory', s.history.map(row => {
            const link = document.createElement('a');
            link.href = '/exam/' + encodeURIComponent(row.key);
            link.textContent = 'Review exam';
            return buildRow(row.title, row.classification.subject + ' · ' + row.score + '/' + row.maximum, link);
        }), 'No completed exams for this period.');
        $('goals').value = preferences.goals;
        $('personalization').checked = preferences.personalization;
        $('renameFrom').replaceChildren(...s.subjects.map(row => {
            const option = document.createElement('option');
            option.value = row.subject;
            option.textContent = row.subject;
            return option;
        }));
        $('renameTo').disabled = s.subjects.length === 0;
        $('renameFrom').disabled = s.subjects.length === 0;
        $('renameSubject').querySelector('button').disabled = s.subjects.length === 0;
    }

    async function refresh(patch, confirmation) {
        const ticket = ++revision;
        try {
            const data = await request(patch);
            if (ticket !== revision) return;
            render(data);
            status.textContent = confirmation || '';
        } catch (error) { if (ticket === revision) status.textContent = error.message; }
    }

    $('period').onchange = () => refresh();
    $('preferences').onsubmit = event => {
        event.preventDefault();
        if (preferences) void refresh({ personalization: $('personalization').checked, goals: $('goals').value }, 'Preferences saved.');
    };
    $('renameSubject').onsubmit = event => {
        event.preventDefault();
        if ($('renameFrom').value && $('renameTo').value.trim()) void refresh({
            rename: { from: $('renameFrom').value, to: $('renameTo').value.trim() }
        }, 'Subject name saved.');
    };
    $('clearPractice').onclick = () => {
        $('clearDialog').returnValue = '';
        $('clearDialog').showModal();
    };
    $('clearDialog').addEventListener('close', () => {
        if ($('clearDialog').returnValue === 'confirm') void refresh({ clear: true }, 'Practice records deleted.');
    });
    $('examForm').onsubmit = event => {
        event.preventDefault();
        const fields = new FormData(event.currentTarget);
        const types = fields.getAll('types');
        if (!types.length) {
            status.textContent = 'Select at least one question type.';
            status.scrollIntoView({ block: 'center' });
            return;
        }
        const text = 'Create a timed practice exam on ' + fields.get('topic').trim() + '.\n' +
            (fields.get('subject').trim() ? 'Subject: ' + fields.get('subject').trim() + '.\n' : '') +
            (fields.get('level').trim() ? 'Academic level: ' + fields.get('level').trim() + '.\n' : '') +
            'Difficulty: ' + fields.get('difficulty') + '. ' + fields.get('count') + ' questions, ' + fields.get('time') +
            ' minutes. Use these question types: ' + types.join(', ') + '.';
        try { sessionStorage.setItem('goldeno_exam_draft', text); location.assign('/'); }
        catch (_) { status.textContent = 'This browser could not save the exam draft. Allow site storage and try again.'; }
    };
    void refresh();
})();

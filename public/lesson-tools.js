(() => {
    const text = (value, max) => typeof value === 'string' ? value.trim().slice(0, max) : '';
    const list = (value, max) => Array.isArray(value) ? value.slice(0, max) : [];
    const escape = value => String(value ?? '').replace(/[&<>"']/g, c => ({
        '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    })[c]);
    const types = new Set(['flowchart', 'diagram', 'inline_quiz', 'flashcards', 'sticky_notes', 'chart', 'timeline', 'comparison_table', 'simulation']);

    const instruction = [
        'Teach with a short explanation, a concrete example, and a check for understanding when helpful. Place a component next to the idea it illustrates using a marker on its own line such as [[VISUAL 1]] for the first component. Then provide the interactive-json block at the end. Do not put markers inside other code blocks or mention the markers to the user. Use up to four components for distinct purposes.',
        'For sequences or relationships, use flowchart or diagram with rows (2–5 arrays of 1–4 objects {label,detail}) and optional connectors (one short label between each row). Every row is a stage, and its nodes share a connection to the next row. Use diagram when a learner can tap parts to reveal details.',
        'For practice use inline_quiz with questions [{question,options,correctIndex,explanation}], 2–5 choices and exactly one correct answer (zero-based). For memorization use flashcards with cards [{front,back}]. For takeaways use sticky_notes with notes [{title,text}].',
        'For data comparisons use chart with unit and items [{label,value}] (a signed horizontal bar chart) or comparison_table with columns [string] and rows [[string]]. Use actual numerical data if it was supplied or verified; label hypothetical examples explicitly. For chronology use timeline with events [{when,title,detail}] in chronological order.',
        'For an experiment outside the wave tool, use simulation with variable, output, optional unit, and ordered samples [{input,value,detail}] with increasing numeric input. The slider steps through these samples and shows the corresponding result. Keep calculations accurate. Use only the structured types and standard Markdown, never executable instructions.'
    ].join(' ');

    function cleanQuestion(q) {
        const question = text(q?.question, 360);
        const options = list(q?.options, 5).map(value => text(value, 180));
        const correctIndex = q?.correctIndex;
        if (!question || options.length < 2 || options.some(x => !x) || new Set(options).size !== options.length ||
            !Number.isInteger(correctIndex) || correctIndex < 0 || correctIndex >= options.length) return null;
        return { question, options, correctIndex, explanation: text(q.explanation, 400) };
    }

    function clean(tool) {
        if (!tool || !types.has(tool.type)) return null;
        const base = { type: tool.type, title: text(tool.title, 140), description: text(tool.description, 400) };
        switch (tool.type) {
            case 'diagram':
            case 'flowchart': {
                const rows = list(tool.rows, 5).map(row => list(row, 4).map(node => ({
                    label: text(node?.label, 92), detail: text(node?.detail, 350)
                })).filter(node => node.label));
                return rows.length >= 2 && rows.every(row => row.length)
                    ? { ...base, rows, connectors: list(tool.connectors, 4).map(label => text(label, 55)) } : null;
            }
            case 'inline_quiz': {
                const questions = list(tool.questions, 6).map(cleanQuestion).filter(Boolean);
                return questions.length ? { ...base, questions } : null;
            }
            case 'flashcards': {
                const cards = list(tool.cards, 10).map(card => ({
                    front: text(card?.front, 180), back: text(card?.back, 480)
                })).filter(card => card.front && card.back);
                return cards.length ? { ...base, cards } : null;
            }
            case 'sticky_notes': {
                const notes = list(tool.notes, 6).map(note => ({
                    title: text(note?.title, 90), text: text(note?.text, 400)
                })).filter(note => note.text);
                return notes.length ? { ...base, notes } : null;
            }
            case 'chart': {
                const items = list(tool.items, 10).map(item => ({
                    label: text(item?.label, 90), value: item?.value
                })).filter(item => item.label && Number.isFinite(item.value));
                return items.length ? { ...base, items, unit: text(tool.unit, 32) } : null;
            }
            case 'timeline': {
                const events = list(tool.events, 10).map(event => ({
                    when: text(event?.when, 60), title: text(event?.title, 110), detail: text(event?.detail, 500)
                })).filter(event => event.when && event.title);
                return events.length ? { ...base, events } : null;
            }
            case 'comparison_table': {
                const columns = list(tool.columns, 6).map(column => text(column, 65));
                const rows = list(tool.rows, 20).filter(row => Array.isArray(row) && row.length === columns.length)
                    .map(row => row.map(cell => Number.isFinite(cell) ? String(cell) : text(cell, 300)));
                return columns.length >= 2 && columns.every(Boolean) && rows.length ? { ...base, columns, rows } : null;
            }
            case 'simulation': {
                const samples = list(tool.samples, 30).map(sample => ({
                    input: sample?.input, value: sample?.value, detail: text(sample?.detail, 300)
                })).filter(sample => Number.isFinite(sample.input) && Number.isFinite(sample.value))
                    .sort((left, right) => left.input - right.input)
                    .filter((sample, index, all) => index === 0 || all[index - 1].input !== sample.input);
                const variable = text(tool.variable, 70), output = text(tool.output, 70);
                return samples.length >= 2 && variable && output ? { ...base, samples, variable, output, unit: text(tool.unit, 32) } : null;
            }
            default: return null;
        }
    }

    function placement(prose, candidates) {
        const indexes = new Map();
        candidates.forEach((component, index) => {
            if (component) indexes.set(index + 1, indexes.size);
        });
        const layout = [], used = new Set();
        const pieces = prose.split(/^[ \t]*\[\[VISUAL\s+(\d+)\]\][ \t]*\r?$/gmi);
        for (let index = 0; index < pieces.length; index += 2) {
            const paragraph = pieces[index].trim();
            if (paragraph) layout.push({ text: paragraph });
            const card = indexes.get(Number(pieces[index + 1]));
            if (card !== undefined && !used.has(card)) {
                used.add(card);
                layout.push({ card });
            }
        }
        if (!used.size) return null;
        for (const card of indexes.values()) if (!used.has(card)) layout.push({ card });
        return layout;
    }

    const names = {
        flowchart:'Flowchart', diagram:'Diagram', inline_quiz:'Quick practice', flashcards:'Flashcards',
        sticky_notes:'Sticky notes', chart:'Chart', timeline:'Timeline', comparison_table:'Comparison', simulation:'Simulation'
    };

    function diagram(tool) {
        return '<div class="lesson-diagram">' + tool.rows.map((row, index) => {
            const size = row.length;
            const nodes = row.map((node, column) => {
                const pin = (column + .5) * 100 / size;
                const connector = index > 0 ? '<path d="M' + pin + ' 17V8H50V0"/>' : '';
                const label = escape(node.label);
                return { connector, html: node.detail
                    ? '<details class="lesson-node"><summary>' + label + '</summary><p>' + escape(node.detail) + '</p></details>'
                    : '<div class="lesson-node lesson-node-label">' + label + '</div>' };
            });
            const label = index && tool.connectors[index - 1];
            return (index ? '<div class="lesson-join">' +
                (label ? '<span>' + escape(label) + '</span>' : '') +
                '<svg viewBox="0 0 100 17" preserveAspectRatio="none" aria-hidden="true">' +
                nodes.map(node => node.connector).join('') + '</svg></div>' : '') +
                '<div class="lesson-nodes" style="--lesson-columns:' + size + '">' + nodes.map(node => node.html).join('') + '</div>';
        }).join('') + '</div>';
    }

    function quiz(tool) {
        return '<div class="lesson-quiz">' + tool.questions.map(question =>
            '<fieldset data-explanation="' + escape(question.explanation) + '"><legend>' + escape(question.question) + '</legend>' +
            '<div class="lesson-options">' + question.options.map((option, index) =>
                '<button type="button" data-lesson-answer="' + (index === question.correctIndex) + '">' + escape(option) + '</button>'
            ).join('') + '</div><p class="lesson-feedback" role="status"></p></fieldset>'
        ).join('') + '</div>';
    }

    function chart(tool) {
        const max = Math.max(1e-100, ...tool.items.map(item => Math.abs(item.value)));
        const mixed = tool.items.some(item => item.value < 0);
        return '<ul class="lesson-chart' + (mixed ? ' lesson-chart-signed' : '') + '">' + tool.items.map(({label, value}) =>
            '<li><span>' + escape(label) + '</span><strong>' + escape(value.toLocaleString() + (tool.unit ? ' ' + tool.unit : '')) +
            '</strong><div class="lesson-bar" aria-hidden="true"><i style="--lesson-bar:' + Math.abs(value / max) * (mixed ? 50 : 100) +
            '%" class="' + (value < 0 ? 'lesson-bar-negative' : '') + '"></i></div></li>'
        ).join('') + '</ul>';
    }

    function comparison(tool) {
        return '<div class="lesson-table-scroll" tabindex="0" role="region" aria-label="Scrollable comparison table"><table><thead><tr>' +
            tool.columns.map((column, index) => '<th scope="col" aria-sort="none"><button type="button" data-lesson-sort="' + index +
                '">' + escape(column) + '<span aria-hidden="true">↕</span></button></th>').join('') + '</tr></thead><tbody>' +
            tool.rows.map(row => '<tr>' + row.map(cell => '<td>' + escape(cell) + '</td>').join('') + '</tr>').join('') +
            '</tbody></table></div>';
    }

    function simulation(tool) {
        const first = tool.samples[0];
        return '<div class="lesson-simulation" data-samples="' + escape(JSON.stringify(tool.samples)) + '" data-unit="' + escape(tool.unit) + '">' +
            '<label><span>' + escape(tool.variable) + '</span><output data-lesson-input>' + escape(first.input) +
            '</output><input data-lesson-slider type="range" min="0" max="' + (tool.samples.length - 1) + '" value="0" aria-valuetext="' +
            escape(first.input) + '"></label><div class="lesson-sim-readout"><span>' + escape(tool.output) +
            '</span><output data-lesson-output aria-live="polite">' + escape(first.value + (tool.unit ? ' ' + tool.unit : '')) +
            '</output></div><p data-lesson-detail>' + escape(first.detail) + '</p></div>';
    }

    function render(input) {
        const tool = clean(input);
        if (!tool) return '';
        let body = '';
        switch (tool.type) {
            case 'flowchart':
            case 'diagram': body = diagram(tool); break;
            case 'inline_quiz': body = quiz(tool); break;
            case 'flashcards': body = '<div class="lesson-flashcards">' + tool.cards.map(card =>
                '<details><summary>' + escape(card.front) + '</summary><p>' + escape(card.back) + '</p></details>').join('') + '</div>'; break;
            case 'sticky_notes': body = '<ul class="lesson-notes">' + tool.notes.map(note =>
                '<li>' + (note.title ? '<strong>' + escape(note.title) + '</strong>' : '') + '<p>' + escape(note.text) + '</p></li>').join('') + '</ul>'; break;
            case 'chart': body = chart(tool); break;
            case 'timeline': body = '<ol class="lesson-timeline">' + tool.events.map(event =>
                '<li><div class="lesson-date">' + escape(event.when) + '</div>' +
                (event.detail ? '<details><summary>' + escape(event.title) + '</summary><p>' + escape(event.detail) + '</p></details>'
                    : '<strong>' + escape(event.title) + '</strong>') + '</li>').join('') + '</ol>'; break;
            case 'comparison_table': body = comparison(tool); break;
            case 'simulation': body = simulation(tool); break;
        }
        return '<section class="lesson-tool"><h3>' + escape(tool.title || names[tool.type]) + '</h3>' +
            (tool.description ? '<p class="lesson-description">' + escape(tool.description) + '</p>' : '') + body + '</section>';
    }

    function answer(button) {
        const question = button.closest('fieldset');
        const correct = button.dataset.lessonAnswer === 'true';
        for (const option of question.querySelectorAll('button')) {
            if (option !== button) option.removeAttribute('data-result');
        }
        button.dataset.result = correct ? 'correct' : 'incorrect';
        question.querySelector('.lesson-feedback').textContent = correct
            ? 'Correct.' + (question.dataset.explanation ? ' ' + question.dataset.explanation : '') : 'That answer doesn’t fit. Try another.';
    }

    function sortColumn(button) {
        const table = button.closest('table'), index = Number(button.dataset.lessonSort);
        const heading = button.closest('th');
        const ascending = heading.getAttribute('aria-sort') !== 'ascending';
        const data = [...table.tBodies[0].rows];
        data.sort((a, b) => {
            const left = a.cells[index].textContent.trim(), right = b.cells[index].textContent.trim();
            const compared = left && right && Number.isFinite(Number(left)) && Number.isFinite(Number(right))
                ? Number(left) - Number(right) : left.localeCompare(right, undefined, { numeric: true, sensitivity: 'base' });
            return ascending ? compared : -compared;
        });
        for (const th of table.querySelectorAll('th')) {
            th.setAttribute('aria-sort', th === heading ? (ascending ? 'ascending' : 'descending') : 'none');
            th.querySelector('span').textContent = th === heading ? (ascending ? '↑' : '↓') : '↕';
        }
        table.tBodies[0].append(...data);
    }

    document.addEventListener('click', event => {
        const button = event.target.closest('.lesson-tool button');
        if (!button) return;
        if (button.hasAttribute('data-lesson-answer')) answer(button);
        if (button.hasAttribute('data-lesson-sort')) sortColumn(button);
    });

    document.addEventListener('input', event => {
        if (!event.target.matches('.lesson-tool [data-lesson-slider]')) return;
        const slider = event.target;
        const panel = slider.closest('.lesson-simulation');
        const sample = JSON.parse(panel.dataset.samples)[Number(slider.value)];
        if (!sample) return;
        slider.setAttribute('aria-valuetext', String(sample.input));
        panel.querySelector('[data-lesson-input]').textContent = sample.input;
        panel.querySelector('[data-lesson-output]').textContent = sample.value + (panel.dataset.unit ? ' ' + panel.dataset.unit : '');
        panel.querySelector('[data-lesson-detail]').textContent = sample.detail;
    });

    window.LessonTools = { clean, instruction, placement, render, supports: type => types.has(type) };
})();
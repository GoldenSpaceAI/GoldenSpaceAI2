(() => {
    const text = (value, max) => typeof value === 'string' ? value.trim().slice(0, max) : '';
    const list = (value, max) => Array.isArray(value) ? value.slice(0, max) : [];
    const escape = value => String(value ?? '').replace(/[&<>"']/g, c => ({
        '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    })[c]);
    const inks = { ink: 'var(--product-ink)', gold: 'var(--product-accent)', blue: '#4584e3', red: '#e34f59', green: '#32986c' };
    const templates = new WeakMap();

    const instruction = [
        'Guided Study Sheet: For a substantive study request generate one visualization of type study_sheet using this schema.',
        'Use title and optional description, ordered blocks, and checks. Teach the whole requested concept inside the sheet: explain key ideas, show how they connect, and work through a concrete example before asking questions. Keep a short standalone summary outside the JSON. Use the learner’s language and level.',
        'Choose blocks freely and place them in reading order exactly where they support the explanation. Each block may have width:"half" to sit next to the next half-width block on desktop; default is full width. Use {kind:"text",title,text}, {kind:"example",title,text}, {kind:"note",title,text}, {kind:"visual",visual:{type,...}}, or {kind:"drawing",title,caption,height,marks:[...]}. Use 3–9 blocks. Plain text with line breaks in text fields.',
        'Draw directly on the sheet when a custom visual makes the idea clearer. Drawing coordinates use x=0–600 and y=0–height, with height 140–400. Allowed marks: {kind:"text",x,y,label,ink}, {kind:"circle",x,y,r,ink}, {kind:"rect",x,y,w,h,ink}, or {kind:"line"|"arrow",points:[[x,y],...],ink}. Ink: ink, gold, blue, red, green. Use short labels and a meaningful caption so learners can read the drawing. Use shapes for geometry, sentence mapping, particles, labeled diagrams, or freehand outlines.',
        'For embedded visuals, use existing lesson components such as diagram, flowchart, animated_process, simulation, timeline, chart, or a function graph. Avoid another quiz inside a block; checks power the guided practice.',
        'Add 2–4 checks. Each check is {skill,question,options,correctIndex,explanation,reviewByOption,followUp:{question,options,correctIndex,explanation}}. Each options array has 2–4 distinct choices and correctIndex is zero-based. reviewByOption is an array aligned with every initial choice. For each wrong option explain exactly why that choice is tempting or wrong and give a short worked correction. Use an empty string for the correct option. The follow-up must test the same skill with a different problem or example. The UI grades, teaches missed skills, and retests only those skills. Do not reveal answers before the learner submits.',
        'Make the sheet useful on its own. Preserve dedicated flashcards, timed exams, requested runnable code, and other explicit output formats. For greetings, clarification, or requests for plain text, respond normally.'
    ].join(' ');

    function cleanQuestion(input) {
        const question = text(input?.question, 350);
        const explanation = text(input?.explanation, 640);
        const options = list(input?.options, 4).map(option => text(option, 200));
        const correctIndex = input?.correctIndex;
        if (!question || !explanation || options.length < 2 || options.some(option => !option) ||
            new Set(options).size !== options.length ||
            !Number.isInteger(correctIndex) || correctIndex < 0 || correctIndex >= options.length) return null;
        return { question, options, correctIndex, explanation };
    }

    function cleanCheck(input) {
        const initial = cleanQuestion(input);
        const followUp = cleanQuestion(input?.followUp);
        const skill = text(input?.skill, 90);
        if (!initial || !followUp || !skill || initial.question.toLowerCase() === followUp.question.toLowerCase()) return null;
        const reviewByOption = initial.options.map((_, index) => index === initial.correctIndex
            ? '' : text(input?.reviewByOption?.[index], 800));
        if (reviewByOption.some((review, index) => index !== initial.correctIndex && !review)) return null;
        return { ...initial, skill, reviewByOption, followUp };
    }

    function cleanMark(mark, height) {
        const number = (value, max) => Number.isFinite(value) && value >= 0 && value <= max;
        const kind = mark?.kind;
        const ink = Object.hasOwn(inks, mark?.ink) ? mark.ink : 'ink';
        if (kind === 'line' || kind === 'arrow') {
            const points = list(mark.points, 36);
            return points.length >= 2 && points.every(point => Array.isArray(point) &&
                number(point[0], 600) && number(point[1], height))
                ? { kind, ink, points: points.map(([x, y]) => [x, y]) } : null;
        }
        const { x, y } = mark || {};
        if (!number(x, 600) || !number(y, height)) return null;
        if (kind === 'text') {
            const label = text(mark.label, 80);
            return label ? { kind, ink, x, y, label } : null;
        }
        if (kind === 'circle' && number(mark.r, 200) && mark.r > 0) return { kind, ink, x, y, r: mark.r };
        if (kind === 'rect' && number(mark.w, 600 - x) && number(mark.h, height - y) && mark.w > 0 && mark.h > 0) {
            return { kind, ink, x, y, w: mark.w, h: mark.h };
        }
        return null;
    }

    function cleanBlock(block, validateVisual) {
        const kind = block?.kind;
        const width = block?.width === 'half' ? 'half' : 'full';
        const title = text(block?.title, 120);
        if (['text', 'example', 'note'].includes(kind)) {
            const body = text(block.text, 1800);
            return body ? { kind, width, title, text: body } : null;
        }
        if (kind === 'drawing') {
            const height = Number.isFinite(block.height) ? Math.round(Math.max(140, Math.min(400, block.height))) : 240;
            const caption = text(block.caption, 450);
            const marks = list(block.marks, 44).map(mark => cleanMark(mark, height)).filter(Boolean);
            return marks.length && caption ? { kind, width, title, height, caption, marks } : null;
        }
        if (kind === 'visual' && block.visual?.type && !['study_sheet', 'inline_quiz', 'knowledge_check', 'wave'].includes(block.visual.type)) {
            const visual = validateVisual(block.visual);
            if (!visual || (visual.type === 'graph' && !['function', 'number_line'].includes(visual.graphType))) return null;
            return { kind, width, visual };
        }
        return null;
    }

    function clean(input, validateVisual) {
        const title = text(input?.title, 140);
        const blocks = list(input?.blocks, 10).map(block => {
            try { return cleanBlock(block, validateVisual); }
            catch (_) { return null; }
        }).filter(Boolean);
        const checks = list(input?.checks, 4).map(cleanCheck).filter(Boolean);
        if (!title || !blocks.some(block => ['text', 'example'].includes(block.kind))) return null;
        return { type: 'study_sheet', title, description: text(input.description, 400), blocks, checks };
    }

    function drawMark(mark) {
        const { kind, x, y, points } = mark;
        const ink = inks[mark.ink];
        if (kind === 'text') return '<text x="' + x + '" y="' + y + '" fill="' + ink + '">' + escape(mark.label) + '</text>';
        if (kind === 'circle') return '<circle cx="' + x + '" cy="' + y + '" r="' + mark.r + '" stroke="' + ink + '"/>';
        if (kind === 'rect') return '<rect x="' + x + '" y="' + y + '" width="' + mark.w + '" height="' + mark.h + '" rx="6" stroke="' + ink + '"/>';
        const coords = points.map(point => point.join(',')).join(' ');
        const line = '<polyline points="' + coords + '" stroke="' + ink + '"/>';
        if (kind !== 'arrow') return line;
        const [endX, endY] = points.at(-1);
        const [startX, startY] = points.at(-2);
        if (endX === startX && endY === startY) return line;
        const angle = Math.atan2(endY - startY, endX - startX);
        const wings = [-.52, .52].map(offset =>
            [endX - 12 * Math.cos(angle + offset), endY - 12 * Math.sin(angle + offset)].join(','));
        return line + '<polyline points="' + wings[0] + ' ' + endX + ',' + endY + ' ' + wings[1] + '" stroke="' + ink + '"/>';
    }

    function renderBlock(block, renderVisual) {
        const heading = block.title ? '<h4>' + escape(block.title) + '</h4>' : '';
        let content;
        if (block.kind === 'drawing') {
            content = '<figure>' + heading + '<svg viewBox="0 0 600 ' + block.height + '" role="img" aria-label="' +
                escape(block.caption) + '">' + block.marks.map(drawMark).join('') + '</svg><figcaption>' +
                escape(block.caption) + '</figcaption></figure>';
        } else if (block.kind === 'visual') {
            content = renderVisual(block.visual);
        } else {
            content = heading + '<p>' + escape(block.text) + '</p>';
        }
        return '<div class="sheet-block sheet-' + block.kind + ' sheet-' + block.width + '">' + content + '</div>';
    }

    function choicesFor(questions, input) {
        return questions.map((q, index) => {
            const choice = input?.[index];
            return Number.isInteger(choice) && choice >= 0 && choice < q.options.length ? choice : null;
        });
    }

    function evaluate(checks, saved = {}) {
        const answers = choicesFor(checks, saved?.answers);
        const submitted = saved?.submitted === true && answers.every(answer => answer !== null);
        const missed = submitted ? checks.map((check, index) => ({ check, answer: answers[index] }))
            .filter(({ check, answer }) => answer !== check.correctIndex) : [];
        const targeted = missed.map(({ check }) => check.followUp);
        const retest = choicesFor(targeted, saved?.retest);
        const graded = targeted.length > 0 && saved?.graded === true && retest.every(answer => answer !== null);
        return { missed, targeted, progress: { answers, submitted, retest, graded } };
    }

    function questionsHtml(questions, selected) {
        return questions.map((q, i) => '<fieldset><legend>' + (i + 1) + '. ' + escape(q.question) + '</legend>' +
            '<div class="sheet-options">' + q.options.map((option, j) =>
                '<button type="button" data-sheet-choice="' + j + '" data-sheet-question="' + i + '" aria-pressed="' +
                (selected[i] === j) + '">' + escape(option) + '</button>').join('') + '</div></fieldset>').join('');
    }

    function practiceHtml(checks, state) {
        const { missed, targeted, progress } = state;
        if (!progress.submitted) return '<h4 tabindex="-1">Check your understanding</h4>' +
            questionsHtml(checks, progress.answers) + '<button type="button" class="sheet-primary" data-sheet-action="check">Check answers</button>';
        const correct = checks.length - missed.length;
        const results = '<h4 tabindex="-1">First check · ' + correct + '/' + checks.length + ' correct</h4>';
        if (!missed.length) return results + '<p>You got every question right.</p>' +
            '<button type="button" data-sheet-action="restart">Start over</button>';
        const review = missed.map(({ check, answer }) => '<div class="sheet-correction"><h5>' + escape(check.skill) +
            '</h5><p><strong>You chose</strong> ' + escape(check.options[answer]) + '</p><p>' +
            escape(check.reviewByOption[answer]) + '</p><p><strong>Correct answer</strong> ' +
            escape(check.options[check.correctIndex]) + ' · ' + escape(check.explanation) + '</p></div>').join('');
        const retestHeading = '<h4>Targeted practice</h4>';
        if (!progress.graded) return results + review + retestHeading +
            questionsHtml(targeted, progress.retest) +
            '<button type="button" class="sheet-primary" data-sheet-action="retest">Check targeted answers</button>';
        const count = targeted.filter((q, i) => q.correctIndex === progress.retest[i]).length;
        const feedback = targeted.map((q, i) => {
            const skill = missed[i].check.skill;
            const correctAnswer = q.correctIndex === progress.retest[i];
            return '<div class="sheet-correction"><h5>' + escape(skill) + '</h5><p><strong>' +
                (correctAnswer ? 'Correct' : 'Keep practising') + '</strong> · ' + escape(q.explanation) + '</p></div>';
        }).join('');
        return results + review + retestHeading + '<p>' + count + '/' + targeted.length + ' correct on targeted practice.</p>' + feedback +
            (count === targeted.length ? '' : '<button type="button" class="sheet-primary" data-sheet-action="retry">Retry targeted practice</button>');
    }

    function render(sheet, { progress, messageIndex = -1, visualIndex = -1, renderVisual }) {
        const checks = sheet.checks;
        const practice = checks.length ? '<section class="sheet-practice" data-sheet-practice="' +
            escape(JSON.stringify(checks)) + '" data-sheet-progress="' +
            escape(JSON.stringify(evaluate(checks, progress).progress)) + '">' +
            practiceHtml(checks, evaluate(checks, progress)) + '<p data-sheet-status role="status"></p></section>' : '';
        const issue = checks.length ? '' : '<p class="sheet-incomplete" role="status">This sheet has the lesson. Ask for a guided practice sheet to generate the check and follow-up.</p>';
        return '<section class="lesson-tool study-sheet" data-sheet-message="' + Number(messageIndex) +
            '" data-sheet-index="' + Number(visualIndex) + '"><header><span>Guided study</span><h3>' +
            escape(sheet.title) + '</h3>' + (sheet.description ? '<p>' + escape(sheet.description) + '</p>' : '') +
            '</header><div class="sheet-page">' + sheet.blocks.map(block => renderBlock(block, renderVisual)).join('') +
            '</div>' + practice + issue + '</section>';
    }

    function act(button) {
        const panel = button.closest('[data-sheet-practice]');
        if (!panel) return;
        let checks = templates.get(panel);
        if (!checks) {
            checks = JSON.parse(panel.dataset.sheetPractice);
            templates.set(panel, checks);
        }
        const { progress } = evaluate(checks, JSON.parse(panel.dataset.sheetProgress));
        const choice = button.dataset.sheetChoice;
        const action = button.dataset.sheetAction;
        if (choice !== undefined) {
            const selected = progress.submitted ? progress.retest : progress.answers;
            selected[Number(button.dataset.sheetQuestion)] = Number(choice);
            for (const sibling of button.closest('fieldset').querySelectorAll('button')) {
                sibling.setAttribute('aria-pressed', String(button === sibling));
            }
        } else {
            if (action === 'check' || action === 'retest') {
                const selected = action === 'check' ? progress.answers : progress.retest;
                if (selected.some(answer => answer === null)) {
                    panel.querySelector('[data-sheet-status]').textContent = 'Choose an answer for every question.';
                    panel.querySelectorAll('fieldset')[selected.indexOf(null)]?.querySelector('button')?.focus();
                    return;
                }
            }
            if (action === 'check') progress.submitted = true;
            if (action === 'retest') progress.graded = true;
            if (action === 'retry') { progress.retest = []; progress.graded = false; }
            if (action === 'restart') { progress.answers = []; progress.submitted = false; }
        }
        const next = evaluate(checks, progress);
        panel.dataset.sheetProgress = JSON.stringify(next.progress);
        if (choice === undefined) {
            panel.innerHTML = practiceHtml(checks, next) + '<p data-sheet-status role="status"></p>';
            panel.querySelector('h4')?.focus();
        } else {
            panel.querySelector('[data-sheet-status]').textContent = '';
        }
        panel.dispatchEvent(new CustomEvent('study-sheet-progress', { bubbles: true, detail: next.progress }));
    }

    const api = { clean, evaluate, render, act, instruction };
    if (typeof module === 'object' && module.exports) module.exports = api;
    if (typeof window !== 'undefined') window.StudySheet = api;
})();

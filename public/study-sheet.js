(() => {
    const text = (value, max) => typeof value === 'string' ? value.trim().slice(0, max) : '';
    const list = (value, max) => Array.isArray(value) ? value.slice(0, max) : [];
    const escape = value => String(value ?? '').replace(/[&<>"']/g, c => ({
        '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    })[c]);
    const inks = { ink: '#222936', gold: '#845711', blue: '#215fbc', red: '#b92639', green: '#176a51' };
    const templates = new WeakMap();

    function wantsShowcase(input) {
        const prompt = text(input, 4000);
        if (/\b(?:plain text|text[ -]only|no (?:visuals?|diagrams?|drawings?)|(?:generate|create) (?:an? )?(?:image|photo|picture))\b/i.test(prompt)) return false;
        return /\b(?:sketch|scketch|showcase|illustrate|draw|diagram|visualize|visualise|show me)\b[^.!?]{0,100}\b(?:how|hwo|works?|functions?|process|cycle)\b/i.test(prompt) ||
            /^(?:please\s+)?(?:(?:can|could|would) (?:you|u)\s+)?(?:(?:draw|sketch|scketch|show) (?:me )?)?(?:(?:a|an|the) )?diagram (?:of|for)\b/i.test(prompt) ||
            /\b(?:whiteboard|white page)\b/i.test(prompt);
    }

    // A sum or a one-line question needs an answer, not a lesson.
    function wantsShortAnswer(prompt) {
        return /\b(?:(?:in|with) (?:one|a single|1) (?:line|sentence|word)|one[- ](?:line|sentence|word) answer|(?:just|only) (?:the|give me the) answer|answer (?:briefly|only)|short answer only)\b/i.test(prompt) ||
            /^(?:please\s+)?(?:what(?:['’]s| is)|calculate|compute|solve)?\s*[-+−(]*\d[\d\s.,()+\-−*×x÷/^%]*(?:=\s*)?\??$/i.test(prompt);
    }

    function shouldGuide(input) {
        const prompt = text(input, 4000);
        if (!prompt || /\b(?:text[ -]only|plain text|no (?:visuals?|diagrams?|worksheets?|(?:study )?(?:guides?|sheets?))|without (?:a |an |any )?(?:visuals?|diagrams?|worksheets?|(?:study )?(?:guides?|sheets?)))\b/i.test(prompt)) return false;
        if (wantsShowcase(prompt)) return true;
        if (wantsShortAnswer(prompt)) return false;
        if (/\b(?:explain|teach|walk me through|help me understand|break down)\b/i.test(prompt)) return true;
        return /^(?:please\s+)?(?:how (?:does|do|did)\b|why\b|what (?:is|are)\b|(?:can you )?show me how\b)/i.test(prompt) &&
            !/^(?:please\s+)?(?:how (?:do|can) (?:i|we)\b|what (?:is|are) (?:my|your|the current|the latest|the price|the weather)\b)/i.test(prompt);
    }

    const instruction = [
        'Guided Study Sheet: For a substantive study request generate one visualization of type study_sheet using this schema.',
        'Use title and optional description, ordered blocks, and checks. Teach the whole requested concept inside the sheet: explain key ideas, show how they connect, and work through a concrete example before asking questions. Always give a short, useful text explanation in the top-level text field as well as the interactive guide, even when the learner did not request interactivity. Lead with the answer and write a few sentences or bullets that make sense without the sheet. Use the learner’s language and level.',
        'Choose blocks freely and place them in reading order exactly where they support the explanation. Each block may have width:"half" to sit next to the next half-width block on desktop; default is full width. Use {kind:"text",title,text}, {kind:"example",title,text}, {kind:"note",title,text}, {kind:"visual",visual:{type,...}}, or {kind:"drawing",title,caption,height,marks:[...]}. Aim for 3–6 compact blocks. Prefer one useful drawing or interactive visual over multiple decorative pieces. Plain text with line breaks in text fields.',
        'For a mechanism, layout, spatial relationship, or how-it-works explanation, include a real drawing block when it helps to see the parts. Label key parts and use arrows to show motion, direction, or dependencies. For explicit sketches or showcases, set showcase:true, put a full-width drawing first, use a brief explanation block and optionally an animated process next. Omit checks in a showcase unless practice was requested. For a normal explanation use the standard study guide and place the sketch where it clarifies the concept.',
        'Drawing panels are clean white pages. Keep labels short and leave at least 24 units around the edges; do not put headings at the far right. Use multiple drawing blocks for crowded sketches. Draw directly on the sheet when a custom visual makes the idea clearer. Drawing coordinates use x=0–600 and y=0–height, with height 140–400. Allowed marks: {kind:"text",x,y,label,ink}, {kind:"circle",x,y,r,ink}, {kind:"rect",x,y,w,h,ink}, or {kind:"line"|"arrow",points:[[x,y],...],ink}. Ink: ink, gold, blue, red, green. Use short labels and a meaningful caption so learners can read the drawing. Use shapes for geometry, sentence mapping, particles, labeled diagrams, or freehand outlines.',
        'For embedded visuals, use existing lesson components such as diagram, flowchart, animated_process, simulation, timeline, chart, or a function graph. Avoid another quiz inside a block; checks power the guided practice.',
        'Use two focused checks for a simple explanation and up to four for a broader lesson. Each check is {skill,question,options,correctIndex,explanation,reviewByOption,followUp:{question,options,correctIndex,explanation}}. Each options array has 2–4 distinct choices and correctIndex is zero-based. reviewByOption is an array aligned with every initial choice. For each wrong option explain exactly why that choice is tempting or wrong and give a short worked correction. Use an empty string for the correct option. The follow-up must test the same skill with a different problem or example. The UI grades, teaches missed skills, and retests only those skills. Do not reveal answers before the learner submits.',
        'Make the sheet useful on its own. Preserve dedicated flashcards, timed exams, requested runnable code, and other explicit output formats. For greetings, clarification, or requests for plain text, use the requested text or clarification with an empty visualizations array.'
    ].join(' ');

    function engineSketch(showcase) {
        const stages = [
            { label: 'Intake', detail: 'The intake valve opens. The piston moves down and draws air and fuel into the cylinder.' },
            { label: 'Compression', detail: 'Both valves close. The piston moves up and squeezes the mixture.' },
            { label: 'Power', detail: 'A spark ignites the mixture. Expanding gas pushes the piston down and turns the crankshaft.' },
            { label: 'Exhaust', detail: 'The exhaust valve opens. The piston moves up and pushes the spent gases out.' }
        ];
        return {
            type: 'study_sheet', showcase, title: 'How a four-stroke gasoline engine works',
            blocks: [
                { kind: 'drawing', title: 'Inside one cylinder', caption: 'The piston moves up and down. The connecting rod transfers that motion to the turning crankshaft.', height: 340, marks: [
                    { kind: 'rect', x: 185, y: 60, w: 165, h: 166, ink: 'ink' },
                    { kind: 'rect', x: 185, y: 135, w: 165, h: 26, ink: 'blue' },
                    { kind: 'line', points: [[267, 161], [303, 250]], ink: 'ink' },
                    { kind: 'circle', x: 267, y: 270, r: 42, ink: 'ink' },
                    { kind: 'line', points: [[267, 270], [303, 250]], ink: 'ink' },
                    { kind: 'arrow', points: [[90, 35], [175, 35], [214, 60]], ink: 'blue' },
                    { kind: 'arrow', points: [[320, 60], [365, 35], [452, 35]], ink: 'red' },
                    { kind: 'text', x: 18, y: 26, label: 'Intake', ink: 'blue' },
                    { kind: 'text', x: 465, y: 42, label: 'Exhaust', ink: 'red' },
                    { kind: 'line', points: [[267, 25], [267, 78]], ink: 'gold' },
                    { kind: 'text', x: 281, y: 25, label: 'Spark plug', ink: 'gold' },
                    { kind: 'text', x: 363, y: 157, label: 'Piston', ink: 'blue' },
                    { kind: 'text', x: 323, y: 213, label: 'Connecting rod', ink: 'ink' },
                    { kind: 'text', x: 332, y: 282, label: 'Crankshaft', ink: 'ink' }
                ] },
                { kind: 'text', title: 'From fuel to motion', text: 'Burning fuel creates expanding gas that pushes the piston. The connecting rod and crankshaft turn that up-and-down motion into rotation.' },
                { kind: 'visual', visual: { type: 'animated_process', title: 'Follow the four strokes', loop: true, stages } }
            ],
            checks: showcase ? [] : [
                { skill: 'Identify the strokes', question: 'Which stroke pushes the piston down using expanding combustion gases?', options: ['Intake', 'Power'], correctIndex: 1,
                    explanation: 'During the power stroke, expanding combustion gases push the piston down.',
                    reviewByOption: ['The piston also moves down during intake, but that draws in the mixture. Combustion pushes it down during the power stroke.', ''],
                    followUp: { question: 'Which stroke squeezes the fuel-air mixture with both valves shut?', options: ['Compression', 'Exhaust'], correctIndex: 0,
                        explanation: 'The compression stroke squeezes the trapped mixture before ignition.' } },
                { skill: 'Connect piston motion to rotation', question: 'Which part turns as the piston goes up and down?', options: ['Crankshaft', 'Spark plug'], correctIndex: 0,
                    explanation: 'The connecting rod links the piston to the rotating crankshaft.',
                    reviewByOption: ['', 'The spark plug ignites the mixture. The crankshaft turns because it is linked to the piston by the connecting rod.'],
                    followUp: { question: 'What links the piston to the crankshaft?', options: ['Exhaust valve', 'Connecting rod'], correctIndex: 1,
                        explanation: 'The connecting rod transmits the motion between the piston and crankshaft.' } }
            ]
        };
    }

    function fallback(prompt) {
        if (/\b(?:engine|four[ -]stroke)\b/i.test(prompt) &&
            !/\b(?:diesel|jet|rocket|steam|electric|two[ -]stroke|rotary|search|game|software|rendering|unreal|unity)\b/i.test(prompt)) {
            return engineSketch(wantsShowcase(prompt));
        }
        if (!/\b(?:chemical bonds?|chemical bonding|types of (?:chemical )?bond(?:s|ing))\b/i.test(prompt)) return null;
        const bonds = [
            { label: 'Ionic', detail: 'Electrons transfer. The positive and negative ions attract, as in sodium chloride.' },
            { label: 'Covalent', detail: 'Atoms share a pair of electrons. The pair is attracted to both nuclei, as in hydrogen gas.' },
            { label: 'Metallic', detail: 'Outer electrons move throughout the metal and hold its positive ions together.' }
        ];
        return {
            type: 'study_sheet', title: 'Chemical bonding', description: 'Compare what electrons do in each kind of bond.',
            blocks: [
                { kind: 'text', title: 'Why atoms bond', text: 'A bond holds atoms or ions together. A bond can form when the resulting arrangement has lower energy than the separated particles.' },
                { kind: 'visual', visual: { type: 'diagram', title: 'Explore the three bond types', rows: [[{ label: 'What happens to the outer electrons?' }], bonds] } },
                { kind: 'example', title: 'Table salt', text: 'Sodium transfers an electron to chlorine. The resulting Na⁺ and Cl⁻ ions attract. Many of these ions form a crystal.' }
            ],
            checks: [
                { skill: 'Electron transfer', question: 'What happens to an electron when sodium and chlorine form sodium chloride?', options: ['It is shared equally', 'It moves from sodium to chlorine'], correctIndex: 1,
                    explanation: 'Sodium loses the electron and chlorine gains it, forming oppositely charged ions.',
                    reviewByOption: ['Sharing a pair is covalent bonding. Here, sodium loses an electron and chlorine gains it.', ''],
                    followUp: { question: 'Magnesium loses electrons and oxygen gains them. What kind of attraction bonds the resulting ions?',
                        options: ['Covalent', 'Ionic'], correctIndex: 1, explanation: 'The positive magnesium ion attracts the negative oxide ion.' } },
                { skill: 'Shared and mobile electrons', question: 'Why can electrons carry current through a piece of copper?', options: ['Some electrons can move through the metal', 'All electrons are fixed in pairs between two atoms'], correctIndex: 0,
                    explanation: 'Metals have mobile outer electrons that can carry charge.', reviewByOption: ['', 'A shared pair between two atoms models a covalent bond. In copper, outer electrons can move through the structure.'],
                    followUp: { question: 'Two hydrogen atoms share a pair held near both nuclei. Which kind of bond is this?',
                        options: ['Metallic', 'Covalent'], correctIndex: 1, explanation: 'The shared pair attracted to both nuclei forms a covalent bond.' } }
            ]
        };
    }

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
        const showcase = input.showcase === true && blocks.some(block => ['drawing', 'visual'].includes(block.kind));
        if (!title || (!showcase && !blocks.some(block => ['text', 'example'].includes(block.kind)))) return null;
        return { type: 'study_sheet', title, description: text(input.description, 400), blocks, checks, ...(showcase ? { showcase } : {}) };
    }

    function drawMark(mark, height) {
        const { kind, x, y, points } = mark;
        const ink = inks[mark.ink];
        if (kind === 'text') {
            // Allow room for labels even when the model places their starting point against the edge.
            const width = Math.min(572, Array.from(mark.label).length * 15);
            const left = Math.max(14, Math.min(x, 586 - width));
            const baseline = Math.max(25, Math.min(y, height - 9));
            const fit = width === 572 ? ' textLength="572" lengthAdjust="spacingAndGlyphs"' : '';
            return '<text x="' + left + '" y="' + baseline + '" fill="' + ink + '"' + fit + '>' + escape(mark.label) + '</text>';
        }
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
            content = '<figure>' + heading + '<svg viewBox="-12 -12 624 ' + (block.height + 24) + '" role="img" aria-label="' +
                escape(block.caption) + '">' + block.marks.map(mark => drawMark(mark, block.height)).join('') + '</svg><figcaption>' +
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
        return questions.map((q, i) => '<fieldset><legend><span class="sheet-question-number">' + (i + 1) + '</span> ' + escape(q.question) + '</legend>' +
            '<div class="sheet-options">' + q.options.map((option, j) =>
                '<button type="button" data-sheet-choice="' + j + '" data-sheet-question="' + i + '" aria-pressed="' +
                (selected[i] === j) + '"><span class="sheet-choice-letter" aria-hidden="true">' + String.fromCharCode(65 + j) + '</span><span>' + escape(option) + '</span></button>').join('') + '</div></fieldset>').join('');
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
        const issue = checks.length || sheet.showcase ? '' : '<p class="sheet-incomplete" role="status">This sheet has the lesson. Ask for a guided practice sheet to generate the check and follow-up.</p>';
        return '<section class="lesson-tool study-sheet' + (sheet.showcase ? ' sheet-showcase' : '') + '" data-sheet-message="' + Number(messageIndex) +
            '" data-sheet-index="' + Number(visualIndex) + '"><header><span>' + (sheet.showcase ? 'Visual explainer' : 'Guided study') + '</span><h3>' +
            escape(sheet.title) + '</h3>' + (sheet.description ? '<p>' + escape(sheet.description) + '</p>' : '') +
            (checks.length ? '<div class="sheet-jump"><button type="button" data-sheet-jump>Go to practice <span aria-hidden="true">↓</span></button></div>' : '') +
            '</header><div class="sheet-page">' + sheet.blocks.map(block => renderBlock(block, renderVisual)).join('') +
            '</div>' + practice + issue + '</section>';
    }

    function act(button) {
        if (button.hasAttribute('data-sheet-jump')) {
            const heading = button.closest('.study-sheet')?.querySelector('.sheet-practice h4');
            heading?.focus();
            heading?.scrollIntoView({ block: 'start' });
            return;
        }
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

    const api = { clean, evaluate, render, act, instruction, shouldGuide, wantsShowcase, fallback };
    if (typeof module === 'object' && module.exports) module.exports = api;
    if (typeof window !== 'undefined') window.StudySheet = api;
})();

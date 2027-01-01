'use strict';

(() => {
    const token = location.pathname.split('/').pop();
    const api = '/api/study/exams/' + encodeURIComponent(token);
    const saved = 'goldeno_exam_answers_' + token;
    const root = document.getElementById('exam');
    const kinds = { true_false: 'True or false', multiple_choice: 'Multiple choice', open_answer: 'Short answer', paragraph_answer: 'Paragraph', long_answer: 'Long answer' };
    let exam, ticker, offset = 0, sending = false;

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
    function button(label, className, action) {
        const element = make('button', className, label);
        element.type = 'button';
        element.addEventListener('click', action);
        return element;
    }
    function link(href, label, className) {
        const element = make('a', className, label);
        element.href = href;
        return element;
    }

    async function call(path = '', body) {
        const response = await fetch(api + path, { cache: 'no-store', credentials: 'same-origin',
            ...(body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}) });
        const data = await response.json().catch(() => ({}));
        if (response.status === 401) {
            location.assign('/login?next=' + encodeURIComponent(location.pathname));
            throw new Error('Sign in to open this exam.');
        }
        if (!response.ok && !data.exam) throw new Error(data.error || 'Something went wrong. Try again.');
        // Trust the server's clock, because a phone set a few minutes wrong would end the exam early.
        if (data.exam.serverTime) offset = Date.parse(data.exam.serverTime) - Date.now();
        return data.exam;
    }

    const draft = {
        read() { try { return JSON.parse(localStorage.getItem(saved)) || {}; } catch (_) { return {}; } },
        write(value) { try { localStorage.setItem(saved, JSON.stringify(value)); return true; } catch (_) { return false; } },
        clear() { try { localStorage.removeItem(saved); } catch (_) {} }
    };

    function show(...content) {
        clearInterval(ticker);
        root.replaceChildren(...content);
        scrollTo(0, 0);
    }

    function intro() {
        const error = make('p', 'form-error');
        error.setAttribute('role', 'alert');
        const begin = button('Start exam', 'primary', async () => {
            begin.disabled = true;
            error.textContent = '';
            try { exam = await call('/start', {}); render(); }
            catch (problem) { error.textContent = problem.message; begin.disabled = false; }
        });
        show(make('section', 'card', own('h1', '', exam.title),
            make('ul', 'facts',
                make('li', '', make('strong', '', String(exam.questionCount)), make('small', '', 'questions')),
                make('li', '', make('strong', '', String(exam.durationMinutes || '—')), make('small', '', 'minutes')),
                make('li', '', make('strong', '', String(exam.maxScore)), make('small', '', 'points'))),
            make('p', '', 'The timer starts when you press Start. Your answers are saved on this device as you go, and sent automatically when time runs out.'),
            error, make('div', 'form-end', begin)));
        root.querySelector('.form-end').style.marginTop = '20px';
    }

    function collect() {
        const values = {};
        for (const question of exam.questions) {
            const field = root.querySelector('[name="q' + CSS.escape(question.id) + '"]:checked, textarea[name="q' + CSS.escape(question.id) + '"]');
            if (field?.value.trim()) values[question.id] = field.value;
        }
        return values;
    }

    function questions() {
        const answers = draft.read();
        const clock = make('span', 'clock');
        clock.setAttribute('role', 'timer');
        const progress = document.createElement('progress');
        progress.max = exam.questions.length;
        progress.setAttribute('aria-label', 'Questions answered');
        const answered = make('strong', '');
        const message = make('p', 'notice');
        message.setAttribute('role', 'status');
        const finish = make('button', 'primary', 'Submit exam');
        const form = make('form', '', ...exam.questions.map((question, index) => {
            const name = 'q' + question.id, heading = own('h2', '', index + 1 + '. ' + question.prompt);
            heading.id = 'prompt-' + index;
            let input;
            if (question.type === 'multiple_choice' || question.type === 'true_false') {
                const options = question.type === 'true_false' && !question.options?.length ? ['True', 'False'] : question.options;
                input = make('div', 'choices', ...options.map(option => {
                    const radio = document.createElement('input');
                    Object.assign(radio, { type: 'radio', name, value: option, checked: answers[question.id] === option });
                    return make('label', 'choice', radio, own('span', '', option));
                }));
                input.setAttribute('role', 'radiogroup');
            } else {
                input = document.createElement('textarea');
                Object.assign(input, { name, rows: { open_answer: 2, paragraph_answer: 5, long_answer: 9 }[question.type] || 4, maxLength: 8000, placeholder: 'Type your answer', dir: 'auto', value: answers[question.id] || '' });
            }
            input.setAttribute('aria-labelledby', heading.id);
            return make('section', 'card question',
                make('div', 'kind', make('span', '', kinds[question.type] || 'Written answer'), make('span', '', String(question.points), ' ', make('span', '', question.points === 1 ? 'point' : 'points'))),
                heading, input);
        }), message, make('div', 'form-end', finish));

        function update() {
            const values = collect(), done = Object.keys(values).length;
            progress.value = done;
            answered.replaceChildren(make('span', '', 'Answered'), ' ' + done + '/' + exam.questions.length);
            return values;
        }
        form.addEventListener('input', () => {
            message.textContent = draft.write(update()) ? '' : 'This browser can’t save your answers. Keep this page open until you submit.';
        });

        async function send(timeUp) {
            if (sending) return;
            sending = true;
            finish.disabled = true;
            message.textContent = 'Grading your answers…';
            const values = collect();
            try {
                exam = await call('/submit', { answers: exam.questions.map(question => ({ id: question.id, answer: values[question.id] || '' })) });
                draft.clear();
                if (exam.status === 'submitted' && typeof BroadcastChannel === 'function') {
                    const channel = new BroadcastChannel('goldeno-study-exams');
                    channel.postMessage('graded');
                    channel.close();
                }
                render();
            } catch (error) {
                message.textContent = error.message;
                finish.disabled = false;
                if (timeUp) finish.textContent = 'Try again';
            } finally { sending = false; }
        }

        let warned = false;
        finish.type = 'submit';
        form.addEventListener('submit', event => {
            event.preventDefault();
            const missing = exam.questions.length - Object.keys(collect()).length;
            // Ask once. A student may leave a question blank on purpose.
            if (missing && !warned) {
                warned = true;
                finish.textContent = 'Submit anyway';
                message.replaceChildren(make('span', '', 'Unanswered questions:'), ' ' + missing);
                return;
            }
            void send(false);
        });

        function tick() {
            const left = Math.max(0, Date.parse(exam.expiresAt) - Date.now() - offset);
            const total = Math.ceil(left / 1000), hours = Math.floor(total / 3600), pad = value => String(value).padStart(2, '0');
            clock.textContent = (hours ? hours + ':' + pad(Math.floor(total / 60) % 60) : Math.floor(total / 60)) + ':' + pad(total % 60);
            clock.classList.toggle('low', left < 60000);
            if (!left) { clearInterval(ticker); void send(true); }
        }
        show(make('div', 'exam-bar', answered, clock, progress), own('h1', '', exam.title), form);
        update();
        ticker = setInterval(tick, 500);
        tick();
    }

    function results() {
        const byId = new Map(exam.questions.map(question => [question.id, question]));
        const answers = new Map((exam.userAnswers || []).map(item => [String(item.id), item.answer]));
        const feedback = exam.perQuestionFeedback || [];
        const cards = feedback.map((item, index) => {
            const question = byId.get(item.id) || { prompt: '', options: [] };
            const grade = item.score >= item.maxScore ? 'right' : item.score > 0 ? 'partly' : 'wrong';
            const answer = own('div', 'answer ' + (grade === 'partly' ? '' : grade), answers.get(item.id) || '—');
            const key = own('div', 'answer', question.answer || '');
            answer.prepend(make('b', '', 'Your answer'));
            key.prepend(make('b', '', question.options?.length ? 'Correct answer' : 'What a full answer includes'));
            const card = make('section', 'card question',
                make('div', 'kind', make('span', 'mark ' + grade, { right: '✓ ', partly: '– ', wrong: '✕ ' }[grade], make('span', '', { right: 'Correct', partly: 'Partly correct', wrong: 'Not correct' }[grade])), make('span', '', item.score + '/' + item.maxScore)),
                own('h2', '', index + 1 + '. ' + question.prompt), answer,
                grade === 'right' && question.options?.length ? null : key,
                own('p', '', item.feedback));
            card.dataset.grade = grade;
            return card;
        });
        const missed = cards.filter(card => card.dataset.grade !== 'right').length;
        const weakest = (exam.topics || []).find(topic => topic.score < topic.maximum);
        const tabs = make('div', 'review-tabs');
        function filter(onlyMissed) {
            cards.forEach(card => { card.hidden = onlyMissed && card.dataset.grade === 'right'; });
            [...tabs.children].forEach((tab, index) => tab.setAttribute('aria-pressed', String(onlyMissed === (index === 0))));
        }
        if (missed && missed < cards.length) {
            tabs.append(button('To review', 'small', () => filter(true)), button('All questions', 'small', () => filter(false)));
        }
        const topics = (exam.topics || []).length > 1 ? make('section', 'card', make('h2', '', 'Score by skill'),
            make('ul', 'rows', ...exam.topics.map(topic => {
                const fill = document.createElement('i');
                fill.style.width = Math.round(topic.score / topic.maximum * 100) + '%';
                return make('li', '', own('span', 'name', topic.objective), make('span', 'side', topic.score + '/' + topic.maximum), make('span', 'bar', fill));
            }))) : null;
        show(...[make('section', 'card result', own('h1', '', exam.title),
            make('div', 'score', Math.round(exam.score / exam.maxScore * 100) + '%'),
            make('p', 'notice', exam.score + '/' + exam.maxScore + ' ', make('span', '', 'points')),
            weakest ? make('p', '', make('span', '', 'Work on this next:'), ' ', own('strong', '', weakest.objective)) : make('p', '', 'Full marks. Try a harder exam next.'),
            make('div', 'form-end', link('/dashboard', 'See your progress', 'button primary'), link('/dashboard#examSetup', 'New exam', 'button'))),
        topics, tabs.children.length ? tabs : null, ...cards].filter(Boolean));
        if (tabs.children.length) filter(true);
    }

    function expired() {
        draft.clear();
        show(make('section', 'card', own('h1', '', exam.title), make('p', 'notice', 'Time ran out before this exam was submitted, so it has no score.'),
            make('div', 'form-end', link('/dashboard#examSetup', 'Create a new exam', 'button primary'))));
        root.querySelector('.form-end').style.marginTop = '20px';
    }

    function render() {
        if (exam.status === 'submitted') results();
        else if (exam.status === 'expired') expired();
        else if (exam.status === 'issued') intro();
        else questions();
    }

    call().then(result => { exam = result; document.title = exam.title + ' · GoldenoAI'; render(); }).catch(error => {
        show(make('section', 'card', make('h1', '', 'Exam unavailable'), make('p', 'notice', error.message), make('div', 'form-end', link('/dashboard', 'Back to Study', 'button'))));
    });
})();

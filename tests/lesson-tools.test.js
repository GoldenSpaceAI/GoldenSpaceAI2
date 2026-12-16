const assert = require('node:assert/strict');
const test = require('node:test');
const lessons = require('../public/lesson-tools');

const payload = (visualizations, prose = 'Explanation', fence = 'interactive-json') =>
    prose + '\n\n```' + fence + '\n' + JSON.stringify({ type: 'interactive_visualization', visualizations }) + '\n```';

test('selects a suitable recovery visual for each requested lesson', () => {
    const cases = [
        ['How does blood circulation work?', 'animated_process'],
        ['Explain ionic bond formation.', 'animated_process'],
        ["Explain Newton's laws of motion.", 'simulation'],
        ['Teach me about linear equations.', 'graph'],
        ['Show me the water cycle.', 'animated_process']
    ];
    for (const [prompt, expected] of cases) {
        const warnings = [];
        const lesson = lessons.parse(lessons.finalize('Explanation', prompt, reason => warnings.push(reason)));
        assert.equal(lesson.text, 'Explanation');
        assert.equal(lesson.visualizations[0].type, expected);
        assert.deepEqual(warnings, ['missing_visual']);
    }
    assert.equal(lessons.finalize('Hello!', 'Hi'), 'Hello!');
    assert.equal(lessons.finalize('Explanation', 'Explain blood circulation, text only'), 'Explanation');
});

test('circulation replaces an unsuitable diagram and keeps companion practice', () => {
    const diagram = { type: 'diagram', rows: [[{ label: 'Heart' }], [{ label: 'Lungs' }]] };
    const quiz = { type: 'inline_quiz', questions: [{ question: 'Where does blood pick up oxygen?',
        options: ['Lungs', 'Body'], correctIndex: 0, explanation: 'Oxygen enters in lung capillaries.' }] };
    const result = lessons.parse(lessons.finalize(payload([diagram, quiz]), 'Explain human blood circulation.'));
    assert.deepEqual(result.visualizations.map(v => v.type), ['inline_quiz', 'animated_process']);
    const circulation = result.visualizations[1];
    assert.equal(circulation.loop, true);
    assert.deepEqual(circulation.stages.map(stage => stage.tone),
        ['oxygen_poor', 'oxygen_rich', 'oxygen_rich', 'oxygen_poor']);
    assert.deepEqual(circulation.stages.map(stage => stage.label),
        ['Right side of the heart', 'Lungs', 'Left side of the heart', 'Body']);
});

test('validates model-generated lesson cards and keeps placement after rejecting a bad card', () => {
    const valid = { type: 'timeline', events: [{ when: '1903', title: 'First powered Wright flight' }] };
    const output = payload([{ type: 'invalid' }, valid], 'First\n\n[[VISUAL 2]]\n\nLast', 'json');
    const warnings = [];
    const final = lessons.finalize(output, 'Explain early flight.', reason => warnings.push(reason));
    assert.deepEqual(warnings, ['invalid_component']);
    const parsed = lessons.parse(final);
    assert.deepEqual(parsed.layout, [{ text: 'First' }, { card: 0 }, { text: 'Last' }]);
    assert.equal(parsed.visualizations[0].type, 'timeline');
});

test('keeps the explanation when the visual is rejected and recovers an unclosed fence', () => {
    const draft = 'Explanation\n\n[[VISUAL 1]]\n\n```interactive-json\n{"type":';
    assert.equal(lessons.finalize(draft, 'Explain photosynthesis.'), 'Explanation');
    const lesson = lessons.parse(lessons.finalize(draft, 'Explain the water cycle.'));
    assert.equal(lesson.visualizations[0].loop, true);
});

test('keeps legacy graph color and rejects non-finite and malformed points', () => {
    const draft = payload([{ type: 'graph', graphType: 'scatter', color: '#123',
        points: [null, {x: 3, y: 5}, {x: 1, y: 'bad'}] }]);
    const result = lessons.parse(lessons.finalize(draft, 'Plot the data.'));
    assert.equal(result.visualizations[0].graphColor, '#123');
    assert.deepEqual(result.visualizations[0].points, [{x: 3, y: 5, label: ''}]);
});

test('escapes labels and descriptions before they enter markup', () => {
    const html = lessons.render({ type: 'animated_process', stages: [
        { label: '<img onerror="alert(1)">', detail: '</p><script>bad()</script>', tone: 'oxygen_rich' },
        { label: 'End', detail: 'Complete' }
    ] });
    assert.match(html, /&lt;img/);
    assert.doesNotMatch(html, /<img|<script/);
});

test('recovers readable text from a legacy lesson response with no usable visual', () => {
    const reply = '{"type":"json_object","text":"SVA means subject–verb agreement.","visualizations":[]}';
    const truncated = reply.slice(0, -2);
    for (const input of [reply, truncated, '```json\n' + reply + '\n```']) {
        assert.equal(lessons.parse(input).text, 'SVA means subject–verb agreement.');
        assert.deepEqual(lessons.parse(input).visualizations, []);
    }
    assert.equal(lessons.parse('{"name":"example"}'), null);
});

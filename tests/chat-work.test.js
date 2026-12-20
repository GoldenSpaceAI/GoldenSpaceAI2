const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const html = fs.readFileSync(require.resolve('../public/index.html'), 'utf8');
const workScript = fs.readFileSync(require.resolve('../public/chat-work.js'), 'utf8');

function readComposerFunction(name) {
    const source = html.match(new RegExp('^        function ' + name + '\\([\\s\\S]*?^        }', 'm'));
    assert.ok(source, name);
    return source[0];
}

function setup() {
    const context = vm.createContext({
        document: { getElementById: () => ({ addEventListener() {} }) },
        window: {},
        chats: { chat: { messages: [] }, other: { messages: [] } }
    });
    vm.runInContext(['requestedWorkKind', 'studyExamRequested', 'wantsRunnableChatPreview', 'isWaveSimulationRequest'].map(readComposerFunction).join('\n'), context);
    vm.runInContext(workScript, context);
    return context;
}

test('Work generation requires a creation request, not a mention or a request for text about a game', () => {
    const { requestedWorkKind } = setup();
    assert.equal(requestedWorkKind('Build a chess game'), 'game');
    assert.equal(requestedWorkKind('Please make me a small browser game'), 'game');
    assert.equal(requestedWorkKind('Design a landing page for GoldenoAI'), 'website');
    for (const text of ['Hello', 'How do I build a game?', 'Write a description for the game',
        'Make a game description', 'Make the game harder', 'Make a guide to create a website', 'Why did you regenerate it?']) {
        assert.equal(requestedWorkKind(text), null, text);
    }
});

test('Work editing uses the latest version of one matching project and asks when two match', () => {
    const { chats, selectChatWorkVersion } = setup();
    const first = { kind: 'game', versionId: 'version-1', projectId: 'project-1' };
    const second = { ...first, versionId: 'version-2' };
    chats.chat.messages.push({ workArtifact: first }, { workArtifact: second });
    assert.equal(selectChatWorkVersion('Make the game harder', 'chat'), second);
    assert.equal(selectChatWorkVersion('Edit the game', 'other'), null);
    assert.equal(selectChatWorkVersion('What is the game about?', 'chat'), null);
    chats.chat.messages.push({ workArtifact: { kind: 'game', versionId: 'version-3', projectId: 'project-2' } });
    assert.equal(selectChatWorkVersion('Edit the game', 'chat').ambiguous, true);
});

test('Exam intent follows the latest turn', () => {
    const { studyExamRequested } = setup();
    const exam = { role: 'user', content: 'Quiz me about photosynthesis' };
    const answer = { role: 'assistant', content: 'Your exam is ready.', studyArtifact: { type: 'exam' } };
    assert.equal(studyExamRequested([exam]), true);
    assert.equal(studyExamRequested([exam, answer, { role: 'user', content: 'yay' }]), false);
    assert.equal(studyExamRequested([{ role: 'user', content: 'Explain photosynthesis' }]), false);
    assert.equal(studyExamRequested([
        { role: 'assistant', content: 'Would you like an exam on photosynthesis?' },
        { role: 'user', content: 'Yes, please.' }
    ]), true);
});

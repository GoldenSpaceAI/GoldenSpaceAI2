'use strict';

let openWorkPreview = null;
let workPublishingTarget = null;
let pendingWorkEdit = null;

function renderChatWorkCard(artifact, index) {
    const publish = artifact.kind === 'game' && isLoggedIn()
        ? '<button type="button" onclick="publishChatWork(' + index + ')">' +
            (artifact.publication?.active ? 'Share game' : 'Publish game') + '</button>'
        : '';
    return '<section class="chat-work-card"><strong>' + escapeHtmlRaw(artifact.title) + '</strong>' +
        '<button type="button" onclick="openChatWorkPreview(' + index + ')">Preview</button>' +
        '<button type="button" onclick="openChatWorkPreview(' + index + ', true)">Edit code</button>' +
        (artifact.versionId ? '<button type="button" onclick="askToEditChatWork(' + index + ')">Ask AI to edit</button>' : '') +
        '<button type="button" onclick="downloadChatWork(' + index + ')">Download HTML</button>' +
        publish + '</section>';
}

function askToEditChatWork(index) {
    const artifact = chats[currentChatId]?.messages[index]?.workArtifact;
    if (!artifact?.versionId || isSending) return;
    pendingWorkEdit = { chatId: currentChatId, artifact };
    document.getElementById('requestTool').value = 'work';
    const input = document.getElementById('messageInput');
    if (!input.value.trim()) input.value = 'Edit the ' + artifact.kind + ': ';
    focusComposerFromEmpty();
}

function selectChatWorkVersion(text, chatId) {
    if (pendingWorkEdit?.chatId === chatId) return pendingWorkEdit.artifact;
    const prompt = String(text || '').trim();
    const request = /^(?:please\s+)?(?:(?:can|could|would)\s+you\s+)?(?:edit|update|change|modify|fix|make|improve)\s+(?:the|this|our|my|that)\s+(game|website)\b/i.exec(prompt);
    if (!request || requestedWorkKind(prompt)) return null;
    const kind = request[1].toLowerCase();
    const projects = new Map();
    for (const message of chats[chatId]?.messages || []) {
        const artifact = message.workArtifact;
        if (artifact?.kind === kind && artifact.versionId) {
            projects.set(artifact.projectId || artifact.versionId, artifact);
        }
    }
    if (projects.size > 1) return { ambiguous: true };
    return projects.values().next().value || null;
}

function openChatWorkPreview(index, edit = false) {
    const message = chats[currentChatId]?.messages[index];
    const source = extractRunnableChatHtml(message?.runnablePreview);
    if (!source || !message.workArtifact) return;
    const dialog = document.getElementById('chatWorkPreview');
    openWorkPreview = {
        chatId: currentChatId,
        message,
        returnFocus: dialog.open ? openWorkPreview?.returnFocus : document.activeElement
    };
    document.getElementById('chatWorkTitle').textContent = message.workArtifact.title;
    document.getElementById('chatWorkBody').innerHTML = renderRunnableChatPreview(source);
    document.getElementById('chatWorkStatus').hidden = true;
    document.getElementById('chatWorkEdit').hidden = false;
    document.getElementById('chatWorkSave').hidden = true;
    if (!dialog.open) {
        if (matchMedia('(max-width: 720px)').matches) dialog.showModal();
        else dialog.show();
    }
    if (edit) editChatWorkSource();
    else document.getElementById('chatWorkClose').focus({ preventScroll: true });
}

function closeChatWorkPreview() {
    document.getElementById('chatWorkPreview').close();
}

function expandChatWorkPreview(button) {
    const expanded = document.getElementById('chatWorkPreview').toggleAttribute('data-expanded');
    button.setAttribute('aria-pressed', String(expanded));
    button.textContent = expanded ? 'Restore size' : 'Expand';
}

function editChatWorkSource() {
    if (!openWorkPreview) return;
    const input = document.createElement('textarea');
    input.setAttribute('aria-label', 'HTML source');
    input.spellcheck = false;
    input.value = openWorkPreview.message.runnablePreview;
    document.getElementById('chatWorkBody').replaceChildren(input);
    document.getElementById('chatWorkEdit').hidden = true;
    document.getElementById('chatWorkSave').hidden = false;
    input.focus();
}

function saveChatWorkVersion() {
    const chat = openWorkPreview && chats[openWorkPreview.chatId];
    if (!chat || currentChatId !== openWorkPreview.chatId || isSending) return;
    const input = document.getElementById('chatWorkBody').querySelector('textarea');
    const source = extractRunnableChatHtml(input?.value);
    if (!source) {
        const status = document.getElementById('chatWorkStatus');
        status.textContent = 'Enter a complete HTML page ending with </html>.';
        status.hidden = false;
        return;
    }
    const time = new Date().toISOString();
    const previous = openWorkPreview.message.workArtifact;
    const index = chat.messages.push({
        role: 'ai', content: 'Edited version saved.', timestamp: time,
        tool: 'work', generationStatus: 'completed',
        runnablePreview: source,
        workArtifact: {
            ...previous,
            versionId: crypto.randomUUID(),
            previousVersionId: previous.versionId
        }
    }) - 1;
    chat.updatedAt = time;
    saveChats();
    loadChat();
    openChatWorkPreview(index);
}

function downloadChatWork(index) {
    const message = chats[currentChatId]?.messages[index];
    const source = extractRunnableChatHtml(message?.runnablePreview);
    if (!source || !message.workArtifact) return;
    const title = message.workArtifact.title.replace(/[^a-z0-9_-]+/gi, '-').replace(/^-+|-+$/g, '');
    const url = URL.createObjectURL(new Blob([source], { type: 'text/html' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = (title || 'goldeno-project') + '.html';
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function publishChatWork(index) {
    const message = chats[currentChatId]?.messages[index];
    const source = extractRunnableChatHtml(message?.runnablePreview);
    if (!window.StudioPublishing || message?.workArtifact?.kind !== 'game' || !source || !isLoggedIn()) return;
    const artifact = { kind: 'code', data: source, title: message.workArtifact.title, publication: message.workArtifact.publication };
    workPublishingTarget = { chatId: currentChatId, message, artifact };
    window.StudioPublishing.open(artifact);
}

document.getElementById('chatWorkPreview').addEventListener('close', event => {
    const dialog = event.currentTarget;
    if (dialog.hasAttribute('data-expanded')) expandChatWorkPreview(dialog.querySelector('.chat-work-expand'));
    document.getElementById('chatWorkBody').replaceChildren();
    openWorkPreview?.returnFocus?.focus({ preventScroll: true });
    openWorkPreview = null;
});

window.studioPublicationContext = {
    get: () => workPublishingTarget?.artifact,
    refreshCredits: () => loadPlanStatus(),
    save: (artifact) => {
        if (workPublishingTarget?.artifact !== artifact) return;
        workPublishingTarget.message.workArtifact.publication = artifact.publication;
        saveChatsLocal();
        void syncChatToServer(workPublishingTarget.chatId);
        if (currentChatId === workPublishingTarget.chatId && !isSending) loadChat();
    },
    changed: (publication) => {
        for (const [chatId, chat] of Object.entries(chats)) {
            const versions = (chat.messages || []).filter(message => message.workArtifact?.publication?.id === publication.id);
            if (!versions.length) continue;
            for (const version of versions) version.workArtifact.publication = publication;
            void syncChatToServer(chatId);
        }
        saveChatsLocal();
        if (!isSending) loadChat();
    }
};

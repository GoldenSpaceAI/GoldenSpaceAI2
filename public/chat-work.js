'use strict';

let openWorkPreview = null;
let workPublishingTarget = null;
let pendingWorkEdit = null;

function getChatWorkArtifact(message, index, source) {
    if (message?.workArtifact) return message.workArtifact;
    if (!source || index < 1) return null;
    // Older inline previews may predate Work metadata. Recover only explicit game requests.
    const messages = chats[currentChatId]?.messages || [];
    const request = messages.slice(0, index).reverse().find(turn => turn?.role === 'user');
    if (requestedWorkKind(request?.content) !== 'game') return null;
    const title = (source.match(/<title\b[^>]*>([^<]*)<\/title>/i)?.[1] || '').trim().slice(0, 100);
    return { kind: 'game', title: title || 'Game' };
}

function chatGamePublishLabel(artifact) {
    const publication = artifact.publication;
    return publication?.active && Date.parse(publication.expiresAt) > Date.now()
        ? 'Share game' : 'Publish game';
}

function renderChatWorkCard(artifact, index) {
    // Websites get a free share link; games keep their publishing.
    const publish = !isLoggedIn() || isPrivateChat() ? ''
        : artifact.kind === 'website' && !artifact.publication && window.GoldenoStudioChat
            ? '<button type="button" onclick="GoldenoStudioChat.shareWork(' + index + ')">Share link</button>'
            : '<button type="button" onclick="publishChatWork(' + index + ')">' + chatGamePublishLabel(artifact) + '</button>';
    return '<section class="chat-work-card"><strong>' + escapeHtmlRaw(artifact.title) + '</strong>' +
        '<button type="button" onclick="openChatWorkPreview(' + index + ')">Preview</button>' + publish +
        '<button type="button" onclick="openChatWorkPreview(' + index + ', true)">Edit code</button>' +
        (artifact.versionId && !isPrivateChat() ? '<button type="button" onclick="askToEditChatWork(' + index + ')">Ask AI to edit</button>' : '') +
        '<button type="button" onclick="downloadChatWork(' + index + ')">Download HTML</button>' +
        '</section>';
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
    const request = /^(?:(?:ok(?:ay)?|yes|sure)[\s,!.]+)?(?:please\s+)?(?:(?:can|could|would)\s+you\s+)?(?:edit|update|change|modify|fix|make|improve)\s+(?:the|this|our|my|that)\s+(game|website)\b/i.exec(prompt);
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
    const artifact = getChatWorkArtifact(message, index, source);
    if (!source || !artifact) return;
    const dialog = document.getElementById('chatWorkPreview');
    openWorkPreview = {
        chatId: currentChatId,
        message,
        returnFocus: dialog.open ? openWorkPreview?.returnFocus : document.activeElement
    };
    document.getElementById('chatWorkTitle').textContent = artifact.title;
    const publish = document.getElementById('chatWorkPublish');
    if (publish) {
        publish.hidden = artifact.kind !== 'game' || !isLoggedIn() || isPrivateChat();
        publish.textContent = chatGamePublishLabel(artifact);
    }
    document.getElementById('chatWorkBody').innerHTML = renderRunnableChatPreview(source);
    document.getElementById('chatWorkStatus').hidden = true;
    document.getElementById('chatWorkEdit').hidden = false;
    document.getElementById('chatWorkSave').hidden = true;
    if (!dialog.open) {
        window.GoldenoStudio?.close();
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
    const publish = document.getElementById('chatWorkPublish');
    if (publish) publish.hidden = true;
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
    const previous = getChatWorkArtifact(openWorkPreview.message, chat.messages.indexOf(openWorkPreview.message), source);
    if (!previous) return;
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
    const artifact = getChatWorkArtifact(message, index, source);
    if (!source || !artifact) return;
    const title = artifact.title.replace(/[^a-z0-9_-]+/gi, '-').replace(/^-+|-+$/g, '');
    const url = URL.createObjectURL(new Blob([source], { type: 'text/html' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = (title || 'goldeno-project') + '.html';
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function publishOpenChatWork() {
    if (openWorkPreview?.chatId !== currentChatId) return;
    const index = chats[currentChatId]?.messages.indexOf(openWorkPreview.message);
    if (index >= 0) publishChatWork(index);
}

function publishChatWork(index) {
    const message = chats[currentChatId]?.messages[index];
    const source = extractRunnableChatHtml(message?.runnablePreview);
    const work = getChatWorkArtifact(message, index, source);
    // The publishing service reviews the HTML for gameplay and safety, independent of its Work label.
    if (!window.StudioPublishing || !work || !source || !isLoggedIn() || isPrivateChat()) return;
    const artifact = { kind: 'code', data: source, title: work.title, publication: work.publication };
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
        const message = workPublishingTarget.message;
        message.workArtifact ||= { kind: 'game', title: artifact.title };
        message.workArtifact.publication = artifact.publication;
        if (openWorkPreview?.message === message) {
            const button = document.getElementById('chatWorkPublish');
            if (button) button.textContent = chatGamePublishLabel(message.workArtifact);
        }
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

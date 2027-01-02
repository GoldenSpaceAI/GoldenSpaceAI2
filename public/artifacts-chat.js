'use strict';
// Connects the chat to the Studio panel: what goes there, the card left in the chat, and sharing.
(function (root) {
    const Core = root.GoldenoCore;
    const NAMES = { document: 'Document', presentation: 'Presentation', model3d: '3D model', html: 'Design' };
    const escape = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    const messages = () => chats[currentChatId]?.messages || [];
    const written = ref => !!ref && Core.TYPES.includes(ref.type);

    // Should this message be written in the panel? Returns { type, edit } or null.
    async function request(prompt, conversation) {
        const studio = root.GoldenoStudio;
        if (!studio || root.requestsStudySheet?.(prompt) || root.isWaveSimulationRequest?.(prompt)) return null;
        const kind = Core.intent(prompt);
        if (Core.isEdit(prompt)) {
            // Change what is open, or what the last answer made.
            const open = studio.current();
            const last = conversation.findLast(message => message?.role === 'ai');
            const ref = written(open) && !open.writing && open.content ? open : last?.studioArtifact;
            if (written(ref) && (!kind || kind === ref.type)) {
                const edit = await studio.load(ref);
                if (edit?.content) return { type: ref.type, edit, prompt };
            }
        }
        return Core.TYPES.includes(kind) ? { type: kind, prompt } : null;
    }

    // The work an ordinary message could be about: what is open, or the last thing made in this chat.
    async function related(prompt, conversation) {
        const studio = root.GoldenoStudio;
        const open = studio?.current();
        const ref = written(open) && !open.writing && open.content ? open : conversation.findLast(message => written(message?.studioArtifact))?.studioArtifact;
        if (!ref) return null;
        const edit = await studio.load(ref);
        return { type: ref.type, edit: edit?.content ? edit : undefined, prompt, optional: true };
    }

    // Pictures and moving pictures go to the media tools.
    function media(text, conversation, hasUpload) {
        const kind = Core.intent(text);
        const last = conversation.findLast(message => message?.role === 'ai');
        const moveIt = /^(?:(?:ok(?:ay)?|now|and)[\s,]+)?(?:please\s+)?(?:(?:can|could) you\s+)?(?:make\s+(?:it|this|that|him|her|them)\s+move|animate\s+(?:it|this|that))\b/i.test(text);
        if (kind === 'animate' || (moveIt && last?.workMedia?.kind === 'image')) {
            if (hasUpload) return { refuse: 'Animating works on pictures made in GoldenoAI. Ask me to create the picture first.' };
            const picture = conversation.findLast(message => message?.workMedia?.kind === 'image');
            if (!picture) return { refuse: 'Create a picture first, then ask me to make it move.' };
            return { tool: 'animate', picture: picture.workMedia.url };
        }
        if (kind === 'image' && !hasUpload) return { tool: 'image' };
        // "make it darker" right after a picture changes that picture.
        return !kind && !hasUpload && last?.workMedia?.kind === 'image' && Core.isEdit(text) ? { tool: 'edit-image' } : null;
    }

    function card(ref, index) {
        return '<section class="ga-card"><div><strong dir="auto">' + escape(ref.title) + '</strong><small>' + escape(NAMES[ref.type] || 'Artifact') +
            '</small></div><button type="button" onclick="GoldenoStudioChat.open(' + Number(index) + ')">Preview &amp; share</button></section>';
    }

    // What the model is sent: the latest piece of work travels with its message so follow-ups make sense.
    function history(list, editing) {
        const latest = editing ? -1 : list.findLastIndex(turn => turn?.studioArtifact?.content);
        return list.map((turn, index) => {
            if (!turn?.studioArtifact) {
                // Model code that once slipped into the chat would only teach the next answer to do the same.
                const spilled = turn?.role === 'ai' && typeof turn.content === 'string' ? Core.parseWork(turn.content, 'model3d') : null;
                return spilled?.found ? { ...turn, content: spilled.before.trim() || 'I updated the model.' } : turn;
            }
            const { studioArtifact, ...message } = turn;
            if (index === latest && ['document', 'presentation'].includes(studioArtifact.type)) {
                message.content = message.content + '\n\n[The ' + studioArtifact.type + ' shown in the panel, titled "' +
                    studioArtifact.title + '"]\n' + studioArtifact.content;
            }
            return message;
        });
    }

    function open(index) {
        root.GoldenoStudio?.openRef(messages()[index]?.studioArtifact);
    }

    function openMedia(button) {
        const index = Number(button.closest('.message')?.dataset.index);
        const message = messages()[index];
        root.GoldenoStudio?.openMedia({ kind: button.dataset.kind, url: message?.workMedia?.url || button.dataset.url },
            messages()[index - 1]?.content);
    }

    function shareWork(index) {
        const message = messages()[index];
        if (message?.runnablePreview) root.GoldenoStudio?.shareHtml(message.workArtifact?.title, message.runnablePreview);
    }

    root.GoldenoStudioChat = { request, related, media, card, history, open, openMedia, shareWork };
})(this);

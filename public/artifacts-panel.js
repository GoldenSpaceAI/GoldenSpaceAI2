'use strict';
// The Studio panel on the right: shows the AI writing live, saves the result, downloads it and shares it by link.
(function (root) {
    const Core = root.GoldenoCore, View = root.GoldenoView, el = View.el;
    const NAMES = { document: 'Document', presentation: 'Presentation', model3d: '3D model', html: 'Design', image: 'Picture', video: 'Video', glb: '3D model' };
    let panel, stage, heading, status, actions, shareRow, shareInput, listBox;
    let actionsWriting = false, settling = 0;
    let view = null, item = null, opener = null, writing = null;

    // On a phone the panel covers the chat, so it opens from the Preview button instead of by itself.
    const wide = () => matchMedia('(min-width: 901px)').matches;
    const signedIn = () => typeof root.isLoggedIn !== 'function' || root.isLoggedIn();
    const privateChat = () => typeof root.isPrivateChat === 'function' && root.isPrivateChat();
    const toast = (message, kind) => { if (typeof root.showToast === 'function') root.showToast(message, kind); };

    async function api(path, method, body) {
        const response = await fetch(path, {
            method: method || 'GET', credentials: 'same-origin',
            headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined
        });
        const data = await response.json().catch(() => ({}));
        if (!response.ok) throw Object.assign(new Error(data.error || 'Something went wrong. Please try again.'), { status: response.status });
        return data;
    }

    function button(label, handler, className) {
        const node = el('button', className || '', label);
        node.type = 'button';
        node.addEventListener('click', async () => {
            if (node.disabled) return;
            node.disabled = true;
            try { await handler(node); } catch (error) { toast(error.message, 'err'); } finally { node.disabled = false; }
        });
        return node;
    }

    function build() {
        if (panel) return;
        panel = el('aside', 'ga-panel');
        panel.hidden = true;
        panel.setAttribute('aria-label', 'Studio panel');
        const header = el('header', 'ga-header'), titles = el('div', 'ga-titles');
        heading = el('h2');
        heading.dir = 'auto';
        status = el('small');
        status.setAttribute('role', 'status');
        titles.append(heading, status);
        const side = button('', () => root.GoldenoSideChat?.toggle(), 'ga-side-launch');
        side.innerHTML = root.GoldenoSideChat?.ICON || '';
        side.append(el('span', '', 'Side chat'));
        header.append(titles, side, button('My artifacts', showList), button('✕', close, 'ga-close'));
        header.lastChild.setAttribute('aria-label', 'Close panel');
        actions = el('div', 'ga-actions');
        shareRow = el('div', 'ga-share');
        shareRow.hidden = true;
        shareInput = el('input');
        shareInput.readOnly = true;
        shareInput.setAttribute('aria-label', 'Share link');
        shareInput.addEventListener('focus', () => shareInput.select());
        shareRow.append(shareInput,
            button('Copy', async () => { await copy(shareInput.value); }),
            button('Stop sharing', async () => {
                const data = await api('/api/artifacts/' + item.id + '/share', 'DELETE');
                Object.assign(item, { sharePath: data.artifact.sharePath, shareOutdated: false });
                drawActions();
                toast('The link no longer works.');
            }));
        stage = el('div', 'ga-stage');
        listBox = el('div', 'ga-list');
        listBox.hidden = true;
        panel.append(header, actions, shareRow, stage, listBox);
        document.body.append(panel);
        document.addEventListener('keydown', event => {
            if (event.key === 'Escape' && !panel.hidden && !document.querySelector('dialog[open]')) close();
        });
    }

    function open() {
        build();
        if (panel.hidden) opener = document.activeElement;
        if (document.getElementById('chatWorkPreview')?.open) root.closeChatWorkPreview?.();
        panel.hidden = false;
        document.body.classList.add('ga-open');
        root.GoldenoSideChat?.update();
    }

    function close() {
        if (!panel) return;
        panel.hidden = true;
        document.body.classList.remove('ga-open');
        view?.destroy();
        view = null;
        item = null;
        root.GoldenoSideChat?.update();
        if (opener?.isConnected) opener.focus?.();
    }

    // Put one artifact on screen.
    function show(next) {
        open();
        view?.destroy();
        item = next;
        listBox.hidden = true;
        stage.hidden = false;
        view = View.create(stage, item.type, item.mediaUrl);
        if (item.writing) item.repaint?.();
        else if (item.content !== undefined) view.update(item.content, false);
        drawActions();
    }

    function setStatus(target, text) {
        target.status = text;
        if (target === item) status.textContent = text;
        if (target.live) target.live.querySelector('small').textContent = text;
    }

    async function copy(text) {
        try { await navigator.clipboard.writeText(text); toast('Link copied.'); } catch (_) {
            shareInput.focus();
            toast('Press copy on the selected link.');
        }
    }

    function download(name, data, type) {
        const url = URL.createObjectURL(data instanceof Blob ? data : new Blob([data], { type }));
        const link = el('a');
        link.href = url;
        link.download = name;
        document.body.append(link);
        link.click();
        link.remove();
        setTimeout(() => URL.revokeObjectURL(url), 30000);
    }

    const fileName = (target, extension) => (String(target.title || 'goldeno').replace(/[\\/:*?"<>|]+/g, ' ').trim().slice(0, 60) || 'goldeno') + '.' + extension;

    async function office(target, format) {
        const artifact = Core.exportable(target.type, target.title, target.content);
        const response = await fetch('/api/documents/export', {
            method: 'POST', credentials: 'same-origin',
            headers: typeof root.clientHeaders === 'function' ? root.clientHeaders() : { 'Content-Type': 'application/json' },
            body: JSON.stringify({ format, artifact })
        });
        if (!response.ok) throw new Error((await response.json().catch(() => ({}))).error || 'Could not build that file.');
        download(fileName(target, format), await response.blob());
        if (artifact.truncated) toast('The file holds the first 30 parts. Share the link to show everything.');
    }

    async function share() {
        const target = item;
        if (!signedIn()) throw new Error('Sign in to share.');
        if (privateChat()) throw new Error('Private chats cannot be shared.');
        if (!target.id && !(await save(target))) throw new Error(target.status || 'Save it first.');
        setStatus(target, 'Checking it before making the link…');
        try {
            const data = await api('/api/artifacts/' + target.id + '/share', 'POST', {});
            Object.assign(target, { sharePath: data.artifact.sharePath, shareOutdated: false });
        } finally { setStatus(target, 'Saved'); }
        if (target !== item) return;
        drawActions();
        shareRow.hidden = false;
        await copy(shareInput.value);
    }

    function drawActions() {
        const target = item;
        heading.textContent = target.title || NAMES[target.type];
        status.textContent = target.status || (target.id ? 'Saved' : '');
        // Stop and Share sit in the same place, so a click meant for one must not hit the other.
        if (!!target.writing !== actionsWriting) {
            actionsWriting = !!target.writing;
            actions.classList.add('ga-settling');
            clearTimeout(settling);
            settling = setTimeout(() => actions.classList.remove('ga-settling'), 700);
        }
        actions.replaceChildren();
        shareRow.hidden = !target.sharePath || target.writing;
        if (target.sharePath) shareInput.value = location.origin + target.sharePath;
        if (target.writing) {
            actions.append(button(target.received ? 'Skip typing' : 'Stop', () => { if (target.received) target.skip(); else root.stopGeneration?.(); }));
            return;
        }
        actions.append(button(target.sharePath ? (target.shareOutdated ? 'Update link' : 'Copy link') : 'Share',
            async () => { if (target.sharePath && !target.shareOutdated) await copy(location.origin + target.sharePath); else await share(); }, 'ga-primary'));
        const add = (label, handler) => actions.append(button(label, handler));
        if (target.type === 'document') { add('Word', () => office(target, 'docx')); add('PDF', () => office(target, 'pdf')); }
        if (target.type === 'presentation') { add('PowerPoint', () => office(target, 'pptx')); add('PDF', () => office(target, 'pdf')); }
        if (target.type === 'model3d') {
            add('STL (3D print)', () => download(fileName(target, 'stl'), Core.toSTL(Core.scene(target.content).shapes), 'model/stl'));
            add('GLB', () => download(fileName(target, 'glb'), Core.toGLB(Core.scene(target.content).shapes), 'model/gltf-binary'));
            if (target.prompt && typeof root.sendWorkMedia === 'function') add('Realistic AI version', () => root.sendWorkMedia('model3d', target.prompt));
        }
        if (target.type === 'html') {
            add('Replay', () => view?.restart());
            add('Download', () => download(fileName(target, 'html'), target.content, 'text/html'));
        }
        if (['image', 'video', 'glb'].includes(target.type)) {
            const link = el('a', '', 'Download');
            link.href = target.type === 'video' ? target.mediaUrl + '?download=1' : target.mediaUrl;
            link.download = fileName(target, { image: 'jpg', video: 'mp4', glb: 'glb' }[target.type]);
            link.target = '_blank';
            link.rel = 'noopener noreferrer';
            actions.append(link);
        }
        if (target.type === 'image' && target.source && typeof root.sendWorkMedia === 'function') {
            add('Make it move', () => {
                const text = root.prompt('How should the picture move?', 'Gentle natural movement, slow camera push-in');
                if (text && text.trim()) return root.sendWorkMedia('animate', text.trim(), target.source);
            });
        }
    }

    async function save(target) {
        if (!signedIn()) { setStatus(target, 'Sign in to save and share it'); return false; }
        if (privateChat()) { setStatus(target, 'Private chat: not saved'); return false; }
        const body = { type: target.type, title: target.title, content: target.content, source: target.source };
        try {
            let data;
            try {
                data = target.id ? await api('/api/artifacts/' + target.id, 'PUT', body) : await api('/api/artifacts', 'POST', body);
            } catch (error) {
                if (error.status !== 404 || !target.id) throw error;
                data = await api('/api/artifacts', 'POST', body);
            }
            const saved = data.artifact;
            Object.assign(target, { id: saved.id, sharePath: saved.sharePath, shareOutdated: saved.shareOutdated });
            setStatus(target, 'Saved');
            return true;
        } catch (error) {
            setStatus(target, error.message);
            return false;
        }
    }

    /* ---------- live writing ---------- */

    // What the chat message remembers about an artifact.
    function reference(target) {
        const ref = { type: target.type, title: target.title || NAMES[target.type] };
        if (target.id) ref.id = target.id;
        // Kept in the chat too (unless huge), so follow-up questions and edits know what was made.
        if (target.content !== undefined && (!target.id || target.content.length <= 40000)) ref.content = target.content;
        if (target.source) ref.source = target.source;
        if (target.mediaUrl) ref.mediaUrl = target.mediaUrl;
        return ref;
    }

    // One request being written into the panel. The chat feeds it the reply as it streams in.
    function begin({ type, edit, prompt }) {
        const target = { type, prompt, title: edit?.title || '', content: edit?.content || '', writing: true, status: 'Thinking…' };
        if (edit?.id) Object.assign(target, { id: edit.id, sharePath: edit.sharePath });
        writing = target;
        let text = '', shown = 0, done = false, stopped = false, ticking = false;
        const old = edit ? edit.content : undefined;
        target.repaint = () => { if (old !== undefined && !text) view.update(old, false); else paint(false); };
        // A phone keeps the chat in view; an already open panel follows the work.
        if (wide() || item) show(target);

        function paint(final) {
            if (item !== target || !view) return;
            if (final) { view.update(target.content, false); return; }
            let visible = text.slice(0, shown);
            // A 3D shape appears once its whole line is written.
            visible = type === 'model3d' ? visible.slice(0, visible.lastIndexOf('\n') + 1) : visible + View.MARK;
            view.update(old === undefined ? visible : Core.mergeEdit(old, visible, false), true);
        }

        const schedule = () => { if (document.hidden) setTimeout(tick, 200); else requestAnimationFrame(tick); };
        function tick() {
            if (stopped) return;
            shown = Math.min(shown, text.length);
            const left = text.length - shown;
            if (left > 0) {
                const most = type === 'model3d' ? 14 : type === 'html' ? Math.max(60, left / 200) : 40;
                shown = document.hidden ? text.length : Math.min(text.length, shown + Math.max(2, Math.min(most, Math.ceil(left / 45))));
                paint(false);
            }
            if (done && shown >= text.length) {
                target.writing = false;
                paint(true);
                if (item === target) drawActions();
                return;
            }
            schedule();
        }
        const start = () => { if (!ticking) { ticking = true; schedule(); } };

        function read(full) {
            const parsed = Core.parseWork(full, type);
            if (parsed.found) {
                if (parsed.title) target.title = parsed.title;
                text = parsed.body;
                target.partial = text;
                if (item === target) heading.textContent = target.title || NAMES[type];
                if (target.live) target.live.querySelector('strong').textContent = target.title || NAMES[type];
                if (text) { setStatus(target, edit ? 'Making your change…' : 'Writing…'); start(); }
            }
            return parsed;
        }

        const chatText = parsed => [parsed.before, parsed.after].map(part => part.trim()).filter(Boolean).join('\n\n');

        return {
            feed(full) { return chatText(read(full)); },
            // The card under the reply while the work is still being written.
            mount(box) {
                if (!box || target.live?.isConnected) return;
                const text = el('div'), name = el('strong', '', target.title || NAMES[type]);
                name.dir = 'auto';
                text.append(name, el('small', '', target.status));
                target.live = el('section', 'ga-card ga-live');
                target.live.append(text, button('Preview', () => show(target)));
                box.querySelector('.ai-content')?.after(target.live);
            },
            // Returns { ref, chatText } or null when the reply held no artifact.
            async finish(full) {
                const parsed = read(full);
                if (!parsed.found || !parsed.body.trim()) {
                    const body = Core.recover(full, type);
                    if (!body) {
                        this.fail();
                        return null;
                    }
                    text = body;
                    parsed.before = '';
                    parsed.after = '';
                }
                if (parsed.implied && old !== undefined && type === 'model3d') text = Core.patchScene(old, text);
                target.content = text;
                target.title = target.title || Core.titleFrom(type, text) || NAMES[type];
                if (type === 'model3d' && !Core.scene(text).shapes.length) {
                    this.fail();
                    return null;
                }
                done = true;
                target.received = true;
                target.skip = () => { shown = text.length; };
                if (item === target) drawActions();
                if (writing === target) writing = null;
                start();
                await save(target);
                return { ref: reference(target), chatText: chatText(parsed) };
            },
            fail() {
                stopped = true;
                target.writing = false;
                if (writing === target) writing = null;
                if (item !== target) return;
                if (edit) { Object.assign(target, { content: edit.content }); view?.update(edit.content, false); drawActions(); setStatus(target, 'Stopped. Your last version is kept.'); }
                else if (text) { target.content = text; view?.update(text, false); drawActions(); setStatus(target, 'Stopped before it was finished. Not saved.'); }
                else close();
            }
        };
    }

    // For any other message in a chat that has work in it: the model decides. A change opens the panel; an answer stays in the chat.
    function watch(ask) {
        let run = null;
        function look(full) {
            const parsed = Core.parseWork(full, ask.type === 'model3d' ? 'model3d' : '');
            if (!run && parsed.found) {
                const other = Core.TYPES.includes(parsed.type) && parsed.type !== ask.type;
                run = begin(other ? { type: parsed.type, prompt: ask.prompt } : ask);
            }
            return parsed;
        }
        return {
            quiet: () => !run,
            feed(full) { const parsed = look(full); return run ? run.feed(full) : parsed.before; },
            mount(box) { run?.mount(box); },
            async finish(full) { look(full); return run ? run.finish(full) : null; },
            fail() { run?.fail(); }
        };
    }

    /* ---------- opening finished work ---------- */

    async function openRef(ref) {
        if (!ref) return;
        const target = { ...ref };
        if (ref.id) {
            try {
                const data = (await api('/api/artifacts/' + ref.id)).artifact;
                Object.assign(target, data, { mediaUrl: data.mediaUrl || ref.mediaUrl, source: data.source || ref.source });
            } catch (error) {
                if (ref.content === undefined && !ref.mediaUrl) { toast(error.status === 404 ? 'This artifact was deleted.' : error.message, 'err'); return; }
                delete target.id;
            }
        }
        if (target.content === undefined && !target.mediaUrl) return;
        show(target);
    }

    // Pictures, videos and 3D files from the other tools: show them, then keep a copy in the account.
    async function showMedia(media, prompt, openPanel) {
        const type = { image: 'image', video: 'video', model3d: 'glb' }[media?.kind];
        if (!type || !media.url) return;
        const target = { type, title: String(prompt || NAMES[type]).replace(/\s+/g, ' ').slice(0, 80), mediaUrl: media.url, source: media.url, status: 'Saving…' };
        if (openPanel && wide()) show(target);
        await save(target);
        if (item === target) drawActions();
    }

    async function openMedia(media, title) {
        const type = { image: 'image', video: 'video', model3d: 'glb' }[media?.kind];
        if (!type || !media.url) return;
        const target = { type, title: String(title || NAMES[type]).replace(/\s+/g, ' ').slice(0, 80), mediaUrl: media.url, source: media.url };
        show(target);
        await save(target);
        if (item === target) drawActions();
    }

    // For work made elsewhere in the app, such as websites.
    async function shareHtml(title, html) {
        const target = { type: 'html', title: title || 'Website', content: html };
        show(target);
        if (!(await save(target))) { toast(target.status, 'err'); return; }
        if (item === target) await share().catch(error => toast(error.message, 'err'));
    }

    async function showList() {
        open();
        if (!item) heading.textContent = 'My artifacts';
        actions.replaceChildren();
        shareRow.hidden = true;
        stage.hidden = true;
        listBox.hidden = false;
        listBox.replaceChildren(el('p', 'ga-note', 'Loading…'));
        const back = () => { listBox.hidden = true; stage.hidden = false; if (item) drawActions(); else close(); };
        actions.append(button('Back', back));
        let list;
        try { list = (await api('/api/artifacts')).artifacts; } catch (error) {
            listBox.replaceChildren(el('p', 'ga-note', error.message));
            return;
        }
        if (!list.length) { listBox.replaceChildren(el('p', 'ga-note', 'Nothing saved yet. Ask GoldenoAI to make a presentation, a card, a 3D model or a picture.')); return; }
        listBox.replaceChildren(...list.map(entry => {
            const row = el('div', 'ga-row');
            const openButton = button('', async () => { await openRef({ id: entry.id, type: entry.type, title: entry.title }); }, 'ga-open-row');
            const name = el('strong', '', entry.title);
            name.dir = 'auto';
            openButton.append(name, el('small', '', NAMES[entry.type] + ' · ' + new Date(entry.updatedAt).toLocaleDateString() + (entry.sharePath ? ' · Shared' : '')));
            row.append(openButton, button('Delete', async () => {
                if (!root.confirm('Delete “' + entry.title + '”? Its share link stops working.')) return;
                await api('/api/artifacts/' + entry.id, 'DELETE');
                if (item?.id === entry.id) item = null;
                row.remove();
            }));
            return row;
        }));
    }

    // The full text of an artifact a chat message points to.
    async function load(ref) {
        if (ref.content !== undefined && !ref.id) return ref;
        try { return { ...ref, ...(await api('/api/artifacts/' + ref.id)).artifact }; } catch (_) {
            return ref.content !== undefined ? ref : null;
        }
    }

    root.GoldenoStudio = { begin, watch, load, openRef, openMedia, showMedia, shareHtml, showList, close, current: () => item, working: () => writing };
})(this);

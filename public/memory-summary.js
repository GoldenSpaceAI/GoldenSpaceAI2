'use strict';

(() => {
    const $ = id => document.getElementById(id);
    const menu = $('memoryMenu');
    const status = $('memoryStatus');
    let state, poll, busy = false, editVersion;
    let displayedRequest;

    async function request(method = 'GET', body) {
        const response = await fetch('/api/memory/summary', {
            method, cache: 'no-store', credentials: 'same-origin',
            ...(body ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {})
        });
        if (response.status === 401) {
            location.assign('/login?next=%2Fmemory');
            throw new Error('Sign in to open memory.');
        }
        const data = await response.json().catch(() => ({}));
        if (!response.ok) throw Object.assign(new Error(data.error || 'Memory is temporarily unavailable.'), { status: response.status });
        return data;
    }

    function message(text) {
        status.textContent = text || '';
        status.hidden = !text;
    }

    function relative(value) {
        const minutes = Math.max(0, Math.floor((Date.now() - Date.parse(value)) / 60000));
        if (minutes < 1) return 'Updated just now';
        const [amount, unit] = minutes < 60 ? [minutes, 'minute'] : minutes < 1440 ?
            [Math.floor(minutes / 60), 'hour'] : [Math.floor(minutes / 1440), 'day'];
        return 'Updated ' + new Intl.RelativeTimeFormat(document.documentElement.lang || 'en').format(-amount, unit);
    }

    function render(data) {
        state = data;
        const sheet = $('memoryDocument');
        sheet.replaceChildren();
        for (const section of data.sections) {
            const block = document.createElement('section');
            const title = document.createElement('h2');
            title.textContent = section.heading;
            title.dir = 'auto';
            block.append(title);
            for (const text of section.paragraphs) {
                const paragraph = document.createElement('p');
                paragraph.dir = 'auto';
                paragraph.textContent = text;
                block.append(paragraph);
            }
            sheet.append(block);
        }
        if (!data.sections.length) {
            const empty = document.createElement('p');
            empty.className = 'muted';
            empty.textContent = 'Your memory summary is empty. Add a preference with Edit summary.';
            sheet.append(empty);
        }
        const updated = $('memoryUpdated');
        updated.hidden = !data.updatedAt;
        updated.textContent = data.updatedAt ? relative(data.updatedAt) : '';
        updated.title = data.updatedAt ? new Date(data.updatedAt).toLocaleString() : '';
        const ai = data.eligible && data.hasConsent && data.enabled;
        const working = data.request?.status === 'working' || data.optimizing;
        $('memoryPrompt').disabled = $('sendMemory').disabled = !ai || working;
        $('regenerateMemory').disabled = !ai || working;
        $('askAvailability').textContent = !data.enabled ? 'Memory is turned off.' : !data.eligible ?
            'AI processing is unavailable for this account. You can still edit the summary directly.' :
            !data.hasConsent ? 'Allow AI processing in Memory preferences to use Ask or update.' : '';
        $('askAvailability').hidden = !$('askAvailability').textContent;
        if (data.request?.status === 'working') message('Working on your memory request…');
        else if (data.request?.reply && data.request.id !== displayedRequest) {
            displayedRequest = data.request.id;
            message(data.request.reply);
        } else if (data.optimizing) message(data.status === 'retrying' ? 'The memory service is busy. Trying again shortly.' : 'Updating your memory summary…');
        else if (data.status === 'credits') message('Automatic updates are waiting for an available Media credit.');
        else if (!data.request && status.textContent === 'Updating your memory summary…') message('');
        clearTimeout(poll);
        if (working) poll = setTimeout(refresh, 2000);
    }

    async function refresh() {
        try { render(await request()); }
        catch (error) {
            message(error.message);
            if (!state) $('memoryDocument').textContent = error.message;
        }
    }

    function toText(sections) {
        return sections.map(section => '## ' + section.heading + '\n\n' + section.paragraphs.join('\n\n')).join('\n\n');
    }

    function readEditor(text) {
        const headings = text.split(/^##\s+(.+)$/m);
        if (headings.length === 1) {
            const paragraphs = text.trim().split(/\n\s*\n/).filter(Boolean);
            return paragraphs.length ? [{ heading: 'About you', paragraphs }] : [];
        }
        if (headings[0].trim()) throw new Error('Place the first paragraph under a heading.');
        const sections = [];
        for (let i = 1; i < headings.length; i += 2) {
            sections.push({ heading: headings[i].trim(), paragraphs: headings[i + 1].trim().split(/\n\s*\n/).filter(Boolean) });
        }
        return sections;
    }

    async function mutate(method, body) {
        if (busy) return false;
        busy = true;
        try {
            render(await request(method, { version: state.version, ...body }));
            return true;
        } finally { busy = false; }
    }

    $('managePrivacy').onclick = () => {
        if (!state) return;
        menu.open = false;
        $('memoryEnabled').checked = state.enabled;
        $('allowAI').checked = state.hasConsent;
        $('allowAI').disabled = !state.eligible;
        $('automaticMemory').checked = state.automatic;
        $('automaticMemory').disabled = !state.eligible;
        $('scanHistory').checked = false;
        $('historyChoice').hidden = !state.mayScanHistory || !state.eligible;
        $('memorySchedule').textContent = 'Checks for new information after ' + state.intervalHours + ' hours or ' + state.requestThreshold + ' chat requests.';
        $('privacyUsage').textContent = state.credits + ' Media credits charged for memory processing. ' +
            (state.lastOptimizedAt ? 'Last optimization ' + new Date(state.lastOptimizedAt).toLocaleString() + '.' : '');
        $('privacyStatus').textContent = '';
        $('privacyDialog').showModal();
    };
    $('closePrivacy').onclick = () => $('privacyDialog').close();
    $('privacyForm').onsubmit = async event => {
        event.preventDefault();
        const enabled = $('memoryEnabled').checked;
        const allowed = !$('allowAI').disabled && $('allowAI').checked;
        try {
            const automatic = enabled && allowed && $('automaticMemory').checked;
            if ($('scanHistory').checked && !automatic) throw new Error('Enable automatic updates to include earlier conversations.');
            if (await mutate('PATCH', { enabled, ...(state.eligible ? { allowAI: allowed, automatic,
                scanHistory: !$('historyChoice').hidden && $('scanHistory').checked } : {}) })) {
                $('privacyDialog').close();
                message('Memory preferences saved.');
            }
        } catch (error) { $('privacyStatus').textContent = error.message; }
    };

    $('editMemory').onclick = () => {
        if (!state) return;
        menu.open = false;
        editVersion = state.version;
        $('memoryText').value = toText(state.sections);
        $('memoryEdit').hidden = false;
        $('memoryDocument').hidden = true;
        $('editStatus').textContent = '';
        $('memoryText').focus();
    };
    $('cancelEdit').onclick = () => {
        $('memoryEdit').hidden = true;
        $('memoryDocument').hidden = false;
    };
    $('memoryEdit').onsubmit = async event => {
        event.preventDefault();
        try {
            if (await mutate('PATCH', { sections: readEditor($('memoryText').value), version: editVersion })) {
                $('cancelEdit').click();
                message('Memory summary saved.');
            }
        } catch (error) { $('editStatus').textContent = error.message; }
    };
    $('exportMemory').onclick = () => {
        if (!state) return;
        menu.open = false;
        const url = URL.createObjectURL(new Blob([toText(state.sections)], { type: 'text/plain;charset=utf-8' }));
        const link = document.createElement('a');
        link.href = url;
        link.download = 'GoldenoAI-memory.txt';
        link.click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
    };
    $('regenerateMemory').onclick = async () => {
        menu.open = false;
        try { await mutate('POST', { regenerate: true }); }
        catch (error) { message(error.message); }
    };
    $('deleteMemory').onclick = () => {
        if (!state) return;
        menu.open = false;
        $('deleteDialog').returnValue = '';
        $('deleteDialog').showModal();
    };
    $('deleteDialog').addEventListener('close', async () => {
        if ($('deleteDialog').returnValue !== 'confirm') return;
        try {
            if (await mutate('PATCH', { clear: true })) {
                $('cancelEdit').click();
                message('Memory deleted. Your original chats are still available.');
            }
        } catch (error) { message(error.message); }
    });
    $('memoryAsk').onsubmit = async event => {
        event.preventDefault();
        const input = $('memoryPrompt');
        const prompt = input.value.trim();
        if (!prompt) return;
        try { if (await mutate('POST', { prompt })) input.value = ''; }
        catch (error) { message(error.message); }
    };
    document.addEventListener('click', event => { if (!menu.contains(event.target)) menu.open = false; });
    document.addEventListener('keydown', event => {
        if (event.key === 'Escape' && menu.open) { menu.open = false; menu.querySelector('summary').focus(); }
    });
    window.addEventListener('focus', refresh);
    void refresh();
})();

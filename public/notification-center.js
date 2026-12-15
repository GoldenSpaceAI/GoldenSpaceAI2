(() => {
    const icons = {
        bell: '<path d="M18 8a6 6 0 0 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9M10 21h4"/>',
        security: '<path d="M12 22s7-3 7-9V5l-7-3-7 3v8c0 6 7 9 7 9Z"/><path d="m9 12 2 2 4-4"/>',
        usage: '<rect x="3" y="5" width="18" height="14" rx="3"/><path d="M3 10h18m-14 5h4"/>',
        announcement: '<path d="m4 10 12-5v14L4 14zm4 6 2 5m9-12 2-2m-2 8 2 2"/>',
        general: '<rect x="3" y="4" width="18" height="16" rx="3"/><path d="M7 9h10M7 13h7"/>',
        check: '<path d="m5 12 4 4L19 6"/>'
    };
    const groups = {
        security: new Set(['security', 'account', 'account_security', 'new_device', 'new_device_sign_in']),
        usage: new Set(['usage_limit', 'usage_warning', 'subscription', 'plan_limit', 'credit_warning']),
        announcement: new Set(['announcement', 'admin_announcement', 'product_announcement', 'product_update'])
    };
    const labels = { security: 'Security and account', usage: 'Subscription and usage',
        announcement: 'Announcement', general: 'General' };
    const empty = {
        all: ['You’re all caught up!', 'Your GoldenoAI updates will appear here.', 'bell'],
        unread: ['No unread notifications.', 'You’re up to date with everything.', 'check'],
        announcements: ['No announcements yet.', 'New GoldenoAI updates will appear here.', 'announcement']
    };
    const prettyDate = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });

    function category(row) {
        if (row.category == null) return 'announcement'; // Guest feed consists of site broadcasts.
        const key = String(row.category).toLowerCase();
        return Object.keys(groups).find(group => groups[group].has(key)) || 'general';
    }

    function node(tag, className, text) {
        const el = document.createElement(tag);
        if (className) el.className = className;
        if (text != null) el.textContent = text;
        return el;
    }

    function icon(name) {
        const el = node('span', 'notification-icon');
        el.setAttribute('aria-hidden', 'true');
        el.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round">' +
            icons[name] + '</svg>';
        return el;
    }

    function preview(message) {
        const flat = message.replace(/\s+/g, ' ').trim();
        if (flat.length <= 180 && message.split('\n').length <= 3) return message;
        const cut = flat.slice(0, 177);
        return (cut.length < flat.length ? cut.replace(/\s+\S*$/, '') : cut) + '…';
    }

    function connect(dialog, { request, openSettings, scope }) {
        const list = dialog.querySelector('#notificationList');
        const tabs = [...dialog.querySelectorAll('[role="tab"]')];
        const closeButton = dialog.querySelector('[data-notice-close]');
        const count = dialog.querySelector('#notificationCount');
        const markAll = dialog.querySelector('[data-notice-read-all]');
        const status = dialog.querySelector('[data-notice-status]');
        const expanded = new Set();
        let items = [];
        let unread = 0;
        let active = 'all';
        let requiresLogin = false;
        let loaded = false;
        let failed = false;
        let busy = false;
        let loadVersion = 0;
        let currentScope = scope();
        let opener;
        let pointerOnBackdrop = false;

        function action(label, callback, actionId) {
            const button = node('button', 'notification-row-action', label);
            button.type = 'button';
            button.dataset.noticeAction = actionId;
            button.addEventListener('click', callback);
            return button;
        }

        function card(row) {
            const type = category(row);
            const el = node('article', 'notification-item' + (row.readAt ? '' : ' unread'));
            el.dataset.noticeId = row.id;
            el.dataset.category = type;
            const body = node('div', 'notification-content');
            const metadata = node('div', 'notification-meta');
            metadata.append(node('span', 'notification-category', labels[type]));
            const date = new Date(row.createdAt || '');
            if (Number.isFinite(date.getTime())) {
                const time = node('time', '', prettyDate.format(date));
                time.dateTime = date.toISOString();
                metadata.append(time);
            }
            const heading = node('h3', 'notification-item-title', row.title || 'GoldenoAI update');
            if (!row.readAt) {
                const dot = node('span', 'notification-unread-dot');
                dot.setAttribute('role', 'img');
                dot.setAttribute('aria-label', 'Unread');
                heading.append(dot);
            }
            body.append(metadata, heading);
            const message = String(row.message || '');
            const intro = preview(message);
            const isExpanded = expanded.has(row.id);
            const description = node('p', 'notification-message', isExpanded ? message : intro);
            description.id = 'notification-message-' + row.id;
            body.append(description);
            const actions = node('div', 'notification-row-actions');
            if (intro !== message) {
                const toggle = action(isExpanded ? 'Show less' : (type === 'announcement' ? 'View details' : 'Read more'), () => {
                    if (expanded.has(row.id)) expanded.delete(row.id);
                    else expanded.add(row.id);
                    render();
                }, 'expand');
                toggle.setAttribute('aria-expanded', String(isExpanded));
                toggle.setAttribute('aria-controls', description.id);
                actions.append(toggle);
            }
            if (type === 'usage') {
                const plan = node('a', 'notification-row-action', 'View plan');
                plan.href = '/my-plan';
                plan.dataset.noticeAction = 'plan';
                actions.append(plan);
            }
            if (type === 'security') actions.append(action('Account settings', () => {
                close();
                openSettings();
            }, 'settings'));
            if (!row.readAt) {
                const read = action('Mark as read', () => markRead([row.id]), 'read');
                read.disabled = busy;
                actions.append(read);
            }
            if (actions.childElementCount) body.append(actions);
            el.append(icon(type), body);
            return el;
        }

        function render() {
            const focused = document.activeElement;
            const focusedId = list.contains(focused) ? focused.closest('[data-notice-id]')?.dataset.noticeId : null;
            const focusedAction = focusedId ? focused.dataset.noticeAction : null;
            const scroll = list.scrollTop;
            count.textContent = String(unread);
            count.setAttribute('aria-label', unread + ' unread');
            markAll.disabled = busy || !unread || requiresLogin;
            document.querySelectorAll('.notification-badge').forEach(badge => {
                badge.hidden = unread < 1;
                badge.textContent = unread > 9 ? '9+' : String(unread);
                badge.closest('.notification-trigger')?.setAttribute('aria-label', unread ? 'Notifications, ' + unread + ' unread' : 'Notifications');
            });
            if (!dialog.open) return;
            const selected = tabs.find(tab => tab.dataset.noticeTab === active);
            list.setAttribute('aria-labelledby', selected.id);
            list.setAttribute('aria-busy', String(!loaded && !failed));
            const rows = items.filter(row => active === 'all' ||
                (active === 'unread' ? !row.readAt : category(row) === 'announcement'));
            if (rows.length) {
                list.replaceChildren(...rows.map(card));
            } else {
                const [title, body, name] = requiresLogin
                    ? ['Sign in for account notifications', 'Sign in to receive and view account notifications.', 'bell']
                    : failed && !loaded ? ['Notifications couldn’t load', 'Try again to check for updates.', 'bell']
                    : !loaded ? ['Loading notifications…', '', 'bell'] : empty[active];
                const placeholder = node('div', 'notification-empty');
                placeholder.append(icon(name), node('h3', '', title));
                if (body) placeholder.append(node('p', '', body));
                if (failed && !loaded) placeholder.append(action('Try again', refresh, 'retry'));
                list.replaceChildren(placeholder);
            }
            list.scrollTop = scroll;
            if (focusedId && focusedAction) {
                const next = [...list.querySelectorAll('[data-notice-action]')].find(el =>
                    !el.disabled && el.dataset.noticeAction === focusedAction &&
                    el.closest('[data-notice-id]')?.dataset.noticeId === focusedId);
                (next || selected).focus({ preventScroll: true });
            } else if (focused === markAll && markAll.disabled) {
                selected.focus({ preventScroll: true });
            }
        }

        function syncScope() {
            const next = scope();
            if (currentScope === next) return;
            currentScope = next;
            loadVersion++;
            busy = false;
            loaded = false;
            failed = false;
            unread = 0;
            items = [];
            expanded.clear();
            status.textContent = '';
            render();
        }

        async function refresh() {
            syncScope();
            if (busy) return;
            const version = ++loadVersion;
            try {
                const response = await request('/api/notifications', { method: 'GET', cache: 'no-store' });
                const data = await response.json();
                if (version !== loadVersion) return;
                if (!response.ok || data.ok === false) throw new Error();
                items = Array.isArray(data.notifications) ? data.notifications : [];
                unread = Number.isFinite(data.unread) ? Math.max(0, data.unread) : items.filter(item => !item.readAt).length;
                requiresLogin = !!data.requiresLogin;
                loaded = true;
                failed = false;
                render();
            } catch (_) {
                if (version !== loadVersion) return;
                failed = true;
                status.textContent = loaded ? 'Couldn’t refresh notifications. Showing your last update.' : '';
                render();
            }
        }

        async function markRead(ids) {
            syncScope();
            if (busy) return;
            busy = true;
            const operationVersion = ++loadVersion;
            status.textContent = '';
            const previous = items;
            const previousUnread = unread;
            const readAt = new Date().toISOString();
            let changed = 0;
            items = items.map(row => {
                if (row.readAt || (ids.length && !ids.includes(row.id))) return row;
                changed++;
                return { ...row, readAt };
            });
            unread = ids.length ? Math.max(0, unread - changed) : 0;
            render();
            try {
                const response = await request('/api/notifications/read', {
                    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ids })
                });
                if (!response.ok || (await response.json()).ok === false) throw new Error();
                if (operationVersion !== loadVersion) return;
                status.textContent = ids.length ? 'Notification marked as read.' : 'All notifications marked as read.';
            } catch (_) {
                if (operationVersion !== loadVersion) return;
                items = previous;
                unread = previousUnread;
                status.textContent = 'Couldn’t mark notifications as read. Try again.';
            } finally {
                if (operationVersion === loadVersion) {
                    busy = false;
                    render();
                }
            }
        }

        function select(tab, focus = false) {
            const changed = active !== tab.dataset.noticeTab;
            active = tab.dataset.noticeTab;
            tabs.forEach(item => {
                item.setAttribute('aria-selected', String(item === tab));
                item.tabIndex = item === tab ? 0 : -1;
            });
            list.scrollTop = 0;
            render();
            if (changed && !matchMedia('(prefers-reduced-motion: reduce)').matches) {
                list.animate([{ opacity: .65 }, { opacity: 1 }], { duration: 125 });
            }
            if (focus) tab.focus({ preventScroll: true });
        }

        function open(trigger) {
            if (dialog.open) return;
            syncScope();
            opener = trigger || document.activeElement;
            opener?.setAttribute('aria-expanded', 'true');
            dialog.showModal();
            document.documentElement.classList.add('notifications-open');
            status.textContent = '';
            select(tabs[0]);
            closeButton.focus({ preventScroll: true });
            refresh();
        }

        function close() {
            if (!dialog.open) return;
            dialog.close();
            document.documentElement.classList.remove('notifications-open');
            opener?.setAttribute('aria-expanded', 'false');
            if (opener?.isConnected) opener.focus({ preventScroll: true });
        }

        closeButton.addEventListener('click', close);
        dialog.addEventListener('cancel', event => { event.preventDefault(); close(); });
        dialog.addEventListener('pointerdown', event => { pointerOnBackdrop = event.target === dialog; });
        dialog.addEventListener('click', event => {
            if (pointerOnBackdrop && event.target === dialog) close();
            pointerOnBackdrop = false;
        });
        markAll.addEventListener('click', () => markRead([]));
        tabs.forEach((tab, index) => {
            tab.addEventListener('click', () => select(tab));
            tab.addEventListener('keydown', event => {
                const next = { ArrowLeft: (index + tabs.length - 1) % tabs.length, ArrowRight: (index + 1) % tabs.length,
                    Home: 0, End: tabs.length - 1 }[event.key];
                if (next === undefined) return;
                event.preventDefault();
                select(tabs[next], true);
            });
        });
        dialog.addEventListener('keydown', event => {
            if (event.key !== 'Tab') return;
            const focusable = [...dialog.querySelectorAll('button:not(:disabled), a[href], [tabindex="0"]')]
                .filter(el => el.tabIndex >= 0 && el.getClientRects().length);
            const first = focusable[0];
            const last = focusable.at(-1);
            if (event.shiftKey ? document.activeElement === first : document.activeElement === last) {
                event.preventDefault();
                (event.shiftKey ? last : first)?.focus();
            }
        });

        return { open, close, refresh };
    }

    window.GoldenoNotifications = { connect };
})();

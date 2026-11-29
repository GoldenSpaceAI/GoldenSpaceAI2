'use strict';

const crypto = require('node:crypto');

const SCOPE = 'https://www.googleapis.com/auth/gmail.readonly';
const SEND_SCOPE = 'https://www.googleapis.com/auth/gmail.send';
const STATE_COOKIE = '__Host-goldeno-gmail-state';
const COOKIE_OPTIONS = { httpOnly: true, secure: true, sameSite: 'lax', path: '/' };

function mountGmailConnector(app, { getUser, origin, fetcher = fetch, env = process.env }) {
    const pending = new Map();
    const connections = new Map();
    const replies = new Map();
    const clientId = env.STUDIO_GMAIL_CLIENT_ID;
    const clientSecret = env.STUDIO_GMAIL_CLIENT_SECRET;
    const allowed = new Set(String(env.STUDIO_GMAIL_BETA_EMAILS || '').toLowerCase().split(',').map(email => email.trim()).filter(Boolean));
    const redirectUri = origin + '/api/studio/gmail/callback';

    function prune(map) {
        for (const [key, value] of map) if (value.expires <= Date.now()) map.delete(key);
    }

    app.use('/api/studio/gmail', (req, res, next) => {
        res.set('Cache-Control', 'no-store');
        res.set('Referrer-Policy', 'no-referrer');
        const user = getUser(req);
        if (!user?.id) return res.status(401).json({ error: 'Sign in to use Gmail.' });
        if (!clientId || !clientSecret || !allowed.has(String(user.email || '').toLowerCase())) {
            return res.status(404).json({ error: 'The Gmail connector is currently in private beta.' });
        }
        if (req.method !== 'GET' && (!req.is('application/json') || (req.get('Origin') && req.get('Origin') !== origin) ||
            (req.get('Sec-Fetch-Site') && req.get('Sec-Fetch-Site') !== 'same-origin'))) {
            return res.status(403).json({ error: 'Open the Gmail connector from Studio.' });
        }
        prune(pending);
        prune(connections);
        prune(replies);
        req.gmailOwner = String(user.id);
        next();
    });

    app.get('/api/studio/gmail/status', (req, res) => res.json({ connected: connections.has(req.gmailOwner) }));

    app.post('/api/studio/gmail/connect', (req, res) => {
        if (pending.size >= 500) return res.status(429).json({ error: 'Please try connecting again shortly.' });
        const state = crypto.randomBytes(32).toString('base64url');
        const verifier = crypto.randomBytes(48).toString('base64url');
        const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
        const raw = typeof req.body?.returnTo === 'string' ? req.body.returnTo : '';
        const returnTo = /^\/studio\/chat(?:\?[^\r\n#]{0,1200})?$/.test(raw) ? raw : '/studio/chat';
        pending.set(state, { owner: req.gmailOwner, verifier, returnTo, expires: Date.now() + 600000 });
        res.cookie(STATE_COOKIE, state, { ...COOKIE_OPTIONS, maxAge: 600000 });
        const params = new URLSearchParams({
            client_id: clientId, redirect_uri: redirectUri, response_type: 'code', scope: [SCOPE, SEND_SCOPE].join(' '),
            state, code_challenge: challenge, code_challenge_method: 'S256', prompt: 'select_account'
        });
        return res.json({ url: 'https://accounts.google.com/o/oauth2/v2/auth?' + params });
    });

    app.get('/api/studio/gmail/callback', async (req, res) => {
        const state = req.query.state;
        const attempt = typeof state === 'string' && pending.get(state);
        if (!attempt || attempt.owner !== req.gmailOwner || state !== req.cookies?.[STATE_COOKIE]) {
            return res.status(400).send('This Gmail connection attempt expired. Return to Studio and try again.');
        }
        pending.delete(state);
        res.clearCookie(STATE_COOKIE, COOKIE_OPTIONS);
        let result = 'error';
        if (typeof req.query.code === 'string' && req.query.code.length <= 4096) {
            try {
                const response = await fetcher('https://oauth2.googleapis.com/token', {
                    method: 'POST', signal: AbortSignal.timeout(12000),
                    body: new URLSearchParams({
                        code: req.query.code, client_id: clientId, client_secret: clientSecret,
                        redirect_uri: redirectUri, grant_type: 'authorization_code', code_verifier: attempt.verifier
                    })
                });
                const token = await response.json();
                if (response.ok && typeof token.access_token === 'string' && String(token.scope || '').split(/\s+/).includes(SCOPE)) {
                    connections.set(req.gmailOwner, { token: token.access_token, canSend: String(token.scope).split(/\s+/).includes(SEND_SCOPE), expires: Date.now() + Math.min(3600, Number(token.expires_in) || 0) * 1000 });
                    result = 'connected';
                }
            } catch (_) {}
        }
        const back = new URL(attempt.returnTo, origin);
        back.searchParams.set('gmail', result);
        return res.redirect(303, back.pathname + back.search);
    });

    async function gmailRequest(req, res, endpoint) {
        const connection = connections.get(req.gmailOwner);
        if (!connection) {
            res.status(409).json({ error: 'Connect Gmail again to continue.' });
            return null;
        }
        try {
            const response = await fetcher('https://gmail.googleapis.com/gmail/v1/users/me/' + endpoint, {
                headers: { Authorization: 'Bearer ' + connection.token }, signal: AbortSignal.timeout(12000)
            });
            if (response.ok) return await response.json();
            if (response.status === 401) {
                if (connections.get(req.gmailOwner) === connection) connections.delete(req.gmailOwner);
                res.status(409).json({ error: 'Your Gmail connection expired. Connect again to continue.' });
                return null;
            }
        } catch (_) {}
        res.status(502).json({ error: 'Could not read Gmail. Try again shortly.' });
        return null;
    }

    app.post('/api/studio/gmail/search', async (req, res) => {
        const query = typeof req.body?.query === 'string' ? req.body.query.trim() : '';
        if (!query || query.length > 250) return res.status(400).json({ error: 'Enter a search up to 250 characters.' });
        const data = await gmailRequest(req, res, 'threads?' + new URLSearchParams({ q: query, maxResults: '12' }));
        if (!data) return;
        return res.json({ threads: (data.threads || []).map(({ id, snippet }) => ({ id, snippet })) });
    });

    app.post('/api/studio/gmail/import', async (req, res) => {
        const id = req.body?.id;
        if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(id)) return res.status(400).json({ error: 'Choose a Gmail thread.' });
        const data = await gmailRequest(req, res, 'threads/' + encodeURIComponent(id) + '?format=full');
        if (!data) return;
        let subject = 'Gmail thread';
        const messages = (data.messages || []).slice(-20).map(message => {
            const header = name => (message.payload?.headers || []).find(item => item.name.toLowerCase() === name)?.value || '';
            subject = header('subject') || subject;
            return ['From: ' + header('from'), 'Date: ' + header('date'), plainEmail(message.payload) || '[No plain text available]'].join('\n');
        });
        return res.json({ name: subject.slice(0, 120), text: messages.join('\n\n---\n\n').slice(0, 40000) });
    });

    app.post('/api/studio/gmail/reply/preview', async (req, res) => {
        const id = req.body?.id;
        const body = typeof req.body?.body === 'string' ? req.body.body.trim() : '';
        if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(id) || !body || body.length > 12000) {
            return res.status(400).json({ error: 'Choose a thread and enter a reply of up to 12,000 characters.' });
        }
        const connection = connections.get(req.gmailOwner);
        if (!connection?.canSend) return res.status(409).json({ error: 'Reconnect Gmail and allow sending replies.' });
        const data = await gmailRequest(req, res, 'threads/' + encodeURIComponent(id) + '?format=metadata');
        if (!data) return;
        if (connections.get(req.gmailOwner) !== connection) return res.status(409).json({error:'Reconnect Gmail.'});
        const original = (data.messages || []).slice().reverse().find(message =>
            Array.isArray(message.labelIds) && !message.labelIds.some(label => ['SENT','DRAFT','TRASH','SPAM'].includes(label)));
        const header = name => (original?.payload?.headers || []).find(h => h.name.toLowerCase() === name)?.value || '';
        const address = header('reply-to') || header('from');
        const recipient = address.match(/<([^<>]+)>\s*$/)?.[1] || address.trim();
        const messageId = header('message-id').trim();
        const subject = header('subject').trim();
        if (!/^[A-Z0-9.!#$%&'*+/=?^_\x60{|}~-]+@[A-Z0-9.-]+\.[A-Z]{2,}$/i.test(recipient) ||
            !/^<[^<>\s]+@[^<>\s]+>$/.test(messageId) || /[\x00-\x1f\x7f]/.test(subject) ||
            subject.length > 160 || messageId.length > 250 || recipient.length > 254) {
            return res.status(422).json({ error: 'Open this thread in Gmail to reply.' });
        }
        if (replies.size >= 500) return res.status(429).json({error:'Try again shortly.'});
        const confirmation = crypto.randomBytes(32).toString('base64url');
        replies.set(confirmation, {owner:req.gmailOwner, connection, id, recipient, subject, messageId, body, expires:Date.now()+120000});
        return res.json({ confirmation, recipient, subject, body });
    });

    app.post('/api/studio/gmail/compose/preview', (req, res) => {
        const connection = connections.get(req.gmailOwner);
        if (!connection?.canSend) return res.status(409).json({ error: 'Reconnect Gmail and allow sending.' });
        const field = name => typeof req.body?.[name] === 'string' ? req.body[name].trim() : '';
        const recipient = field('recipient'), subject = field('subject'), body = field('body');
        if (!/^[A-Z0-9.!#$%&'*+/=?^_\x60{|}~-]+@[A-Z0-9.-]+\.[A-Z]{2,}$/i.test(recipient) ||
            recipient.length > 254 || !subject || subject.length > 160 || /[\x00-\x1f\x7f]/.test(subject) ||
            !body || body.length > 12000) {
            return res.status(400).json({ error: 'Enter one email address, a subject, and a message.' });
        }
        if (replies.size >= 500) return res.status(429).json({ error: 'Try again shortly.' });
        const confirmation = crypto.randomBytes(32).toString('base64url');
        replies.set(confirmation, { owner:req.gmailOwner, connection, recipient, subject, body, expires:Date.now()+120000 });
        return res.json({ confirmation, recipient, subject, body });
    });

    app.post('/api/studio/gmail/reply/send', async (req, res) => {
        const key = req.body?.confirmation;
        const reply = typeof key === 'string' && replies.get(key);
        const connection = connections.get(req.gmailOwner);
        if (!reply || reply.owner !== req.gmailOwner || reply.connection !== connection) {
            return res.status(409).json({ error: 'Review your reply again before sending.' });
        }
        replies.delete(key);
        const subject = '=?UTF-8?B?' + Buffer.from(reply.subject).toString('base64') + '?=';
        const encodedBody = Buffer.from(reply.body).toString('base64').match(/.{1,76}/g).join('\r\n');
        const raw = Buffer.from([
            'To: ' + reply.recipient, 'Subject: ' + subject,
            ...(reply.messageId ? ['In-Reply-To: ' + reply.messageId, 'References: ' + reply.messageId] : []),
            'MIME-Version: 1.0',
            'Content-Type: text/plain; charset=UTF-8', 'Content-Transfer-Encoding: base64', '', encodedBody
        ].join('\r\n')).toString('base64url');
        try {
            const response = await fetcher('https://gmail.googleapis.com/gmail/v1/users/me/messages/send', {
                method:'POST', signal:AbortSignal.timeout(12000),
                headers:{Authorization:'Bearer '+connection.token,'Content-Type':'application/json'},
                body:JSON.stringify(reply.id ? {threadId:reply.id,raw} : {raw})
            });
            if (response.ok) return res.json({ok:true});
            return res.status(502).json({error:'Gmail did not confirm the send. Check Sent in Gmail before trying again.'});
        } catch (_) {
            return res.status(502).json({error:'Gmail did not confirm the send. Check Sent in Gmail before trying again.'});
        }
    });

    app.post('/api/studio/gmail/disconnect', async (req, res) => {
        const connection = connections.get(req.gmailOwner);
        connections.delete(req.gmailOwner);
        for (const [key, reply] of replies) if (reply.owner === req.gmailOwner) replies.delete(key);
        for (const [state, attempt] of pending) if (attempt.owner === req.gmailOwner) pending.delete(state);
        res.clearCookie(STATE_COOKIE, COOKIE_OPTIONS);
        let revoked = false;
        if (connection) {
            try {
                const result = await fetcher('https://oauth2.googleapis.com/revoke', {
                    method: 'POST', signal: AbortSignal.timeout(5000), body: new URLSearchParams({ token: connection.token })
                });
                revoked = result.ok;
            } catch (_) {}
        }
        return res.json({ ok: true, revoked });
    });
}

function plainEmail(part) {
    if (!part || part.filename || part.headers?.some(h => h.name.toLowerCase() === 'content-disposition' && /^attachment/i.test(h.value))) return '';
    if (part.mimeType === 'text/plain' && typeof part.body?.data === 'string') {
        return Buffer.from(part.body.data.slice(0, 72000), 'base64url').toString('utf8').slice(0, 40000);
    }
    return (part.parts || []).map(plainEmail).filter(Boolean).join('\n').slice(0, 40000);
}

module.exports = { mountGmailConnector };

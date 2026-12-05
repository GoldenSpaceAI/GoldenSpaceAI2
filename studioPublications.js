'use strict';

const crypto = require('crypto');
const { checkGame, contactInfo } = require('./studioGameSafety');

const MAX_HTML_BYTES = 1024 * 1024;
const MAX_ACTIVE = 10;
const PUBLICATION_FEE = 30;
const LINK_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const GALLERY_PAGE_SIZE = 30;
const validId = id => /^[a-f0-9]{32}$/.test(String(id || ''));
const validSlug = slug => /^[a-f0-9]{32}\.[a-z0-9]{8,12}\.[a-f0-9]{32}$/.test(String(slug || ''));
const escape = value => String(value ?? '').replace(/[&<>"']/g, c => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
}[c]));

function problem(status, code, message) {
    return Object.assign(new Error(message), { status, code });
}

function validate(input) {
    const title = String(input?.title || '').replace(/\s+/g, ' ').trim();
    const description = String(input?.description || '').replace(/\s+/g, ' ').trim();
    const html = input?.html;
    if (!title || title.length > 110 || !description || description.length > 400) {
        throw problem(400, 'invalid_details', 'Enter a name of up to 110 characters and a description of up to 400 characters.');
    }
    if (typeof html !== 'string' || html.length < 30 || !/<(?:!doctype\s+html|html)[\s>]/i.test(html)) {
        throw problem(400, 'invalid_html', 'Open a complete game or HTML project before publishing.');
    }
    if (Buffer.byteLength(html, 'utf8') > MAX_HTML_BYTES) {
        throw problem(413, 'too_large', 'This game is too large to publish. The limit is 1 MB.');
    }
    return { title, description, html };
}

function creatorName(user) {
    const name = String(user.name || '').trim();
    const firstName = name.split(/\s+/)[0].slice(0, 40);
    return firstName && !contactInfo.test(name) && /^[\p{L}\p{M}][\p{L}\p{M}'’.-]*$/u.test(firstName)
        ? firstName : 'Studio creator';
}

function sign(value, secret) {
    return crypto.createHmac('sha256', secret).update('studio-game-link:' + value).digest('hex').slice(0, 32);
}

function newLink(secret) {
    if (!secret) throw problem(503, 'publishing_unavailable', 'Publishing is temporarily unavailable.');
    const expiresAt = new Date(Date.now() + LINK_TTL_MS);
    const key = crypto.randomBytes(16).toString('hex') + '.' + expiresAt.getTime().toString(36);
    return { slug: key + '.' + sign(key, secret), expiresAt };
}

function isExpiredLink(slug, secret) {
    if (!secret || !validSlug(slug)) return false;
    const [id, timestamp, signature] = slug.split('.');
    return parseInt(timestamp, 36) <= Date.now() &&
        crypto.timingSafeEqual(Buffer.from(signature, 'hex'), Buffer.from(sign(id + '.' + timestamp, secret), 'hex'));
}

function metadata(row) {
    return {
        id: row.id,
        title: row.title,
        description: row.description,
        active: !!row.slug,
        revision: row.revision,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
        expiresAt: row.expires_at || null,
        path: row.slug ? '/play/' + row.slug : null
    };
}

const draftFields = `d.id,d.title,d.description,d.revision,d.created_at,d.updated_at,
    (d.html <> '') AS has_saved_code,p.slug,p.expires_at`;
const activeJoin = 'LEFT JOIN studio_game_links p ON p.game_id=d.id AND p.expires_at>clock_timestamp()';

function createPublicationsStore({ getPool, getSecret, review, charge, ensureUsers, withCreditWrite = task => task() }) {
    let schema;
    async function ready() {
        const pool = getPool();
        if (!pool) throw problem(503, 'storage_unavailable', 'Publishing storage is temporarily unavailable.');
        if (!schema) {
            schema = (async () => {
                if (ensureUsers && !(await ensureUsers())) throw new Error('Account storage unavailable');
                await pool.query(`
                    CREATE TABLE IF NOT EXISTS studio_publications (
                        id TEXT PRIMARY KEY CHECK (id ~ '^[a-f0-9]{32}$'),
                        owner_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                        title TEXT NOT NULL, html TEXT NOT NULL, active BOOLEAN NOT NULL DEFAULT FALSE,
                        revision INTEGER NOT NULL DEFAULT 1, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
                        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
                    );
                    ALTER TABLE studio_publications ADD COLUMN IF NOT EXISTS description TEXT NOT NULL DEFAULT '';
                    CREATE INDEX IF NOT EXISTS studio_publications_owner_idx
                        ON studio_publications(owner_id,active,updated_at DESC);
                    CREATE TABLE IF NOT EXISTS studio_game_links (
                        slug TEXT PRIMARY KEY,
                        game_id TEXT NOT NULL UNIQUE REFERENCES studio_publications(id) ON DELETE CASCADE,
                        creator_name TEXT NOT NULL,
                        expires_at TIMESTAMPTZ NOT NULL,
                        published_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
                    );
                    CREATE INDEX IF NOT EXISTS studio_game_links_expiry_idx ON studio_game_links(expires_at);
                    CREATE INDEX IF NOT EXISTS studio_game_links_published_idx ON studio_game_links(published_at DESC,slug);
                `);
            })().catch(error => { schema = null; throw error; });
        }
        await schema;
        return pool;
    }

    async function list(owner) {
        const pool = await ready();
        const { rows } = await pool.query(`SELECT ${draftFields} FROM studio_publications d
            ${activeJoin} WHERE d.owner_id=$1 ORDER BY (p.slug IS NOT NULL) DESC,d.updated_at DESC`, [owner]);
        return rows.map(row => ({ ...metadata(row), hasSavedCode: row.has_saved_code }));
    }

    async function save(user, input, id, publish) {
        if (id && !validId(id)) throw problem(404, 'not_found', 'Game not found.');
        const pool = await ready();
        const existing = id ? (await pool.query(`SELECT ${draftFields},d.html FROM studio_publications d
            ${activeJoin} WHERE d.id=$1 AND d.owner_id=$2`, [id, user.id])).rows[0] : null;
        if (id && !existing) throw problem(404, 'not_found', 'Game not found.');
        if (publish && existing?.slug) return metadata(existing);

        const data = validate({ ...input, html: input?.html ?? existing?.html });
        // Identical first-publish retries find the same private game. Active links
        // can only be changed using the separate update operation.
        const gameId = id || crypto.createHash('sha256')
            .update(JSON.stringify([user.id, data.html])).digest('hex').slice(0, 32);
        if (!id) {
            const prior = (await pool.query(`SELECT ${draftFields} FROM studio_publications d
                ${activeJoin} WHERE d.id=$1 AND d.owner_id=$2`, [gameId, user.id])).rows[0];
            if (prior?.slug) return metadata(prior);
            if (prior) throw problem(409, 'republish_required', 'This game is already saved. Republish it from Your games.');
        }
        if (publish) {
            const count = await countActive(pool, user.id);
            if (count >= MAX_ACTIVE) throw publicationLimit();
        }
        if (publish || existing?.slug) {
            const violation = checkGame(data);
            if (violation) throw problem(422, 'unsafe_game', violation);
            // The provider sees only the game and its public listing. A failed
            // review cannot make a public link or trigger a credit debit.
            if (!(await review(data))) {
                throw problem(422, 'unsafe_game', 'The safety review did not approve this game. Remove requests for personal information, harmful content, or features that access other sites.');
            }
        }

        const write = async () => {
            const client = await pool.connect();
            try {
                await client.query('BEGIN');
                const account = await client.query('SELECT id FROM users WHERE id=$1 FOR UPDATE', [user.id]);
                if (!account.rows.length) throw problem(401, 'login_required', 'Sign in to publish your game.');
                const row = (await client.query(`SELECT ${draftFields} FROM studio_publications d
                    ${activeJoin} WHERE d.id=$1 AND d.owner_id=$2`, [gameId, user.id])).rows[0];
                if (publish && row?.slug) {
                    await client.query('ROLLBACK');
                    return metadata(row);
                }
                if ((!id && row) || (id && (!row || row.revision !== existing.revision))) {
                    throw problem(409, 'game_changed', 'The game changed during review. Reopen publishing and try again.');
                }
                if (!publish && row.slug !== existing.slug) {
                    throw problem(409, 'game_changed', 'The game link changed. Reopen publishing and try again.');
                }
                if (publish && await countActive(client, user.id) >= MAX_ACTIVE) throw publicationLimit();

                const fields = 'id,title,description,revision,created_at,updated_at';
                const { rows } = row
                    ? await client.query(`UPDATE studio_publications SET title=$3,description=$4,html=$5,
                        revision=revision+1,updated_at=NOW() WHERE id=$1 AND owner_id=$2 RETURNING ${fields}`,
                        [gameId, user.id, data.title, data.description, data.html])
                    : await client.query(`INSERT INTO studio_publications (id,owner_id,title,description,html,active)
                        VALUES ($1,$2,$3,$4,$5,FALSE) RETURNING ${fields}`, [gameId, user.id, data.title, data.description, data.html]);

                if (!publish) {
                    await client.query('COMMIT');
                    return metadata({ ...rows[0], slug: row.slug, expires_at: row.expires_at });
                }
                const { slug, expiresAt } = newLink(getSecret());
                await client.query('DELETE FROM studio_game_links WHERE game_id=$1 AND expires_at<=clock_timestamp()', [gameId]);
                await client.query(`INSERT INTO studio_game_links (slug,game_id,creator_name,expires_at)
                    VALUES ($1,$2,$3,$4)`, [slug, gameId, creatorName(user), expiresAt]);
                await charge(client, user.id, PUBLICATION_FEE, async () => {
                    const result = await pool.query('SELECT 1 FROM studio_game_links WHERE slug=$1', [slug]);
                    return !!result.rows.length;
                });
                return metadata({ ...rows[0], slug, expires_at: expiresAt });
            } catch (error) {
                await client.query('ROLLBACK').catch(() => {});
                throw error;
            } finally {
                client.release();
            }
        };
        return publish ? withCreditWrite(write) : write();
    }

    async function countActive(db, owner) {
        const { rows } = await db.query(`SELECT COUNT(*) AS total FROM studio_game_links p
            JOIN studio_publications d ON d.id=p.game_id WHERE d.owner_id=$1 AND p.expires_at>clock_timestamp()`, [owner]);
        return Number(rows[0].total);
    }

    function publicationLimit() {
        return problem(409, 'publication_limit', 'You can have up to 10 public games. Unpublish one or wait for a link to expire.');
    }

    async function unpublish(owner, id) {
        if (!validId(id)) throw problem(404, 'not_found', 'Game not found.');
        const pool = await ready(), client = await pool.connect();
        try {
            await client.query('BEGIN');
            await client.query('SELECT id FROM users WHERE id=$1 FOR UPDATE', [owner]);
            const { rows } = await client.query(`SELECT id,title,description,revision,created_at,updated_at
                FROM studio_publications WHERE id=$1 AND owner_id=$2`, [id, owner]);
            if (!rows.length) throw problem(404, 'not_found', 'Game not found.');
            await client.query('DELETE FROM studio_game_links WHERE game_id=$1', [id]);
            await client.query('COMMIT');
            return metadata(rows[0]);
        } catch (error) {
            await client.query('ROLLBACK').catch(() => {});
            throw error;
        } finally {
            client.release();
        }
    }

    async function read(slug, includeHtml = false) {
        if (!validSlug(slug)) return null;
        const pool = await ready();
        const { rows } = await pool.query(`SELECT p.slug,p.creator_name,p.expires_at,
            d.title,d.description,d.revision${includeHtml ? ',d.html' : ''} FROM studio_game_links p
            JOIN studio_publications d ON d.id=p.game_id WHERE p.slug=$1 AND p.expires_at>clock_timestamp()`, [slug]);
        return rows[0] || null;
    }

    async function browse(page) {
        const pool = await ready();
        const { rows } = await pool.query(`SELECT p.slug,p.creator_name,d.title,d.description
            FROM studio_game_links p JOIN studio_publications d ON d.id=p.game_id
            WHERE p.expires_at>clock_timestamp() ORDER BY p.published_at DESC,p.slug
            LIMIT $1 OFFSET $2`, [GALLERY_PAGE_SIZE + 1, (page - 1) * GALLERY_PAGE_SIZE]);
        return rows;
    }

    async function purgeExpired() {
        const pool = await ready();
        await pool.query('DELETE FROM studio_game_links WHERE expires_at<=clock_timestamp()');
    }

    return { list, save, unpublish, read, browse, purgeExpired };
}
function wrapper(row){
 const nonce=crypto.randomBytes(18).toString('base64'),title=escape(row.title),src='/play/'+row.slug+'/content?v='+Number(row.revision);
 const creator=escape(row.creator_name),description=escape(row.description);
 const html=`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><meta name="color-scheme" content="dark"><title>${title} · GoldenoAI</title><meta property="og:type" content="website"><meta property="og:title" content="${title} · GoldenoAI"><meta property="og:description" content="${description}"><meta property="og:url" content="https://goldenoai.com/play/${row.slug}"><meta name="twitter:card" content="summary"><style nonce="${nonce}">*{box-sizing:border-box}html,body{height:100%;margin:0}body{background:#0b0e14;color:#f7f5ee;font:14px/1.5 system-ui,-apple-system,sans-serif;display:flex;flex-direction:column}header{min-height:66px;display:flex;align-items:center;justify-content:space-between;gap:18px;padding:12px 22px;border-bottom:1px solid #ffffff16;background:#11151d}.identity{min-width:0}.identity strong{display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:65vw;font-size:15px}.identity a{font-size:11px;color:#c5a653;text-decoration:none}nav{display:flex;gap:8px}button{font:inherit;cursor:pointer;color:inherit;border:1px solid #ffffff24;background:#1c222d;padding:8px 12px;border-radius:10px}button:hover{border-color:#d4af37}main{flex:1;min-height:0}iframe{width:100%;height:100%;display:block;border:0;background:#090c12}footer{display:flex;align-items:center;justify-content:space-between;gap:14px;color:#f7f5ee;padding:12px 22px;border-top:1px solid #ffffff16;background:#11151d}footer strong{display:block;font-size:13px}footer small{display:block;font-size:10px;color:#939ba8;margin-top:2px}.build-cta{flex-shrink:0;display:inline-flex;align-items:center;justify-content:center;min-height:42px;text-decoration:none;color:#211806;background:#e0bd50;font-size:13px;font-weight:750;border-radius:10px;padding:10px 16px}.build-cta:hover{background:#f1ce60}@media(max-width:600px){header{padding:10px 12px;gap:8px}.identity strong{max-width:49vw}button{font-size:12px;padding:8px}footer{padding:10px 12px;gap:8px}footer strong{font-size:11px}footer small{font-size:9px}.build-cta{font-size:11px;padding:9px 11px}}@media(max-width:600px){body{height:100dvh}header,footer{flex-wrap:wrap}header{padding-top:max(10px,env(safe-area-inset-top))}footer{padding-bottom:max(10px,env(safe-area-inset-bottom))}header .identity{flex:1 1 125px}.identity strong{max-width:100%}nav button,.build-cta{min-height:44px}}</style></head><body><header><div class="identity"><strong>${title}</strong><a href="/games" id="made">By ${creator} · GoldenoAI Studio</a></div><nav><button id="restart">Restart</button><button id="fullscreen">Full screen</button></nav></header><main id="stage"><iframe id="game" title="${title}" sandbox="allow-scripts" credentialless referrerpolicy="no-referrer" src="${src}"></iframe></main><footer><div><strong id="builtBy">This game was built with GoldenoAI</strong><small id="caption">${description}</small></div><a class="build-cta" id="buildYours" href="/studio/chat?create=game" target="_blank" rel="noopener">Build yours now ↗</a></footer><script nonce="${nonce}">(()=>{const game=document.getElementById('game'),stage=document.getElementById('stage');document.getElementById('restart').onclick=()=>{game.src=game.getAttribute('src')};document.getElementById('fullscreen').onclick=()=>{if(stage.requestFullscreen)stage.requestFullscreen().catch(()=>{});else if(stage.webkitRequestFullscreen)stage.webkitRequestFullscreen()};try{if(localStorage.getItem('goldenspaceai_language')==='ar'){document.documentElement.lang='ar';document.documentElement.dir='rtl';document.getElementById('made').textContent='أُنشئت باستخدام استوديو جولدن سبيس';document.getElementById('restart').textContent='إعادة التشغيل';document.getElementById('fullscreen').textContent='ملء الشاشة';document.getElementById('builtBy').textContent='صُمّمت هذه اللعبة باستخدام جولدن سبيس';document.getElementById('buildYours').textContent='أنشئ لعبتك الآن ↗'}}catch(_){}})();</script></body></html>`;
 return {html,nonce};
}

function headers(res) {
    res.removeHeader('Access-Control-Allow-Origin');
    res.removeHeader('Access-Control-Allow-Credentials');
    res.set({
        'Cache-Control': 'no-store, max-age=0',
        'Referrer-Policy': 'no-referrer',
        'X-Content-Type-Options': 'nosniff',
        'X-DNS-Prefetch-Control': 'off',
        'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=(), hid=(), serial=(), clipboard-read=(), clipboard-write=(), display-capture=(), publickey-credentials-get=(), publickey-credentials-create=(), identity-credentials-get=()'
    });
}

const gamePolicy = [
    'sandbox allow-scripts', "default-src 'none'", "script-src 'unsafe-inline'", "style-src 'unsafe-inline'",
    'img-src data: blob:', 'media-src data: blob:', 'font-src data:',
    "connect-src 'none'", "worker-src 'none'", "frame-src 'none'", "object-src 'none'",
    "base-uri 'none'", "form-action 'none'", "frame-ancestors 'self'", "webrtc 'block'"
].join('; ');

// The document policy blocks resource loads. Block peer networking also in
// browsers that don't implement the CSP webrtc directive.
const gamePrelude = `<!doctype html><meta charset="utf-8"><script>
    (() => {
        for (const key of ['RTCPeerConnection', 'webkitRTCPeerConnection', 'RTCIceGatherer']) {
            Object.defineProperty(window, key, { value: undefined, writable: false, configurable: false });
        }
        const stop = Function.call.bind(Event.prototype.stopImmediatePropagation);
        const prevent = Function.call.bind(Event.prototype.preventDefault);
        const gameplayKey = /^(?:Arrow(?:Up|Down|Left|Right)|Enter|Escape|Tab| |[wasdWASD])$/;
        const matches = Function.call.bind(RegExp.prototype.test, gameplayKey);
        function blockEditing(event) {
            prevent(event);
            stop(event);
        }
        for (const type of ['beforeinput', 'paste', 'drop', 'compositionstart', 'compositionupdate', 'compositionend']) {
            window.addEventListener(type, blockEditing, true);
        }
        for (const type of ['keydown', 'keyup', 'keypress']) {
            window.addEventListener(type, event => {
                if (event.ctrlKey || event.metaKey || event.altKey || !matches(event.key)) stop(event);
            }, true);
        }
    })();
</script>`;

function publicPage(res, title, body, status = 200) {
    res.set('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'");
    return res.status(status).type('html').send(`<!doctype html><html lang="en"><meta charset="utf-8">
        <meta name="viewport" content="width=device-width,initial-scale=1"><title>${escape(title)} · GoldenoAI</title>
        <style>
            *{box-sizing:border-box}body{margin:0;background:#0b0e14;color:#f7f5ee;font:16px/1.55 system-ui}
            header,main{max-width:1120px;margin:auto;padding:24px}header{display:flex;justify-content:space-between;gap:16px}
            a{color:#efd16d}h1{font-size:clamp(2.1rem,6vw,4rem);line-height:1.08;margin:.3em 0}
            p{color:#bac2d1}span{color:#c5ad63;font-size:.88rem}h2{font-size:1.25rem;margin:0;overflow-wrap:anywhere}
            .grid{margin:28px 0;display:grid;grid-template-columns:repeat(auto-fit,minmax(min(245px,100%),1fr));gap:16px}
            article{display:flex;flex-direction:column;align-items:flex-start;gap:8px;background:#141925;border:1px solid #303847;padding:20px;border-radius:16px}
            article p{margin:0 0 8px;overflow-wrap:anywhere}article a{margin-top:auto;padding:6px 0}
            .pages{display:flex;gap:20px}
        </style>
        <header><a href="/">GoldenoAI</a><a href="/studio/chat?create=game">Create a game</a></header>
        <main>${body}</main></html>`);
}

function mountPublications(app, options) {
    const store = createPublicationsStore(options);
    const rate = new Map();
    const reviewsInFlight = new Set();
    function owner(req, res, write = false) {
        headers(res);
        if (write && (!/^application\/json(?:\s*;|$)/i.test(req.get('content-type') || '') || req.get('sec-fetch-site') === 'cross-site')) {
            res.status(403).json({ error: 'This request must come from Studio.', code: 'invalid_origin' });
            return null;
        }
        const origin = req.get('origin');
        if (origin) {
            let host;
            try { host = new URL(origin).host; } catch (_) {}
            if (host !== req.get('host')) {
                res.status(403).json({ error: 'This request must come from Studio.', code: 'invalid_origin' });
                return null;
            }
        }
        const user = options.getUser(req);
        if (!user?.id) {
            res.status(401).json({ error: 'Sign in to publish and manage game links.', code: 'login_required' });
            return null;
        }
        if (write) {
            const now = Date.now(), key = String(user.id), bucket = rate.get(key);
            if (bucket && now - bucket.time < 60000 && bucket.count >= 5) {
                res.status(429).json({ error: 'Please wait a minute before trying again.', code: 'rate_limit' });
                return null;
            }
            if (!bucket || now - bucket.time >= 60000) {
                if (rate.size >= 5000) rate.delete(rate.keys().next().value);
                rate.set(key, { time: now, count: 1 });
            } else bucket.count++;
        }
        return user;
    }

    function fail(res, error) {
        if (!error.status) console.error('Studio publishing:', error.message);
        res.status(error.status || 503).json({
            error: error.status ? error.message : 'Publishing is temporarily unavailable. Please try again.',
            code: error.code || 'publishing_unavailable'
        });
    }

    app.get('/api/studio/publications', async (req, res) => {
        const user = owner(req, res);
        if (!user) return;
        try {
            res.json({
                publications: await store.list(user.id), maxActive: MAX_ACTIVE,
                publishCredits: PUBLICATION_FEE, creatorName: creatorName(user)
            });
        } catch (error) { fail(res, error); }
    });
    const save = publish => async (req, res) => {
        const user = owner(req, res, true);
        if (!user) return;
        if (reviewsInFlight.has(user.id)) {
            return fail(res, problem(409, 'review_pending', 'A game safety review is already running.'));
        }
        reviewsInFlight.add(user.id);
        try {
            const publication = await store.save(user, req.body, req.params.id, publish);
            res.status(publish ? 201 : 200).json({ publication });
        } catch (error) { fail(res, error); }
        finally { reviewsInFlight.delete(user.id); }
    };
    app.post('/api/studio/publications', save(true));
    app.post('/api/studio/publications/:id/publish', save(true));
    app.put('/api/studio/publications/:id', save(false));
    app.delete('/api/studio/publications/:id', async (req, res) => {
        const user = owner(req, res, true);
        if (!user) return;
        try { res.json({ publication: await store.unpublish(user.id, req.params.id) }); }
        catch (error) { fail(res, error); }
    });

    app.get(['/games', '/game'], async (req, res) => {
        headers(res);
        const page = Number(req.query.page || 1);
        if (!Number.isSafeInteger(page) || page < 1 || page > 1000) return res.redirect('/games');
        try {
            const rows = await store.browse(page);
            const games = rows.slice(0, GALLERY_PAGE_SIZE).map(game => `<article>
                <h2>${escape(game.title)}</h2><span>By ${escape(game.creator_name)}</span>
                <p>${escape(game.description)}</p><a href="/play/${escape(game.slug)}">Play game ↗</a></article>`).join('');
            return publicPage(res, 'Games', `<h1>GoldenoAI Games</h1><p>Play games made by creators in GoldenoAI Studio.</p>
                ${games ? '<div class="grid">' + games + '</div>' : '<p>No games on this page yet.</p>'}
                <nav class="pages" aria-label="Gallery pages">
                ${page > 1 ? `<a href="/games?page=${page - 1}">Previous</a>` : ''}
                ${page < 1000 && rows.length > GALLERY_PAGE_SIZE ? `<a href="/games?page=${page + 1}">Next</a>` : ''}</nav>`);
        } catch (error) {
            console.error('Games gallery:', error.message);
            return publicPage(res, 'Games unavailable', '<h1>Games are temporarily unavailable</h1><p>Please try again shortly.</p>', 503);
        }
    });

    app.get('/play/:id', async (req, res) => {
        headers(res);
        res.set('X-Robots-Tag', 'noindex, nofollow');
        const id = req.params.id;
        if (isExpiredLink(id, options.getSecret())) {
            return publicPage(res, 'Game expired',
                '<h1>This game has expired</h1><p>Public game links last 30 days. If the creator republishes this game, it will have a new link.</p><a href="/games">Browse games</a>', 410);
        }
        try {
            const row = await store.read(id);
            if (!row) {
                return publicPage(res, 'Game unavailable',
                    '<h1>This game is no longer published</h1><p>The creator may have closed or replaced this link.</p><a href="/games">Browse games</a>', 404);
            }
            const page = wrapper(row);
            // Restrict navigation of the game frame to this exact content route.
            const origin = /^https?:\/\/[a-z0-9.-]+(?::\d+)?$/i.test(req.protocol + '://' + req.get('host'))
                ? req.protocol + '://' + req.get('host') : 'https://www.goldenoai.com';
            const content = origin + '/play/' + row.slug + '/content';
            res.set('Content-Security-Policy', `default-src 'none'; style-src 'nonce-${page.nonce}';
                script-src 'nonce-${page.nonce}'; frame-src ${content}; base-uri 'none'; object-src 'none';
                form-action 'none'; frame-ancestors 'none'`.replace(/\s+/g, ' '));
            return res.type('html').send(page.html);
        } catch (error) {
            return publicPage(res, 'Game unavailable', '<h1>Game temporarily unavailable</h1><p>Please try again shortly.</p>', 503);
        }
    });

    app.get('/play/:id/content', async (req, res) => {
        headers(res);
        res.set('X-Robots-Tag', 'noindex, nofollow');
        res.set('Content-Security-Policy', gamePolicy);
        res.set('Cross-Origin-Resource-Policy', 'same-origin');
        if (req.get('sec-fetch-dest') !== 'iframe' || req.get('sec-fetch-site') !== 'same-origin') {
            return res.sendStatus(403);
        }
        try {
            const row = await store.read(req.params.id, true);
            if (!row) return res.sendStatus(isExpiredLink(req.params.id, options.getSecret()) ? 410 : 404);
            return res.type('html').send(gamePrelude + row.html);
        } catch (error) { return res.sendStatus(503); }
    });

    const cleanup = () => {
        if (options.getPool()) store.purgeExpired().catch(error => console.error('Expired game cleanup:', error.message));
    };
    setTimeout(cleanup, 5000).unref();
    setInterval(cleanup, 15 * 60 * 1000).unref();
    return store;
}

module.exports = { createPublicationsStore, mountPublications, validate, wrapper, MAX_HTML_BYTES };

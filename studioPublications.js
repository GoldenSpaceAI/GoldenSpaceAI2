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
        showCreator: row.show_creator === true,
        revision: row.revision,
        plays: Number(row.plays) || 0,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
        expiresAt: row.expires_at || null,
        path: row.slug ? '/play/' + row.slug : null
    };
}

const draftFields = `d.id,d.title,d.description,d.plays,d.show_creator,d.revision,d.created_at,d.updated_at,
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
                    ALTER TABLE studio_publications ADD COLUMN IF NOT EXISTS plays BIGINT NOT NULL DEFAULT 0;
                    ALTER TABLE studio_publications ADD COLUMN IF NOT EXISTS show_creator BOOLEAN NOT NULL DEFAULT FALSE;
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

                const fields = 'id,title,description,revision,created_at,updated_at,show_creator';
                const showCreator=typeof input?.showCreator==='boolean'?input.showCreator:row?.show_creator===true;
                const { rows } = row
                    ? await client.query(`UPDATE studio_publications SET title=$3,description=$4,html=$5,show_creator=$6,
                        revision=revision+1,updated_at=NOW() WHERE id=$1 AND owner_id=$2 RETURNING ${fields}`,
                        [gameId, user.id, data.title, data.description, data.html, showCreator])
                    : await client.query(`INSERT INTO studio_publications (id,owner_id,title,description,html,active,show_creator)
                        VALUES ($1,$2,$3,$4,$5,FALSE,$6) RETURNING ${fields}`, [gameId, user.id, data.title, data.description, data.html, showCreator]);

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
        const { rows } = await pool.query(`SELECT p.slug,CASE WHEN d.show_creator THEN p.creator_name END AS creator_name,p.expires_at,
            d.title,d.description,d.revision${includeHtml ? ',d.html' : ''} FROM studio_game_links p
            JOIN studio_publications d ON d.id=p.game_id WHERE p.slug=$1 AND p.expires_at>clock_timestamp()`, [slug]);
        return rows[0] || null;
    }

    async function browse(page, query = '', category = 'New', sort = 'newest') {
        const pool = await ready();
        const { rows } = await pool.query(`SELECT p.slug,CASE WHEN d.show_creator THEN p.creator_name END AS creator_name,d.title,d.description,d.plays,d.revision
            FROM studio_game_links p JOIN studio_publications d ON d.id=p.game_id
            WHERE p.expires_at>clock_timestamp()
                AND ($3 = '' OR strpos(lower(d.title), lower($3)) > 0
                    OR strpos(lower(d.description), lower($3)) > 0
                    OR (d.show_creator AND strpos(lower(p.creator_name), lower($3)) > 0))
            AND ($4 NOT IN ('Puzzle','Arcade') OR
                    CASE WHEN concat(d.title,' ',d.description) ~* '(puzzle|sudoku|crossword|logic|word game|match.?three)' THEN 'Puzzle'
                         WHEN concat(d.title,' ',d.description) ~* '(arcade|snake|runner|platform|pong|breakout|shooter)' THEN 'Arcade' END = $4)
            ORDER BY CASE WHEN $5='popular' THEN d.plays END DESC,
                     CASE WHEN $5='title' THEN lower(d.title) END ASC,p.published_at DESC,p.slug
            LIMIT $1 OFFSET $2`, [GALLERY_PAGE_SIZE + 1, (page - 1) * GALLERY_PAGE_SIZE, query, category, sort]);
        return rows;
    }

    async function purgeExpired() {
        const pool = await ready();
        await pool.query('DELETE FROM studio_game_links WHERE expires_at<=clock_timestamp()');
    }

    async function recordPlay(slug) {
        const pool = await ready();
        await pool.query('UPDATE studio_publications d SET plays=d.plays+1 FROM studio_game_links p WHERE p.slug=$1 AND p.game_id=d.id AND p.expires_at>clock_timestamp()', [slug]);
    }
    return { list, save, unpublish, read, browse, recordPlay, purgeExpired };
}
function wrapper(row) {
    const nonce = crypto.randomBytes(18).toString('base64');
    const title = escape(row.title), creator = escape(row.creator_name), description = escape(row.description);
    const src = '/play/' + row.slug + '/content?v=' + Number(row.revision);
    const html = `<!doctype html><html lang="en"><head>
        <meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
        <meta name="color-scheme" content="dark"><title>${title} · GoldenoAI</title>
        <meta property="og:type" content="website"><meta property="og:title" content="${title} · GoldenoAI">
        <meta property="og:description" content="${description}"><meta property="og:url" content="https://goldenoai.com/play/${row.slug}">
        <meta name="twitter:card" content="summary"><style nonce="${nonce}">
        *{box-sizing:border-box}body{margin:0;background:#101216;color:#f5f4ee;font:15px/1.5 system-ui,sans-serif}
        .shell{width:min(1440px,100%);margin-inline:auto;padding-inline:clamp(12px,3vw,36px)}
        header{background:#16181d;border-bottom:1px solid #2b3039}
        header .shell,footer{display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap;padding-block:10px}
        a{color:#f9d679;text-decoration:none}a:hover{text-decoration:underline}
        main{padding-block:clamp(14px,3vw,30px)}
        .game-bar{display:flex;align-items:end;justify-content:space-between;gap:12px;flex-wrap:wrap;margin-bottom:14px}
        .identity{min-width:0}h1{font-size:clamp(1.42rem,4vw,2.4rem);line-height:1.14;letter-spacing:-.035em;margin:0;overflow-wrap:anywhere}
        .byline,footer,details p{color:#b7bdc8}.byline{margin:4px 0 0}
        .controls{display:flex;gap:8px;flex-wrap:wrap}
        button,summary{cursor:pointer;color:inherit;font:inherit}button{min-height:42px;border:1px solid #3a404b;background:#191c22;padding:8px 13px;border-radius:10px}
        button:hover{border-color:#f9d679}a:focus-visible,button:focus-visible,summary:focus-visible{outline:2px solid #f9d679;outline-offset:3px}
        #stage{display:grid;grid-template-rows:minmax(0,1fr) auto;height:clamp(380px,75dvh,1000px);border:1px solid #343844;border-radius:16px;overflow:hidden;background:#090c12;box-shadow:0 12px 38px #0004}
        #stage:fullscreen{width:100%;height:100%;border:0;border-radius:0}
        iframe{width:100%;height:100%;display:block;border:0;background:#090c12}
        .player-footer{display:flex;justify-content:space-between;align-items:center;gap:8px 14px;flex-wrap:wrap;padding:8px 14px calc(8px + env(safe-area-inset-bottom));background:#16181d;border-top:1px solid #313640;font-size:.88rem}
        .player-footer .controls{align-items:center;gap:12px}.player-footer a{display:inline-flex;align-items:center;min-height:40px}
        #stage:fullscreen .player-footer{padding-inline:max(14px,env(safe-area-inset-left),env(safe-area-inset-right))}
        #exitFullscreen[hidden],#fullscreen[hidden]{display:none}
        details{margin-top:14px;padding:10px 14px;border:1px solid #313640;border-radius:12px;background:#191c22}
        details p{margin:8px 0 4px;overflow-wrap:anywhere;white-space:pre-wrap}
        details[open] .show-label,details:not([open]) .hide-label{display:none}
        footer{font-size:.88rem;border-top:1px solid #2b3039}
        @media(max-width:540px){#stage{height:max(340px,66dvh);border-radius:12px}.controls button{min-height:44px}}
        html,body{height:100%;overflow:hidden}
        body{display:grid;grid-template-rows:minmax(0,1fr)}
        body>header,body>footer{display:none}
        main.shell{display:flex;flex-direction:column;width:100%;height:100dvh;max-width:none;padding:0;overflow:auto}
        .game-bar{flex:none;align-items:center;margin:0;padding:8px max(10px,env(safe-area-inset-right));background:#16181d}
        .game-bar h1{font-size:clamp(1rem,2.8vw,1.4rem)}
        #stage{flex:1 1 auto;min-height:0;height:auto;width:100%;border:0;border-radius:0;box-shadow:none}
        #stage:fullscreen{height:100%;width:100%}
        main>details{flex:none;margin:0;border-radius:0;padding-block:4px}
        .player-footer{padding-block:3px max(3px,env(safe-area-inset-bottom))}
        @media(max-width:540px){#stage{height:auto;min-height:0;border-radius:0}.game-bar button{min-height:38px;padding:5px 8px}}
        </style></head><body>
        <main class="shell"><div class="game-bar">
            <div class="identity"><h1>${title}</h1>${creator ? `<p class="byline"><span id="by">By</span> ${creator}</p>` : ''}</div>
            <div class="controls"><button type="button" id="restart">Restart</button><button type="button" id="fullscreen">Full screen</button></div>
        </div>
        <div id="stage"><iframe id="game" title="${title}" sandbox="allow-scripts" credentialless referrerpolicy="no-referrer" src="${src}"></iframe>
        <div class="player-footer"><a href="/?mode=game" id="builtBy">Made with GoldenoAI</a><div class="controls">
        <a href="/games" id="playerBack">Back to Games</a><button type="button" id="exitFullscreen" hidden>Exit full screen</button></div></div></div>
        ${description ? '<details><summary><span class="show-label">Show description</span><span class="hide-label">Hide description</span></summary><p>' + description + '</p></details>' : ''}
        </main>
        <script nonce="${nonce}">
        const game=document.getElementById('game'),stage=document.getElementById('stage');
        document.getElementById('restart').onclick=()=>{game.src=game.getAttribute('src')};
        const fullscreen=document.getElementById('fullscreen');
        fullscreen.hidden=!(stage.requestFullscreen||stage.webkitRequestFullscreen);
        fullscreen.onclick=()=>{if(stage.requestFullscreen)stage.requestFullscreen().catch(()=>{});else stage.webkitRequestFullscreen?.()};
        const exit=document.getElementById('exitFullscreen');
        const syncFullscreen=()=>{exit.hidden=(document.fullscreenElement||document.webkitFullscreenElement)!==stage};
        document.addEventListener('fullscreenchange',syncFullscreen);
        document.addEventListener('webkitfullscreenchange',syncFullscreen);
        exit.onclick=()=>{if(document.exitFullscreen)document.exitFullscreen().catch(()=>{});else document.webkitExitFullscreen?.()};
        try{
            if(localStorage.getItem('goldenspaceai_language')==='ar'){
                document.documentElement.lang='ar';document.documentElement.dir='rtl';
                const labels={back:'العودة إلى الألعاب',playerBack:'العودة إلى الألعاب',exitFullscreen:'الخروج من ملء الشاشة',by:'المنشئ:',restart:'إعادة التشغيل',fullscreen:'ملء الشاشة',builtBy:'صُنعت باستخدام استوديو جولدن سبيس',buildYours:'أنشئ لعبتك الآن ↗'};
                for(const [id,label] of Object.entries(labels)){const element=document.getElementById(id);if(element)element.textContent=label;}
                const show=document.querySelector('.show-label'),hide=document.querySelector('.hide-label');
                if(show)show.textContent='إظهار الوصف';if(hide)hide.textContent='إخفاء الوصف';
            }
        }catch(_){}
        </script></body></html>`;
    return {html, nonce};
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

// Gallery cards show the game's own opening screen. It runs briefly in the same
// sandbox, then stops so a page of cards costs nothing after it has drawn.
const PREVIEW_MS = 2000;
const previewPrelude = `<script>
    (() => {
        let frozen = false;
        const later = window.setTimeout.bind(window), parentWindow = window.parent;
        const report = parentWindow.postMessage.bind(parentWindow);
        for (const key of ['setTimeout', 'setInterval', 'requestAnimationFrame']) {
            const native = window[key].bind(window);
            window[key] = (callback, ...rest) => frozen ? 0 : native(typeof callback === 'function'
                ? (...args) => { if (!frozen) callback(...args); } : () => {}, ...rest);
        }
        // A new frame can briefly report no size, which would give games an empty canvas.
        for (const [key, size] of [['innerWidth', 960], ['innerHeight', 600]]) {
            const native = Object.getOwnPropertyDescriptor(window, key)?.get;
            Object.defineProperty(window, key, { configurable: true, get: () => (native && native.call(window)) || size });
        }
        for (const key of ['AudioContext', 'webkitAudioContext']) {
            Object.defineProperty(window, key, { value: undefined, configurable: false });
        }
        HTMLElement.prototype.focus = () => {};
        HTMLMediaElement.prototype.play = () => Promise.reject(new DOMException('Preview', 'NotAllowedError'));
        later(() => {
            frozen = true;
            const style = document.createElement('style');
            style.textContent = '*,*::before,*::after{animation-play-state:paused!important;transition:none!important}html{overflow:hidden!important}';
            document.documentElement.append(style);
            report('goldeno-preview-ready', '*');
        }, ${PREVIEW_MS});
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
        <header><a href="/">GoldenoAI</a><a href="/?mode=game">Create a game</a></header>
        <main>${body}</main></html>`);
}


const galleryStyles = `
    :root{color-scheme:dark;--bg:#101113;--surface:#1b1d21;--line:#363941;--text:#f8f7f3;--muted:#b6bac3;--gold:#edc666}
    *{box-sizing:border-box}
    body{margin:0;background:var(--bg);color:var(--text);font:15px/1.55 Inter,system-ui,sans-serif}
    a{color:inherit;text-decoration:none}
    a:focus-visible,button:focus-visible,input:focus-visible{outline:3px solid var(--gold);outline-offset:4px}
    .shell{max-width:1320px;padding-inline:clamp(18px,4vw,56px);margin-inline:auto}
    .top{background:#151619;border-bottom:1px solid var(--line)}
    .top .shell{min-height:72px;display:flex;align-items:center;gap:30px}
    .brand{display:flex;gap:11px;align-items:center;font-weight:760;letter-spacing:-.02em}
    .mark{display:block;width:36px;height:36px;border-radius:50%}
    .current{align-self:stretch;display:grid;place-items:center;border-bottom:3px solid var(--gold);color:var(--gold);font-weight:650}
    .studio{margin-inline-start:auto;color:var(--muted);font-size:14px;font-weight:650;white-space:nowrap}
    .studio:hover,.clear:hover,.pager a:hover{color:var(--gold)}
    main{padding-block:30px 54px}
    .hero{position:relative;overflow:hidden;isolation:isolate;display:grid;align-items:center;min-height:335px;padding:clamp(24px,5vw,62px);border:1px solid #493d2e;border-radius:28px;background:radial-gradient(ellipse at 91% 7%,#6d5324 0,transparent 52%),linear-gradient(120deg,#17181b,#221f1a 62%,#3a2e18)}
    .hero-copy{position:relative;z-index:1;max-width:560px}
    .eyebrow{color:#ffdc94;font-size:.75rem;font-weight:750;letter-spacing:.12em;text-transform:uppercase}
    h1{font-size:clamp(2.4rem,6vw,4.8rem);line-height:1.02;letter-spacing:-.064em;margin:.15em 0 .22em;overflow-wrap:anywhere}
    .hero p{font-size:clamp(1rem,2vw,1.13rem);color:#dcd8cd;max-width:44ch;margin:0 0 25px;overflow-wrap:anywhere}
    .button{display:inline-flex;align-items:center;justify-content:center;min-height:44px;padding:9px 18px;border-radius:12px;border:1px solid transparent;font:inherit;font-weight:700;cursor:pointer}
    .primary{background:var(--gold);color:#23190c}.primary:hover{background:#ffe5a1}
    .art{position:absolute;width:clamp(240px,31vw,425px);aspect-ratio:1;right:6%;top:50%;transform:translateY(-50%);pointer-events:none}
    .art::before,.art::after{content:"";position:absolute;inset:12%;border-radius:22%;transform:rotate(-18deg);border:1px solid #f6d08e63;background:linear-gradient(135deg,#edc66655,#8359064d);box-shadow:0 24px 80px #0007}
    .art::after{inset:24%;transform:rotate(17deg);background:linear-gradient(140deg,#ffe09a,#b07f22);box-shadow:0 18px 55px #0008}
    .art span{position:absolute;inset:0;z-index:1;display:grid;place-items:center;font-size:clamp(68px,9vw,126px);color:#201805;text-shadow:0 3px #fff2}
    .catalog{margin-top:36px;scroll-margin-top:20px}
    .toolbar{display:flex;align-items:center;justify-content:space-between;gap:20px;margin-bottom:22px}
    h2{font-size:clamp(1.5rem,3vw,2rem);letter-spacing:-.035em;margin:0;line-height:1.2}
    .toolbar p,.empty p,.byline{margin:5px 0 0;color:var(--muted)}
    .search{display:flex;gap:8px;width:min(100%,430px)}
    .search input{min-width:0;flex:1;border:1px solid #3a404b;background:var(--surface);color:var(--text);border-radius:12px;padding:10px 14px;font:inherit}
    .search input::placeholder{color:var(--muted)}
    .search button,.pager a{background:var(--surface);border-color:#3a404b;color:var(--text)}
    .grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(min(255px,100%),1fr));gap:16px}
    .card{min-width:0;display:flex;flex-direction:column;overflow:hidden;background:var(--surface);border:1px solid var(--line);border-radius:18px}
    .card:hover{border-color:#7c7051}
    .cover{position:relative;overflow:hidden;display:grid;place-items:center;aspect-ratio:16/10;background:radial-gradient(circle at 75% 15%,var(--accent),transparent 65%),linear-gradient(130deg,var(--base),#191d29)}
    .cover span{display:grid;place-items:center;width:68px;aspect-ratio:1;border:1px solid #ffffff3b;border-radius:20px;background:#10131c54;color:#fffadc;font-size:2rem;font-weight:750}
    [data-preview] iframe{position:absolute;inset:0 auto auto 0;width:960px;height:600px;border:0;transform-origin:0 0;pointer-events:none;opacity:0;transition:opacity .35s}
    [data-preview].ready iframe{opacity:1}
    .hero-shot{position:absolute;right:clamp(24px,4vw,56px);top:50%;transform:translateY(-50%);width:min(44%,480px);aspect-ratio:16/10;overflow:hidden;display:grid;place-items:center;border:1px solid #edc66666;border-radius:18px;background:linear-gradient(140deg,#ffe09a,#b07f22);box-shadow:0 22px 60px #0009}
    .hero-shot>span{font-size:clamp(60px,8vw,110px);color:#201805}
    .hero:has(.hero-shot) .hero-copy{max-width:min(48%,560px)}
    @media(max-width:740px){.hero-shot{display:none}.hero:has(.hero-shot) .hero-copy{max-width:none}}
    @media(prefers-reduced-motion:reduce){[data-preview] iframe{transition:none}}
    .card-copy{display:flex;flex-direction:column;flex:1;gap:10px;padding:17px}
    h3{margin:0;line-height:1.25;font-size:1.16rem;overflow-wrap:anywhere}
    .byline{font-size:.87rem;margin:0}
    .description{margin:6px 0 0;color:var(--muted);overflow-wrap:anywhere}
    .game-details summary{cursor:pointer;color:var(--gold);font-size:.9rem}
    .game-details summary:focus-visible{outline:2px solid var(--gold);outline-offset:3px}
    .game-details[open] .show-label,.game-details:not([open]) .hide-label{display:none}
    .hero .game-details{margin-bottom:16px}
    .play{align-self:flex-start;margin-top:auto;color:var(--gold);background:#2c271c;border-color:#493c24}
    .play:hover{background:#3c321f}
    .empty{padding:32px 24px;border:1px dashed #454c59;border-radius:18px;background:var(--surface)}
    .empty h3{font-size:1.28rem}.empty a{margin-top:16px}
    .pager{display:flex;gap:12px;margin-top:24px}
    .skip{position:absolute;left:12px;top:-100px;z-index:2}.skip:focus{top:12px}
    @media(max-width:740px){.art{right:-10%;opacity:.36}.hero-copy{max-width:420px}.hero{min-height:300px}.toolbar{align-items:stretch;flex-direction:column;gap:14px}}
    @media(max-width:440px){.top .shell{gap:16px;min-height:64px}.hero{border-radius:20px}.grid{grid-template-columns:1fr}}
`;

const galleryPalettes = [
    ['#7b4278', '#3a284c'], ['#346e7e', '#243b59'], ['#916039', '#49322a'],
    ['#3e735e', '#253f3b'], ['#5b57a2', '#342e53']
];

function galleryHref(page = 1, query = '', category = 'New', sort = 'newest') {
    const params = new URLSearchParams();
    if (query) params.set('q', query);
    if (category !== 'New') params.set('category',category);
    if (sort !== 'newest' || category === 'Trending') params.set('sort',sort);
    if (page > 1) params.set('page', page);
    const search = params.toString();
    return search ? '/games?' + search : '/games';
}

function galleryDescription(description) {
    if (!description) return '';
    return `<details class="game-details"><summary><span class="show-label">Show description</span><span class="hide-label">Hide description</span></summary><p class="description">${escape(description)}</p></details>`;
}

function previewAttribute(game) {
    return `data-preview="/play/${escape(game.slug)}/content?preview=1&amp;v=${Number(game.revision) || 1}"`;
}

function galleryCard(game) {
    const [accent, base] = galleryPalettes[parseInt(game.slug.slice(0, 2), 16) % galleryPalettes.length] || galleryPalettes[0];
    const initial = Array.from(game.title.trim())[0] || '◆';
    return `<article class="card">
        <div class="cover" ${previewAttribute(game)} style="--accent:${accent};--base:${base}" aria-hidden="true"><span>${escape(initial.toUpperCase())}</span></div>
        <div class="card-copy">
            <div><h3>${escape(game.title)}</h3><p class="byline">${game.creator_name ? 'By '+escape(game.creator_name)+' · ' : ''}${Number(game.plays)||0} plays</p></div>
            ${galleryDescription(game.description)}
            <a class="button play" href="/play/${escape(game.slug)}" aria-label="Play ${escape(game.title)}">Play now <span aria-hidden="true">&nbsp;↗</span></a>
        </div></article>`;
}

function gamesPage(res, { page, query, rows, category = 'New', sort = 'newest', unavailable = false }) {
    const games = rows.slice(0, GALLERY_PAGE_SIZE);
    const featured = !query && page === 1 ? games[0] : null;
    const hero = featured ? `<section class="hero" aria-labelledby="hero-title">
        <div class="hero-copy"><span class="eyebrow">New in the gallery</span>
        <h1 id="hero-title">${escape(featured.title)}</h1>${featured.creator_name ? `<p>By ${escape(featured.creator_name)}</p>` : ''}
        ${galleryDescription(featured.description)}
        <a class="button primary" href="/play/${escape(featured.slug)}">Play featured game ↗</a></div>
        <div class="hero-shot" ${previewAttribute(featured)} aria-hidden="true"><span>✦</span></div></section>` :
        `<section class="hero" aria-labelledby="hero-title"><div class="hero-copy">
        <span class="eyebrow">Made in GoldenoAI Studio</span><h1 id="hero-title">GoldenoAI Games</h1>
        <p>Discover games made by the community and play right in your browser.</p>
        <a class="button primary" href="${unavailable || (!query && !games.length) ? '/?mode=game' : '#catalog'}">
        ${unavailable || (!query && !games.length) ? 'Create a game ↗' : 'Browse games ↓'}</a></div>
        <div class="art" aria-hidden="true"><span>✦</span></div></section>`;
    const empty = unavailable ? '<h3>Games are temporarily unavailable</h3><p>Please try again shortly.</p>' :
        query ? '<h3>No games match your search</h3><p>Try a different title, description, or creator name.</p><a class="button play" href="/games">Clear search</a>' :
        page > 1 ? '<h3>No games on this page</h3><a class="button play" href="/games">Back to the gallery</a>' :
        '<h3>Be the first to publish a game</h3><p>Published games will appear here as soon as they go live.</p><a class="button play" href="/?mode=game">Open Studio ↗</a>';
    const previous = !unavailable && page > 1;
    const next = !unavailable && page < 1000 && rows.length > GALLERY_PAGE_SIZE;
    const nonce = crypto.randomBytes(18).toString('base64');
    res.set('Content-Security-Policy', `default-src 'none'; script-src 'nonce-${nonce}'; connect-src 'self'; style-src 'unsafe-inline'; img-src 'self'; frame-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'`);
    return res.status(unavailable ? 503 : 200).type('html').send(`<!doctype html>
        <html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
        <meta name="description" content="Discover and play games made in GoldenoAI Studio.">
        <title>GoldenoAI Games</title><link rel="icon" href="/favicon.ico"><style>${galleryStyles}
html.light{color-scheme:light;--bg:#faf9f6;--surface:#fff;--text:#202226;--line:#e2e1db;--muted:#60636b;--gold:#835906}
html.light .search :is(input,select,button),html.light .pager a{border-color:var(--line)}html.light .top,html.light .card{background:var(--surface)}html.light .primary{background:#edc666;color:#201805}html.light .play{background:#fbf1d9;border-color:#e6d3a3}html.light .hero .primary{color:#201805}html.light .hero .game-details summary{color:#ffdc94}html.light .hero .description{color:#dcd8cd}html.light .hero{color:white}
#galleryTheme{color:var(--text);background:var(--surface);border-color:var(--line)}#galleryCredits{font-size:.875rem;font-weight:600;border:1px solid var(--line);border-radius:999px;padding:6px 13px;white-space:nowrap}
.top .shell{gap:14px}.site-nav{display:flex;gap:4px;margin-inline-start:auto}.site-nav a{padding:8px 11px;border-radius:9px;color:var(--muted);font-size:.875rem;font-weight:600}.site-nav a:hover,.site-nav [aria-current]{color:var(--text);background:var(--surface)}
@media(max-width:640px){.top .shell{gap:8px;flex-wrap:wrap;padding-block:8px}.top .brand{margin-inline-end:auto}.site-nav{order:1;width:100%;margin:0;overflow-x:auto}.site-nav a{min-height:40px;box-sizing:border-box;display:inline-flex;align-items:center}.search{width:100%}.filters{flex-wrap:nowrap!important;overflow-x:auto}.filters .button{flex:none;padding-inline:14px}}
.filters,.build-bar{display:flex;flex-wrap:wrap;gap:8px;padding-block:14px}.filters [aria-current]{border-color:var(--gold);color:var(--gold)}
.build-bar{position:sticky;bottom:0;justify-content:center;background:var(--bg);border-top:1px solid var(--line);padding-bottom:max(10px,env(safe-area-inset-bottom))}
.search{flex-wrap:wrap}.search select{font:inherit;background:var(--surface);color:var(--text);border:1px solid var(--line);padding:8px;border-radius:10px}.search input[type=search]{min-width:0}
</style></head>
        <body><a class="button primary skip" href="#catalog">Skip to games</a>
        <header class="top"><div class="shell"><a class="brand" href="/"><img class="mark" src="/icon-192-round.png" width="36" height="36" alt="">GoldenoAI</a>
        <nav class="site-nav" aria-label="Site"><a href="/">Chat</a><a href="/features">Features</a><a href="/games" aria-current="page">Games</a><a href="/upgrade">Pricing</a></nav><button class="button" id="galleryTheme" type="button">Light</button><a id="galleryCredits" href="/my-plan">Credits · —</a></div></header>
        <main class="shell">${hero}<section class="catalog" id="catalog" aria-labelledby="catalog-title">
        <nav class="filters" aria-label="Game categories">${['Trending','New','Puzzle','Arcade'].map(tab=>'<a class="button" '+(tab===category?'aria-current="page"':'')+' href="'+escape(galleryHref(1,query,tab,tab==='Trending'?'popular':'newest'))+'">'+tab+'</a>').join('')}</nav>
        <div class="toolbar"><div><h2 id="catalog-title">${query ? 'Search results' : category+' games'}</h2>
        <p>${query ? 'Results for “' + escape(query) + '” · <a class="clear" href="/games">Clear search</a>' : 'Explore games from Studio creators.'}</p></div>
        <form class="search" action="/games" method="get" role="search"><input type="hidden" name="category" value="${escape(category)}"><select name="sort" aria-label="Sort games">${[['newest','Newest'],['popular','Most played'],['title','Title A–Z']].map(([v,l])=>'<option value="'+v+'" '+(sort===v?'selected':'')+'>'+l+'</option>').join('')}</select><input name="q" type="search" aria-label="Search games" placeholder="Search games or creators" maxlength="100" value="${escape(query)}">
        <button class="button" type="submit">Search</button></form></div>
        ${games.length ? '<div class="grid">' + games.map(galleryCard).join('') + '</div>' : '<div class="empty">' + empty + '</div>'}
        ${previous || next ? `<nav class="pager" aria-label="Gallery pages">
        ${previous ? `<a class="button" href="${escape(galleryHref(page - 1, query,category,sort))}">← Previous</a>` : ''}
        ${next ? `<a class="button" href="${escape(galleryHref(page + 1, query,category,sort))}">Next →</a>` : ''}</nav>` : ''}
        </section></main><footer class="build-bar"><a class="button primary" href="/?mode=game">Build yours now ↗</a></footer><script nonce="${nonce}">
        // Load previews one at a time, only as cards come into view.
        (()=>{
            if(navigator.connection&&navigator.connection.saveData||!('IntersectionObserver' in window))return;
            const waiting=[];let current=null,timer=0;
            const fit=box=>{const frame=box.querySelector('iframe');if(frame)frame.style.transform='scale('+box.clientWidth/960+')'};
            const next=()=>{
                clearTimeout(timer);current=waiting.shift()||null;
                if(!current)return;
                const frame=document.createElement('iframe');
                frame.setAttribute('sandbox','allow-scripts');frame.setAttribute('credentialless','');
                frame.referrerPolicy='no-referrer';frame.tabIndex=-1;frame.inert=true;frame.title='';
                // Lay the frame out first, so the game reads its real size at startup.
                const source=current.dataset.preview;current.append(frame);fit(current);
                requestAnimationFrame(()=>requestAnimationFrame(()=>{frame.src=source}));
                timer=setTimeout(()=>{current.querySelector('iframe').remove();next()},9000);
            };
            addEventListener('message',event=>{
                if(event.data!=='goldeno-preview-ready'||!current)return;
                if(event.source!==current.querySelector('iframe').contentWindow)return;
                current.classList.add('ready');next();
            });
            const seen=new IntersectionObserver(entries=>{for(const entry of entries)if(entry.isIntersecting){seen.unobserve(entry.target);waiting.push(entry.target);if(!current)next()}},{rootMargin:'120px'});
            const resize=new ResizeObserver(entries=>entries.forEach(entry=>fit(entry.target)));
            document.querySelectorAll('[data-preview]').forEach(box=>{seen.observe(box);resize.observe(box)});
        })();
        const themeButton=document.getElementById('galleryTheme');
        function setLight(light){document.documentElement.classList.toggle('light',light);themeButton.textContent=light?'Dark':'Light';themeButton.setAttribute('aria-label',light?'Use dark theme':'Use light theme');}
        try{setLight(localStorage.getItem('goldenspaceai2_theme')==='light')}catch(_){setLight(false)}
        themeButton.onclick=()=>{const light=!document.documentElement.classList.contains('light');setLight(light);try{localStorage.setItem('goldenspaceai2_theme',light?'light':'dark')}catch(_){}};
        (async()=>{try{const r=await fetch('/api/auth/status',{cache:'no-store'});if(!r.ok)return;if(!(await r.json()).user){const c=document.getElementById('galleryCredits');c.textContent='Log in';c.href='/login';return}const w=await fetch('/api/credits',{cache:'no-store'});if(!w.ok)return;const v=(await w.json()).credits?.available?.studioAi;if(Number.isFinite(v))document.getElementById('galleryCredits').textContent='Credits · '+v.toLocaleString()}catch(_){}})();
        </script></body></html>`);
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

    app.get('/studio/profile', (req,res) => res.redirect('/profile'));

    app.get(['/games', '/game'], async (req, res) => {
        headers(res);
        const page = Number(req.query.page || 1);
        const category = ['Trending','New','Puzzle','Arcade'].includes(req.query.category) ? req.query.category : 'New';
        const sort = ['newest','popular','title'].includes(req.query.sort) ? req.query.sort : category === 'Trending' ? 'popular' : 'newest';
        const query = typeof req.query.q === 'string' ? req.query.q.replace(/\0/g, '').trim().slice(0, 100) : '';
        if (!Number.isSafeInteger(page) || page < 1 || page > 1000) return res.redirect(galleryHref(1, query));
        try {
            return gamesPage(res, { page, query, category, sort, rows: await store.browse(page, query, category, sort) });
        } catch (error) {
            console.error('Games gallery:', error.message);
            return gamesPage(res, { page, query, category, sort, rows: [], unavailable: true });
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
            if (req.method === 'GET') store.recordPlay(id).catch(() => {});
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
            const preview = req.query.preview === '1';
            // Previews are pinned to a revision, so a browser may reuse them for a while.
            if (preview) res.set('Cache-Control', 'private, max-age=3600');
            return res.type('html').send(gamePrelude + (preview ? previewPrelude : '') + row.html);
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

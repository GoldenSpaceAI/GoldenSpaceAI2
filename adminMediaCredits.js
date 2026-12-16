'use strict';

function mount(app, { auth, plansStore, requireAdmin, getStudioVideoPool }) {
    let tourSchema;
    async function accountTour(req, res) {
        res.set('Cache-Control', 'private, no-store');
        const user = auth.readUserFromReq(req);
        if (!user?.id) return res.sendStatus(401);
        try {
            const pool = auth.getPool();
            if (!tourSchema) {
                tourSchema = pool.query(`
                    CREATE TABLE IF NOT EXISTS account_product_tours (
                        user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                        version INTEGER NOT NULL,
                        PRIMARY KEY (user_id, version)
                    )
                `).catch(error => { tourSchema = null; throw error; });
            }
            await tourSchema;
            if (req.method === 'POST') {
                await pool.query('INSERT INTO account_product_tours (user_id, version) VALUES ($1, 2) ON CONFLICT DO NOTHING', [user.id]);
                return res.json({ seen: true });
            }
            const result = await pool.query('SELECT 1 FROM account_product_tours WHERE user_id = $1 AND version = 2', [user.id]);
            return res.json({ seen: result.rowCount > 0 });
        } catch (error) {
            console.error('Product tour status:', error.code || error.name);
            return res.sendStatus(503);
        }
    }
    app.get('/api/product-tour', accountTour);
    app.post('/api/product-tour', accountTour);

    app.get('/api/admin/notifications/sent', async (req, res) => {
        res.set('Cache-Control', 'private, no-store');
        if (!requireAdmin(req, res)) return;
        try {
            const { rows } = await auth.getPool().query(`
                SELECT dedupe_key AS id, title, message, min(created_at) AS "createdAt", count(*)::int AS recipients
                FROM user_notifications
                WHERE category = 'admin_announcement' AND dedupe_key LIKE 'broadcast:%'
                GROUP BY dedupe_key, title, message
                ORDER BY min(created_at) DESC, dedupe_key DESC LIMIT 50
            `);
            return res.json({ notifications: rows });
        } catch (error) {
            console.error('Admin announcement history:', error.code || error.name);
            return res.status(503).json({ error: 'Could not load sent notifications.' });
        }
    });

    app.delete('/api/admin/notifications/sent/:id', async (req, res) => {
        if (!requireAdmin(req, res)) return;
        const id = req.params.id;
        if (!/^broadcast:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id)) {
            return res.status(400).json({ error: 'Invalid announcement ID.' });
        }
        try {
            const result = await auth.getPool().query(`
                UPDATE user_notifications SET category = 'admin_announcement_withdrawn'
                WHERE category = 'admin_announcement' AND dedupe_key = $1
            `, [id]);
            return res.json({ removed: result.rowCount });
        } catch (error) {
            console.error('Admin announcement withdrawal:', error.code || error.name);
            return res.status(503).json({ error: 'Could not delete the notification.' });
        }
    });

    app.post('/api/admin/whatsapp-credits', async (req, res) => {
        if (!requireAdmin(req, res)) return;
        const { userId, aiCredits, mediaCredits, durationDays, requestId } = req.body || {};
        const id = typeof userId === 'string' ? userId.trim() : '';
        if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id) ||
            !Number.isSafeInteger(aiCredits) || !Number.isSafeInteger(mediaCredits) ||
            aiCredits < 0 || mediaCredits < 0 || aiCredits + mediaCredits < 1 ||
            aiCredits > 1000000 || mediaCredits > 1000000 ||
            !Number.isSafeInteger(durationDays) || durationDays < 1 ||
            !Number.isFinite(new Date(Date.now() + durationDays * 86400000).getTime()) ||
            typeof requestId !== 'string' || !/^[0-9a-f-]{36}$/i.test(requestId)) {
            return res.status(400).json({ error: 'Select an account, whole credit amounts, and a valid expiry in days.' });
        }
        try {
            const pool = auth && auth.getPool();
            if (!pool) return res.status(503).json({ error: 'Account storage is unavailable.' });
            const { rows } = await pool.query('SELECT id::text AS id, email FROM users WHERE id = $1 LIMIT 1', [id]);
            if (!rows.length) return res.status(404).json({ error: 'Account not found. Refresh the account list.' });
            const result = plansStore.grantAdminCredits({
                userId: rows[0].id, email: rows[0].email, aiCredits, mediaCredits,
                durationDays, requestId, adminEmail: req.adminEmail || ''
            });
            if (!result.ok) return res.status(409).json({ error: result.error });
            const persisted = await plansStore.flushAsync();
            if (!persisted) return res.status(503).json({ error: 'Credit storage is unavailable. Retry with the same details to confirm the grant.' });
            return res.json({
                ok: true, already: !!result.already, email: rows[0].email,
                aiCredits, mediaCredits, expiresAt: result.grant.expiresAt,
                available: result.credits.available
            });
        } catch (error) {
            console.error('WhatsApp admin credit grant:', error.code || error.name);
            return res.status(503).json({ error: 'Could not confirm the credit grant. Retry with the same details.' });
        }
    });

    app.get('/api/admin/users/:userId/media', async (req, res) => {
        res.set('Cache-Control', 'private, no-store');
        if (!requireAdmin(req, res)) return;
        const userId = String(req.params.userId || '');
        const kind = String(req.query.kind || 'image');
        const offset = Number(req.query.offset || 0);
        if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(userId) ||
            !['image', 'video'].includes(kind) || !Number.isSafeInteger(offset) || offset < 0 || offset > 10000) {
            return res.status(400).json({ error: 'Invalid media request.' });
        }
        const ownerKey = plansStore.accountOwnerKey(userId);
        try {
            const pool = await getStudioVideoPool();
            const result = kind === 'image'
                ? await pool.query('SELECT url, created_at FROM profile_generated_images WHERE owner_key = $1 ORDER BY created_at DESC LIMIT 25 OFFSET $2', [ownerKey, offset])
                : await pool.query('SELECT id FROM studio_videos WHERE owner_key = $1 ORDER BY id LIMIT 25 OFFSET $2', [ownerKey, offset]);
            const items = result.rows.slice(0, 24).map(row => kind === 'image'
                ? { kind, url: /^https:\/\//i.test(row.url) ? row.url : null }
                : { kind, url: '/api/admin/users/' + userId + '/videos/' + encodeURIComponent(row.id) });
            return res.json({ items, more: result.rows.length > 24 });
        } catch (error) {
            if (error.code === '42P01' && kind === 'image') return res.json({ items: [], more: false });
            console.error('Admin media listing:', error.code || error.name);
            return res.status(503).json({ error: 'Account media could not be loaded.' });
        }
    });

    app.get('/api/admin/users/:userId/videos/:videoId', async (req, res) => {
        res.set('Cache-Control', 'private, no-store');
        if (!requireAdmin(req, res)) return;
        const userId = String(req.params.userId || '');
        const videoId = String(req.params.videoId || '');
        if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(userId) ||
            !/^vid_[0-9a-f-]{36}$/i.test(videoId)) return res.sendStatus(400);
        try {
            const pool = await getStudioVideoPool();
            const args = [videoId, plansStore.accountOwnerKey(userId)];
            const { rows } = await pool.query('SELECT octet_length(content) AS size FROM studio_videos WHERE id = $1 AND owner_key = $2', args);
            if (!rows.length) return res.sendStatus(404);
            const size = Number(rows[0].size);
            res.set('Accept-Ranges', 'bytes');
            const ranges = req.range(size, { combine: true });
            if (ranges === -1) return res.set('Content-Range', 'bytes */' + size).sendStatus(416);
            const range = ranges?.type === 'bytes' && ranges.length === 1 ? ranges[0] : null;
            if (range) {
                const { start, end } = range;
                const part = await pool.query('SELECT substring(content FROM $3 FOR $4) AS content FROM studio_videos WHERE id = $1 AND owner_key = $2', [...args, start + 1, end - start + 1]);
                return res.status(206).set('Content-Range', 'bytes ' + start + '-' + end + '/' + size).type('video/mp4').send(part.rows[0].content);
            }
            const full = await pool.query('SELECT content FROM studio_videos WHERE id = $1 AND owner_key = $2', args);
            return res.type('video/mp4').send(full.rows[0].content);
        } catch (error) {
            console.error('Admin video playback:', error.code || error.name);
            return res.sendStatus(503);
        }
    });


}

module.exports = { mount };

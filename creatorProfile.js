'use strict';
const path = require('node:path');

let imageSchema;
async function imageCollection(pool){
    if(!pool) throw new Error('Image storage unavailable');
    if(!imageSchema) imageSchema=pool.query(`CREATE TABLE IF NOT EXISTS profile_generated_images(
        owner_key TEXT NOT NULL,url TEXT NOT NULL,created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY(owner_key,url))`).catch(error=>{imageSchema=null;throw error});
    await imageSchema;
}
async function rememberImage(pool,owner,url){
    await imageCollection(pool);
    await pool.query('INSERT INTO profile_generated_images(owner_key,url) VALUES($1,$2) ON CONFLICT DO NOTHING',[owner,url]);
}
async function ownsImage(pool,owner,url){
    await imageCollection(pool);
    return (await pool.query('SELECT 1 FROM profile_generated_images WHERE owner_key=$1 AND url=$2',[owner,url])).rows.length>0;
}
function mount(app, options) {
    const {requireStudioPage, getStudioVideoPool}=options;
    const page = name => path.join(__dirname,'public',name);
    app.get(['/profile','/studio','/studio.html','/studio/chat'], (req,res,next) => {
        if (req.path === '/profile') {
            if (requireStudioPage(req,res)) res.set('Cache-Control','private, no-store').sendFile(page('creator-profile.html'));
            return;
        }
        const query = new URLSearchParams(new URL(req.originalUrl,'http://localhost').search);
        if (query.get('view') === 'profile' || (req.path !== '/studio/chat' && !query.size)) return res.redirect('/profile');
        if(!query.has('project'))query.set('legacy','1');
        query.set('mode','work');
        return res.redirect('/?'+query);
    });
    app.get('/', (req,res,next) => {
        if (req.query.mode==='game') return res.redirect('/?mode=work&create=game');
        if (req.query.mode !== 'work') return next();
        if (req.query.project || req.query.legacy || req.query.view) {
            const search = new URL(req.originalUrl,'http://localhost').search;
            return res.redirect('/work-conversation'+search);
        }
        if (requireStudioPage(req,res)) res.set('Cache-Control','private, no-store').sendFile(page('index.html'));
    });
    app.get('/work-conversation', (req,res) => {
        if (!options.auth?.readUserFromReq(req)?.id) return res.sendStatus(401);
        res.set('Cache-Control','private, no-store').sendFile(page('studio.html'));
    });
    app.post('/api/work/conversations', async (req,res) => {
        const user=options.auth?.readUserFromReq(req);
        if (!user?.id) return res.sendStatus(401);
        const id=req.body?.id;
        if (typeof id!=='string' || !/^[a-f0-9-]{36}$/i.test(id)) return res.sendStatus(400);
        const owner='u_'+user.id;
        try {
            await options.auth.listStudioProjects(owner);
            const pool=options.auth.getPool();
            await pool.query(`INSERT INTO studio_projects(owner_key,project_id,name) VALUES($1,'goldeno-work','Work') ON CONFLICT DO NOTHING`,[owner]);
            await pool.query(`INSERT INTO studio_project_threads(owner_key,project_id,chat_id,title) VALUES($1,'goldeno-work',$2,'New Work chat') ON CONFLICT DO NOTHING`,[owner,id]);
            res.json({project:'goldeno-work',chat:id});
        } catch (error) { console.error('Work conversation creation failed', error.code || error.name); res.status(503).json({error:'Could not open your Work chat. Please retry.'}); }
    });
    app.get('/api/profile/media',async(req,res)=>{
        res.set('Cache-Control','private, no-store');
        const user=options.auth?.readUserFromReq(req);
        if(!user?.id)return res.sendStatus(401);
        const owner='u_'+user.id, offset=Number(req.query.offset||0);
        if(!Number.isSafeInteger(offset)||offset<0)return res.sendStatus(400);
        try {
            await options.auth.listStudioProjects(owner);
            const pool=await getStudioVideoPool();
            await imageCollection(pool);
            const {rows}=await pool.query(`WITH threads AS (
                SELECT project_id,chat_id,messages,artifact,updated_at FROM studio_project_threads WHERE owner_key=$1
                UNION ALL SELECT project_id,'' AS chat_id,messages,artifact,updated_at FROM studio_project_chats WHERE owner_key=$1
            ), items AS (
                SELECT project_id,chat_id,updated_at,n,item FROM threads
                CROSS JOIN LATERAL jsonb_array_elements((CASE WHEN jsonb_typeof(messages)='array' THEN messages ELSE '[]'::jsonb END) || jsonb_build_array(jsonb_build_object('artifact',artifact))) WITH ORDINALITY AS entries(msg,n)
                CROSS JOIN LATERAL (SELECT msg->'artifact' AS item) a
                WHERE item->>'kind' IN ('image','video','code','document','presentation')
            ), assets AS (
                SELECT item->>'kind' AS kind, CASE WHEN item->>'kind' IN ('image','video') THEN item#>>'{data,url}' END AS url,
                       coalesce(item#>>'{data,title}',item->>'title',item->>'topic') AS title,project_id,chat_id,n,updated_at,
                       md5(item::text) AS fingerprint FROM items
                UNION ALL SELECT 'image',url,NULL,NULL,NULL,0,created_at,md5(url) FROM profile_generated_images WHERE owner_key=$1
                UNION ALL SELECT 'video','/api/studio/videos/'||id,NULL,NULL,NULL,0,NULL,id FROM studio_videos WHERE owner_key=$1
            ), unique_assets AS (
                SELECT DISTINCT ON (kind,coalesce(url,project_id||':'||chat_id||':'||fingerprint)) *
                FROM assets ORDER BY kind,coalesce(url,project_id||':'||chat_id||':'||fingerprint),(project_id IS NULL),updated_at DESC NULLS LAST,n
            ) SELECT kind,url,title,project_id,chat_id,n FROM unique_assets ORDER BY kind,updated_at DESC NULLS LAST,project_id,chat_id,n,fingerprint LIMIT 49 OFFSET $2`,[owner,offset]);
            res.json({items:rows.slice(0,48),more:rows.length>48});
        } catch (error) {
            console.error('Profile media query failed', error.code || error.name);
            res.status(503).json({error:'Your media could not be loaded. Please retry.'});
        }
    });
}
module.exports={mount,rememberImage,ownsImage};
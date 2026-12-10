const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { PGlite } = require('@electric-sql/pglite');
const { importStudioHistory } = require('../workHistory');

test('Studio history copies only the signed-in owner’s threads and never resurrects removed imports', async () => {
    const db = new PGlite();
    try {
        const schema = fs.readFileSync(require.resolve('../auth'), 'utf8');
        for (const name of ['chats', 'user_projects', 'studio_projects', 'studio_project_chats', 'studio_project_threads', 'work_history_imports']) {
            await db.exec(schema.match(new RegExp('CREATE TABLE IF NOT EXISTS ' + name + ' \\([\\s\\S]*?\\n\\s*\\);'))[0]);
        }
        await db.exec("INSERT INTO studio_projects(owner_key, project_id, name) VALUES ('u_a','p','Science'), ('u_b','p','Private');");
        const artifact = { kind: 'code', data: '<!doctype html><html><title>Game</title></html>', publication: { id: 'game-id' } };
        for (const owner of ['u_a', 'u_b']) {
            await db.query("INSERT INTO studio_project_threads(owner_key, project_id, chat_id, messages, artifact) VALUES ($1,'p','t',$2,$3)",
                [owner, JSON.stringify([{ role: 'user', text: owner }, { role: 'assistant', text: 'Ready', artifact }]), JSON.stringify(artifact)]);
        }
        await db.query("INSERT INTO studio_project_chats(owner_key, project_id, messages) VALUES ('u_a','p',$1)",
            [JSON.stringify([{ role: 'user', text: 'Legacy thread' }])]);
        assert.equal(await importStudioHistory(db, 'u_a'), 2);
        assert.equal(await importStudioHistory(db, 'u_a'), 0);
        const { rows } = await db.query('SELECT owner_key, name, messages, study_state FROM chats ORDER BY name');
        assert.deepEqual(rows.map(row => row.owner_key), ['u_a', 'u_a']);
        assert.deepEqual(rows.map(row => row.name), ['Legacy thread', 'u_a']);
        assert.equal(rows[1].messages[1].workArtifact.publication.id, 'game-id');
        assert.deepEqual(rows[1].messages[1].artifact, artifact);
        assert.equal(rows[1].study_state.workImport.studioChatId, 't');
        const projects = await db.query('SELECT name FROM user_projects');
        assert.deepEqual(projects.rows.map(row => row.name), ['Science']);
        await db.exec('DELETE FROM chats');
        assert.equal(await importStudioHistory(db, 'u_a'), 0);
        assert.equal((await db.query('SELECT * FROM studio_project_threads')).rows.length, 2);
    } finally {
        await db.close();
    }
});

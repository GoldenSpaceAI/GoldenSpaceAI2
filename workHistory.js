const { createHash } = require('node:crypto');

function sourceId(parts) {
    return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

function importMessage(message, fallbackTime, importedId, index) {
    if (!message || typeof message !== 'object' || !['user', 'ai', 'assistant'].includes(message.role)) return null;
    const imported = {
        ...message,
        role: message.role === 'user' ? 'user' : 'ai',
        content: String(message.content ?? message.text ?? ''),
        timestamp: message.timestamp || message.at || fallbackTime,
        tool: 'work'
    };
    const artifact = message.artifact;
    if (artifact?.kind === 'code' && typeof artifact.data === 'string' && artifact.data.length <= 200000) {
        const versionId = sourceId([importedId, index]);
        imported.runnablePreview = artifact.data;
        imported.workArtifact = {
            kind: artifact.publication || message.mode === 'game' ? 'game' : 'website',
            title: String(artifact.title || artifact.topic || 'Code project').slice(0, 100),
            projectId: versionId,
            versionId,
            publication: artifact.publication
        };
    }
    return imported;
}

async function importStudioHistory(pool, ownerKey) {
    const { rows } = await pool.query(
        'SELECT s.*, p.name AS project_name, p.instructions, p.color, p.icon FROM (' +
        ' SELECT project_id, chat_id, title, messages, artifact, pending, created_at, updated_at FROM studio_project_threads WHERE owner_key=$1' +
        ' UNION ALL SELECT project_id, NULL, NULL, messages, artifact, pending, updated_at, updated_at FROM studio_project_chats WHERE owner_key=$1' +
        ') AS s JOIN studio_projects AS p ON p.owner_key=$1 AND p.project_id=s.project_id' +
        ' WHERE NOT EXISTS (SELECT 1 FROM work_history_imports AS i WHERE i.owner_key=$1' +
        " AND i.source_project_id=s.project_id AND i.source_thread_id=COALESCE(s.chat_id, ''))" +
        ' ORDER BY s.updated_at DESC LIMIT 50', [ownerKey]
    );
    let imported = 0;
    for (const row of rows) {
        const threadId = row.chat_id || '';
        const importedId = 'work_' + sourceId([row.project_id, threadId]);
        const projectId = 'work_project_' + sourceId([row.project_id]);
        const messages = (Array.isArray(row.messages) ? row.messages : []).map(
            (message, index) => importMessage(message, row.updated_at, importedId, index)
        ).filter(Boolean);
        if (row.artifact && !messages.some(message => JSON.stringify(message.artifact) === JSON.stringify(row.artifact))) {
            messages.push(importMessage({ role: 'assistant', artifact: row.artifact }, row.updated_at, importedId, messages.length));
        }
        const title = row.title && row.title !== 'New Studio chat' ? row.title
            : messages.find(message => message.role === 'user' && message.content.trim())?.content.trim().slice(0, 100) || row.project_name;
        const history = { studioProjectId: row.project_id, studioChatId: threadId || null, pending: row.pending || null };
        const result = await pool.query(
            'WITH claimed AS (' +
            ' INSERT INTO work_history_imports(owner_key, source_project_id, source_thread_id, target_chat_id) VALUES ($1,$2,$3,$4)' +
            ' ON CONFLICT DO NOTHING RETURNING owner_key' +
            '), project AS (' +
            ' INSERT INTO user_projects(owner_key, project_id, name, instructions, color, icon)' +
            ' SELECT owner_key,$5,$6,$7,$8,$9 FROM claimed ON CONFLICT DO NOTHING' +
            ') INSERT INTO chats(owner_key, chat_id, name, messages, created_at, updated_at, named, project_id, study_state)' +
            ' SELECT owner_key,$4,$10,$11::jsonb,$12,$13,TRUE,$5,$14::jsonb FROM claimed' +
            ' ON CONFLICT DO NOTHING',
            [ownerKey, row.project_id, threadId, importedId, projectId, row.project_name, row.instructions, row.color, row.icon,
                title, JSON.stringify(messages), row.created_at, row.updated_at, JSON.stringify({ workImport: history })]
        );
        imported += result.rowCount;
    }
    return imported;
}

module.exports = { importStudioHistory };

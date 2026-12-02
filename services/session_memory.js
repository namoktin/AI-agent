/**
 * services/session_memory.js
 * Persistent Multi-Turn Session Memory keyed by `sessionId`.
 * Stores concise turn summaries, created/edited artifact paths, and verified facts
 * so users can continue iterating across multiple turns without losing context.
 */

const fs = require('fs');
const path = require('path');

const SESSIONS_DIR = path.resolve(__dirname, '..', 'memory', 'sessions');

function ensureDir() {
    if (!fs.existsSync(SESSIONS_DIR)) {
        fs.mkdirSync(SESSIONS_DIR, { recursive: true });
    }
}

function sanitizeSessionId(sessionId) {
    return String(sessionId || '').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 80);
}

function getSessionFilePath(sessionId) {
    ensureDir();
    return path.join(SESSIONS_DIR, `${sanitizeSessionId(sessionId)}.json`);
}

function loadSession(sessionId) {
    if (!sessionId) return null;
    const fp = getSessionFilePath(sessionId);
    if (!fs.existsSync(fp)) {
        return {
            sessionId: sanitizeSessionId(sessionId),
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
            turns: [],
            artifacts: [],
            verifiedFacts: []
        };
    }
    try {
        return JSON.parse(fs.readFileSync(fp, 'utf8'));
    } catch (e) {
        return {
            sessionId: sanitizeSessionId(sessionId),
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
            turns: [],
            artifacts: [],
            verifiedFacts: []
        };
    }
}

function saveSession(session) {
    if (!session || !session.sessionId) return;
    ensureDir();
    const fp = getSessionFilePath(session.sessionId);
    session.updatedAt = new Date().toISOString();
    const tmp = `${fp}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(session, null, 2), 'utf8');
    fs.renameSync(tmp, fp);
}

/**
 * Extract concrete file paths / artifacts mentioned in tool logs or final responses.
 */
function extractArtifactPathsFromText(text = '') {
    if (!text || typeof text !== 'string') return [];
    const found = new Set();
    const regex = /(?:[A-Za-z]:[\\/][^\s"'`<>|)\]]+\.(?:md|txt|csv|json|py|js|html|xlsx|pdf|png|jpg|mp3|mp4)|(?:output|memory|reports|workspace)[\\/][^\s"'`<>|)\]]+\.(?:md|txt|csv|json|py|js|html|xlsx|pdf|png|jpg|mp3|mp4))/gi;
    const matches = text.match(regex) || [];
    for (const m of matches) {
        const clean = m.replace(/[.,;:]+$/, '');
        if (clean.length > 4) found.add(clean);
    }
    return Array.from(found);
}

/**
 * Build a concise prompt prefix injecting prior session history and artifact paths.
 */
function buildSessionPromptContext(sessionId) {
    if (!sessionId) return '';
    const session = loadSession(sessionId);
    if (!session || (session.turns.length === 0 && session.artifacts.length === 0)) {
        return '';
    }

    const recentTurns = session.turns.slice(-5).map((t, i) =>
        `[Lượt ${i + 1} - ${t.timestamp}]\n- Người dùng: ${t.userRequest}\n- Kết quả đã bàn giao: ${t.assistantSummary}`
    ).join('\n\n');

    const artifactsSection = session.artifacts.length > 0
        ? `\nDANH SÁCH TỆP / ARTIFACTS ĐÃ TẠO TRONG PHIÊN NÀY (ĐƯỜNG DẪN THẬT TRÊN ĐĨA):\n${session.artifacts.map(a => `- ${a}`).join('\n')}`
        : '';

    return `[SESSION MEMORY — NGỮ CẢNH HỘI THOẠI NỐI TIẾP (sessionId: ${session.sessionId})]:
${recentTurns}${artifactsSection}
--- HẾT NGỮ CẢNH PHIÊN TRƯỚC — HÃY TIẾP TỤC XỬ LÝ YÊU CẦU MỚI DƯỚI ĐÂY ---`;
}

/**
 * Append a completed turn and newly discovered artifacts to the session store.
 */
function recordTurn(sessionId, { userRequest = '', resultText = '', artifacts = [], mode = 'adaptive' } = {}) {
    if (!sessionId) return null;
    const session = loadSession(sessionId);
    const extractedFromResult = extractArtifactPathsFromText(resultText);
    const allArtifacts = new Set([...(session.artifacts || []), ...artifacts, ...extractedFromResult]);

    session.artifacts = Array.from(allArtifacts).slice(-30);
    session.turns.push({
        timestamp: new Date().toISOString(),
        mode,
        userRequest: String(userRequest).slice(0, 500),
        assistantSummary: String(resultText).slice(0, 1000)
    });
    if (session.turns.length > 15) {
        session.turns = session.turns.slice(-15);
    }

    saveSession(session);
    return session;
}

function clearSession(sessionId) {
    if (!sessionId) return false;
    const fp = getSessionFilePath(sessionId);
    if (fs.existsSync(fp)) {
        fs.unlinkSync(fp);
        return true;
    }
    return false;
}

module.exports = {
    loadSession,
    saveSession,
    recordTurn,
    clearSession,
    buildSessionPromptContext,
    extractArtifactPathsFromText
};

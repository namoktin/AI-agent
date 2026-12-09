/**
 * core/assistant/PersonalAssistant.js
 * V6 Local-First Personal Assistant (ZERO external API keys required):
 *  - Tasks (add, list, complete, delete, priority, dueDate)
 *  - Notes (add, list, search, delete, tags)
 *  - Reminders (add, list, getDueReminders, dismiss)
 *  - Morning Briefing (aggregates today's tasks, overdue items, due reminders, recent notes)
 *  - Honest External Integration Guard: Gmail & Calendar are ONLY enabled if real OAuth tokens
 *    exist in environment/config; NEVER fabricates emails or calendar events!
 */

'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { GoogleOAuthClient } = require('./GoogleOAuthClient');
const { WhatsAppClient } = require('./WhatsAppClient');

function atomicWriteJson(filePath, data) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
    fs.renameSync(tmp, filePath);
}

function readJsonSafe(filePath, fallback) {
    try {
        if (!fs.existsSync(filePath)) return fallback;
        return JSON.parse(fs.readFileSync(filePath, 'utf8'));
    } catch (_) {
        return fallback;
    }
}

function genId(prefix) {
    return `${prefix}_${Date.now()}_${crypto.randomBytes(2).toString('hex')}`;
}

class PersonalAssistant {
    constructor(baseDir = process.cwd(), options = {}) {
        this.baseDir = path.resolve(baseDir);
        this.dataPath = path.resolve(options.dataPath || path.join(this.baseDir, 'memory', 'personal_assistant', 'store.json'));
        this.googleOAuth = options.googleOAuth || new GoogleOAuthClient(this.baseDir, options.googleOAuthOptions || {});
        this.whatsApp = options.whatsApp || new WhatsAppClient(options.whatsAppOptions || {});
    }

    _readStore() {
        return readJsonSafe(this.dataPath, {
            tasks: [],
            notes: [],
            reminders: [],
            updatedAt: null
        });
    }

    _writeStore(store) {
        atomicWriteJson(this.dataPath, { ...store, updatedAt: new Date().toISOString() });
    }

    getExternalIntegrationStatus() {
        const googleStatus = this.googleOAuth.getStatus();
        const hasGmailEnv = Boolean(process.env.GMAIL_OAUTH_ACCESS_TOKEN || process.env.GOOGLE_GMAIL_REFRESH_TOKEN);
        const hasCalendarEnv = Boolean(process.env.GCAL_OAUTH_ACCESS_TOKEN || process.env.GOOGLE_CALENDAR_REFRESH_TOKEN);
        const gmailConnected = Boolean(googleStatus.connected || hasGmailEnv);
        const calendarConnected = Boolean(googleStatus.connected || hasCalendarEnv);
        const whatsappStatus = this.whatsApp.getStatus();
        return {
            gmail: {
                connected: gmailConnected,
                status: gmailConnected ? 'OAUTH_CONFIGURED' : 'GOOGLE_OAUTH_NOT_CONFIGURED',
                authUrl: '/api/google/auth',
                inboxEndpoint: '/api/google/gmail/inbox',
                note: gmailConnected
                    ? `Google OAuth connected (${googleStatus.tokenSource || 'env'}).`
                    : 'Gmail not connected (requires real Google OAuth via /api/google/auth; zero fabricated emails).'
            },
            calendar: {
                connected: calendarConnected,
                status: calendarConnected ? 'OAUTH_CONFIGURED' : 'GOOGLE_OAUTH_NOT_CONFIGURED',
                authUrl: '/api/google/auth',
                todayEndpoint: '/api/google/calendar/today',
                note: calendarConnected
                    ? `Google OAuth connected (${googleStatus.tokenSource || 'env'}).`
                    : 'Calendar not connected (requires real Google OAuth via /api/google/auth; zero fabricated events).'
            },
            messaging: whatsappStatus
        };
    }

    // --- TASKS ---
    addTask({ title, priority = 'normal', dueDate = null, tags = [] } = {}) {
        const cleanTitle = String(title || '').trim();
        if (!cleanTitle) throw new Error('Task title is required');
        const store = this._readStore();
        const item = {
            id: genId('tsk'),
            title: cleanTitle,
            priority: ['low', 'normal', 'high', 'urgent'].includes(priority) ? priority : 'normal',
            dueDate: dueDate ? String(dueDate) : null,
            tags: Array.isArray(tags) ? tags.map(String) : [],
            completed: false,
            createdAt: new Date().toISOString(),
            completedAt: null
        };
        store.tasks.push(item);
        this._writeStore(store);
        return item;
    }

    listTasks({ status = null, completed = null, priority = null } = {}) {
        let effectiveCompleted = completed;
        if (effectiveCompleted === null && status && status !== 'all') {
            if (status === 'open' || status === 'pending' || status === 'active') effectiveCompleted = false;
            else if (status === 'completed' || status === 'done') effectiveCompleted = true;
        }
        return this._readStore().tasks.filter(t => {
            if (effectiveCompleted !== null && t.completed !== Boolean(effectiveCompleted)) return false;
            if (priority && t.priority !== priority) return false;
            return true;
        });
    }

    completeTask(taskId) {
        const store = this._readStore();
        const item = store.tasks.find(t => t.id === taskId);
        if (!item) throw new Error(`Task not found: ${taskId}`);
        item.completed = true;
        item.completedAt = new Date().toISOString();
        this._writeStore(store);
        return item;
    }

    deleteTask(taskId) {
        const store = this._readStore();
        const before = store.tasks.length;
        store.tasks = store.tasks.filter(t => t.id !== taskId);
        if (store.tasks.length === before) return false;
        this._writeStore(store);
        return true;
    }

    // --- NOTES ---
    addNote({ title = 'Quick Note', content, tags = [] } = {}) {
        const cleanContent = String(content || '').trim();
        if (!cleanContent) throw new Error('Note content is required');
        const store = this._readStore();
        const item = {
            id: genId('nte'),
            title: String(title || 'Quick Note').trim(),
            content: cleanContent,
            tags: Array.isArray(tags) ? tags.map(String) : [],
            createdAt: new Date().toISOString()
        };
        store.notes.push(item);
        this._writeStore(store);
        return item;
    }

    listNotes({ query = null, tag = null } = {}) {
        const q = query ? String(query).toLowerCase().trim() : null;
        return this._readStore().notes.filter(n => {
            if (tag && !(n.tags || []).includes(tag)) return false;
            if (q && !(`${n.title} ${n.content} ${(n.tags || []).join(' ')}`.toLowerCase().includes(q))) return false;
            return true;
        });
    }

    deleteNote(noteId) {
        const store = this._readStore();
        const before = store.notes.length;
        store.notes = store.notes.filter(n => n.id !== noteId);
        if (store.notes.length === before) return false;
        this._writeStore(store);
        return true;
    }

    // --- REMINDERS ---
    addReminder({ message, remindAt } = {}) {
        const cleanMsg = String(message || '').trim();
        if (!cleanMsg) throw new Error('Reminder message is required');
        const iso = remindAt ? new Date(remindAt).toISOString() : new Date(Date.now() + 3600000).toISOString();
        const store = this._readStore();
        const item = {
            id: genId('rem'),
            message: cleanMsg,
            remindAt: iso,
            dismissed: false,
            createdAt: new Date().toISOString()
        };
        store.reminders.push(item);
        this._writeStore(store);
        return item;
    }

    listReminders({ includeDismissed = false } = {}) {
        return this._readStore().reminders.filter(r => includeDismissed || !r.dismissed);
    }

    getDueReminders(now = new Date()) {
        const nowMs = new Date(now).getTime();
        return this.listReminders({ includeDismissed: false }).filter(r => new Date(r.remindAt).getTime() <= nowMs);
    }

    dismissReminder(reminderId) {
        const store = this._readStore();
        const item = store.reminders.find(r => r.id === reminderId);
        if (!item) throw new Error(`Reminder not found: ${reminderId}`);
        item.dismissed = true;
        this._writeStore(store);
        return item;
    }

    // --- MORNING BRIEFING (100% Local & Truthful) ---
    getMorningBriefing(now = new Date()) {
        const nowObj = new Date(now);
        const todayStr = nowObj.toISOString().slice(0, 10);
        const openTasks = this.listTasks({ completed: false });
        const urgentOrHigh = openTasks.filter(t => t.priority === 'urgent' || t.priority === 'high');
        const dueTodayOrOverdue = openTasks.filter(t => t.dueDate && String(t.dueDate).slice(0, 10) <= todayStr);
        const activeReminders = this.listReminders({ includeDismissed: false });
        const dueReminders = this.getDueReminders(nowObj);
        const recentNotes = this.listNotes().slice(-5);
        const externalIntegrations = this.getExternalIntegrationStatus();

        const lines = [
            `# Morning Briefing (${todayStr})`,
            '',
            `## Tasks (${openTasks.length} open | ${urgentOrHigh.length} high/urgent | ${dueTodayOrOverdue.length} due today/overdue)`,
            ...(openTasks.length > 0
                ? openTasks.slice(0, 10).map(t => `- [${t.priority.toUpperCase()}] ${t.title}${t.dueDate ? ` (due: ${t.dueDate})` : ''}`)
                : ['- No open tasks.']),
            '',
            `## Reminders (${activeReminders.length} active | ${dueReminders.length} due now)`,
            ...(activeReminders.length > 0
                ? activeReminders.slice(0, 10).map(r => `- ${r.message} (at: ${r.remindAt})`)
                : ['- No active reminders.']),
            '',
            `## Recent Notes (${recentNotes.length})`,
            ...(recentNotes.length > 0
                ? recentNotes.map(n => `- **${n.title}**: ${n.content.slice(0, 120)}`)
                : ['- No saved notes.']),
            '',
            '## External Integrations (Honest Status)',
            `- Gmail: ${externalIntegrations.gmail.status} — ${externalIntegrations.gmail.note}`,
            `- Calendar: ${externalIntegrations.calendar.status} — ${externalIntegrations.calendar.note}`
        ];

        return {
            date: todayStr,
            counts: {
                openTasks: openTasks.length,
                highPriorityTasks: urgentOrHigh.length,
                dueOrOverdueTasks: dueTodayOrOverdue.length,
                activeReminders: activeReminders.length,
                dueReminders: dueReminders.length,
                notes: recentNotes.length
            },
            openTasks,
            activeReminders,
            dueReminders,
            recentNotes,
            externalIntegrations,
            markdown: lines.join('\n')
        };
    }

    /**
     * Lightweight deterministic natural-language intent router for local personal assistant requests
     * (handles explicit morning briefing / add task / add note / add reminder / honest Gmail/Calendar refusal with 0 LLM tokens!).
     */
    tryHandleLocalRequest(userRequest = '') {
        const text = String(userRequest || '').trim();
        if (!text) return null;

        // Honest Gmail / Calendar check when OAuth not configured (NEVER fabricate emails or events!)
        if (/\b(check\s+my\s+gmail|read\s+my\s+emails?|check\s+my\s+calendar|show\s+my\s+(?:google\s+)?calendar|kiểm\s+tra\s+gmail|xem\s+lịch\s+google)\b/i.test(text)) {
            const ext = this.getExternalIntegrationStatus();
            if (!ext.gmail.connected && /gmail|email/i.test(text)) {
                return { handled: true, action: 'external_oauth_required', result: `Gmail chưa được kết nối OAuth thật (${ext.gmail.status}). Không thể đọc hoặc tự bịa email.`, externalIntegrations: ext };
            }
            if (!ext.calendar.connected && /calendar|lịch/i.test(text)) {
                return { handled: true, action: 'external_oauth_required', result: `Google Calendar chưa được kết nối OAuth thật (${ext.calendar.status}). Không thể đọc hoặc tự bịa sự kiện lịch.`, externalIntegrations: ext };
            }
        }

        // Morning briefing
        if (/\b(morning\s+briefing|daily\s+briefing|bản\s+tin\s+buổi\s+sáng|tóm\s+tắt\s+hôm\s+nay)\b/i.test(text)) {
            const briefing = this.getMorningBriefing();
            return { handled: true, action: 'morning_briefing', result: briefing.markdown, briefing };
        }

        // Add task: "add task: ..." or "thêm việc: ..."
        const taskM = text.match(/^(?:add\s+task|new\s+task|thêm\s+(?:việc|task))\s*[:\-]\s*(.+)$/i);
        if (taskM) {
            const item = this.addTask({ title: taskM[1].trim() });
            return { handled: true, action: 'add_task', result: `Added local task [${item.id}]: ${item.title}`, item };
        }

        // Add note: "add note: ...", "note: ...", or "ghi chú: ..."
        const noteM = text.match(/^(?:add\s+note|save\s+note|note|ghi\s+chú)\s*[:\-]\s*(.+)$/i);
        if (noteM) {
            const item = this.addNote({ content: noteM[1].trim() });
            return { handled: true, action: 'add_note', result: `Saved local note [${item.id}]: ${item.content}`, item };
        }

        // Add reminder: "remind me: ...", "remind me to ...", or "nhắc tôi: ..."
        const remM = text.match(/^(?:(?:remind\s+me|add\s+reminder|nhắc\s+tôi)\s*[:\-]\s*|remind\s+me\s+to\s+)(.+)$/i);
        if (remM) {
            const item = this.addReminder({ message: remM[1].trim() });
            return { handled: true, action: 'add_reminder', result: `Scheduled local reminder [${item.id}]: ${item.message} (at ${item.remindAt})`, item };
        }

        return null;
    }
}

module.exports = { PersonalAssistant };

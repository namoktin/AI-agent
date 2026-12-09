/**
 * core/assistant/GoogleOAuthClient.js
 * Real Google OAuth2 + Gmail API + Google Calendar API client (zero external npm dependencies).
 *
 * Security & Honesty Rules:
 *  - NEVER hardcodes client IDs, client secrets, or OAuth tokens.
 *  - Persists OAuth tokens strictly to a local gitignored file (memory/oauth/google_tokens.json, 0600 on POSIX).
 *  - Automatically refreshes expired access_token using refresh_token via Google's official token endpoint.
 *  - When OAuth is not configured or not authorized, returns code GOOGLE_OAUTH_NOT_CONFIGURED and
 *    NEVER fabricates emails or calendar events.
 */

'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const GOOGLE_AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const GMAIL_API_BASE = 'https://gmail.googleapis.com/gmail/v1/users/me';
const CALENDAR_API_BASE = 'https://www.googleapis.com/calendar/v3/calendars/primary';

const DEFAULT_SCOPES = [
    'https://www.googleapis.com/auth/gmail.readonly',
    'https://www.googleapis.com/auth/calendar.readonly',
    'https://www.googleapis.com/auth/userinfo.email'
];

function atomicWriteJsonPrivate(filePath, data) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, filePath);
    try {
        if (process.platform !== 'win32') fs.chmodSync(filePath, 0o600);
    } catch (_) {}
}

function readJsonSafe(filePath) {
    try {
        if (!fs.existsSync(filePath)) return null;
        return JSON.parse(fs.readFileSync(filePath, 'utf8'));
    } catch (_) {
        return null;
    }
}

class GoogleOAuthClient {
    constructor(baseDir = process.cwd(), options = {}) {
        this.baseDir = path.resolve(baseDir);
        this.tokenFile = path.resolve(
            options.tokenFile
            || process.env.GOOGLE_OAUTH_TOKEN_FILE
            || path.join(this.baseDir, 'memory', 'oauth', 'google_tokens.json')
        );
        this.fetchFn = options.fetch || globalThis.fetch;
        this.port = Number(options.port || process.env.PORT || 3000);
        this.scopes = Array.isArray(options.scopes) && options.scopes.length > 0 ? options.scopes : DEFAULT_SCOPES;
        this._pendingStates = new Map(); // state -> createdAtMs
        this._stateTtlMs = 10 * 60 * 1000;
    }

    _getClientConfig() {
        const clientId = String(process.env.GOOGLE_CLIENT_ID || '').trim();
        const clientSecret = String(process.env.GOOGLE_CLIENT_SECRET || '').trim();
        const redirectUri = String(
            process.env.GOOGLE_REDIRECT_URI || `http://127.0.0.1:${this.port}/api/google/callback`
        ).trim();
        return {
            clientId,
            clientSecret,
            redirectUri,
            clientConfigured: Boolean(clientId && clientSecret)
        };
    }

    _loadStoredTokens() {
        const fileData = readJsonSafe(this.tokenFile) || {};
        const envAccess = String(process.env.GMAIL_OAUTH_ACCESS_TOKEN || process.env.GCAL_OAUTH_ACCESS_TOKEN || process.env.GOOGLE_OAUTH_ACCESS_TOKEN || '').trim();
        const envRefresh = String(process.env.GOOGLE_OAUTH_REFRESH_TOKEN || process.env.GOOGLE_GMAIL_REFRESH_TOKEN || process.env.GOOGLE_CALENDAR_REFRESH_TOKEN || '').trim();

        const accessToken = fileData.access_token || envAccess || '';
        const refreshToken = fileData.refresh_token || envRefresh || '';
        const expiryDate = Number(fileData.expiry_date || 0) || null;
        const scope = fileData.scope || '';
        const source = fileData.access_token || fileData.refresh_token
            ? 'local_token_file'
            : ((envAccess || envRefresh) ? 'env' : 'none');

        return {
            access_token: accessToken,
            refresh_token: refreshToken,
            expiry_date: expiryDate,
            token_type: fileData.token_type || 'Bearer',
            scope,
            updated_at: fileData.updated_at || null,
            source
        };
    }

    _saveTokens(tokenData) {
        const existing = readJsonSafe(this.tokenFile) || {};
        const expiresInSec = Number(tokenData.expires_in || 0);
        const expiryDate = tokenData.expiry_date
            || (expiresInSec > 0 ? Date.now() + expiresInSec * 1000 : existing.expiry_date || null);

        const merged = {
            access_token: tokenData.access_token || existing.access_token || '',
            refresh_token: tokenData.refresh_token || existing.refresh_token || '',
            token_type: tokenData.token_type || existing.token_type || 'Bearer',
            scope: tokenData.scope || existing.scope || this.scopes.join(' '),
            expiry_date: expiryDate,
            updated_at: new Date().toISOString()
        };
        atomicWriteJsonPrivate(this.tokenFile, merged);
        return merged;
    }

    _pruneStates() {
        const now = Date.now();
        for (const [st, ts] of this._pendingStates.entries()) {
            if (now - ts > this._stateTtlMs) this._pendingStates.delete(st);
        }
    }

    getStatus() {
        const cfg = this._getClientConfig();
        const tok = this._loadStoredTokens();
        const hasAccessToken = Boolean(tok.access_token);
        const hasRefreshToken = Boolean(tok.refresh_token);
        const hasAnyToken = hasAccessToken || hasRefreshToken;
        const isExpired = Boolean(tok.expiry_date && Date.now() >= tok.expiry_date - 60000);

        let status = 'GOOGLE_OAUTH_NOT_CONFIGURED';
        let connected = false;
        if (hasAnyToken) {
            if (!isExpired || (hasRefreshToken && cfg.clientConfigured)) {
                status = 'CONNECTED';
                connected = true;
            } else {
                status = 'TOKEN_EXPIRED_REAUTH_REQUIRED';
                connected = false;
            }
        } else if (cfg.clientConfigured) {
            status = 'GOOGLE_OAUTH_NOT_CONFIGURED';
            connected = false;
        }

        return {
            connected,
            status,
            clientConfigured: cfg.clientConfigured,
            redirectUri: cfg.redirectUri,
            hasAccessToken,
            hasRefreshToken,
            tokenSource: tok.source,
            tokenExpired: isExpired,
            expiresAt: tok.expiry_date ? new Date(tok.expiry_date).toISOString() : null,
            scopes: tok.scope ? tok.scope.split(/\s+/).filter(Boolean) : [],
            authEndpoint: '/api/google/auth',
            setupGuide: 'QUICKSTART.md'
        };
    }

    buildAuthUrl() {
        const cfg = this._getClientConfig();
        if (!cfg.clientConfigured) {
            return {
                ok: false,
                code: 'GOOGLE_OAUTH_NOT_CONFIGURED',
                error: 'GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET are not configured in .env. See QUICKSTART.md.'
            };
        }
        this._pruneStates();
        const state = crypto.randomBytes(16).toString('hex');
        this._pendingStates.set(state, Date.now());

        const params = new URLSearchParams({
            client_id: cfg.clientId,
            redirect_uri: cfg.redirectUri,
            response_type: 'code',
            scope: this.scopes.join(' '),
            access_type: 'offline',
            prompt: 'consent',
            include_granted_scopes: 'true',
            state
        });

        return {
            ok: true,
            state,
            authUrl: `${GOOGLE_AUTH_URL}?${params.toString()}`
        };
    }

    async handleCallback({ code, state, error } = {}) {
        if (error) {
            return { ok: false, code: 'GOOGLE_OAUTH_DENIED', error: `Google OAuth denied: ${error}` };
        }
        const cfg = this._getClientConfig();
        if (!cfg.clientConfigured) {
            return {
                ok: false,
                code: 'GOOGLE_OAUTH_NOT_CONFIGURED',
                error: 'GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET are not configured in .env.'
            };
        }
        if (!code || !String(code).trim()) {
            return { ok: false, code: 'MISSING_AUTH_CODE', error: 'Missing OAuth authorization code.' };
        }
        this._pruneStates();
        if (!state || !this._pendingStates.has(String(state))) {
            return { ok: false, code: 'INVALID_OAUTH_STATE', error: 'Invalid or expired OAuth state parameter.' };
        }
        this._pendingStates.delete(String(state));

        const body = new URLSearchParams({
            code: String(code).trim(),
            client_id: cfg.clientId,
            client_secret: cfg.clientSecret,
            redirect_uri: cfg.redirectUri,
            grant_type: 'authorization_code'
        });

        const res = await this.fetchFn(GOOGLE_TOKEN_URL, {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: body.toString()
        });
        const data = await res.json();
        if (!res.ok || data.error) {
            return {
                ok: false,
                code: 'GOOGLE_TOKEN_EXCHANGE_FAILED',
                error: data.error_description || data.error || `HTTP ${res.status}`
            };
        }

        const saved = this._saveTokens(data);
        return {
            ok: true,
            status: 'CONNECTED',
            hasRefreshToken: Boolean(saved.refresh_token),
            expiresAt: saved.expiry_date ? new Date(saved.expiry_date).toISOString() : null,
            scopes: saved.scope ? saved.scope.split(/\s+/).filter(Boolean) : []
        };
    }

    async refreshAccessToken() {
        const cfg = this._getClientConfig();
        const tok = this._loadStoredTokens();
        if (!tok.refresh_token) {
            const err = new Error('No Google OAuth refresh token stored. Authorize via /api/google/auth first.');
            err.code = 'GOOGLE_OAUTH_NOT_CONFIGURED';
            throw err;
        }
        if (!cfg.clientConfigured) {
            const err = new Error('GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET are required to refresh Google OAuth token.');
            err.code = 'GOOGLE_OAUTH_NOT_CONFIGURED';
            throw err;
        }

        const body = new URLSearchParams({
            client_id: cfg.clientId,
            client_secret: cfg.clientSecret,
            refresh_token: tok.refresh_token,
            grant_type: 'refresh_token'
        });

        const res = await this.fetchFn(GOOGLE_TOKEN_URL, {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: body.toString()
        });
        const data = await res.json();
        if (!res.ok || data.error || !data.access_token) {
            const err = new Error(data.error_description || data.error || `Token refresh failed (HTTP ${res.status})`);
            err.code = 'GOOGLE_TOKEN_REFRESH_FAILED';
            throw err;
        }

        const saved = this._saveTokens(data);
        return saved.access_token;
    }

    async getValidAccessToken() {
        const tok = this._loadStoredTokens();
        if (!tok.access_token && !tok.refresh_token) {
            const err = new Error('Google OAuth is not configured/connected. Visit /api/google/auth after setting GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET.');
            err.code = 'GOOGLE_OAUTH_NOT_CONFIGURED';
            throw err;
        }

        const needsRefresh = !tok.access_token || (tok.expiry_date && Date.now() >= tok.expiry_date - 60000);
        if (needsRefresh) {
            if (tok.refresh_token) {
                return await this.refreshAccessToken();
            }
            const err = new Error('Google OAuth access token expired and no refresh_token is available. Re-authorize via /api/google/auth.');
            err.code = 'GOOGLE_OAUTH_NOT_CONFIGURED';
            throw err;
        }
        return tok.access_token;
    }

    async _authorizedGetJson(url, retryOn401 = true) {
        let token = await this.getValidAccessToken();
        let res = await this.fetchFn(url, {
            method: 'GET',
            headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' }
        });
        if (res.status === 401 && retryOn401) {
            const tok = this._loadStoredTokens();
            if (tok.refresh_token) {
                token = await this.refreshAccessToken();
                res = await this.fetchFn(url, {
                    method: 'GET',
                    headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' }
                });
            }
        }
        const data = await res.json();
        if (!res.ok) {
            const err = new Error(data?.error?.message || `Google API HTTP ${res.status}`);
            err.code = 'GOOGLE_API_ERROR';
            err.httpStatus = res.status;
            throw err;
        }
        return data;
    }

    async getGmailInbox({ maxResults = 10, query = 'in:inbox' } = {}) {
        const limit = Math.min(25, Math.max(1, Number(maxResults) || 10));
        const listParams = new URLSearchParams({ maxResults: String(limit), q: String(query || 'in:inbox') });
        const listData = await this._authorizedGetJson(`${GMAIL_API_BASE}/messages?${listParams.toString()}`);
        const rawMessages = Array.isArray(listData.messages) ? listData.messages : [];

        const messages = [];
        for (const m of rawMessages.slice(0, limit)) {
            const detailUrl = `${GMAIL_API_BASE}/messages/${encodeURIComponent(m.id)}?format=metadata&metadataHeaders=Subject&metadataHeaders=From&metadataHeaders=Date`;
            const detail = await this._authorizedGetJson(detailUrl);
            const headers = Array.isArray(detail?.payload?.headers) ? detail.payload.headers : [];
            const pickHeader = (name) => headers.find(h => String(h.name || '').toLowerCase() === name.toLowerCase())?.value || '';
            messages.push({
                id: detail.id || m.id,
                threadId: detail.threadId || m.threadId || null,
                from: pickHeader('From'),
                subject: pickHeader('Subject') || '(no subject)',
                date: pickHeader('Date'),
                snippet: String(detail.snippet || '')
            });
        }

        return {
            source: 'gmail_api_live',
            count: messages.length,
            messages
        };
    }

    async getCalendarToday({ now = new Date() } = {}) {
        const ref = new Date(now);
        const start = new Date(ref);
        start.setHours(0, 0, 0, 0);
        const end = new Date(ref);
        end.setHours(23, 59, 59, 999);

        const params = new URLSearchParams({
            timeMin: start.toISOString(),
            timeMax: end.toISOString(),
            singleEvents: 'true',
            orderBy: 'startTime',
            maxResults: '50'
        });

        const data = await this._authorizedGetJson(`${CALENDAR_API_BASE}/events?${params.toString()}`);
        const rawItems = Array.isArray(data.items) ? data.items : [];
        const events = rawItems.map(ev => ({
            id: ev.id || null,
            summary: ev.summary || '(untitled event)',
            status: ev.status || 'confirmed',
            start: ev.start?.dateTime || ev.start?.date || null,
            end: ev.end?.dateTime || ev.end?.date || null,
            location: ev.location || null,
            htmlLink: ev.htmlLink || null
        }));

        return {
            source: 'google_calendar_api_live',
            date: ref.toISOString().slice(0, 10),
            count: events.length,
            events
        };
    }
}

module.exports = {
    GoogleOAuthClient,
    DEFAULT_SCOPES
};

/**
 * core/assistant/WhatsAppClient.js
 * Single real messaging channel for Cyber Agent Pro v6.1:
 *   - Selected Channel: WhatsApp via Meta Cloud API (official Graph API, direct HTTPS, zero extra npm packages).
 *   - Required Environment Variables:
 *       WHATSAPP_TOKEN   (Meta Graph API permanent/system-user access token)
 *       PHONE_NUMBER_ID  (WhatsApp Business Phone Number ID; also supports WHATSAPP_PHONE_NUMBER_ID alias)
 *       WHATSAPP_API_VERSION (optional, defaults to 'v21.0')
 *
 * Honesty & Safety Guarantees:
 *  - NEVER pretends a message was sent when credentials are missing (returns MESSAGE_NOT_CONFIGURED).
 *  - NEVER sends real messages unless BOTH credentials exist AND caller provides valid { to, text }.
 *  - NEVER logs or exposes WHATSAPP_TOKEN.
 */

'use strict';

class WhatsAppClient {
    constructor(options = {}) {
        this.fetchFn = options.fetch || globalThis.fetch;
    }

    _getConfig() {
        const token = String(process.env.WHATSAPP_TOKEN || '').trim();
        const phoneNumberId = String(process.env.PHONE_NUMBER_ID || process.env.WHATSAPP_PHONE_NUMBER_ID || '').trim();
        const apiVersion = String(process.env.WHATSAPP_API_VERSION || 'v21.0').trim() || 'v21.0';
        return {
            token,
            phoneNumberId,
            apiVersion,
            configured: Boolean(token && phoneNumberId)
        };
    }

    getStatus() {
        const cfg = this._getConfig();
        return {
            channel: 'whatsapp_meta_cloud',
            connected: cfg.configured,
            status: cfg.configured ? 'CONFIGURED' : 'MESSAGE_NOT_CONFIGURED',
            apiVersion: cfg.apiVersion,
            hasToken: Boolean(cfg.token),
            hasPhoneNumberId: Boolean(cfg.phoneNumberId),
            note: cfg.configured
                ? 'Meta WhatsApp Cloud API credentials present in environment.'
                : 'WhatsApp not configured. Set WHATSAPP_TOKEN and PHONE_NUMBER_ID in .env (zero fake sends).'
        };
    }

    static normalizeRecipient(rawTo) {
        const digits = String(rawTo || '').replace(/[^\d]/g, '');
        if (digits.length < 7 || digits.length > 15) return null;
        return digits;
    }

    async sendMessage({ to, text } = {}) {
        const cleanText = String(text || '').trim();
        const normalizedTo = WhatsAppClient.normalizeRecipient(to);

        if (!normalizedTo) {
            return {
                success: false,
                sent: false,
                channel: 'whatsapp_meta_cloud',
                code: 'INVALID_RECIPIENT',
                error: 'Valid recipient phone number in E.164 digits is required (e.g. "84901234567" or "+84901234567").'
            };
        }
        if (!cleanText) {
            return {
                success: false,
                sent: false,
                channel: 'whatsapp_meta_cloud',
                code: 'EMPTY_MESSAGE_TEXT',
                error: 'Message text is required.'
            };
        }
        if (cleanText.length > 4096) {
            return {
                success: false,
                sent: false,
                channel: 'whatsapp_meta_cloud',
                code: 'MESSAGE_TOO_LONG',
                error: 'WhatsApp text message exceeds 4096 character limit.'
            };
        }

        const cfg = this._getConfig();
        if (!cfg.configured) {
            return {
                success: false,
                sent: false,
                channel: 'whatsapp_meta_cloud',
                code: 'MESSAGE_NOT_CONFIGURED',
                error: 'WhatsApp Meta Cloud API is not configured. Set WHATSAPP_TOKEN and PHONE_NUMBER_ID in .env.'
            };
        }

        const endpoint = `https://graph.facebook.com/${encodeURIComponent(cfg.apiVersion)}/${encodeURIComponent(cfg.phoneNumberId)}/messages`;
        const payload = {
            messaging_product: 'whatsapp',
            recipient_type: 'individual',
            to: normalizedTo,
            type: 'text',
            text: {
                preview_url: false,
                body: cleanText
            }
        };

        const res = await this.fetchFn(endpoint, {
            method: 'POST',
            headers: {
                Authorization: `Bearer ${cfg.token}`,
                'Content-Type': 'application/json'
            },
            body: JSON.stringify(payload)
        });
        let data = {};
        try {
            data = await res.json();
        } catch (_) {}

        if (!res.ok) {
            return {
                success: false,
                sent: false,
                channel: 'whatsapp_meta_cloud',
                code: 'WHATSAPP_API_ERROR',
                httpStatus: res.status,
                error: data?.error?.message || `Meta Cloud API HTTP ${res.status}`
            };
        }

        return {
            success: true,
            sent: true,
            channel: 'whatsapp_meta_cloud',
            to: normalizedTo,
            messageId: data?.messages?.[0]?.id || null,
            providerStatus: data?.messages?.[0]?.message_status || 'accepted'
        };
    }
}

module.exports = { WhatsAppClient };

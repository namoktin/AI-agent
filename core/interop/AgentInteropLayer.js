/**
 * core/interop/AgentInteropLayer.js
 * Lightweight, zero-bloat Framework & Protocol Interoperability Layer.
 *
 * Canonical Internal Contract (`cyber-interop-v1.0`):
 *   taskInput, identity, context, tools, permissions, events, handoffs,
 *   status, result, evidence, errors, metadata
 *
 * Supported adapters:
 *   - mcp (Model Context Protocol JSON-RPC 2.0)
 *   - a2a (Agent-to-Agent Protocol AgentCard / tasks/send)
 *   - openai_agents (OpenAI Agents SDK handoffs/tools/run items)
 *   - langgraph (LangGraph Thread/State/Checkpoint mapping)
 *   - crewai (CrewAI Crew/Agent/Task/Kickoff mapping)
 *   - google_adk (Google ADK InvocationContext/Content/Event mapping)
 *   - openhands (OpenHands Action/Observation event stream mapping)
 *   - rest_external (Standard REST/Webhook external agent invocation)
 */

const crypto = require('crypto');

const CONTRACT_VERSION = 'cyber-interop-v1.0';

const SUPPORTED_PROTOCOLS = Object.freeze([
    'mcp',
    'a2a',
    'openai_agents',
    'langgraph',
    'crewai',
    'google_adk',
    'openhands',
    'rest_external'
]);

const PERMISSIVE_LICENSES = new Set([
    'MIT', 'APACHE-2.0', 'BSD-2-CLAUSE', 'BSD-3-CLAUSE', 'ISC', 'CC0-1.0', 'UNLICENSE'
]);

const COPYLEFT_OR_RESTRICTED = new Set([
    'GPL-2.0', 'GPL-3.0', 'AGPL-3.0', 'SSPL-1.0', 'PROPRIETARY', 'UNKNOWN'
]);

function generateId(prefix = 'iop') {
    return `${prefix}_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
}

function normalizeCanonicalTask(raw = {}) {
    const now = new Date().toISOString();
    return {
        contractVersion: CONTRACT_VERSION,
        protocol: String(raw.protocol || 'rest_external'),
        taskId: String(raw.taskId || generateId('task')),
        taskInput: String(raw.taskInput || raw.task || ''),
        identity: {
            tenantId: String(raw.identity?.tenantId || 'default'),
            userId: String(raw.identity?.userId || 'system'),
            agentId: String(raw.identity?.agentId || 'cyber_orchestrator'),
            role: String(raw.identity?.role || 'generalist')
        },
        context: raw.context && typeof raw.context === 'object' ? raw.context : {},
        tools: Array.isArray(raw.tools) ? raw.tools.map(t => (typeof t === 'string' ? { name: t } : t)) : [],
        permissions: Array.isArray(raw.permissions) ? raw.permissions : ['read'],
        events: Array.isArray(raw.events) ? raw.events : [],
        handoffs: Array.isArray(raw.handoffs) ? raw.handoffs : [],
        status: String(raw.status || 'PENDING'),
        result: raw.result ?? null,
        evidence: Array.isArray(raw.evidence) ? raw.evidence : [],
        errors: Array.isArray(raw.errors) ? raw.errors : [],
        metadata: {
            createdAt: raw.metadata?.createdAt || now,
            sourceFramework: raw.metadata?.sourceFramework || raw.protocol || 'cyber',
            ...(raw.metadata || {})
        }
    };
}

function normalizeCanonicalResponse(task, outcome = {}) {
    const base = normalizeCanonicalTask(task);
    return {
        ...base,
        status: outcome.status || (outcome.success ? 'COMPLETED' : 'FAILED'),
        result: outcome.result ?? outcome.output ?? null,
        evidence: Array.isArray(outcome.evidence) ? outcome.evidence : base.evidence,
        events: Array.isArray(outcome.events) ? [...base.events, ...outcome.events] : base.events,
        handoffs: Array.isArray(outcome.handoffs) ? [...base.handoffs, ...outcome.handoffs] : base.handoffs,
        errors: outcome.error
            ? [...base.errors, { message: String(outcome.error), at: new Date().toISOString() }]
            : (Array.isArray(outcome.errors) ? outcome.errors : base.errors),
        metadata: {
            ...base.metadata,
            completedAt: new Date().toISOString(),
            evidenceVerified: Boolean(outcome.evidenceVerified),
            evidenceScore: Number.isFinite(Number(outcome.evidenceScore)) ? Number(outcome.evidenceScore) : null,
            traceId: outcome.traceId || null
        }
    };
}

function validateExternalIntegrationLicense({ name = 'unknown', license = 'UNKNOWN', mode = 'api_adapter' } = {}) {
    const norm = String(license || 'UNKNOWN').trim().toUpperCase();
    if (PERMISSIVE_LICENSES.has(norm)) {
        return {
            name,
            license: norm,
            mode,
            compatible: true,
            decision: 'APPROVED',
            reason: `Permissive license (${norm}) safe for commercial platform integration.`
        };
    }
    if (mode === 'remote_api_only') {
        return {
            name,
            license: norm,
            mode,
            compatible: true,
            decision: 'APPROVED_REMOTE_PROTOCOL_ONLY',
            reason: `External service invoked strictly over network API without source bundling.`
        };
    }
    if (COPYLEFT_OR_RESTRICTED.has(norm)) {
        return {
            name,
            license: norm,
            mode,
            compatible: false,
            decision: 'BLOCKED_LEGAL_REVIEW_REQUIRED',
            reason: `License (${norm}) incompatible with direct bundling; use clean-room protocol adapter instead.`
        };
    }
    return {
        name,
        license: norm,
        mode,
        compatible: false,
        decision: 'REVIEW_REQUIRED',
        reason: `Unrecognized license (${norm}); manual compliance review required.`
    };
}

// =========================================================================
// PROTOCOL & FRAMEWORK ADAPTERS (Bidirectional Canonical Translation)
// =========================================================================

const ADAPTERS = {
    mcp: {
        name: 'Model Context Protocol (MCP)',
        specVersion: '2025-03-26',
        license: 'MIT',
        toCanonical(payload = {}) {
            const method = payload.method || 'tools/call';
            const params = payload.params || {};
            return normalizeCanonicalTask({
                protocol: 'mcp',
                taskId: String(payload.id || generateId('mcp')),
                taskInput: method === 'tools/call'
                    ? `Execute MCP tool ${params.name || 'unknown'} with arguments: ${JSON.stringify(params.arguments || {})}`
                    : `MCP request: ${method}`,
                tools: params.name ? [{ name: params.name, arguments: params.arguments || {} }] : [],
                context: { jsonrpc: payload.jsonrpc || '2.0', method, params },
                metadata: { sourceFramework: 'mcp', rpcId: payload.id ?? null }
            });
        },
        fromCanonical(canonical) {
            const c = normalizeCanonicalTask(canonical);
            const hasErr = c.errors.length > 0 || c.status === 'FAILED';
            if (hasErr) {
                return {
                    jsonrpc: '2.0',
                    id: c.metadata?.rpcId ?? c.taskId,
                    error: {
                        code: -32000,
                        message: c.errors[0]?.message || 'Execution failed',
                        data: { status: c.status, traceId: c.metadata?.traceId || null }
                    }
                };
            }
            return {
                jsonrpc: '2.0',
                id: c.metadata?.rpcId ?? c.taskId,
                result: {
                    content: [{ type: 'text', text: typeof c.result === 'string' ? c.result : JSON.stringify(c.result) }],
                    isError: false,
                    _meta: {
                        contractVersion: CONTRACT_VERSION,
                        evidenceVerified: Boolean(c.metadata?.evidenceVerified),
                        evidenceScore: c.metadata?.evidenceScore ?? null
                    }
                }
            };
        }
    },

    a2a: {
        name: 'Agent-to-Agent Protocol (A2A)',
        specVersion: '0.2',
        license: 'Apache-2.0',
        toCanonical(payload = {}) {
            const parts = payload.message?.parts || payload.params?.message?.parts || [];
            const text = parts.filter(p => p.type === 'text' || typeof p.text === 'string').map(p => p.text).join('\n');
            return normalizeCanonicalTask({
                protocol: 'a2a',
                taskId: String(payload.id || payload.params?.id || generateId('a2a')),
                taskInput: text || String(payload.task || ''),
                identity: {
                    agentId: payload.senderAgentId || 'external_a2a_peer',
                    tenantId: payload.metadata?.tenantId || 'default'
                },
                context: { sessionId: payload.sessionId || payload.params?.sessionId || null, rawParts: parts },
                metadata: { sourceFramework: 'a2a' }
            });
        },
        fromCanonical(canonical) {
            const c = normalizeCanonicalTask(canonical);
            const stateMap = {
                COMPLETED: 'completed',
                FAILED: 'failed',
                CANCELLED: 'canceled',
                WAITING_FOR_APPROVAL: 'input-required',
                RUNNING: 'working',
                QUEUED: 'submitted'
            };
            return {
                id: c.taskId,
                status: {
                    state: stateMap[c.status] || 'working',
                    timestamp: c.metadata?.completedAt || new Date().toISOString()
                },
                artifacts: [
                    {
                        name: 'cyber_result',
                        parts: [{ type: 'text', text: typeof c.result === 'string' ? c.result : JSON.stringify(c.result) }],
                        metadata: {
                            evidenceCount: c.evidence.length,
                            evidenceVerified: Boolean(c.metadata?.evidenceVerified)
                        }
                    }
                ]
            };
        }
    },

    openai_agents: {
        name: 'OpenAI Agents SDK Compatible Adapter',
        specVersion: 'agents-sdk-v1',
        license: 'MIT',
        toCanonical(payload = {}) {
            return normalizeCanonicalTask({
                protocol: 'openai_agents',
                taskId: payload.run_id || generateId('oai'),
                taskInput: String(payload.input || payload.prompt || ''),
                identity: {
                    agentId: payload.agent?.name || 'openai_compatible_agent',
                    role: payload.agent?.instructions ? 'custom' : 'generalist',
                    tenantId: payload.context?.tenantId || 'default'
                },
                context: { instructions: payload.agent?.instructions || '', ...(payload.context || {}) },
                tools: Array.isArray(payload.agent?.tools) ? payload.agent.tools : [],
                handoffs: Array.isArray(payload.agent?.handoffs) ? payload.agent.handoffs : [],
                metadata: { sourceFramework: 'openai_agents', model: payload.agent?.model || null }
            });
        },
        fromCanonical(canonical) {
            const c = normalizeCanonicalTask(canonical);
            return {
                run_id: c.taskId,
                final_output: c.result,
                status: c.status,
                new_items: c.events.map(e => ({ type: e.type || 'message_output_item', raw_item: e })),
                handoffs: c.handoffs,
                guardrail_results: {
                    evidence_verified: Boolean(c.metadata?.evidenceVerified),
                    evidence_score: c.metadata?.evidenceScore ?? null
                },
                errors: c.errors
            };
        }
    },

    langgraph: {
        name: 'LangGraph StateGraph / Thread Checkpoint Adapter',
        specVersion: 'langgraph-v1',
        license: 'MIT',
        toCanonical(payload = {}) {
            const messages = Array.isArray(payload.input?.messages) ? payload.input.messages : [];
            const lastUser = [...messages].reverse().find(m => m.role === 'user' || m.type === 'human');
            return normalizeCanonicalTask({
                protocol: 'langgraph',
                taskId: payload.thread_id || payload.run_id || generateId('lg'),
                taskInput: String(lastUser?.content || payload.input?.task || payload.task || ''),
                context: {
                    threadId: payload.thread_id || null,
                    checkpointId: payload.checkpoint_id || null,
                    configurable: payload.config?.configurable || {},
                    messages
                },
                metadata: { sourceFramework: 'langgraph', assistantId: payload.assistant_id || 'cyber_graph' }
            });
        },
        fromCanonical(canonical) {
            const c = normalizeCanonicalTask(canonical);
            return {
                thread_id: c.context?.threadId || c.taskId,
                run_id: c.taskId,
                status: c.status === 'COMPLETED' ? 'success' : c.status.toLowerCase(),
                values: {
                    messages: [{ role: 'assistant', content: c.result }],
                    evidence: c.evidence,
                    evidence_verified: Boolean(c.metadata?.evidenceVerified)
                },
                next: c.status === 'WAITING_FOR_APPROVAL' ? ['human_approval_gate'] : []
            };
        }
    },

    crewai: {
        name: 'CrewAI Multi-Agent Crew / Task Adapter',
        specVersion: 'crewai-v1',
        license: 'MIT',
        toCanonical(payload = {}) {
            const tasks = Array.isArray(payload.tasks) ? payload.tasks : [];
            const description = payload.inputs?.task || tasks.map(t => t.description).filter(Boolean).join('\n---\n');
            return normalizeCanonicalTask({
                protocol: 'crewai',
                taskId: payload.kickoff_id || generateId('crew'),
                taskInput: String(description || ''),
                identity: {
                    agentId: payload.crew_name || 'cyber_crew',
                    role: payload.process || 'hierarchical'
                },
                context: { crewAgents: payload.agents || [], crewTasks: tasks, inputs: payload.inputs || {} },
                handoffs: (payload.agents || []).map(a => ({ role: a.role, goal: a.goal })),
                metadata: { sourceFramework: 'crewai', process: payload.process || 'hierarchical' }
            });
        },
        fromCanonical(canonical) {
            const c = normalizeCanonicalTask(canonical);
            return {
                kickoff_id: c.taskId,
                raw: typeof c.result === 'string' ? c.result : JSON.stringify(c.result),
                json_dict: typeof c.result === 'object' ? c.result : null,
                tasks_output: c.events.map((e, idx) => ({ index: idx, raw: e })),
                status: c.status,
                evidence_verified: Boolean(c.metadata?.evidenceVerified)
            };
        }
    },

    google_adk: {
        name: 'Google Agent Development Kit (ADK) Adapter',
        specVersion: 'adk-v1',
        license: 'Apache-2.0',
        toCanonical(payload = {}) {
            const parts = payload.new_message?.parts || payload.content?.parts || [];
            const text = parts.map(p => p.text || '').filter(Boolean).join('\n');
            return normalizeCanonicalTask({
                protocol: 'google_adk',
                taskId: payload.invocation_id || generateId('adk'),
                taskInput: text || String(payload.task || ''),
                identity: {
                    userId: payload.user_id || 'adk_user',
                    agentId: payload.app_name || 'cyber_adk_agent',
                    tenantId: payload.state?.tenant_id || 'default'
                },
                context: { sessionId: payload.session_id || null, state: payload.state || {} },
                metadata: { sourceFramework: 'google_adk' }
            });
        },
        fromCanonical(canonical) {
            const c = normalizeCanonicalTask(canonical);
            return {
                invocation_id: c.taskId,
                author: c.identity.agentId,
                content: {
                    role: 'model',
                    parts: [{ text: typeof c.result === 'string' ? c.result : JSON.stringify(c.result) }]
                },
                actions: {
                    state_delta: {
                        cyber_status: c.status,
                        evidence_verified: Boolean(c.metadata?.evidenceVerified)
                    },
                    transfer_to_agent: c.handoffs[0]?.targetAgent || null
                }
            };
        }
    },

    openhands: {
        name: 'OpenHands Action / Observation Event Stream Adapter',
        specVersion: 'openhands-event-v1',
        license: 'MIT',
        toCanonical(payload = {}) {
            const action = payload.action || 'message';
            const args = payload.args || {};
            return normalizeCanonicalTask({
                protocol: 'openhands',
                taskId: String(payload.id || generateId('oh')),
                taskInput: String(args.content || args.command || args.thought || payload.task || ''),
                context: { action, args, source: payload.source || 'user' },
                tools: action === 'run' ? [{ name: 'run_shell', arguments: { command: args.command } }] : [],
                metadata: { sourceFramework: 'openhands', action }
            });
        },
        fromCanonical(canonical) {
            const c = normalizeCanonicalTask(canonical);
            return {
                id: c.taskId,
                observation: c.errors.length > 0 ? 'error' : 'agent_state_changed',
                source: 'agent',
                content: typeof c.result === 'string' ? c.result : JSON.stringify(c.result),
                extras: {
                    agent_state: c.status,
                    evidence: c.evidence,
                    evidence_verified: Boolean(c.metadata?.evidenceVerified)
                }
            };
        }
    },

    rest_external: {
        name: 'REST / External Agent Adapter',
        specVersion: 'http-json-v1',
        license: 'MIT',
        toCanonical(payload = {}) {
            return normalizeCanonicalTask({
                protocol: 'rest_external',
                taskId: payload.taskId || generateId('rest'),
                taskInput: String(payload.task || payload.taskInput || payload.prompt || ''),
                identity: payload.identity || {},
                context: payload.context || {},
                tools: payload.tools || [],
                permissions: payload.permissions || ['read'],
                metadata: { sourceFramework: 'rest_external' }
            });
        },
        fromCanonical(canonical) {
            return normalizeCanonicalTask(canonical);
        }
    }
};

class AgentInteropLayer {
    constructor(options = {}) {
        this.adapters = { ...ADAPTERS };
        this.executor = options.executor || null;
        this.customAgents = new Map();
    }

    setExecutor(fn) {
        this.executor = fn;
    }

    listAdapters() {
        return Object.entries(this.adapters).map(([protocol, def]) => ({
            protocol,
            name: def.name,
            specVersion: def.specVersion,
            license: def.license,
            licenseCheck: validateExternalIntegrationLicense({ name: def.name, license: def.license, mode: 'api_adapter' })
        }));
    }

    toCanonical(protocol, payload) {
        const adapter = this.adapters[protocol];
        if (!adapter) {
            throw new Error(`Unsupported interop protocol: ${protocol}. Supported: ${SUPPORTED_PROTOCOLS.join(', ')}`);
        }
        return adapter.toCanonical(payload);
    }

    fromCanonical(protocol, canonical) {
        const adapter = this.adapters[protocol];
        if (!adapter) {
            throw new Error(`Unsupported interop protocol: ${protocol}`);
        }
        return adapter.fromCanonical(canonical);
    }

    async handleInbound(protocol, payload, { executor = null } = {}) {
        const canonicalTask = this.toCanonical(protocol, payload);
        const execFn = executor || this.executor;
        if (typeof execFn !== 'function') {
            throw new Error('AgentInteropLayer requires an executor function to execute inbound tasks');
        }
        try {
            const rawOutcome = await execFn(canonicalTask);
            const canonicalResponse = normalizeCanonicalResponse(canonicalTask, rawOutcome || {});
            return {
                protocol,
                canonicalTask,
                canonicalResponse,
                wireResponse: this.fromCanonical(protocol, canonicalResponse)
            };
        } catch (err) {
            const canonicalError = normalizeCanonicalResponse(canonicalTask, {
                success: false,
                status: 'FAILED',
                error: err.message
            });
            return {
                protocol,
                canonicalTask,
                canonicalResponse: canonicalError,
                wireResponse: this.fromCanonical(protocol, canonicalError)
            };
        }
    }

    getAgentCard({ baseUrl = 'http://127.0.0.1:3000', version = '10.2.0' } = {}) {
        return {
            name: 'Cyber Agent Pro',
            description: 'Generalist Self-Evolving Multi-Agent Platform with Runtime-Validated Skills, Harness² Recursive Optimization, and Fail-Closed Verification.',
            url: baseUrl,
            version,
            capabilities: {
                streaming: true,
                pushNotifications: true,
                stateTransitionHistory: true,
                protocols: SUPPORTED_PROTOCOLS
            },
            defaultInputModes: ['text/plain', 'application/json'],
            defaultOutputModes: ['text/plain', 'application/json'],
            endpoints: {
                execute: `${baseUrl}/api/v2/execute`,
                durableJobs: `${baseUrl}/api/v2/jobs`,
                interop: `${baseUrl}/api/v2/interop/:protocol`,
                observability: `${baseUrl}/api/observability/traces`
            }
        };
    }
}

module.exports = {
    CONTRACT_VERSION,
    SUPPORTED_PROTOCOLS,
    AgentInteropLayer,
    normalizeCanonicalTask,
    normalizeCanonicalResponse,
    validateExternalIntegrationLicense
};

/**
 * core/evolution/index.js
 * Unified public exports for Level 7 Generalist Self-Evolving Engine.
 */

'use strict';

const {
    UnifiedMemorySystem,
    EPISTEMIC_STATES,
    KNOWLEDGE_TIERS,
    VERIFICATION_STATES_7,
    MEMORY_PROVENANCE,
    tokenizeNormalized,
    jaccardAndCosineSimilarity
} = require('./UnifiedMemorySystem');
const { CognitiveAdapter } = require('./CognitiveAdapter');
const { MetaLearningEngine, STRATEGY_CATALOG, PRINCIPLE_STATUS, inferStructuralSchema } = require('./MetaLearningEngine');
const { ToolRecoveryRouter, ERROR_TAXONOMY, PROMPT_INJECTION_PATTERNS } = require('./ToolRecoveryRouter');
const { AgentWorkManager, WORK_STATES, TERMINAL_WORK_STATES } = require('./AgentWorkManager');
const {
    SecurityGovernance,
    ROLE_TOOL_POLICIES,
    HIGH_IMPACT_TOOLS,
    MUTATION_TIERS,
    redactSecrets
} = require('./SecurityGovernance');
const { SelfEvolutionLoop } = require('./SelfEvolutionLoop');

/**
 * Factory creating a wired Level 7 Evolution Stack sharing one baseDir & optional dependencies.
 */
function createEvolutionEngine(baseDir = process.cwd(), deps = {}) {
    const governance = new SecurityGovernance(baseDir, deps.governanceOptions || {});
    const memorySystem = new UnifiedMemorySystem(baseDir, {
        skillLibrary: deps.skillLibrary || null,
        ...(deps.experiencesPath ? { experiencesPath: deps.experiencesPath } : {}),
        ...(deps.memoryOptions || {})
    });
    const cognitiveAdapter = new CognitiveAdapter(memorySystem, deps.cognitionOptions || {});
    const metaLearning = new MetaLearningEngine(memorySystem, deps.metaOptions || {});
    const recoveryRouter = new ToolRecoveryRouter({
        memorySystem,
        envDiscovery: deps.envDiscovery || null
    });
    const workManager = new AgentWorkManager(baseDir, {
        checkpointManager: deps.checkpointManager || null,
        governance,
        ...(deps.workManagerOptions || {})
    });
    const evolutionLoop = new SelfEvolutionLoop({
        memorySystem,
        cognitiveAdapter,
        metaLearning,
        workManager,
        recoveryRouter,
        governance,
        harnessOptimizer: deps.harnessOptimizer || null,
        verifier: deps.verifier || null
    });

    return {
        governance,
        memorySystem,
        cognitiveAdapter,
        metaLearning,
        recoveryRouter,
        workManager,
        evolutionLoop
    };
}

module.exports = {
    createEvolutionEngine,
    UnifiedMemorySystem,
    EPISTEMIC_STATES,
    KNOWLEDGE_TIERS,
    VERIFICATION_STATES_7,
    MEMORY_PROVENANCE,
    tokenizeNormalized,
    jaccardAndCosineSimilarity,
    CognitiveAdapter,
    MetaLearningEngine,
    STRATEGY_CATALOG,
    PRINCIPLE_STATUS,
    inferStructuralSchema,
    ToolRecoveryRouter,
    ERROR_TAXONOMY,
    PROMPT_INJECTION_PATTERNS,
    AgentWorkManager,
    WORK_STATES,
    TERMINAL_WORK_STATES,
    SecurityGovernance,
    ROLE_TOOL_POLICIES,
    HIGH_IMPACT_TOOLS,
    MUTATION_TIERS,
    redactSecrets,
    SelfEvolutionLoop
};

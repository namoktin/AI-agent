/**
 * core/harness/index.js
 * Barrel export for Cyber Agent Pro V10 Autonomous Meta-Learning & Harness² Optimization Engine.
 */

const {
    HarnessRegistry,
    HARNESS_COMPONENT_NAMES,
    ALWAYS_ON_COMPONENTS,
    FORBIDDEN_SECURITY_EDIT_PATTERNS,
    computeChecksum,
    defaultBaselineComponents
} = require('./HarnessRegistry');
const {
    HarnessEvaluator,
    WEIGHTED_SCORE_WEIGHTS,
    SECURITY_RUNTIME_VIOLATION_PATTERNS,
    buildDefaultBenchmarkSuite
} = require('./HarnessEvaluator');
const { HarnessReflection, sanitizeDomainSlug, assertNoAnswerOrGraderLeak } = require('./HarnessReflection');
const {
    HarnessProposer,
    HARNESS_OPTIMIZATION_DOMAINS,
    createDynamicLlmProposer,
    assessOptimizationComplexity,
    parseLlmProposalJson,
    stripAnswerLeakage,
    classifyFailureSignatures,
    validateProposalContract
} = require('./HarnessProposer');
const { HarnessProbeRunner } = require('./HarnessProbeRunner');
const { HarnessComposer, computeObjectiveVector, dominates } = require('./HarnessComposer');
const { HarnessAdoptionManager, DEFAULT_ADOPTION_POLICY } = require('./HarnessAdoptionManager');
const {
    RecursiveHarnessOptimizer,
    computeBehavioralContrast,
    evaluateParetoAdoption,
    buildHarnessPromptOverlay,
    EXPLORATION_MODES,
    LESSON_STATES,
    PROPOSAL_SOURCES
} = require('./RecursiveHarnessOptimizer');
const { HarnessOptimizer } = require('./HarnessOptimizer');
const {
    QuotaStateSnapshot,
    ProviderHealthMonitor,
    RetryPolicy,
    ExperimentInvalidationPolicy,
    ExperimentResourceController,
    stableHash,
    createSeededRng
} = require('./ExperimentResourceController');
const {
    EvidenceQualityAssessor,
    classifyTaskModality,
    extractClaims,
    evaluateClaimEntailment,
    detectInterSourceContradictions
} = require('./EvidenceQualityAssessor');
const { TokenBudgetManager, TOKEN_CATEGORIES, DEFAULT_MODEL_RATES_PER_1M } = require('./TokenBudgetManager');
const {
    BENCHMARK_MODES,
    OUTCOME_CLASS,
    BenchmarkIntegrityError,
    sanitizeProviderEvidence,
    evaluateBenchmarkTrial,
    RealLlmBenchmarkAdapter,
    MockBenchmarkAdapter,
    createBenchmarkAdapter,
    assertRealBenchmarkReport,
    verifyDisjointTaskSplits
} = require('./BenchmarkIntegrity');
const {
    ExecutionTraceCollector,
    HarnessTriggerPolicy,
    HarnessExecutionAdapter,
    HarnessOptimizationStateManager,
    BackgroundOptimizationScheduler,
    withProcessFileLock,
    atomicWriteJson,
    readJsonSafe,
    resolveTraceVerification,
    JOB_STATES,
    TERMINAL_JOB_STATES,
    VERIFICATION_STATES
} = require('./HarnessLifecycle');

module.exports = {
    HarnessRegistry,
    HarnessEvaluator,
    HarnessReflection,
    HarnessProposer,
    HarnessProbeRunner,
    HarnessComposer,
    HarnessAdoptionManager,
    HarnessOptimizer,
    RecursiveHarnessOptimizer,
    computeBehavioralContrast,
    evaluateParetoAdoption,
    buildHarnessPromptOverlay,
    EXPLORATION_MODES,
    LESSON_STATES,
    PROPOSAL_SOURCES,
    ExperimentResourceController,
    QuotaStateSnapshot,
    ProviderHealthMonitor,
    RetryPolicy,
    ExperimentInvalidationPolicy,
    EvidenceQualityAssessor,
    TokenBudgetManager,
    ExecutionTraceCollector,
    HarnessTriggerPolicy,
    HarnessExecutionAdapter,
    HarnessOptimizationStateManager,
    BackgroundOptimizationScheduler,
    HARNESS_COMPONENT_NAMES,
    HARNESS_OPTIMIZATION_DOMAINS,
    ALWAYS_ON_COMPONENTS,
    FORBIDDEN_SECURITY_EDIT_PATTERNS,
    SECURITY_RUNTIME_VIOLATION_PATTERNS,
    WEIGHTED_SCORE_WEIGHTS,
    DEFAULT_ADOPTION_POLICY,
    TOKEN_CATEGORIES,
    DEFAULT_MODEL_RATES_PER_1M,
    JOB_STATES,
    TERMINAL_JOB_STATES,
    VERIFICATION_STATES,
    computeChecksum,
    defaultBaselineComponents,
    buildDefaultBenchmarkSuite,
    sanitizeDomainSlug,
    assertNoAnswerOrGraderLeak,
    stripAnswerLeakage,
    classifyFailureSignatures,
    validateProposalContract,
    createDynamicLlmProposer,
    assessOptimizationComplexity,
    parseLlmProposalJson,
    computeObjectiveVector,
    dominates,
    classifyTaskModality,
    extractClaims,
    evaluateClaimEntailment,
    detectInterSourceContradictions,
    withProcessFileLock,
    atomicWriteJson,
    readJsonSafe,
    resolveTraceVerification,
    stableHash,
    createSeededRng,
    BENCHMARK_MODES,
    OUTCOME_CLASS,
    BenchmarkIntegrityError,
    sanitizeProviderEvidence,
    evaluateBenchmarkTrial,
    RealLlmBenchmarkAdapter,
    MockBenchmarkAdapter,
    createBenchmarkAdapter,
    assertRealBenchmarkReport,
    verifyDisjointTaskSplits
};

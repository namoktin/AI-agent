/**
 * core/harness/index.js
 * Barrel export for Cyber Agent Pro V10 Autonomous Meta-Learning & Harness² Optimization Engine.
 */

const { HarnessRegistry, HARNESS_COMPONENT_NAMES, computeChecksum, defaultBaselineComponents } = require('./HarnessRegistry');
const { HarnessEvaluator, WEIGHTED_SCORE_WEIGHTS, buildDefaultBenchmarkSuite } = require('./HarnessEvaluator');
const { HarnessReflection, sanitizeDomainSlug, assertNoAnswerOrGraderLeak } = require('./HarnessReflection');
const {
    HarnessProposer,
    createDynamicLlmProposer,
    assessOptimizationComplexity,
    parseLlmProposalJson,
    stripAnswerLeakage,
    classifyFailureSignatures
} = require('./HarnessProposer');
const { HarnessProbeRunner } = require('./HarnessProbeRunner');
const { HarnessComposer, computeObjectiveVector, dominates } = require('./HarnessComposer');
const { HarnessAdoptionManager, DEFAULT_ADOPTION_POLICY } = require('./HarnessAdoptionManager');
const { HarnessOptimizer } = require('./HarnessOptimizer');
const {
    QuotaStateSnapshot,
    ProviderHealthMonitor,
    RetryPolicy,
    ExperimentInvalidationPolicy,
    ExperimentResourceController
} = require('./ExperimentResourceController');
const { EvidenceQualityAssessor, classifyTaskModality } = require('./EvidenceQualityAssessor');
const { TokenBudgetManager, TOKEN_CATEGORIES } = require('./TokenBudgetManager');
const {
    ExecutionTraceCollector,
    HarnessTriggerPolicy,
    HarnessExecutionAdapter,
    HarnessOptimizationStateManager,
    BackgroundOptimizationScheduler,
    withProcessFileLock,
    JOB_STATES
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
    WEIGHTED_SCORE_WEIGHTS,
    DEFAULT_ADOPTION_POLICY,
    TOKEN_CATEGORIES,
    JOB_STATES,
    computeChecksum,
    defaultBaselineComponents,
    buildDefaultBenchmarkSuite,
    sanitizeDomainSlug,
    assertNoAnswerOrGraderLeak,
    stripAnswerLeakage,
    classifyFailureSignatures,
    createDynamicLlmProposer,
    assessOptimizationComplexity,
    parseLlmProposalJson,
    computeObjectiveVector,
    dominates,
    classifyTaskModality,
    withProcessFileLock
};

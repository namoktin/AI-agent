/**
 * core/harness/index.js
 * Barrel export for Cyber Agent Pro Harness² Recursive Self-Optimization Engine.
 */

const { HarnessRegistry, HARNESS_COMPONENT_NAMES, computeChecksum, defaultBaselineComponents } = require('./HarnessRegistry');
const { HarnessEvaluator, WEIGHTED_SCORE_WEIGHTS, buildDefaultBenchmarkSuite } = require('./HarnessEvaluator');
const { HarnessReflection, sanitizeDomainSlug, assertNoAnswerOrGraderLeak } = require('./HarnessReflection');
const { HarnessProposer, stripAnswerLeakage, classifyFailureSignatures } = require('./HarnessProposer');
const { HarnessProbeRunner } = require('./HarnessProbeRunner');
const { HarnessComposer } = require('./HarnessComposer');
const { HarnessAdoptionManager, DEFAULT_ADOPTION_POLICY } = require('./HarnessAdoptionManager');
const { HarnessOptimizer } = require('./HarnessOptimizer');

module.exports = {
    HarnessRegistry,
    HarnessEvaluator,
    HarnessReflection,
    HarnessProposer,
    HarnessProbeRunner,
    HarnessComposer,
    HarnessAdoptionManager,
    HarnessOptimizer,
    HARNESS_COMPONENT_NAMES,
    WEIGHTED_SCORE_WEIGHTS,
    DEFAULT_ADOPTION_POLICY,
    computeChecksum,
    defaultBaselineComponents,
    buildDefaultBenchmarkSuite,
    sanitizeDomainSlug,
    assertNoAnswerOrGraderLeak,
    stripAnswerLeakage,
    classifyFailureSignatures
};

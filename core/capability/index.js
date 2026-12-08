/**
 * core/capability/index.js
 * Public facade for Cyber Agent Pro Autonomous Capability Acquisition Engine (ACAE).
 */

'use strict';

const { AutonomousCapabilityAcquisitionEngine, CAPABILITY_LIFECYCLE_STATES } = require('./AutonomousCapabilityAcquisitionEngine');
const { CapabilityGapDetector, GAP_TYPES, ACQUISITION_DECISIONS, CAPABILITY_SIGNATURES } = require('./CapabilityGapDetector');
const { CapabilitySandbox, DependencyManager, resolvePythonBinary, isDockerAvailable, PROHIBITED_CODE_PATTERNS } = require('./CapabilitySandbox');
const { CapabilityResearcherDesigner } = require('./CapabilityResearcherDesigner');
const { AutonomousToolBuilder } = require('./AutonomousToolBuilder');
const { CapabilityEvaluator, verifyVideoArtifactsIndependent } = require('./CapabilityEvaluator');

module.exports = {
    AutonomousCapabilityAcquisitionEngine,
    CAPABILITY_LIFECYCLE_STATES,
    CapabilityGapDetector,
    GAP_TYPES,
    ACQUISITION_DECISIONS,
    CAPABILITY_SIGNATURES,
    CapabilitySandbox,
    DependencyManager,
    resolvePythonBinary,
    isDockerAvailable,
    PROHIBITED_CODE_PATTERNS,
    CapabilityResearcherDesigner,
    AutonomousToolBuilder,
    CapabilityEvaluator,
    verifyVideoArtifactsIndependent
};

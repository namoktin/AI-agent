---
id: ai-agent-benchmark
name: AI Agent Benchmark
description: Design, execute, and audit reproducible AI agent benchmarks with strict REAL_LLM vs MOCK_MODE separation, zero seed leakage, ablation controls, and cost/latency telemetry.
version: 1.0.0
category: evaluation
author: cyber-agent-pro
triggers: ["agent benchmark", "benchmark", "ablation", "holdout", "gaia", "eval suite", "baseline vs", "seed leakage", "pass rate", "harness optimization"]
intents: ["ai-agent-benchmark", "evaluation", "benchmark"]
required_tools: ["RUN_CODE", "READ_FILE", "WRITE_FILE"]
required_permissions: ["read_only", "code_execution", "file_read", "file_write_workspace"]
dependencies: ["data-analysis"]
---

# AI Agent Benchmark

## Purpose
Ensure empirical rigor in evaluating autonomous agents by enforcing strict separation between real LLM runs and mock simulations, preventing train/holdout contamination, and reporting complete accuracy, verification, and cost metrics.

## Activation Conditions
Activate when designing benchmark splits, running ablation studies, computing paired statistical deltas, auditing benchmark integrity/anti-leakage, or evaluating GAIA / multi-category holdout performance.

## Required Capabilities
Requires `RUN_CODE`, `READ_FILE`, and `WRITE_FILE`, and builds on `data-analysis` for statistical metric aggregation.

## Procedure
1. Verify split integrity (`Train`, `Validation`, `Holdout` strictly disjoint) and enforce clean-slate memory (`benchmarkCleanMode=true`, `excludeSeededMemory=true`, zero holdout seeding).
2. Enforce benchmark mode lock (`REAL_LLM` vs `MOCK_MODE` vs `PRESEEDED_CONTROL`) with pinned model ID, provider evidence, sampling params, budgets, and zero silent mock fallback on HTTP 429/503.
3. Run controlled configurations (Baseline, +Memory, +Skills, +Harness, Full Clean, Post-Clean-Learning) under identical rubrics and timeouts.
4. Separate `PASS`, `CAPABILITY_FAILURE`, and `INFRA_FAILURE`; compute raw pass rate, capability pass rate, verified success rate, token usage, latency, and cost per verified success.
5. Preserve read-only graders (`scoring.py`) and curated production memory files untouched, verifying SHA-256 hashes before and after execution.

## Tool Usage
- Use `RUN_CODE` to compute exact pass rates, paired standard errors, Wilson confidence intervals, and token inflation ratios.
- Use `WRITE_FILE` to persist reproducible JSON reports strictly inside results directories with secrets redacted.

## Validation
Assert zero mock contamination in `REAL_LLM` reports, zero seed leakage (`legacyExperiencesLoaded === 0`), unmodified evaluator checksums, and reproducible command logs.

## Error Handling
If provider quota (429) or overload (503) occurs, record `INFRA_FAILURE` honestly with backoff/checkpointing; never fabricate passing trials or silently switch to mock responders.

## Output Format
Present an objective comparison table covering all configurations, failure root-cause breakdown, cost/latency telemetry, and explicit scope limitations.

## Safety
Never mutate benchmark graders (`scoring.py`), never leak API keys into benchmark logs, and never use paid TTS providers (keep `TTS_PROVIDER=google`) during testing.

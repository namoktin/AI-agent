---
id: github-repo-audit
name: GitHub Repository Audit
description: Conduct structured codebase, architecture, security, persistence, and test-coverage audits of software repositories with concrete file-level evidence and gap analysis.
version: 1.0.0
category: repository_audit
author: cyber-agent-pro
triggers: ["repo audit", "repository audit", "github audit", "audit codebase", "architecture audit", "security audit", "codebase review", "github repository"]
intents: ["github-repo-audit", "repository_audit", "security_audit"]
required_tools: ["LIST_FILES", "READ_FILE", "RUN_CODE"]
required_permissions: ["read_only", "file_read", "code_execution"]
dependencies: []
---

# GitHub Repository Audit

## Purpose
Deliver an evidence-backed technical audit of a repository covering architecture, active vs dead code paths, mock/seed leakage, security boundaries, persistence, and test reliability.

## Activation Conditions
Activate when asked to audit a GitHub repository or local codebase, map architectural components, verify whether features are actually wired into runtime execution, or check security invariants.

## Required Capabilities
Requires `LIST_FILES`, `READ_FILE`, and `RUN_CODE` (plus `READ_URL` for remote GitHub issues/PRs/commits). Requires `read_only`, `file_read`, and `code_execution` permissions.

## Procedure
1. Inventory directory structure, entry points, and git baseline (`LIST_FILES` / `READ_FILE`) without assuming legacy docs match current source code.
2. Trace live execution paths from entry points into orchestrators, routers, storage layers, and tool handlers to separate wired capabilities from unused stubs.
3. Audit mock fallbacks, pre-seeded data, secret handling, SSRF/path guards, and permission enforcement across routes and tool executors.
4. Verify test coverage and inspect actual test/benchmark results rather than relying on README claims.
5. Compile prioritized findings (`P0/P1/P2`) citing exact file paths, line references, and reproducible verification steps.

## Tool Usage
- Use `LIST_FILES` and targeted `READ_FILE` slices to inspect real source code directly.
- Use `RUN_CODE` for static pattern scans (secret leaks, circular imports, dead exports) without mutating repository files.

## Validation
Every audit claim must cite an observed file path, symbol, or command output; clearly distinguish Implemented, Tested, Verified, and Production Ready statuses.

## Error Handling
If a repository directory is large, partition the scan by subsystem (`agents/`, `core/`, `routes/`, `tests/`) and summarize incrementally without losing file citations.

## Output Format
Produce a structured audit table covering Working, Unwired, Mocked/Seeded, Security Risks, Performance Bottlenecks, and Prioritized Remediation Actions.

## Safety
Operate strictly read-only during audits; never print raw `.env` secrets or mutate production configs without explicit approval.

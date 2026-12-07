---
id: coding-debugging
name: Coding & Debugging
description: Design, implement, debug, and verify deterministic algorithms, scripts, and software patches in Python or JavaScript with automated runtime execution and edge-case assertions.
version: 1.0.0
category: coding
author: cyber-agent-pro
triggers: ["coding", "debug", "bugfix", "fix bug", "implement", "algorithm", "function", "unit test", "traceback", "syntaxerror", "refactor", "python", "javascript"]
intents: ["coding-debugging", "coding", "debugging"]
required_tools: ["RUN_CODE", "READ_FILE"]
required_permissions: ["read_only", "code_execution", "file_read"]
dependencies: []
---

# Coding & Debugging

## Purpose
Produce working, bug-free, empirically tested code and root-cause bug fixes by running real code execution and unit assertions instead of shipping untested snippets.

## Activation Conditions
Activate when asked to write an algorithm or utility function, diagnose a stack trace or logic bug, refactor code, or verify software behavior through executable assertions.

## Required Capabilities
Requires `RUN_CODE` and `READ_FILE` (plus `WRITE_FILE` when persisting artifacts to disk). Requires `code_execution` and `file_read` permissions.

## Procedure
1. Read relevant source files or error tracebacks completely (`READ_FILE`) to pinpoint the exact failing invariant before editing.
2. Identify boundary and edge cases (empty input, zero capacity, duplicates, division by zero, off-by-one indices, type coercion).
3. Implement clean, modular code without mock shortcuts or hardcoded test answers.
4. Execute deterministic unit assertions via `RUN_CODE` covering both nominal cases and boundary edge cases; inspect complete stdout/stderr.
5. Preserve both the verified code block and observed execution output in the final response.

## Tool Usage
- Always run `RUN_CODE` to verify syntax, imports, and assertions before returning final code.
- Explicitly import standard modules (`math`, `json`, `urllib.request`, `statistics`) inside Python scripts to avoid `NameError`.
- Never return raw stack traces or unexecuted code as a final benchmark answer.

## Validation
Verify zero runtime exceptions (`Traceback`, `NameError`, `SyntaxError`, `AssertionError`), confirm all assertions passed on stdout, and check against regressions.

## Error Handling
On runtime or assertion failure, read the exact failing line, isolate whether the defect is input parsing, edge-case logic, or environment dependency, patch the root cause, and re-run assertions.

## Output Format
Present the clean verified code block, summarize the observed execution output (`**Verified Execution Output:**`), and conclude with the concise verified result or `FINAL ANSWER:` when required.

## Safety
Never execute destructive filesystem commands (`rm -rf`), exfiltrate environment secrets, or modify forbidden core security/evaluator files.

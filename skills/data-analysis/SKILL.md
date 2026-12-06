---
id: data-analysis
name: Data Analysis
description: Parse, filter, aggregate, statistically evaluate, and verify tabular or structured datasets (CSV, Excel, JSON) using deterministic Python computation with strict filter and unit fidelity.
version: 1.0.0
category: data_analysis
author: cyber-agent-pro
triggers: ["data analysis", "csv", "excel", "xlsx", "spreadsheet", "dataframe", "pandas", "aggregate", "group by", "statistics", "correlation", "percentile", "dataset"]
intents: ["data-analysis", "data_analysis", "tabular"]
required_tools: ["RUN_CODE", "READ_FILE"]
required_permissions: ["read_only", "code_execution", "file_read"]
dependencies: []
---

# Data Analysis

## Purpose
Perform exact, reproducible quantitative analysis over CSV, Excel, JSON, and tabular datasets using Python execution while eliminating mental arithmetic, rounding drift, and filter hallucinations.

## Activation Conditions
Activate when tasks involve parsing CSV/XLSX/JSON files, computing aggregations (sum, mean, median, std, variance, ratios, group-by), statistical tests, or structured dataset auditing.

## Required Capabilities
Requires `RUN_CODE` and `READ_FILE` (plus `INSPECT_SPREADSHEET` / `WRITE_FILE` when writing reports). Requires `code_execution` and `file_read` permissions.

## Procedure
1. Load the COMPLETE raw file inside Python (`csv`, `json`, `pandas`, or `openpyxl`) — never rely on truncated text previews.
2. Print exact schema, row count, column names, missing values, and unique category labels before filtering.
3. Apply ONLY the exact filter conditions, grouping keys, and population vs sample formulas (`ddof=0` vs `ddof=1`) specified in the current prompt — never inject filters from prior tasks.
4. Double-check units, denominators, percentage scaling (0–100 vs 0–1), and required decimal rounding in Python.
5. Verify output artifacts on disk if a JSON/Markdown file was requested.

## Tool Usage
- Execute all numeric aggregations, ratios, and statistical formulas via `RUN_CODE` in Python.
- For multi-sheet `.xlsx` files, inspect every sheet name and raw cell formula/value via `openpyxl`.

## Validation
Confirm row counts before/after filtering, verify zero NaN/parsing drops, and check that reported figures match `RUN_CODE` stdout exactly.

## Error Handling
If a requested primary data file is missing or malformed, report the exact file error cleanly, execute any specified fallback file path, and never fabricate synthetic rows.

## Output Format
Report the exact computed metrics with clear labels, required decimal precision, and a clean `FINAL ANSWER:` line matching prompt formatting rules.

## Safety
Never overwrite original input datasets; write derived reports only to designated workspace or output directories.

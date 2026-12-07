# AI Agent Benchmark Integrity Rules (Level 3 Reference)
- Never mix `MOCK_MODE` or `PRESEEDED_CONTROL` trials into `REAL_LLM` capability scores.
- Assert `legacyExperiencesLoaded === 0` and verify disjoint `Train / Validation / Holdout` splits before self-learning trials.
- Record `provider`, `modelRequested`, `modelServed`, `samplingParams`, `tokens`, `latencyMs`, `outcomeClass`, and `evidenceVerified` for every trial.
- Keep evaluator graders (`scoring.py`) and production memory files byte-for-byte immutable (verified by SHA-256).

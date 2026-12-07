# Data Analysis Statistical Pitfalls (Level 3 Reference)
- Never apply implicit row filters (e.g., `status=="OK"`) unless explicitly requested by the current prompt.
- Check `ddof=1` (sample standard deviation, `statistics.stdev`) vs `ddof=0` (population standard deviation, `statistics.pstdev`).
- Inspect raw headers, trailing whitespace, and string-encoded numbers (`$12,450.50`, `<0.1%`) before numeric conversion.
- Cross-check sum of group totals equals grand total when no filter is active.

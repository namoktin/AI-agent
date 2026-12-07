# Coding & Debugging Protocol (Level 3 Reference)
- Always inspect full traceback and isolate failing assertion before modifying code.
- Test boundary conditions: empty arrays, single element, duplicate values, zero/negative limits, divide-by-zero, floating-point precision.
- In Python scripts executed via `RUN_CODE`, explicitly import required standard modules (`math`, `json`, `csv`, `urllib.request`, `statistics`) and verify `exitCode == 0`.
- Preserve clean verified execution output (`**Verified Execution Output:**`) alongside final code deliverables.

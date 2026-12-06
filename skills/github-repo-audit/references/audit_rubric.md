# Repository Audit Rubric (Level 3 Reference)
- Verify every claimed feature from entry point to execution loop; flag unused classes or unreferenced routes as `NOT_WIRED`.
- Check for silent mock fallbacks, pre-seeded datasets contaminating clean benchmarks, and hardcoded API keys or unredacted secrets.
- Audit tool permission policies (`least privilege`), SSRF URL filters, path traversal guards, and HITL gates.
- Separate status labels strictly: `Implemented` vs `Tested` vs `Verified` vs `Production Ready`.

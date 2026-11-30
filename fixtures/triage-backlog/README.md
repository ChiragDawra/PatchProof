# Fixture: triage-backlog

Autonomy showcase with three open real-advisory alerts in one repository:
1. Alert A: `minimist@1.2.5 -> 1.2.6` (`GHSA-xvch-5gv4-984h` / `CVE-2021-44906`, CRITICAL, score 130) -> clean same-major bump -> `SUCCEEDED`.
2. Alert B: `nth-check@1.0.2 -> 2.0.1` (`GHSA-rp65-9cf3-cjxr` / `CVE-2021-3803`, HIGH, score 100) -> major upgrade with API break -> repaired on attempt 2 -> `SUCCEEDED`.
3. Alert C: `node-serialize@0.0.4` (`GHSA-q4v7-4rhw-9hqm` / `CVE-2017-5941`, CRITICAL, score 100, `last_affected: 0.0.4`) -> no fixed version exists -> `ABSTAINED NO_SAFE_FIXED_VERSION`.

Note: `src/index.js` calls only `serialize(...)` on a benign object (never `unserialize`).

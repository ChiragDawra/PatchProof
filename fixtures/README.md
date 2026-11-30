# Fixtures

Owner: Parth. Specification: [docs/FIXTURES.md](../docs/FIXTURES.md).

- `registry.json` lists every fixture id. Only `status: "ready"` fixtures can be started through
  `POST /api/v1/sandbox/runs`; the API never accepts paths or URLs.
- Each fixture is a tiny npm project with `fixture.json` (alert, expected outcome), tests using
  Node's built-in test runner (plus `vitest-profile` for Vitest JSON reporting), and recorded
  OSV/registry cassettes where advisories are real.
- `compatibility-repair` uses `nth-check` `1.0.2 -> 2.0.1` (`GHSA-rp65-9cf3-cjxr` / `CVE-2021-3803`),
  verified against live OSV and npm registry metadata.
- Synthetic advisory data (`smoke`) is labelled `synthetic: true` everywhere it appears.
- Fixture code runs only inside the worker's exec container, never on the host.

All 21 fixtures in `registry.json` (`smoke`, `clean-bump`, `compatibility-repair`, `triage-backlog`,
`vitest-profile`, `trap-host`, and all negative fixtures) are ready with recorded cassettes and
fixture model scripts.

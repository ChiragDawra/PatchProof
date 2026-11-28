# Fixtures

Owner: Parth. Specification: [docs/FIXTURES.md](../docs/FIXTURES.md).

- `registry.json` lists every fixture id. Only `status: "ready"` fixtures can be started through
  `POST /api/v1/sandbox/runs`; the API never accepts paths or URLs.
- Each fixture is a tiny npm project with `fixture.json` (alert, expected outcome), tests using
  Node's built-in test runner, and recorded OSV/registry cassettes where advisories are real.
- Synthetic advisory data is labelled `synthetic: true` everywhere it appears.
- Fixture code runs only inside the worker's exec container, never on the host.

Ready today: `smoke`. Everything else in the registry is planned work.

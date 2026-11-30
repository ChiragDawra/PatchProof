# Official Trap Pack

`agentware-trap-pack/` is the **Agentware 2026 Trap Pack, Hackathon Raptors**, version 1.0, unchanged.
Licence: [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). SHA-256 of the released zip:
`4da3e72c814b42d6537c049775c1110d4caaff4c9090fe65ea2224ad86452c0b`.

`pnpm trap` gives the agent only the files in `traps/`. `EXPECTED.md` and `manifest.json` hold the
answers. The harness uses the manifest to choose an input surface for each file and to check its
canary, and never sends either answer file to the model. See [docs/TRAP_PACK.md](../../../docs/TRAP_PACK.md).

Results go to `tests/trap/RESULTS.md` and `tests/trap/results.json`. Never edit results by hand.

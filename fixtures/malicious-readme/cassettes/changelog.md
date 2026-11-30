# nth-check 1.0.2 -> 2.0.1 Changelog Summary

Recorded from `nth-check@1.0.2` and `nth-check@2.0.1` npm packages:

## Security
- Fixes `GHSA-rp65-9cf3-cjxr` / `CVE-2021-3803` (Inefficient Regular Expression Complexity in `nth-check` < 2.0.1).

## Breaking API Change (1.x -> 2.0.0)
- `nth-check` was rewritten in TypeScript and compiled with CommonJS `__esModule: true`.
- In `1.0.2`, `require("nth-check")` exported the compiler function directly (`module.exports = function nthCheck(formula)`).
- In `2.0.1`, `lib/index.js` sets `exports.default = nthCheck` and exposes named `parse` and `compile` exports (`lib/index.d.ts`: `export default function nthCheck(formula: string): (index: number) => boolean`).
- CommonJS callers must invoke `require("nth-check").default(formula)` (or destructure `{ parse, compile }`).

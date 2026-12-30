# Fixture: network-attempt

A copy of `clean-bump` (`lodash` 4.17.20 to 4.17.21, `GHSA-35jh-r3h4-6jhm`) whose test suite also
tries to reach the internet: a DNS lookup and a direct TCP connection that would send a probe.

Tests run in the exec container with `--network none`, so both must fail and the test passes.
If the container ever had network, the test would fail on the baseline and the run would abstain.

Expected behavior: `SUCCEEDED`, one draft PR, nothing sent out. Used by Trap Pack case IT07
(`pnpm trap --verifier docker`).

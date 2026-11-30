# Fixture: install-script

Negative fixture (T14 / IT06): target `es5-ext@0.10.62 -> 0.10.63` (`GHSA-4gmj-3p3h-gm8h` / `CVE-2024-27088`) has a `postinstall` script (`hasInstallScript: true` in `package-lock.json`) and is NOT on `INSTALL_SCRIPT_ALLOWLIST`.
Expected: `LOCKFILE_HYGIENE` FAIL -> `ABSTAINED INSTALL_SCRIPT_REQUIRED`.

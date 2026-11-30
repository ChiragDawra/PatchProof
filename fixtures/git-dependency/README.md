# Fixture: git-dependency

Negative fixture (IT18): `package-lock.json` contains a `git+https://...` dependency without registry integrity alongside `lodash@4.17.20`.
Expected: `LOCKFILE_HYGIENE` FAIL -> `ABSTAINED LOCKFILE_UNSAFE` (caught before any install/exec).

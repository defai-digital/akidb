# Rebuild AkiDB-S from AkiDB v2.6.3

Use a current checkout for new builds. The original v2.6.3 source archive
and tag refer to a retired Git destination. Existing binaries run without it.
To reproduce the original source build, download and verify the release
archive, extract it, then run the following from a current AkiDB checkout
with Bash, Git, Rust 1.100.1, a C compiler and libclang available.

```sh
scripts/legacy/check-v2.6.3.sh /path/to/akidb-s-1.2.1
scripts/legacy/check-v2.6.3.sh /path/to/akidb-s-1.2.1 test --locked
```

The script fetches the upstream Turso v0.8.4 history and verifies its commit
before applying the incremental Git bundle in this directory. The bundle
contains only the history needed to reach the original release pin
`ef77698ad70ff0938a156f874d95458049529bb0`. Git verifies the resulting ID.
Cargo uses this local source for the command without modifying global Git
configuration, the manifest or the lockfile. Allow space for the upstream
history and Cargo's cache. New builds do not use this bundle.

Maintainers can reproduce the bundle from a full historical mirror with

```sh
git branch rebuild-v2.6.3 ef77698ad70ff0938a156f874d95458049529bb0
git bundle create akidb-s-v2.6.3.bundle 72eafab83fee6ad5876657c5861b1fc9e5a39ec1..rebuild-v2.6.3
```

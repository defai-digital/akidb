# AkiDB-S embedded MVCC source

This is a temporary compatibility dependency of AkiDB-S. The product owns
changes here. Build and test through AkiDB-S. There is no separate service,
installation, repository checkout or release cycle for this engine.

- Upstream [Turso 0.8.4](https://github.com/tursodatabase/turso/tree/72eafab83fee6ad5876657c5861b1fc9e5a39ec1)
- Import revision `a1bb0ecbdd140488e40008cc5b84430ee407763a` of the former
  AkiDB maintenance branch, including [these patches](PATCHES.md)
- [MIT license](LICENSE.md), [notices](NOTICE.md) and [dependency licenses](licenses/)

The import contains the nine Rust crates selected by the product lockfiles.
It omits the upstream CLI, other language bindings, benchmarks, PostgreSQL
code, CI and conformance harness. The workspace manifest lists just the
imported members and drops unrelated path dependencies and profiles.
The core manifest omits the benchmark targets. Rust source files retain the
imported bytes. The embedded source ID follows the enclosing Git checkout. AkiDB updates the
workspace dependency pins together with the consumer locks. Since import, the
manifest has moved to parking_lot 0.13 and Antithesis SDK 0.4.

Keep the base fixed. Review upstream advisories and backport required fixes
with a regression test and a patch record in the same AkiDB change. Preserve
the 0.8.4 file format and 1.x public API. Avoid adding new dependencies on
engine internals. The AkiDB commit and the digest of this directory identify
the code used in qualification.

From the AkiDB-S product directory run

```sh
python3 -B scripts/verify-vendor.py
cargo test --locked --all-features
cargo test --locked --no-default-features --features bundled,interfaces
(cd node && npm run build && npm test)
```

The source archive puts this directory under the product root and relocates
the two path dependencies accordingly. The crate sources remain identical.

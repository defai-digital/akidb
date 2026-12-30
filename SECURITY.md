# Security Policy

## Supported versions

Security fixes target the latest released AX DB version. The current v2.6.x
line ships the AX DB-R tools, AX DB-S 1.1.x and the AX DB-A 1.1.0 release
candidates. Older releases should upgrade to the latest release before
requesting a fix.

## Reporting a vulnerability

Report suspected vulnerabilities privately through GitHub private
vulnerability reporting for
[`defai-digital/ax-db`](https://github.com/defai-digital/ax-db/security/advisories/new):
open the repository Security tab and choose "Report a vulnerability".

Do not open a public issue for a suspected vulnerability. If private reporting
is unavailable, open an issue that only asks for a private channel and includes
no vulnerability details.

## What to include

- the affected component: AX DB-S, AX DB-R or AX DB-A
- the exact release or commit
- the operating system and architecture
- the impact you observed
- a minimal reproduction using synthetic data only

Never include tokens, private documents, production logs or database dumps.

## Scope notes

- AX DB-R binds loopback by default and does not require a token for loopback
  clients. Non-loopback addresses require bearer authentication unless an
  operator explicitly sets `auth.mode = "disabled"`.
- The coordinator does not authenticate callers or forward bearer/workspace
  metadata to shards. Keep coordinator and shard endpoints private and restrict
  them at the network layer.
- The SeaweedFS S3 gateway serves requests anonymously when started without a
  credential configuration. Every deployment must start it with an S3 identity
  config (`-s3.config`).
- Versioned Memory is an opt-in experimental, single-process developer preview.
  It is not a production, system-of-record, multi-tenant, HA or fleet
  qualification.
- The baseline security review and its open items are recorded in
  [docs/security/SECURITY_REVIEW.md](docs/security/SECURITY_REVIEW.md).

## Dependency policy

`cargo audit` runs in CI for both Cargo workspaces, and `deny.toml` records the
reviewed advisory and license exceptions. AX DB-S vendors a patched
Turso snapshot. CI also audits the matching crates.io release for advisories
on the embedded packages. Review upstream fixes and record backports in
[the patch list](vendor/turso/PATCHES.md) under
[ADR-0004](docs/adr/0004-maintained-engine-forks.md).

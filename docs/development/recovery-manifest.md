# Recovery manifest v1

[ADR-0006](../adr/0006-cross-component-task-sdk.md) defines a canonical,
HMAC-authenticated manifest for one workspace. It records the positions every
component had reached so a restore can show that they agree. This page is the
wire contract; implementations must reproduce the
[test vectors](recovery-manifest-v1-vectors.json) exactly.

## Fields

A sealed manifest has two fields, serialized in this order:

| Field | Type | Meaning |
| --- | --- | --- |
| `hmac_sha256` | text | 64 lowercase hexadecimal characters: the HMAC tag. |
| `manifest` | object | The manifest described below. |

The manifest has these fields:

| Field | Type | Meaning |
| --- | --- | --- |
| `components` | array | One entry per component, sorted by `name`, without duplicates. |
| `destinations` | array | One entry per destination, sorted by `destination`, without duplicates. |
| `policy_version` | text | Nonempty policy version. |
| `recovery_generation` | integer | Recovery generation. |
| `schema` | text | Must be `akidb.recovery-manifest.v1`. |
| `task_summary` | object | The AkiDB-S summary for the workspace. |
| `workspace_id` | text | Nonempty workspace identifier. |

Each component entry has these fields, all nonempty text except `position`:

| Field | Meaning |
| --- | --- |
| `name` | Component name. |
| `position` | Position or cutoff as canonical base-10 text, no sign and no leading zeros. Bigints are allowed. |
| `schema_version` | Component schema version. |
| `snapshot` | Snapshot SHA-256 or published generation ID. |
| `version` | Component version. |

Each destination entry has these fields:

| Field | Meaning |
| --- | --- |
| `destination` | Nonempty destination name. |
| `destination_delivered` | What the destination itself reports: the AkiDB-A feed head position, or for AkiDB-R the operations confirmed by lookup. |
| `task_blocked` | AkiDB-S blocked delivery count for this destination. |
| `task_delivered` | AkiDB-S delivered delivery count for this destination. |
| `task_pending` | AkiDB-S pending delivery count for this destination. |

The task summary has these fields:

`blocked_deliveries`, `database_epoch`, `delivered_deliveries`, `events`,
`external_generation`, `max_revision`, `observed_epoch`, `operations`,
`pending_deliveries`, `recovery_generation`, `tasks`.

All text is UTF-8 and is never normalized. Every struct's fields are declared
alphabetically, so `serde_json` writes their keys sorted.

## Canonical bytes

The canonical bytes of a manifest are `serde_json::to_vec(&manifest)`: compact
JSON with sorted keys. `components` must be sorted by `name` and
`destinations` sorted by `destination`.

Canonicalization rejects:

- a wrong `schema`
- empty identifiers, an empty `snapshot`, or an empty `destination`
- a `position` that is not canonical decimal text (`0` or a nonzero digit
  followed by digits; no sign, whitespace, fraction, exponent or leading zero)
- unsorted or duplicate `components` or `destinations`

The sealed document is the compact serialization of the sealed manifest,
`{"hmac_sha256":"...","manifest":{...}}`, with `hmac_sha256` before `manifest`
alphabetically. It has no extra whitespace or trailing newline.

## HMAC

`hmac_sha256` is the lowercase hexadecimal HMAC-SHA256 of the bytes
`akidb.recovery-manifest.v1`, one zero byte, then the manifest's canonical
bytes. The key must be at least 32 bytes.

Verification:

1. Parse strictly. Unknown fields in any object fail.
2. Recompute the canonical manifest bytes.
3. Require `hmac_sha256` to be exactly 64 lowercase hexadecimal characters,
   decode it, and verify it in constant time with `Mac::verify_slice`.
4. Require the input bytes to equal the compact serialization of the sealed
   manifest, so reordered keys, extra whitespace or another encoding fail even
   when the HMAC is valid.
5. Run the agreement checks below.

## Agreement rules

Every problem is reported, not just the first:

- Every expected destination is present, and every manifest destination is
  expected.
- For every destination, `task_blocked` is zero: every blocked delivery has
  been resolved. Pending deliveries are allowed, because dispatch stays
  paused until `finish_recovery`.
- For every destination, `destination_delivered == task_delivered`.
- The sums of the destinations' `task_pending`, `task_blocked` and
  `task_delivered` equal `task_summary.pending_deliveries`,
  `task_summary.blocked_deliveries` and `task_summary.delivered_deliveries`.
- `recovery_generation` equals both `task_summary.recovery_generation` and
  `task_summary.external_generation`.
- `task_summary.database_epoch` is not below `task_summary.observed_epoch`.
- `components` is not empty.

Failures are returned together as a list of disagreements.

The positions that must agree are the delivered positions:
`destination_delivered` against `task_delivered` for each destination.
Component entries (`position`, `snapshot`) are recorded evidence. `verify`
checks that they are present and well formed, and step 5 uses them as the
cutoffs for rebuilding and comparing derived views.

## Host recovery order

1. `begin_recovery`
2. Reconcile every blocked and pending delivery with the destination's
   `lookup`. Mark a pending one the destination holds with `mark_delivered`.
   Resolve a blocked one with `resolve_blocked_delivery`: `Delivered` when
   the destination holds this exact effect, `Retry` when it holds nothing.
   A conflict, where the destination holds a different effect for the same
   `operation_id`, needs a person to review it. Its review ends in one of
   two ways. The operator corrects the destination and resolves the
   delivery with `Retry`, which is possible for AkiDB-R, where the document
   can be replaced or deleted. Or the operator accepts the stored effect as
   the outcome of this operation and resolves the delivery with
   `Delivered`, which is the only choice for the append-only AkiDB-A feed.
   Recovery cannot finish while any delivery is blocked: `verify` reports it
   and `finish_recovery` returns `false`.
3. Collect every component's manifest entry, then `seal` the manifest.
   Include an entry for every expected destination. A destination that has
   no deliveries in AkiDB-S has zero task counts and reports its own empty
   state, for example an AkiDB-A feed head of 0.
4. `verify` the sealed manifest with the host's key and the expected
   destinations.
5. Rebuild derived views and compare counts at the recorded cutoffs.
6. `finish_recovery` with the generation from step 1.

Dispatch stays paused throughout, so pending deliveries remain pending and
are sent after step 6. Reconciliation must come before the manifest,
because `verify` refuses blocked deliveries and compares delivered counts.

The host must call `akidb_s::tasks::finish_recovery` only with the generation
of a manifest that `verify` accepted. A missing entry, a disagreement or a bad
HMAC therefore blocks step 6. The `task-delivery` crate cannot depend on the
separate `akidb-s` workspace, so enforcing that order is the host's job.

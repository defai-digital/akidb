# Task delivery envelope v1

[ADR-0006](../adr/0006-cross-component-task-sdk.md) defines one envelope for
every delivery that an AkiDB-S task transition commits. This page is the
wire contract. Every implementation must reproduce the
[test vectors](task-envelope-v1-vectors.json) exactly.

## Fields

| Field | Type | Meaning |
| --- | --- | --- |
| `workspace_id` | text | Scope of the task and of every destination record. |
| `task_id`, `run_id` | text | The task and run that committed the effect. |
| `attempt_id` | text | The attempt that committed it. Recorded for audit, but not part of the digest, so a retry by another attempt remains the same effect. |
| `operation_id` | text | Stable key for one intended effect across retries and takeovers. |
| `event_id`, `sequence` | text, decimal text | The audit event and its order within the run. `sequence` is a base-10 integer without a sign or leading zeros. |
| `destination` | text | The destination name recorded with the pending delivery. |
| `payload` | text | The delivery payload exactly as committed. |

All text is UTF-8. Implementations must not normalize Unicode or whitespace.
`workspace_id`, `task_id`, `operation_id`, `event_id` and `destination`
must be nonempty. `run_id`, `attempt_id` and `payload` may be empty.

## Digests

Each digest is the SHA-256 of a domain tag, one zero byte, and then each
field in the order shown. Each field is written as its UTF-8 byte length (a
4-byte unsigned big-endian integer) followed by the bytes. The output is
64 lowercase hexadecimal characters.

| Digest | Tag | Fields in order |
| --- | --- | --- |
| `envelope_sha256` | `akidb.task-envelope.v1` | `workspace_id`, `task_id`, `run_id`, `operation_id`, `event_id`, `sequence`, `destination`, `payload` |
| `document_id` | `akidb.task-envelope.v1.document` | `workspace_id`, `destination`, `operation_id` |

`payload_sha256` is the plain SHA-256 of the payload bytes.

## Delivery rules

A destination stores `envelope_sha256` under the key formed by the
workspace, destination and `operation_id`.

- A first delivery stores it and reports `Delivered`.
- A repeat with the same `envelope_sha256` changes nothing and reports
  `Delivered`.
- A repeat with a different `envelope_sha256` changes nothing and reports
  a conflict.

`lookup` answers `Delivered`, `Absent` or `Conflict` from the destination's
own durable state.

The AkiDB-R adapter uses `document_id` as the `ReplaceDocument` document ID
and `envelope_sha256` as its `document_version`. AkiDB-R requires both to
be SHA-256 hex digests.

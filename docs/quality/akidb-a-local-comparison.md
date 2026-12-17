# AkiDB-A local model comparison

On 17 December 2026 UTC we compared the deterministic planner (B4) with
two local model workflows on synthetic sales tasks. The first two
captures used the [original 122 tasks](akidb-a-agentic-m2.md). The
[Verified Analytics Preview](#verified-analytics-preview) used a
separate frozen set of 188 tasks. We report each capture independently.

On the original tasks B4 matched all 122 expected business answers.
The model workflows matched only a few negative cases. Fifteen
incomplete series kept B4 at 93/108 fully verified answers, below
the 90% target.

## Measurement

The [capture procedure](akidb-a-verified-handoff.md#capture-and-replay-with-a-local-model)
assigned opaque IDs and shuffled tasks separately for each capture. Within
each capture B2 and B3 received identical business goals, policies and a
common prompt. Their order alternated by task, followed by B4. We recorded
one attempt per task and workflow with result caches disabled. B2 executed
fixed parameterized DuckDB aggregates. B3 used the local v2.5.0 MCP
handlers at `55d87e4214205b9e5c98d4f27b237ff9397dc2ea`. B4 ran the
current SDK without a model. A separate comparison rechecked both B4
transports and their evidence.

| Input | Configuration |
| --- | --- |
| Host | Apple M5 Max, 128 GiB, Darwin 27.3.0 arm64, Node.js 24.16.0 |
| Database | Locked DuckDB 2.0.0 with Node API 2.0.0-r.1, two threads, 128 MiB, spill disabled |
| Model | Local `mlx-community/Qwen3-4B-4bit`, greedy decoding, thinking disabled |
| Python stack | Python 3.13.18, MLX 0.32.4, mlx-lm 0.32.0, transformers 5.19.0 |
| Model file manifest SHA-256 | `7eca388df1eb67b8e7687b1665c3f9562c935a835e5ffebc9490f6d1eefb4eb8` |
| Weights SHA-256 | `e240c0bdc0ebb0681bf0da0f98d9719fd6ebe269a3633f81542c13e81345651d` |
| Common prompt SHA-256 | `abc42177776e9f0dac74f88615759fe95323e2e028aca2fec8ebeef5c7630cee` |
| B2 tool manifest SHA-256 | `4a7f09fbe12a48ffb870154c1cc7f6e438c6c26911992786cbe93fe9a5faccfd` |
| B3 tool manifest SHA-256 | `b7b1ba9ab3b11f7f5b6c0b4648885e2405fa7b5bf5ca21296a43044bdc3070a3` |

The model received authorized aggregates, typed errors and remaining budgets.
The operator withheld the case labels, expected answers, row filters and
source rows. The model had four turns, at most 16 tool calls with eight per
turn, 24,576 total input and output tokens, at most 3,072 output tokens
per turn, a 120-second deadline and the task's query budget. A fresh
read-only database handle per task and arm isolated the DuckDB block cache.
OS pages could stay warm.

## End-of-sequence capture

At `cea976d` the worker returned the complete generated text. In 421 of
458 B2 turns and 424 of 486 B3 turns, a JSON value was followed by a
single extra double quote after trimming whitespace. The parser rejected
those responses. Neither model arm met the answer contract on any task.
In B2, 107 tasks made no owner read. In B3, 120 made none.

| Arm | Correct | Queries | Tool calls | Input / output tokens | Total s | p50 / p95 / p99 ms |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| B2 | 0 | 87 | 91 | 592,347 / 23,142 | 304.421 | 2,181 / 4,148 / 6,185 |
| B3 | 0 | 12 | 13 | 664,503 / 22,232 | 316.493 | 2,242 / 4,793 / 5,409 |
| B4 | 122 | 515 | — | 0 / 0 | 2.573 | 17.1 / 37.6 / 81.8 |

## Follow-up with a JSON stop condition

After observing the formatting failure, we ran a second, exploratory
capture at `19df38d`. Both arms used `--json-stop` with the same model,
prompt, tools, fixture and grading rules. No task label or expected answer
changed. The new stopping condition was chosen after the first run. Report
the two runs separately.

| Arm | Correct | Correct negatives | Full answers | Queries | Tool calls | Input / output tokens | Rows scanned |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| B2 | 3/122 | 3/14 | 0/108 | 294 | 344 | 398,551 / 52,475 | 1,636,404 |
| B3 | 2/122 | 2/14 | 0/108 | 200 | 259 | 480,442 / 54,247 | 1,113,200 |
| B4 | 122/122 | 14/14 | 93/108 | 515 | — | 0 / 0 | 3,256,110 |

| Arm | Workflow s | Model worker s | Tool calls s | p50 / p95 / p99 ms |
| --- | ---: | ---: | ---: | ---: |
| B2 | 520.489 | 518.995 | 1.481 | 3,408 / 10,614 / 19,200 |
| B3 | 571.286 | 569.831 | 1.442 | 2,391 / 15,103 / 35,755 |
| B4 | 2.944 | 0 | — | 21.0 / 50.6 / 74.6 |

B2 submitted 104 answers and ended 18 tasks without an answer. B3
submitted 81, ended 39 without one and reached the length limit twice.
Neither arm exceeded the overall budgets. The scorer rejected 116 B2
and 119 B3 responses for answer shape, including missing answers. Two
B2 responses had wrong warnings. Each workflow had one status mismatch.
The two model workflows agreed on two correct responses. B2 alone matched
one additional negative. On each local transport B4 alone matched 119
more tasks than B2 and 120 more than B3. There were no model-only wins.

Across the 47 answerable diagnoses, B2 attempted 138 owner queries, B3
attempted 106 and B4 used 306. B4 used fewer queries than B3 on one task
and more on 46. Comparing all attempts includes failed workflows. The
matched, correct, in-budget subset has zero pairs for each model arm.

## Verified Analytics Preview

The [preview protocol](akidb-a-agentic-m2.md#preview-qualification-protocol)
fixed the JSON stop condition before this capture. We ran the AkiDB
checkout at Git commit `7e7ee48` with DuckDB 2.0.0, native source ID
`d54cbbe3df`. We used `--preview --json-stop`, new opaque IDs and the
same prompt, tools, weights and budgets as the second capture.
The 188 goals comprised 72 diagnoses, 32 profiles, 64 seasonal
analyses and 20 controls. We used
only the primary sample. The [confirmation sample](akidb-a-verified-preview.md)
was reserved for independent checks of B4.

| Arm | Correct | Correct negatives | Full answers | Queries | Tool calls | Input / output tokens | Rows scanned |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| B2 | 9/188 | 9/20 | 0/168 | 463 | 514 | 885,031 / 166,216 | 8,147,411 |
| B3 | 3/188 | 3/20 | 0/168 | 690 | 621 | 959,680 / 174,425 | 12,141,930 |
| B4 SDK | 188/188 | 20/20 | 160/168 | 882 | — | 0 / 0 | 18,406,462 |

All correct model answers were controls. Both workflows answered three
correctly, B2 alone answered six more, and neither matched the remaining
179. On each B4 route, B4 won 179 tasks against B2 and tied on nine.
Against B3 it won 185 and tied on three. Neither workflow beat B4 on
any task.
These are business-answer comparisons. Eight correct B4 partials did
not earn completion credit. Only B4 had its evidence verified.

| Arm | Submitted | No answer after four turns | Length limit | Timeout | Bad answer shape | Other grading failures |
| --- | ---: | ---: | ---: | ---: | ---: | --- |
| B2 | 111 | 75 | 2 | 0 | 178 | 1 status |
| B3 | 110 | 65 | 12 | 1 | 182 | 1 status, 1 outcome, 1 over budget |

The first four columns after the arm partition the attempts by how
generation ended. The final two columns count failures under the answer
contract. Missing answers can fail the shape check. The B3 timeout
counts once as over budget and earned no credit.

| Arm | Workflow s | Model worker s | Tool calls s | p50 / p95 / p99 ms |
| --- | ---: | ---: | ---: | ---: |
| B2 | 1,785.508 | 1,779.757 | 5.691 | 6,379 / 30,087 / 53,077 |
| B3 | 2,066.639 | 2,056.014 | 10.577 | 5,562 / 38,318 / 92,831 |
| B4 SDK | 13.588 | 0 | — | 68.8 / 144.1 / 191.9 |

All three arms reported zero file bytes during profiled reads. B2
made no owner read on nine tasks, B3 on 26 and B4 on ten. B4 timings
here include per-query profiling with a new connection for each task.
The [shared-connection measurements](akidb-a-verified-preview.md#local-timing)
use a different setup.

The host slept during the last B3 task. The worker reported a timeout
on its second turn and the workflow recorded 120.607 seconds. We kept
the original attempt, charges and elapsed time. The first audit also
overlapped a sleep interval and exited with “Capture did not match the
local source, runtime or replay.” That message leaves the exact failure
point unknown.

The SDK digest, 11 capture source digests, two tool adapters and prompt
matched both AkiDB checkouts. Repeating the audit at `7e7ee48` and
`81c8a20` reproduced all 376 model transcripts and 188 SDK answers
from the same files. The two successful audits, route comparisons
and offline scores matched byte for byte across checkouts. Both
successful audit reports had SHA-256
`e54aa025280fdb28ba2c144e1ecdc426b4193cce89842758baf4eb7db5cdced0`.
We did not regenerate model replies.

### Query cost of diagnosis

On the 72 answerable diagnoses, B2 made 176 queries, B3 made 474
and B4 made 504. B4 used fewer queries than B3 on 23 tasks, the same
number on 22 and more on 27. Against B2 the counts were 2, 4 and 66.
These totals include incorrect attempts. B4 used 30 more diagnosis
queries than B3 (6.33% more). **Zero pairs** in either comparison had
two correct, in-budget diagnoses. The target of 30% fewer queries than
B3 remains unproven.

## Interpretation and replay

Workflow time includes profiling, local model interaction and authorized
tool calls. It excludes weight loading, database creation and connection
setup, independent grading and network transport. B4 time covers SDK start
through terminal result. Percentiles use nearest rank. The machine had other
work in progress. Never infer a database speedup from these timings.

The DuckDB counter `io.total_bytes_read` was zero in every arm in the two
original captures. It counts reads through DuckDB file handles during
profiled queries. Opening the small database and all setup reads are
outside that interval. `query.total_rows_scanned` counts repeated scans. An independent
one-million-row test recorded 8,650,752 file bytes on the first sum and
zero on the second, with a million rows scanned each time. Neither measure
estimates logical bytes processed or storage-device traffic.

The audit at `cb1dad8` reproduced 244 model transcripts and 122 SDK answers
per original capture from the corresponding source. The first capture
predates the JSON stop option and reports that mode as unspecified. The later coverage
and token checks at `cc4839b` also reproduced all 488 transcripts. To
audit historical files, use a checkout of the capture source with the
standalone `bench/capture/audit.mjs` from `cb1dad8`. Current captures
must use the matching checkout, including its CLI entry helper.

The comparison tests this model, prompt and tool contract. The required
output contains exact decimal reconstructions and numerical summaries.
The bounded model tools expose aggregates and withhold private components,
including components needed for some ratio decompositions. The model
must perform arithmetic and conform to a strict response schema within
four turns. The result cannot establish parity with other tool contracts,
larger models or a trained analyst. Recorded token and timing data remain
operator measurements. The business-answer scorer does not certify
model evidence. The [original completion and noisy detection checks](akidb-a-agentic-m2.md)
still miss their targets.

# Offline handoff for the verified sales workload

Use Node.js 24 in `products/akidb-a`. The [handoff CLI](../../products/akidb-a/bench/verified-handoff.mjs)
uses the 122 original synthetic sales cases by default. Select the
[188-task preview](akidb-a-agentic-m2.md#preview-qualification-protocol)
with `--preview` when preparing a challenge or starting a local model
capture. Preparation and scoring run offline using only Node.js built-ins.

## Prepare one challenge

Create a UTF-8 `profile.json` with exactly the following keys. Use the same profile and challenge for both captures.

| Keys | Values |
| --- | --- |
| `model`, `model_revision` | Nonempty identifiers of at most 256 characters without outer whitespace. Pin the model revision. The CLI rejects `latest`, `default`, `unknown`, `unversioned` and `auto` as revisions. |
| `prompt_sha256`, `hardware_sha256`, `runtime_sha256` | Lowercase, 64-character SHA-256 hex digests of the frozen common prompt and fixed hardware and runtime manifests. |
| `b2_tools_sha256`, `b3_tools_sha256` | SHA-256 hex digests of the separate tool contracts or manifests actually used by each workflow. |
| `max_tokens`, `timeout_ms`, `repetitions` | Positive safe integers. Repetitions range from 1 to 10 per task and workflow. |

Hash the exact bytes of the frozen files. For example, `shasum -a 256 prompt.txt hardware.json runtime.json b2-tools.json b3-tools.json` prints digests to copy into the profile. Retain the hashed inputs with the capture operator. The profile carries digests and identifiers only.

```sh
npm run bench:handoff -- prepare profile.json private-run
npm run bench:handoff -- score private-run/operator.json b2.json b3.json
```

For the preview use a separate directory and separate observations.

```sh
npm run bench:handoff -- prepare --preview profile.json private-preview
npm run bench:handoff -- score private-preview/operator.json preview-b2.json preview-b3.json
```

The direct equivalent of `npm run bench:handoff --` is `node bench/verified-handoff.mjs`. `prepare` creates a new directory and writes `challenge.json` and `operator.json`. The directory must be absent. JSON inputs are limited to 16 MiB per file.

Share `challenge.json` with the capture workflow. It contains `format` (`akidb-a-verified-challenge-v1`), `challenge_sha256`, `profile_sha256`, `repetitions`, `timeout_ms`, `max_tokens` and `tasks`. Each task contains an opaque `task_id`, the business `goal`, its `metric` definition and `max_queries`. The task order varies per handoff.

Keep `operator.json` with the trusted operator. It contains `profile`, `nonce`
and `challenge_sha256`. The preview adds `fixture` with its pinned version
and SHA-256. Both values contribute to the opaque task IDs. The `score`,
`compare` and audit commands recover the task set from this file. They
reject mismatched identities or challenge digests.

The operator can use `recoverHandoff(operator).entries` to map opaque
task IDs to the frozen entries and enforce each task's workspace,
snapshot and permitted rows. Keep that mapping, fixture labels, goldens,
raw source rows, SQL text and private prompts out of model input. Expose
only the common task instructions and authorized outputs from bounded
tools. The synthetic generator is publicly reproducible, so a recipient
with access to the source can reconstruct the fixtures and answers.

## Capture observations

Use the same pinned model, prompt, hardware and runtime for both workflows. B2 uses bounded, parameterized DuckDB tools. B3 uses the legacy AkiDB-A 1.1.0-rc.1 tools pinned to `v2.5.0`. A trusted host records tool activity and enforces the case policy. The CLI consumes the resulting captures.

| Batch field | Required value |
| --- | --- |
| `format` | `akidb-a-verified-observations-v1` |
| `challenge_sha256` | Exact digest from `challenge.json` |
| `group` | `B2` or `B3` |
| `profile` | The complete profile used for preparation |
| `tools_sha256` | The matching group digest from the profile |
| `implementation` | `bounded-duckdb-sql` for B2 or `55d87e4214205b9e5c98d4f27b237ff9397dc2ea` for B3 |
| `duckdb`, `node_api` | `v2.0.0`, `2.0.0-r.1` |
| `observations` | One object per captured task and repetition |

Each observation contains exactly `task_id`, `repetition`, `trace_sha256`, `answer` and `measures`. Repetitions are numbered from 1 through the profile limit. Hash the retained trace into `trace_sha256` as lowercase SHA-256 hex. The capture operator owns the underlying trace and the claims about its provenance.

`measures` contains exactly `workflow_ms`, `queries`, `tool_calls`, `input_tokens`, `output_tokens` and `scanned_bytes`. Supply finite, positive elapsed milliseconds. The other values are nonnegative safe integers. Count actual owner queries separately from tool calls. Use zero for measured zero values. Leave the slot missing when required data is unavailable. A workflow exceeds its budget if time exceeds `timeout_ms`, combined tokens exceed `max_tokens` or queries exceed that task's `max_queries`.

## Format the business answer

Use these exact top-level shapes. Keep JSON keys and field types as shown. Omit fields that do not belong to the result and retain empty lists where the shape calls for them.

| Result | Top-level keys |
| --- | --- |
| Rejected start or failed execution | `status`, `error`. Status is `rejected` or `failed`. The frozen errors are `ACCESS_DENIED` and `INVALID_GRAIN`. |
| Insufficient data with no supported findings | `status`, `outcome`, `warnings`. Status is `completed` and outcome is `insufficient_data`. |
| Diagnosis with findings | `status`, `outcome`, `warnings`, `claims`, `remainders` |
| Series with a summary | `status`, `outcome`, `warnings`, `series` |
| Quality with a summary | `status`, `outcome`, `warnings`, `quality` |

Findings can be `completed` with `verified` or `partial` with `partial`. An insufficient-data series or quality response can carry its observed summary. Warnings are unique exact codes in any order, with `[]` when none apply. Use the applicable codes and circumstances without guessing an outcome.

- Coverage and feasibility codes include `COVERAGE_UNKNOWN`, `OUTSIDE_COVERAGE`, `SNAPSHOT_BEFORE_ASSESSMENT_END`, `NON_ADDITIVE_METRIC`, `RATIO_CONTRIBUTIONS_NOT_AUTHORIZED`, `UNDEFINED_RATIO` and `UNSAFE_SERIES_VALUE`.
- Ranking and budget codes include `DEPTH_LIMIT`, `INDEPENDENT_DIMENSION_BREAKDOWNS`, `QUERY_BUDGET_LIMIT` and `TOP_K_TRUNCATED`.
- Series codes include `INSUFFICIENT_BASELINE`, `MISSING_OBSERVATIONS`, `NO_FINDINGS` and `NO_ASSESSABLE_OBSERVATIONS`. Missing baseline or assessment slots require `MISSING_OBSERVATIONS`. Zero assessed slots require `NO_ASSESSABLE_OBSERVATIONS` when scoring could safely proceed.
- Quality codes include `MISSING_BUCKETS`, `EMPTY_ASSESSMENT`, `EMPTY_POPULATION` and `MISSING_DIMENSION_VALUES`. An empty window requires `EMPTY_POPULATION`. Any returned dimension with missing values in either window requires `MISSING_DIMENSION_VALUES`.

**Diagnosis.** Claims contain `group`, `delta`, `total_delta` and `contribution_share`. Use `group: {}` for the total and exact dimension keys for grouped claims. Include `parent_group` for nested claims and remainders. A remainder substitutes `dimension` and `omitted_groups` for `group`. Keep ranked array order. `delta` and `total_delta` are exact strings with the declared scale. Shares are numbers or `null`. This fictional total has no grouping dimensions and retains an empty remainder array.

```json
{"status":"partial","outcome":"partial","warnings":["QUERY_BUDGET_LIMIT"],"claims":[{"group":{},"delta":"4","total_delta":"4","contribution_share":1}],"remainders":[]}
```

**Series.** Supply `time_dimension`, `bucket`, `season_length`, `baseline_buckets`, `baseline_missing`, `assessment_buckets`, `assessment_missing`, `assessed`, `anomalies` and `changes`. Each alert has `period`, `observed`, `direction`, `phase_samples`, `baseline_median`, `baseline_mad` and `score`. `observed` is an exact decimal string. Report each alert date once. A change has `start`, `confirmed_at` and `direction`. Supply changes in chronological order. Include `trend` when present with `direction`, `first_period`, `last_period`, `observations`, `pairs`, `phases`, `phase_observations` and `slope_per_bucket`. Use `YYYY-MM-DD` UTC dates and directions `up` or `down`, with `flat` also accepted for a flat trend. Scores and slopes are numeric and use the frozen inclusive tolerances. Counts are integers.

**Quality.** Supply `time_dimension`, `bucket`, `baseline`, `assessment` and `dimensions`. Window objects have `row_count`, `buckets` and `missing_buckets`. Each dimension has `dimension`, `baseline`, `assessment` and `distribution_shift`. The two dimension windows have `row_count`, `missing` and `distinct`. `distribution_shift` has `method` (`total_variation`), `numerator` and `denominator`. Population counts and the reduced fraction components are exact strings. Bucket counts are integers. Preserve dimension order and use `[]` if no dimensions were measured.

## Read the report

`score` accepts zero, one or two captures in either group order. Missing slots stay in the expected denominators. A valid batch can be incomplete. An invalid observation envelope, duplicate slot or mismatched profile rejects the capture. Incorrect answers, extra answer fields and valid observations that exceed their budgets remain counted as incorrect. Exit status `0` means both batches are complete, `1` means either batch is absent or incomplete, and `2` means validation or CLI input failed.

`business_correct` counts exact business answers regardless of cost. `correct` also requires staying within budget. `full_answers` counts in-budget answers in the answerable cohort with the required completed and verified outcome. `correct_negative` applies the same budget check to the fixed negative cohort. With both groups complete, `answer_pairs` counts business answers with both, one or neither correct for each matched repetition. Capture metadata and counters are self-reported. `evidence_verified` remains `false` because the scorer checks the answer and receipt shape without inspecting the underlying tool trace.

## Compare with the local planner

```sh
npm ci --ignore-scripts
npm run --silent bench:handoff -- compare private-run/operator.json b2.json b3.json
```

`compare` checks both captures first. If either is absent or incomplete, it returns the scoring report with exit status 1. Otherwise it runs the fixed local B4 DuckDB benchmark. The imported answers and traces never supply SQL or model instructions.

Each B4 route runs once per task. The answer comparison reuses that
decision for every corresponding external repetition. With three
repetitions the pair counts total 366 per route and group on the original
tasks and 564 on the preview. The B4 cost and completion counts still
cover 122 or 188 tasks respectively. Inspect the native evidence gates
and the external budget results separately. These answer pairs alone
cannot qualify tool evidence or establish latency, cost or query reductions.

The comparison includes `comparison_to_B4.b4_completion_limit` once per
frozen task set. It reports the [maximum verified count allowed by the
labels](akidb-a-agentic-m2.md#check-the-completion-target-before-a-run)
and the count required for 90%. These counts stay fixed across external
repetitions. The challenge supplied to the model omits this information.

Run `npm run bench:verified` or `npm run bench:preview` for the independent
B4 check. Both exercise the SDK and local MCP handler, verify their
evidence and check their projection onto the common business-answer
format. The preview always enforces the completion threshold.
[B4 evaluation](akidb-a-agentic-m2.md) · [Common answer scorer](../../products/akidb-a/bench/verified-answer.mjs)

## Capture and replay with a local model

The optional [capture runner](../../products/akidb-a/bench/capture/run.mjs)
uses the same synthetic cases. It needs a Git checkout with the pinned
v2.5.0 objects, the locked native dependencies, Python 3.11 or later and
a local MLX setup. The [local comparison](akidb-a-local-comparison.md)
lists the tested Python packages and limitations. The SDK itself has
no model dependency.

Use a trusted, immutable local model directory with `config.json`,
`tokenizer.json` and `model.safetensors`. Choose a fresh private output
directory on a local filesystem. Keep the capture checkout unchanged and
record its commit. Run the following commands from `products/akidb-a`.

```sh
npm ci --ignore-scripts --include=dev --include=optional
python3 -B bench/capture/test_generate.py
node --test bench/capture/*.test.mjs
node bench/capture/run.mjs --json-stop "$MODEL_DIR" "$CAPTURE_DIR" > scores.json
node bench/capture/audit.mjs "$CAPTURE_DIR" > replay.json
node bench/verified-handoff.mjs compare "$CAPTURE_DIR/operator.json" \
  "$CAPTURE_DIR/B2.json" "$CAPTURE_DIR/B3.json" > comparison.json
```

For the M2 preview, replace the capture command above with the following
line and use the same audit and comparison commands. The capture runner
creates its own fresh challenge and operator file.

```sh
node bench/capture/run.mjs --preview --json-stop "$MODEL_DIR" "$CAPTURE_DIR" > scores.json
```

By default the worker waits for the model's end of sequence and submits
the entire response to the JSON parser. With `--json-stop`, generation
ends at the first complete outer object if the response begins with that
object after whitespace. The worker charges the full token at the boundary.
It never searches past a prefix or synthesizes missing fields. Use one
decoding policy per paired capture. Each new capture randomizes task order.

The worker loads local weights with offline mode enabled. It sees the
common instructions, the current authorized task and the bounded tools'
responses. The host never executes generated SQL. B2 binds parameters
to fixed queries. B3 runs the pinned release's local MCP handlers. Keep
the operator file, per-task transcripts and all local manifests private.
On an error, the runner retains completed observations. A partial capture
cannot establish paired scores.

The [audit command](../../products/akidb-a/bench/capture/audit.mjs)
requires the original capture sources, Node version and pinned native
engine. It checks the profile and trace hashes, repeats the tool calls
against a freshly built fixture and grades the SDK again. It accepts the
recorded model text, timestamps, tokens and scan readings as operator
measurements. It cannot establish which model produced a reply. Host
timeouts without an exact stop boundary make replay unavailable. Review
the original scores in that case. A model timeout cannot yield an answer.

Read `diagnosis.all` alongside `diagnosis.both_correct_and_in_budget`.
Each baseline uses the same task IDs as the deterministic candidate.
The latter subset excludes failures, over-budget observations and wrong
answers on either side. A zero baseline query total yields `null` savings.
Always report the number of qualifying pairs.

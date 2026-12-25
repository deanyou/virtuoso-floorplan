# Batch workspace audits

Build with `cargo build --release`. Set FLOORPLAN_CORE_BIN to the absolute
path of the release executable. In Node, pass arrays of auditWorkspace
arguments to the async API exported by check_routing.js.

```js
const results = await auditBatch([[work], [work, null, "demo/input_pair"]]);
```

Each batch owns one Rust process. Requests run serially in order with
one JSON line per workspace and a 30 second response timeout. A failed
worker switches to JS for the remaining jobs. Check connectivityBackend
on each result because JS cannot infer all child bridges. No daemon
or workspace cache survives the call. The synchronous API is unchanged.

To benchmark a published demo/receiver workspace, run
`node benchmarks/workspace_batch.cjs WORK /absolute/path/to/floorplan-core 20`.
The script checks result parity, warms both paths and reports median
elapsed milliseconds over five alternating rounds in a single Node process.

## Incremental audits

Each batch gets its own cache. Pass the same createAuditCache() result as
the second argument to auditBatch to reuse it across batches, or null to
force full audits. auditWorkspace always computes a fresh reference.
Cache stats count report hits, transformed pieces reused or built, and
model resets. Limits are 64 reports and 2048 instance pieces per cache.

Model input changes reset all entries. A routing edit reuses unchanged
instance geometry and reports outside the edited dependency subtree.
Affected targets rerun the complete rule set to retain cross-instance
checks. Rule and calibration edits invalidate reports. Use an absolute
Rust executable path. Use published, stable workspace snapshots and
finish each file update between requests. Concurrent writers do not
get transaction isolation.

Run python3 benchmarks/run_workspace.py for repeated audits and ten
parent edits interleaved with child audits. Both compare full reports.

### Network reuse

Within a cached Rust batch, up to 512 net entries are retained. Matching
requires identical net inputs (including child geometry, ports, vias and
boxes), tolerance and bounds. Device plates and cross-net rules are still
checked. Node stores up to 128 layer/via sweep permutations, reused only
when each X start matches, always using the current objects. Inspect
netHits, netChecks and indexHits in cache.stats. Passing null disables
both reuse paths. The Rust cache expires when the batch worker exits.

Run python3 benchmarks/net_reuse.py for an isolated synthetic test of
16 dense nets with 250 coincident segments each, changing one port in
each of ten frames. This excludes Node and is not a production layout.

### Delta transport and local spatial rechecks

Cached batches start with a full `workspace-frame-v1` message. Subsequent
frames identify the last acknowledged sequence and contain only changed
nets plus an authoritative ordering of previous indices and new entries.
Omitted nets are removed; reordering preserves report ordering. Rust shares
immutable net objects across frames and invalidates results on net,
tolerance or bounds changes. A stale/malformed delta causes a full resend;
a dead worker falls back to JS for the rest of the batch. A new batch
always starts with a fresh worker. Older full-request workers are supported
via a full-request fallback on the first unsupported-schema response.

The Node metal sweep skips a previously clean row only if its candidate
interval is unchanged and the next sorted rectangle remains outside the
rule window. Dirty and violating rows are rechecked. This is conservative:
insertion/reordering may invalidate extra rows. Via spacing and native
plate shorts still run in full. Rust point queries for via-to-wire and
endpoint-to-wire checks use sorted starts and prefix maximum ends with the
original exact predicates; dense/long overlapping intervals may still
degenerate to scanning. Node also groups descendant wires/vias by net once.
Counters in cache.stats: sent/omitted net records, wireBytes (UTF-8 request
bytes including retries), resyncs, and skipped clean metal rows.

`python3 benchmarks/net_reuse.py` compares full, cached full and cached
delta worker streams (six measured rounds after warmup). For an isolated
index comparison, build the previous revision separately and run
`python3 benchmarks/wire_index.py /path/to/old/floorplan-core`; the two
executables must emit identical evidence in each timed sample. These
synthetic workloads are not production IC designs.

#### Linux results (2026-12-22)

Debian 13 x86_64, Rust 1.100.1, Node 24.24.0, Python 3.12.16.
Release build with locked dependencies (Cargo.lock is tracked for reproducibility).
Results from this run:

| Workload | Reference | Optimized | Ratio |
|---|---:|---:|---:|
| 16-net stream: full vs delta | 130.519 ms | 20.509 ms | 6.36x |
| 16-net stream: cached full vs delta | 69.993 ms | 20.509 ms | 3.41x |
| 16-net stream: bytes, cached full vs delta | 2,801,410 | 437,567 | 6.40x |
| Sparse endpoint queries, 250 wires | 3.096 ms | 2.154 ms | 1.44x |
| Sparse endpoint queries, 2,000 wires | 40.508 ms | 6.373 ms | 6.36x |
| Sparse endpoint queries, 10,000 wires | 2,394.976 ms | 30.819 ms | 77.71x |
| Demo, 20 repeats: full batch vs all caches | 56.110 ms | 12.043 ms | 4.66x |
| Demo, 10 edits + 10 child audits: full vs cached | 50.752 ms | 27.424 ms | 1.85x |

The index comparison uses the previous PR revision's code and includes
process launch and JSON overhead. The demo results compare modes of the
new build, not old vs new revisions. Full reports matched in each run.

All four adaptive overlap fixtures matched naive pair counts. The
4,900-rectangle demo-derived overlap fixture matched 552,204 pairs with
area delta 4.88e-8; Python naive 9.347 s vs Rust adaptive 3.645 s (2.56x).
Rust tests: 3 passed; pytest: 29 passed in each mode (environment binary
unset/set; some tests explicitly invoke Rust in either mode). Includes
worker restart/resync, dead-worker JS fallback, net deletion/reorder,
geometry move, local cache invalidation and full-report comparison.
Local Router preflight/Verify adapter E2E passed. Browser UI regression
passed with the binary env unset and set, using Chrome for Testing
headless shell 151.0.7922.34 after the
Playwright CDN download failed. Set FLOORPLAN_BROWSER_BIN to its executable
path to reproduce. No external VCLI Router, live OA/Virtuoso or Windows
execution performed.

### Via connectivity and plate candidate pruning (2026-12-22)

Build the prior PR head 0a4bf9201fe3 and this revision separately with
`cargo build --release --locked`, then run
`python3 benchmarks/via_plate.py /path/to/previous/floorplan-core`.
One warmup and five alternating timed runs include process launch, request
parsing and evidence emission. The benchmark checks complete parsed evidence
against the prior binary, including the order of the first 100 findings.
It also compares 300 deterministic mixed worker reports.

| Synthetic workload | Prior median | Indexed median | Speedup |
|---|---:|---:|---:|
| 250 vias | 2.173 ms | 2.029 ms | 1.07x |
| 2,000 vias | 22.838 ms | 4.611 ms | 4.95x |
| 10,000 vias | 526.252 ms | 19.738 ms | 26.66x |
| 250 metals | 2.352 ms | 2.095 ms | 1.12x |
| 2,000 metals | 19.369 ms | 5.224 ms | 3.71x |
| 10,000 metals | 807.994 ms | 21.873 ms | 36.94x |

The via fixture uses a sparse vertical array and two top wires. The metal
fixture has equal numbers of plates and signal rectangles in isolated
overlapping pairs. Every sample and all 300 mixed reports matched.
On the demo, full vs cached batches took 50.26 vs 12.32 ms for 20 repeated
jobs and 48.34 vs 24.77 ms for 10 edits plus 10 child audits. Those compare
modes of this build and include the other caches.

Via queries use the wider coordinate axis. The larger via owns each pair,
with original index breaking ties. Endpoint queries use a conservative
maximum size. Plate candidates use per-layer sorted starts and prefix
maximum ends, followed by the existing exact overlap and import rules.
These indexes are rebuilt on net misses or plate audits. Dense windows can
still require quadratic work. The Node via-spacing rule is unchanged.

### Local wire edits and native via spacing

The Rust worker retains sorted wire intervals, via centers and compressed
wire components in each cached net. These live for the worker lifetime,
within the existing 512-entry cache. A new process starts cold. No graph
files are written to disk.

For up to eight replacements with stable wire count, Node can send
`{"from":0,"wires":[[3,wire]]}` in a frame order slot. This replaces wire
3 of previous net 0 while sharing the other wire records. Context changes
send the complete net. Invalid indices, duplicate edits or stale bases
request resync without modifying the acknowledged frame. Workers predating
wire patches can request a full resend.

A move can disconnect an old neighbour as well as connect to a new one.
Reset every touched old wire component, repair the sorted interval order
when X changes, and reconnect those wires against the entire net index.
Rebuild the net on wire-count changes, more than eight geometry changes,
or if over half its wires belong to affected components. Bounds and
tolerance remain cache keys. Via joins run against a scratch copy of
wire components, so removed vias cannot leave stale connectivity.
Endpoints and counts are recomputed on changed nets. Local graph work
still includes linear scans and copying, and dense windows may be quadratic.

Node sends flattened via groups with effective spacing and size rules.
Rust searches actual cut edges on the wider axis, preserving type and
stable center order, imported-internal counts and the first 100 findings.
Node retains a fallback for older binaries and JS-only audits. Both paths
now catch a large cut beyond a smaller intervening cut. Via spacing and
plate checks still run per audit. Inspect patchedWires, localNets,
rebuiltWires and nativeSpacing in cache.stats. rebuiltWires measures
wire connectivity only, not endpoint scans or total geometry visited.

#### Reproduction

Build with `cargo build --release --locked`. Run
`python3 benchmarks/local_edit.py` for three independent workers
with 100,000 synthetic wires in one net. The initial layout has 25,000
separate four-wire chains. Eight edits alternate moving a bridge out
and back. Timings include stdin/stdout, decoding and checks, excluding
Python serialization and process launch. Each result must match the full
report apart from protocol sequence and graph counters.

For the Node workflow, publish a demo and use a disposable copy:

```sh
work=$(mktemp -d)
python3 plugins/virtuoso-floorplan/scripts/floorplan.py demo --work "$work/demo"
node benchmarks/local_workspace.cjs "$work/demo" "$PWD/target/release/floorplan-core"
```

This adds 100,000 synthetic wires to the demo, checks complete reports and
island counts over a cold request and six edits per mode. It includes plan
file writes, Node loading, flattening, geometry checks and worker round trips.
It runs full mode first. Cold measurements are single observations.

#### Linux measurements for this change

| Mode | Cold request (ms) | Median edit (ms) | Median edit bytes |
|---|---:|---:|---:|
| Worker, full | 112.11 | 92.32 | 9,822,403 |
| Worker, cached graph with full net transfer | 161.10 | 92.18 | 9,822,420 |
| Worker, cached graph with patch | 178.25 | 29.74 | 247 |
| Node demo plus 100k wires, full | 1200.95 | 593.07 | — |
| Node demo plus 100k wires, incremental | 594.22 | 277.04 | — |

All eight worker and six Node edits matched the corresponding full
reports. The worker rebuilt four wire vertices when splitting a chain
and one when reconnecting it. Worker edits improved 3.10x with patches,
while full net transfer left almost no benefit from graph reuse. The
end-to-end Node median improved 2.14x. Cold worker initialization was
slower with caching. On one large connected component the conservative
rebuild threshold may prevent local reuse. These workloads do not
establish production layout performance.

The original demo repeated batch took 43.89 vs 9.94 ms, and the edited
batch took 50.57 vs 23.76 ms (full vs cached). Against ea0d89c, all 300
mixed reports matched. The separate 2,000-metal CLI sample slowed from
4.84 to 5.20 ms. The 10,000-metal sample was 19.73 vs 20.00 ms.

### Incremental endpoint checks and workspace loading

Cached audits parse the publisher's plain JSON assignment directly. An
assignment containing additional code or a custom JS module still uses
Node's module loader. A workspace snapshot keeps per-master revisions,
compares wire tuples by value, and reuses unchanged tuples and top-level
wire records. Repeated placements share local data but retain separate
transform and net-map keys. The full audit still loads the module afresh.
The fast path also supports GEMINI_ROUTING_PLAN. Snapshot comparisons
still read files and scan wire lists.

Each cached Rust wire stores a mask of floating endpoints. Recheck a
changed wire and any peer whose endpoints lie within the old or new
support rectangle on the matching layer. Include the original 0.12
top-level and 0.3 child padding, even across disconnected components.
Changing vias, ports, boxes or the top/child boundary invalidates all
endpoint masks on that net. Bounds and tolerance remain cache keys.
More than eight endpoints on a wire bypass the mask. Evidence is emitted
in original order with the same first-100 cap. The endpointChecks metric
counts exact endpoint checks, excluding the linear invalidation scan.

To compare revisions, run the current local_workspace.cjs with both the
binary and optional absolute checker path from each corresponding checkout:

```sh
node benchmarks/local_workspace.cjs "$work/demo" \
  "$revision/target/release/floorplan-core" \
  "$revision/plugins/virtuoso-floorplan/scripts/check_routing.js"
```

The script deep-compares full and incremental results and prints a digest
covering all seven reports for cross-revision comparison. Each run uses
a disposable demo copy with the same 100,000 added wires. Edit times
include generating and rewriting the entire plan file. Warm timings
exclude the first request. The six edits move a bridge out and back in
three different four-wire chains.

#### Comparison against 56f7a5ca05b4

Linux x86_64, Node 24.24.0, Rust 1.100.1 release builds. Run order
was old, new, new, old, old, new. Entries are medians across three
processes per revision, with each process reporting the median of its
six edits. Timings include the file write, about 25 ms per edit.

| Measurement | Prior (ms) | Current (ms) |
|---|---:|---:|
| Cold full | 680.44 | 735.05 |
| Cold incremental | 549.98 | 535.15 |
| Full edit | 615.85 | 640.33 |
| Incremental edit | 252.84 | 164.39 |

The three incremental medians were 234.19, 277.33 and 252.84 ms before
and 164.39, 162.29 and 171.86 ms after. The incremental median fell
35.0%. The full edit median increased 4.0%. The sample is small and
the full path runs first. All six report digests matched, including
finding order. Each updated run reused 600,054 transformed wires in
partially changed masters across six edits. After the initial 200,020
endpoint checks each edit needed six exact endpoint checks. This result
is specific to sparse local edits on a synthetic extension of the demo.

### Interactive wire previews

Use `auditEdits(work, edits, {rulesPath, stats})` for a sequence of
top-level wire coordinate previews. The async generator emits the initial
audit at sequence 0, then one complete report per edit. It accepts a
sync or async iterable. Ending iteration releases its private worker.
Each session starts from the on-disk workspace and discards all preview
changes when it ends. No OA or routing plan writes are performed.

```js
const {auditEdits} = require("./plugins/virtuoso-floorplan/scripts/check_routing.js");
const edits = [
  {base:0, index:0, coords:[10,10,12,10]},
  {base:1, index:0, coords:[10,11,12,11]}
];
for await (const {seq, fingerprint, report} of auditEdits(work, edits)) {
  console.log(seq, fingerprint, report.counts);
}
```

The CLI accepts the same records, one JSON object per line in a file
or on stdin. Use the absolute release binary for native acceleration.

```sh
export FLOORPLAN_CORE_BIN="$PWD/target/release/floorplan-core"
node plugins/virtuoso-floorplan/scripts/check_routing.js "$work/demo" --edits - <<'JSONL'
{"base":0,"index":0,"coords":[10,10,12,10]}
{"base":1,"index":0,"coords":[10,11,12,11]}
JSONL
```

- `base` must be the last output sequence. Optionally echo the initial
  `fingerprint` on each edit. `index` is the zero-based position in the
  root master's wires. `coords` replaces x0, y0, x1, y1 together. Other
  changes require a new session with the updated workspace.
- A stale sequence, invalid coordinates, changed inputs or mismatched
  fingerprint stop the session. The CLI returns 2 on errors, 1 if the
  final report has violations and 0 for a clean final report.
- Fingerprints cover the workspace path, model and plan files, calibration,
  effective rules and native executable identity. Use stable snapshots.
  Concurrent writers have no transaction isolation. Custom JS plans are
  evaluated once and their external dependencies are outside the snapshot.
- A clean width/spacing/short prefix and unchanged foreign nets allow
  local connectivity updates. The first such edit builds a layer index of
  other nets. A possible conflict, net switch, device plates or unsupported
  target goes through the regular rule checks. A failed worker uses JS for
  remaining edits. Inspect connectivityBackend on every report since the
  JS checker has limited hierarchy support.
- The stats object counts full rule passes and local passes. The latter
  can still trigger an internal Rust graph rebuild. The preview retains
  JSON transport, including the existing wire patch protocol.

#### Preview measurements on the 100,000-wire demo extension

Run the same local_workspace.cjs command above with a checker exporting
auditEdits. The benchmark evaluates full audits, cached file rewrites,
then previews, in that order. Each preview replaces the same coordinates
as the corresponding file edit. It compares all seven reports by deep
equality and checks that the routing file bytes remain unchanged. The
initial plan is still loaded in full. Preview time includes two workspace
fingerprint checks and worker communication, excluding saving to disk.

Linux release run with Node 24.24.0, three processes per revision in
new/old/old/new/new/old order, six edits per process. The Rust binary
was unchanged. Each value below is the median across process medians.
All six report digests matched 81e81731b185.

| API | Previous edit ms | Current edit ms |
|---|---:|---:|
| Full audit with file rewrite | 551.04 | 569.22 |
| Cached audit with file rewrite | 129.00 | 143.80 |
| In-memory auditEdits preview | n/a | 19.41 |

The initial preview request took 495.35 ms (median). The warm process
medians were 18.95, 19.41 and 25.55 ms. Of 18 edits, 17 took under
50 ms. The slowest took 63.78 ms. All six edits per run qualified
for local reuse. The cached file path was 11.5% slower in this sample,
with around 24 ms spent rewriting the plan. These are different
workflows and this small sample cannot establish tail latency or
production performance.

### Chromium restart benchmark

Build the release binary and set FLOORPLAN_BROWSER_BIN to a Chromium
executable. With Playwright available to Node, run from the repository root.

```sh
set -eu
export FLOORPLAN_CORE_BIN="$PWD/target/release/floorplan-core"
export FLOORPLAN_BROWSER_100K=1
scratch=$(mktemp -d)
for run in 1 2 3; do
    export FLOORPLAN_INDEX_FILE="$scratch/$run.idx"
    EXPECT_INDEX_HIT=no node tests/browser.cjs
    EXPECT_INDEX_HIT=yes node tests/browser.cjs
done
```

Each invocation publishes a disposable demo with 100,000 additional wires.
Each pair shares one cache file across fresh processes. The first invocation
requires a miss and the second requires a hit. Both compare seven final
drag reports with independent full audits and check the original plan bytes.

The bridge normally selects one file per workspace under
`~/.cache/virtuoso-floorplan`. Set FLOORPLAN_INDEX_FILE to an absolute
path in a private directory to override it, or an empty string to disable
persistence. The file includes geometry-derived indexes and findings.
Treat it as private design data. The checksum detects accidental damage,
not malicious replacement. Remove the file when retiring the workspace.
Only the largest net in the first complete frame is persisted, with a
minimum of 1,024 wires. Any frame byte or workspace.rs change invalidates it.
Failure to read or write the cache leaves the in-memory audit available.

The initial drag request uses JSON. Follow-up moves use 56 bytes consisting
of ASCII FPD1, 16 token bytes, a little-endian u32 sequence and four
little-endian float64 coordinates. JSON remains available to older clients.
The browser waits for completion of the SVG metal layer. The timings array
includes Playwright dispatch and two animation frames after the result.
The separate renderReady array measures pointer delivery to the next
animation callback after the result reaches the DOM. It excludes display
scanout and does not replace the end-to-end measurement.

### Measuring presentation separately from the test harness

Set `EXPECT_PRESENTATION=1` for the large Chromium runs above to require one
Element Timing presentation sample per timed drag. Each new result label
has a unique elementtiming identifier. Its block-level text is the audited
result, not the pending message or the wire ghost. Unsupported browsers
can still run the regular benchmark without this flag. Missing presentation
entries are never replaced with animation callback times.

- `presentationMs` measures the first movement event's timeStamp to the
  matching text entry's presentationTime on the browser performance clock.
  This is browser-reported frame presentation. Headless runs have no
  physical display. Measuring panel scanout or pixel response requires
  external equipment.
- `rawSamples` counts drags where the first event was pointerrawupdate.
  Each timed drag has one movement. The capture listener ignores the
  corresponding pointermove after that first sample.
- `auditMs` and `renderReady` start at event delivery, ending at summary
  DOM mutation and the following animation callback respectively.
- `timings` retains the original Playwright clock, starting before mouse
  movement and ending after release, result detection and two animation
  frames. Keep this metric when comparing to the 50 ms end-to-end target.

Use the same measurement harness on both revisions. For revisions without
Element Timing labels, instrument only the label creation in the baseline
and leave its event handling and drawing code unchanged.

### Independent and cumulative edits

The browser bridge starts `check_routing.js WORK --preview-edits -`. Each
JSONL request gives an absolute wire position relative to the verified
on-disk plan. Its sequence still advances once per accepted request. A
target switch takes one request: the worker delta restores the previous
wire and moves the new one together. A fallback that audited temporary
geometry discards its fast-path baseline before the next preview.

For incremental scripts that need earlier changes to remain in effect, keep
using `--edits -`. The Node API defaults to cumulative edits as well. Pass
`{isolated:true}` to `auditEdits` for the browser semantics. Neither mode
saves the plan.

The six independent timed drags select M4 wires 0, 0, 1, 1, 0, 1 following
an initial drag of wire 0. For this sequence, samples 3, 5 and 6 (one-based)
switch targets. Pool raw samples across runs before computing nearest-rank
p95 at sorted position ceil(0.95 * count), using one-based positions.

### Continuous drag tail latency

Use the release binary and browser settings above, then run:

```sh
export FLOORPLAN_BROWSER_100K=1 EXPECT_PRESENTATION=1 FLOORPLAN_DRAGS=120
node tests/browser.cjs > latency.json
FLOORPLAN_PROFILE=1 FLOORPLAN_TRACE_GC=1 node tests/browser.cjs > diagnosis.json
```

A single page, bridge, Node process and Rust worker handle the entire series.
The original six target choices repeat with twelve offsets. Each sample includes
one movement and release. The harness closes the last label and locates the
next wire outside the timer. It saves all replies and checks them **after**
the series, running one independent full audit per unique index/coordinate
pair. Every repeated result must match its corresponding full report. The
default six-drag mode still covers six different positions.

For nearest-rank p95, p99 and the samples over budget, use the raw JSON:

```sh
python3 - latency.json diagnosis.json <<'PY'
import json, math, statistics, sys
for path in sys.argv[1:]:
    with open(path) as source:
        data = json.load(source)
    values = data["timings"]
    print(path, len(values), "samples")
    for key in ("timings", "presentationMs", "dispatchMs", "awaitMs", "paintMs", "serverMs"):
        samples = sorted(data[key])
        print(key, "median", statistics.median(samples),
              "p95", samples[math.ceil(.95 * len(samples)) - 1],
              "p99", samples[math.ceil(.99 * len(samples)) - 1], "max", samples[-1])
    for i, elapsed in enumerate(values):
        if elapsed >= 50:
            print(i+1, elapsed, data["profiles"][i] if data["profiles"] else {},
                  "renderer GC", data["rendererGcMs"][i] if data["rendererGcMs"] else None)
PY
```

The Playwright timer splits into dispatch through key release, result detection
and two animation frames. Server work overlaps dispatch, so do not sum it
with those three times. In diagnostic mode Node records wall time for both
workspace verification passes, observed GC overlap and Linux main-thread
run-queue delay from schedstat (null when unavailable). These can overlap
one another. Chromium trace samples measure renderer main-thread MajorGC
and MinorGC overlap between first input delivery and the result animation
callback. They exclude background collection, the Python process and the
Playwright driver. The optional observers add overhead. Keep diagnostic
runs separate from performance comparisons.

### Comparing P99 across revisions

Run five fresh sessions of 200 warm drags per revision. Copy the timing
harness to the baseline checkout (the baseline must use its original app
and server), use the same release binary and browser for both versions,
alternate execution order and do not run other tests concurrently. Give
each session its own initially absent index path.

The additional measurements do not change the timer boundaries:
`moveMs`, `releaseMs`, and `keyUpMs` partition `dispatchMs`. They include
Playwright and browser round trips. `inputQueueMs` measures the first
delivered move's event timestamp to its capture listener; it excludes
time before Chromium timestamps the event. Neither metric by itself
identifies OS scheduling. Keep the original `timings` (move through
release, audited label detection and two animation frames) as the
end-to-end comparison. `presentationMs` is a separate browser-reported
presentation interval.

For each run, require all 200 reports and header summaries to match
the independent full audit at their exact edited coordinates, including
all repeats. Preserve the routing file without modification. The harness
also requires a native connectivity backend, 100,000+ flattened metals
and at least 1024 visible fixture wires.

Use nearest-rank P99 (sorted sample at one-based index ceil(0.99*N)).
Pool all 1,000 samples per revision and report each run separately too.
Do not drop slow observations or substitute presentation timing for
the end-to-end timing.

For a separate diagnostic run, also set `FLOORPLAN_DIAG_FRAMES=1`.
`frameWaits` divides the existing two-animation-frame wait into time
inside Chromium before its first callback, time between the callbacks and
the remaining host round trip. Keep these runs out of the pooled A/B
performance matrix because they return additional timing data.

The final pointer release must apply the ghost coordinates immediately
and cancel its outstanding animation callback, even if the last motion
already sent the exact same audit coordinates. Intermediate motion remains
coalesced in animation frames, and the audit still starts in the input
task. Tests hold frame callbacks during a real browser drag and check the
final transform before releasing them, and exercise no-motion release,
unexpected loss of pointer capture and late responses from a closed drag.

#### Rejected implementations (Linux, five 200-drag sessions each)

Chrome for Testing headless shell 151.0.7922.34, Node 24.24.0,
same existing release Rust executable, demo with 100k additional
synthetic wires (1,034 rendered wire rectangles on this viewport).
A/B order alternated for the pooled baseline and persistent-surface
experiment. The subsequent direct-transform experiment was run as a
separate group on the same host. All 3,000 reports matched their
independent full-audit references.

| Variant | P50 (ms) | P95 (ms) | P99 (ms) | Max (ms) | At most 50 ms |
|---|---:|---:|---:|---:|---:|
| 4eabca1f baseline | 46.38 | 47.94 | 63.72 | 103.30 | 960/1000 |
| Persistent ghost/status and sibling pointer capture | 46.47 | 48.44 | 75.21 | 116.96 | 955/1000 |
| Direct transform on every input, isolated status paint, 4 MiB exact file compare | 46.36 | 48.43 | 77.70 | 114.39 | 956/1000 |

The two experiments did not meet the tail-latency objective and were
discarded. In particular, the latter changed file verification and
produced no convincing server improvement, so the 256 KiB exact-byte
comparison is retained. Baseline per-run P99: 53.26, 72.32, 63.08,
80.84, 62.49 ms. Persistent surface: 62.84, 79.59, 79.48, 59.76, 72.06.
These are observed wall-clock distributions, not deterministic costs.

#### Final release-frame correction (five additional 200-drag sessions)

The final implementation restores the original capture target, coalesced
intermediate motion and plan verifier. Only release/cancellation scheduling,
stale response handling and diagnostics remain. In this group all 1,000
reports again matched full reports (12 distinct positions per session),
all original plan bytes were unchanged, 1,000/1,000 first movements used
raw events, and 1,000/1,000 presentation samples were recorded. This group
ran after the rejected experiments, not interleaved with the baseline.

| Metric (ms unless noted) | 4eabca1f | Final |
|---|---:|---:|
| E2E P50 | 46.38 | 46.38 |
| E2E P95 | 47.94 | 48.30 |
| E2E P99 | 63.72 | 67.97 |
| E2E max | 103.30 | 116.79 |
| E2E at most 50 ms | 960/1000 | 958/1000 |
| Mouse move call P99 | 21.80 | 24.79 |
| Mouse release call P99 | 4.21 | 5.07 |
| Shift release call P99 | 3.04 | 2.59 |
| Renderer input queue P99 | 0.60 | 1.00 |
| All input dispatch P99 | 24.85 | 29.81 |
| Label detection after dispatch P99 | 8.09 | 7.25 |
| Two-frame wait P99 | 36.66 | 35.19 |
| Browser presentation P95 | 34.70 | 34.30 |
| Browser presentation P99 | 41.90 | 45.70 |
| Server P99 | 9.26 | 10.13 |

Per-run final E2E P99: 62.16, 62.17, 64.25, 80.21, 80.07 ms.
The P99 50 ms objective remains unmet; pooled E2E P99 increased 4.25 ms
versus the baseline and P95 increased 0.36 ms. Individual timings are
variable. Releasing the ghost without its pending frame is verified by
a regression, but these wall-clock results do not establish a latency win.

Three representative final outliers:

| E2E | Dispatch | Label detection | Two-frame wait | Server | Presentation |
|---:|---:|---:|---:|---:|---:|
| 116.79 | 29.81 | 56.67 | 30.31 | 5.48 | 51.20 |
| 104.22 | 14.09 | 13.93 | 76.20 | 8.74 | 26.90 |
| 94.00 | 60.87 | 2.45 | 30.68 | 3.99 | 62.10 |

The 104 ms example had already presented in 26.9 ms according to browser
Element Timing; input/driver and subsequent frame waiting must still be
included in the original E2E metric. These data do not isolate OS
scheduling, and headless presentation is not a physical display reading.

#### Separate traced diagnosis (final revision, 200 additional moves)

With frame diagnostics, Node profiling and Chromium GC tracing enabled,
E2E P99 was 76.88 ms. No timed samples are included in the untraced
matrix above.

| Stage | Median (ms) | P95 (ms) | P99 (ms) | Max (ms) |
|---|---:|---:|---:|---:|
| Wait before first callback | 8.10 | 9.90 | 15.40 | 15.70 |
| Observed gap between callbacks | 16.60 | 16.70 | 16.90 | 20.90 |
| Remaining host round-trip time | 1.05 | 1.72 | 2.55 | 17.05 |
| Node workspace file verification | 2.34 | 3.17 | 4.08 | 18.99 |
| Node runnable wait (Linux schedstat) | 0.00 | 0.37 | 0.52 | 0.93 |
| Node GC overlap | 0.00 | 0.00 | 0.42 | 0.89 |
| Renderer main-thread GC overlap | 0.00 | 0.00 | 1.36 | 1.76 |

The slowest diagnostic move took 89.46 ms, with 18.99 ms in file
verification; the second took 78.96 ms with 58.52 ms input dispatch
and 4.88 ms server time. Neither overlapped observed GC nor Node
runnable wait. A 63.49 ms move spent 44.45 ms in the two-frame wait,
including 17.05 ms outside the browser callbacks. Observed frame gaps
were near 16.7 ms; this explains why the original two-frame timer has
little budget for input and scheduling jitter. The host round trip and
input call include driver and Chromium process communication; their
exact OS scheduler costs are still unmeasured.

Linux regression on the final correction: locked Cargo all-targets test
(3 passed) and locked release build, Python pytest (44 passed in each
explicit-native and default configuration, including Node cache and
preview checks), both Chromium browser suites, local Router/Verify E2E,
and workspace and 100k HTTP benchmarks passed. The 20-job workload
medians were 101.97 ms single, 47.50 ms batch and 11.99 ms cached.
The HTTP warm median was 17.52 ms (12 edits, max 29.71 ms); excludes
browser rendering. No physical-display, Windows or live OA validation.

### Linux scheduler and verification diagnosis

Use the same browser harness for both checkouts and keep profiling out of
the scored workload. Run on Linux with access to the child processes'
procfs entries. For example, from a built checkout with the browser and
release binary paths exported, use a fresh index per process.

```sh
export FLOORPLAN_BROWSER_100K=1 FLOORPLAN_DRAGS=200 EXPECT_PRESENTATION=1
scratch=$(mktemp -d)
for i in 1 2 3 4 5; do
  FLOORPLAN_INDEX_FILE="$scratch/index-$i" node tests/browser.cjs > "$scratch/run-$i.json"
done
FLOORPLAN_SCHED=1 FLOORPLAN_DIAG_FRAMES=1 FLOORPLAN_TRACE_GC=1 FLOORPLAN_PROFILE=1 \
  FLOORPLAN_INDEX_FILE="$scratch/diag-index" node tests/browser.cjs > "$scratch/diag.json"
```

The scheduler probe uses Chromium CDP SystemInfo to identify browser,
renderer and GPU processes at the start of replay. It reads Linux thread
schedstat counters for their main threads, named compositor threads and
the Node Playwright driver. Each scheduling.roles entry corresponds to
the same column in scheduling.dispatch and scheduling.endToEnd. Each
row represents one drag. CPU time and runnable queue delay are in ms.
A null sample means unavailable or regressed counters. Renderer roles
can repeat, including idle spare processes. A thread created after
discovery is not sampled. Procfs snapshots are sequential and include
probe overhead. The driver may wait on IPC or a frame without being
runnable. These waits do not appear in scheduler queue time.

With tracing enabled, pointerHandlerMs is the summed overlap of renderer
main-thread pointer raw update, move and up EventDispatch slices with the
marked interval from first input capture to the result animation callback.
Missing slices produce null. The CDP trace does not cover the full
Playwright request round trip. Stages and thread times can overlap.

For each edit, Node verifies the workspace before applying the edit and
again before returning the report. Auxiliary input bytes captured while
computing the original digest are compared using one reusable 64 KiB
buffer. Retention is capped at 4 MiB per session, with the original
digest checks above that cap. The large routing plan retains its separate
256 KiB scratch buffer. Verification reads to EOF, including when the
timestamp and length appear unchanged. External rules and binary identity
are still checked. In profile mode planMs isolates the large-plan scan
within verifyMs. fsRead and majorFaults are process-wide resource-usage
deltas across both checks. They measure filesystem block input operations
and major page faults, not logical bytes read or read syscall counts.

#### P0 replay against e6934c9

Chrome for Testing headless shell 151.0.7922.34 on Linux, demo plus
100,000 synthetic wires, 1,034 rendered rectangles. Same release
binary for both. Two baseline sessions, two candidate sessions, then
three alternating pairs. Each session used a fresh index and 200 warm
drags. Each of the 2,000 reports matched a full reference audit cached
per exact edit (12 unique edits per session). Profiling was off.
The original timer includes release, label detection and two frames.

| Pooled metric, ms | Baseline | Candidate |
|---|---:|---:|
| E2E P50 | 46.36 | 46.47 |
| E2E P95 | 50.04 | 49.06 |
| E2E P99 | 76.64 | 72.81 |
| E2E maximum | 98.39 | 149.83 |
| At most 50 ms | 949/1000 | 952/1000 |
| Dispatch P99 | 31.16 | 26.99 |
| Renderer event queue P99 | 0.90 | 0.70 |
| Two-frame wait P99 | 35.99 | 46.38 |
| Browser presentation P99 | 42.60 | 45.70 |
| Server P50 | 3.37 | 3.11 |
| Server P99 | 8.47 | 8.44 |

Nearest-rank P99 by session was 61.63 / 62.75 / 80.45 / 73.27 / 94.71
ms on the baseline and 63.46 / 71.20 / 73.06 / 96.21 / 66.01 ms on
the candidate. Neither the 50 ms E2E nor 10 ms dispatch P99 target
was met. Host variation and worse maximum and frame-wait times prevent
a general speedup claim. No browser flags, timer cuts or outlier removal.

Separate 200-move diagnostics per revision, excluded from the pooled
scores. All reports matched. P99 verification fell from 5.84 to 4.32 ms
(median 2.18 to 1.69 ms, maximum 8.53 to 8.60 ms). The 3 ms P99 target
is still open. The candidate large-plan scan alone took 3.55 ms P99.
All candidate verification windows recorded zero block inputs and zero
major faults. This observation is consistent with a warm filesystem
cache and does not establish cold-storage behavior.

| Diagnostic P99 during dispatch, ms | Baseline | Candidate |
|---|---:|---:|
| Playwright driver runnable wait | 2.90 | 4.07 |
| Chromium browser main runnable wait | 4.89 | 4.43 |
| Renderer main runnable wait | 1.85 | 5.54 |
| Renderer compositor runnable wait | 4.45 | 3.34 |
| GPU Viz compositor runnable wait | 1.52 | 0.84 |
| Pointer EventDispatch overlap | 1.59 | 1.08 |
| Instrumented dispatch wall time | 33.54 | 58.88 |

The longest instrumented candidate dispatch took 79.45 ms. The renderer
main and compositor threads accumulated 7.67 and 4.05 ms runnable wait
in that window. These overlapping counts explain only part of the wall
time. The difference between traced and untraced dispatch tails makes
it especially important to keep the diagnostic runs separate.

### Input delivery and preview status

The first move starts the audit
before writing a pending label. If the result arrives before the next
paint or release, the initial hint can be replaced directly. A new edit
always clears a previously displayed verdict in the input task. Releasing
an already painted, unchanged position skips a duplicate transform.

To correlate the driver's mouse call with browser event delivery, add
`FLOORPLAN_DIAG_INPUT=1` to the separate diagnostic invocation above.
For this benchmark's single-move drags, `wireInputs[i].moveMs` records
the first pointermove relative to the first delivered raw or ordinary
move. `upMs` records pointerup relative to that same origin. A missing
move is null. The driver-side `moveMs[i]` includes the protocol round trip.
The two intervals overlap and should not be added. There is no extra
driver request inside the timed input sequence. Scored runs use neither
the extra capture listeners nor scheduler or trace observers.

The full audit reply remains available for independent comparison.
When the bridge supplies the summary header, the UI drains replies over
64 KiB through a stream without making a contiguous ArrayBuffer of the
whole report. Smaller replies retain their existing path. A trial using
Blob consumption failed the browser evidence check and was discarded.
A repeated position can reuse only the outstanding reply for that exact
position within the active drag. A later edit after completion still
makes a new request. The test holds a real follow-up request, moves
away and back, then supplies the original JSON padded with whitespace
to exercise streaming and checks its report against a full audit.

#### Linux replay from 8a491008

The original timer spans Playwright movement through mouse and key
release, result detection and two animation frames. Each variant ran
five fresh sessions of 200 warm drags on the demo plus 100,000 synthetic
wires with the same Rust executable and Chrome for Testing headless
shell 151.0.7922.34. The baseline and first implementation alternated
order by round. Two further groups followed, first with streaming and
duplicate suppression, then with normal request priority and default
mouse handling restored. The scored workload has one move per gesture, so it
does not measure burst deduplication. Separate diagnostics enable
input, frame, scheduler, GC and Node profiling.

The first trial suppressed compatibility mouse events and set high
fetch priority. Adding streaming and duplicate suppression in the
second trial preserved those settings. The first trial reduced the
number of slow drags, but had the worst maximum of the first three
groups. The second trial improved two-frame P99 but had a worse input
dispatch tail than the baseline. Both trials are included below.

| Metric in ms | 8a491008 | First trial | Second trial |
|---|---:|---:|---:|
| E2E P50 | 46.49 | 47.47 | 47.37 |
| E2E P95 | 61.43 | 49.53 | 55.00 |
| E2E P99 | 80.52 | 78.52 | 83.01 |
| E2E maximum | 123.26 | 148.15 | 130.32 |
| At most 50 ms | 917/1000 | 954/1000 | 938/1000 |
| Input dispatch P99 | 31.81 | 34.25 | 39.77 |
| Two-frame wait P99 | 47.93 | 40.42 | 35.24 |
| Presentation P99 | 44.80 | 51.80 | 50.50 |

The baseline's longest drag (123.26 ms) spent 102.63 ms in dispatch.
The first trial's longest drag (148.15 ms) included 58.48 ms server
work and 65.57 ms label wait after dispatch. The second trial's longest
drag (130.32 ms) had 3.50 ms server work with 63.58 ms in dispatch.
Server work overlaps other stages. No sample was dropped.

The final revision retains immediate audit dispatch, skips redundant
release transforms, drains large reports as streams and coalesces
matching outstanding edits. It restores the browser's normal mouse
behavior and fetch priority. All 4,000 scored warm reports across
the four groups matched independent full audits, cached per exact
edit (12 distinct edits per session). All original plan bytes matched.

| Metric | Baseline | Final |
|---|---:|---:|
| E2E P50 ms | 46.49 | 46.52 |
| E2E P95 ms | 61.43 | 51.57 |
| E2E P99 ms | 80.52 | 83.58 |
| Maximum ms | 123.26 | 133.83 |
| At most 50 ms | 917/1000 | 945/1000 |
| Input dispatch P99 ms | 31.81 | 34.77 |
| Two-frame wait P99 ms | 47.93 | 43.14 |
| Label detection P99 ms | 13.02 | 10.88 |
| Browser presentation P99 ms | 44.80 | 61.00 |

Nearest-rank E2E P99 by session, in ms:

| Variant | 1 | 2 | 3 | 4 | 5 |
|---|---:|---:|---:|---:|---:|
| Baseline | 80.52 | 64.11 | 79.34 | 68.50 | 100.20 |
| First | 64.47 | 72.32 | 78.34 | 112.36 | 71.05 |
| Second | 64.27 | 54.91 | 83.01 | 113.07 | 98.89 |
| Final | 58.77 | 83.58 | 107.00 | 129.39 | 63.47 |

The maximum regression and 50 ms P99 goal remain unresolved. The
longest final drag spent 75.20 ms in dispatch, 8.76 ms waiting for
the label and 49.87 ms waiting for frames. Another took 130.94 ms,
with 120.58 ms in dispatch and 3.62 ms server time. The latter
presented in 119 ms according to Chromium, so the stalls can also
affect visible feedback. These sequential groups are subject to
host variability. They do not demonstrate an overall tail speedup.

In separate 200-drag diagnostics per variant, the longest final
sample took 112.49 ms. Its pointermove arrived 12.10 ms after the
first input, while pointerup arrived 57.00 ms after that same origin.
The driver move call took 52.28 ms and server work took 4.26 ms.
The interval includes input acknowledgement and driver scheduling.
It cannot be attributed to a single browser thread from this data.
The final diagnostic second frame gap had a 16.60 ms median and
19.30 ms P99. None of the traced samples enter the scored table.

The default-mode test initially exposed an intermittent CDP body-read
failure when a synthetic response was fulfilled through request
interception. The final regression lets the real POST and independent
Playwright evidence read finish normally, delaying only delivery to
the UI and checking completion of the padded stream. This test runs
outside the scored workload. Locked Rust build and all-targets tests
(3 passed), pytest (45 in each mode, including Node cache/preview),
native and default Chromium, three extra default browser repeats,
local Linux Router/Verify, workspace and HTTP benchmarks passed.
No physical display or live Cadence validation.

### Stable capture target and Chromium mouse acknowledgement

The read-only preview now holds capture on the hit wire rather than
transferring it to the SVG ancestor. Pointer events still bubble to the
existing SVG delegates. No events are synthesized or suppressed, and
neither the request protocol nor the ordinary mouse behavior is changed.
Cleanup releases capture on the same wire; a lost-capture event from a
different element cannot cancel the active preview. Standard browser
regressions check fallback movement, no-move release, loss of capture,
stale replies, and that the original wire receives no boundary exit
during its captured move.

#### Fresh Linux replay from 5e7fbdd0

The uncommitted scratch checkout from the preceding investigation was
removed by workspace maintenance. These are **fresh** measurements, not a
reuse of that run's numbers. Restored the exact remote PR head and
rebuilt the locked release binary with Rust 1.101.0. Both versions used
that executable and Chrome for Testing headless shell 151.0.7922.34,
the same demo plus 100,000 synthetic wires (1,034 visible wire
rectangles), and a fresh index per session. Five rounds alternated
baseline/candidate order (AB, BA, AB, BA, AB). Each session contains 200
warm single-move drags; no samples were removed.

The unchanged end-to-end timer starts before the Playwright mouse
move and ends after pointer/key release, audited result detection and
two animation frames. Scored runs have neither CDP tracing nor extra
scheduler probes. The independent report comparison is performed
after each timed session. All 2,000 reports and their summary headers
matched the independent full reference (12 unique edit positions in
each session), and the original routing-plan bytes remained unchanged.

| Pooled metric in ms | Baseline | Stable capture |
|---|---:|---:|
| E2E P50 | 46.063 | 45.926 |
| E2E P95 | 63.759 | 63.150 |
| E2E P99 | 97.356 | 95.819 |
| E2E maximum | 155.731 | 130.881 |
| At most 50 ms | 837/1000 | 883/1000 |
| Dispatch P99 | 41.707 | 36.987 |
| Dispatch maximum | 130.037 | 94.282 |
| Driver move P99 | 34.888 | 27.156 |
| Label detection P99 | 19.809 | 16.192 |
| Two-frame wait P99 | 44.445 | 45.653 |
| Browser presentation P99 | 64.400 | 56.100 |
| Browser presentation maximum | 147.500 | 130.000 |

Nearest-rank percentiles and maximum are computed on all 1,000
samples per variant. Individual session E2E P99 / maximum (ms):

| Round | Baseline | Stable capture |
|---:|---:|---:|
| 1 | 69.880 / 151.079 | 68.014 / 110.437 |
| 2 | 98.609 / 155.731 | 73.455 / 95.074 |
| 3 | 108.621 / 110.522 | 112.532 / 130.881 |
| 4 | 74.391 / 145.355 | 81.128 / 113.363 |
| 5 | 96.384 / 105.194 | 103.678 / 127.514 |

The pooled P99 fell only 1.58% and the maximum fell 15.96%. Three
rounds had worse candidate P99; the 50 ms goal is **not met**. The
longest baseline sample (round 2, sample 188) spent 130.04 ms in
dispatch, including 126.38 ms in the driver move, and 4.70 ms in
server work. The longest candidate sample (round 3, sample 116)
spent 19.24 ms in dispatch, 2.52 ms in label detection and 109.12 ms
waiting for two frames; server work was 4.69 ms. Chromium reported
130 ms presentation for that sample. Candidate two-frame P99
slightly regressed. The browser's variable scheduling and frame
delivery remain important; this is not a hard real-time bound.
No physical display or live OA/Cadence test is implied.

#### Separate input acknowledgement diagnosis

Opt in to a separate trace with:

```sh
FLOORPLAN_BROWSER_100K=1 FLOORPLAN_DRAGS=200 EXPECT_PRESENTATION=1 \
  FLOORPLAN_TRACE_ACK=1 FLOORPLAN_INDEX_FILE="$scratch/ack-index" \
  node tests/browser.cjs > "$scratch/ack.json"
```

`acknowledgements.samples` pairs Chromium's
`InputRouterImpl::FilterAndSendWebInputEvent` (MouseMove), renderer
`WidgetInputHandlerImpl::DispatchEvent`, aligned
`WidgetBaseInputHandler::OnHandleInputEvent` (MouseMove), and browser
`InputRouterImpl::MouseEventHandled` (MouseMove). A renderer pointerdown
mark and first delivered-input mark delimit the single timed move.
The router must have one outstanding send, and its ACK must precede
the next send on its thread. Renderer handler and boundary events are
matched to the marked renderer thread. The parser uses monotonic trace
timestamps, not possibly rounded 64-bit trace IDs. Missing, ambiguous
or nonmonotonic chains are reported as null, not as zero latency. The
unit test injects missing/duplicate sends, deliveries and ACKs, a wrong
thread, a late ACK, and an overlapping handler interval.

The interval from browser send to widget delivery includes IPC and
scheduling; it is not a measurement of pure transport. The interval
from widget delivery to aligned handler is dominated by renderer/frame
scheduling. ACK return includes scheduling after the handler. These
measurements are separate from the Playwright driver's full RPC time.

Both diagnostic sessions matched 200/200 input chains. Boundary
events dispatched *inside the aligned MouseMove handler* dropped
from 792 to zero (pointerout, pointerover, mouseout, mouseover).
Other event types and events outside that interval are not counted.

| Diagnostic metric (ms) | Baseline P50 / P99 / max | Stable capture P50 / P99 / max |
|---|---:|---:|
| Send to ACK | 10.779 / 18.538 / 23.213 | 10.549 / 17.793 / 26.591 |
| Send to widget delivery | 0.044 / 0.448 / 2.266 | 0.044 / 0.340 / 1.252 |
| Delivery to aligned handler | 10.238 / 15.398 / 22.824 | 9.862 / 17.492 / 18.930 |
| Handler | 0.238 / 0.795 / 1.323 | 0.227 / 1.249 / 6.429 |
| Handler end to ACK | 0.080 / 2.584 / 19.846 | 0.085 / 2.230 / 3.483 |

Despite eliminating boundary dispatches, the aligned handler's P99 and
the maximum ACK latency regressed in the traced session. The candidate
diagnostic's slowest driver move took 77.64 ms, but its matched
send-to-ACK interval was only 12.97 ms: the remainder cannot be assigned
to IPC from these trace points. Optimizing the geometry kernel or
reducing event-handler time alone is unlikely to guarantee 50 ms.
Future work should correlate the driver/CDP queue before browser send
and the frame callback/compositor queue after the verdict, without
changing the original timer. The diagnostic samples are not included
in the scored table.

The unrounded per-drag timing arrays from all ten scored sessions,
and the separate diagnostic timing/ACK samples, are preserved in
[chromium-capture-replay.json](results/chromium-capture-replay.json)
so later workspace cleanup cannot remove the measurement evidence.
The raw Chromium trace itself is not committed.

#### Linux regression

Locked Rust release build and all-target tests (3 passed), Python
pytest with and without FLOORPLAN_CORE_BIN (46 passed each, including
Node cache/preview assertions; one third-party pytest deprecation
warning each), both full Chromium suites repeated on the final
harness, final three-drag traced smoke (3/3 ACK matches), and local
Router/Verify preflight/evidence E2E passed. Both workspace scripts
passed full-report parity, including their intentional missing-binary
fallback. The 20-job workspace benchmark measured median single /
batch / cached times of 115.14 / 65.22 / 13.57 ms; the edited workspace
measured 54.54 / 22.93 ms full / cached. The 100k HTTP benchmark
passed twelve warm edit comparisons (median 19.56 ms, max 29.58 ms).
Its first launch was blocked by an already-existing demo directory;
rerunning with a new child directory completed normally. These are
local Linux tests, not live VCLI/OA/Windows validation.

### Cross-frame and driver-clock investigation

#### Rejected persistent-surface trial (baseline 7747b5b)

Hypothesis: recreating the clipped wire ghost and fixed verdict button on
every drag contributes to compositor setup across frames. The trial reused
the two surfaces, reset the ghost transform on each gesture, kept the idle
ghost transparent and the inactive status inert, and still used a distinct
Element Timing label per verdict. The browser regressions checked surface
identity, focus, no-move release, loss of capture and stale-response
isolation. No change was made to the original scored timer.

Five fresh 200-drag sessions per revision alternated AB, BA, AB, BA, AB on the
same Linux host, using the same locked Rust release binary and Chrome for
Testing headless shell 151.0.7922.34. The fixture was the demo plus 100,000
synthetic wires, with 1,034 visible rectangles; each session checked its
12 unique edits against an independent full audit after the warm loop.
All 2,000 scored reports and their summary headers matched, and original
plan bytes were unchanged. All samples, including stalls, are retained.

This host/session exhibited substantial scheduling variability: the
unchanged baseline's median was 62.38 ms, rather than the preceding run's
45.93 ms. The paired comparison below is within this run only. Two small
diagnostic/gate unit-test checks were executed during the early matrix;
they were not part of the measured workload and the host was not
dedicated. Interpret the tail values as observed distributions, not
controlled real-time bounds.

| Pooled metric in ms | Baseline | Persistent surfaces (trial) |
|---|---:|---:|
| E2E P50 | 62.378 | 63.331 |
| E2E P95 | 123.761 | 142.430 |
| E2E P99 | 342.426 | 358.912 |
| E2E P99.9 | 683.327 | 606.785 |
| E2E maximum | 811.949 | 700.276 |
| At most 50 ms | 182/1000 | 199/1000 |
| Input dispatch P99 | 266.344 | 228.138 |
| Driver move P99 | 103.307 | 145.727 |
| Two-frame wait P99 | 93.520 | 101.881 |
| Browser presentation P99 | 133.200 | 174.500 |
| Server timing P99 | 38.638 | 43.353 |

Nearest-rank E2E P99 / maximum per session (ms):

| Round | Baseline | Trial |
|---:|---:|---:|
| 1 | 135.464 / 153.312 | 234.506 / 480.941 |
| 2 | 321.490 / 383.515 | 247.864 / 294.242 |
| 3 | 338.819 / 811.949 | 412.641 / 578.575 |
| 4 | 358.814 / 442.367 | 305.282 / 408.445 |
| 5 | 362.525 / 462.790 | 522.680 / 700.276 |

The candidate maximum and P99.9 improved but pooled P99 worsened by 4.81%,
and presentation P99 worsened. Three of five candidate P99 values were
higher. The automatic gate fails both the absolute 50 ms target and relative
P99. **The product change is rejected and not active in the final PR
revision.** To reproduce the trial against the same baseline product
source, apply
[persistent-preview-surface.patch](experiments/persistent-preview-surface.patch)
with `git apply` in a clean checkout (the patch is not loaded by the app).
The complete unrounded scored/diagnostic arrays are preserved in
[chromium-frame-replay.json](results/chromium-frame-replay.json).
The measured baseline is the retained production implementation; the
trial numbers must not be reported as a shipped speedup.

#### Optional frame and driver trace

The scored harness still invokes the same Playwright mouse movement,
mouse/key release, verdict wait and two nested animation frames. Additional
trace markers are enabled only in separate diagnostics:

```sh
FLOORPLAN_BROWSER_100K=1 FLOORPLAN_DRAGS=100 EXPECT_PRESENTATION=1 \
  FLOORPLAN_TRACE_FRAME=1 FLOORPLAN_TRACE_ACK=1 \
  FLOORPLAN_INDEX_FILE="$scratch/frame-index" node tests/browser.cjs > "$scratch/frame.json"
```

`frameTrace` pairs request, first and second rAF marks on the same renderer
thread, reports each gap, clips layout/paint and task durations to each
gap, and unions overlapping task intervals. Compositor marker counts are
diagnostic events, not completed frames or presentation confirmations.
Missing/ambiguous marks are null. Set `FLOORPLAN_TRACE_TASKS=1` to include
more expensive toplevel/main-thread task categories, separately from scored
runs; missing task categories are represented as null rather than idle time.

`driverClock` brackets six untimed renderer performance marks with the
Node driver's call and completion timestamps, three before and three
after the measured loop. Assuming the same monotonic clock rate within a
single host/session, the intersection bounds the clock offset rather than
pretending to know an exact synchronization. If the brackets disagree,
a mark is missing or a chain is inconsistent, the corresponding bounds
are null. For each matched mouse movement, the trace send/ACK timestamps
and the existing driver call interval bound the time **before browser
send** and **after browser ACK**, and compute total time outside ACK
independently of offset. The before/after intervals include Playwright,
CDP, scheduling and response overhead; they do not identify a single
thread or pure IPC cost.

Both separate diagnostics (100 drags per version) matched 100/100 ACK,
rAF and clock chains. The calibration interval widths were 2.798 ms
(baseline) and 2.219 ms (trial). The trace recorded Display::DrawAndSwap
and PipelineReporter markers and renderer layout/paint, but not main task
slices in these two sessions; we do not infer idle renderer time from
their absence.

| Diagnostic P99 / maximum (ms) | Baseline | Trial |
|---|---:|---:|
| First rAF gap | 15.50 / 17.00 | 15.70 / 18.20 |
| Second rAF gap | 19.10 / 20.20 | 22.30 / 24.00 |
| Two-rAF evaluation residual | 17.95 / 51.64 | 22.35 / 25.24 |
| Send to ACK | 30.58 / 178.83 | 63.38 / 244.53 |
| Driver time outside ACK | 47.10 / 433.11 | 220.21 / 620.38 |

The baseline's slowest driver move (sample 79) took 458.71 ms; the
send-to-ACK interval was 25.60 ms. The calibrated post-ACK interval was
**425.06–427.86 ms**. The trial's slowest move (sample 60) took 637.43 ms
with only 17.05 ms of send-to-ACK; the post-ACK interval was
**612.97–615.19 ms**. In the baseline's longest two-frame eval (86.24 ms),
the actual rAF intervals totalled 34.60 ms and the residual was 51.64 ms.
The matched renderer layout/paint work was 0.01 ms. This does not prove
the renderer was otherwise idle; it demonstrates that neither the
geometry kernel nor actual frame intervals explain all the driver-observed
tail. The diagnostics are separate from the scored data.

#### Latency gate

```sh
python benchmarks/drag_latency_gate.py benchmarks/results/chromium-frame-replay.json
```

The gate checks the original 5x200 fixture metadata and finite nonnegative
timings, rejects incomplete or invalid sessions, pools all untrimmed samples,
reports nearest-rank P99/P99.9 and maximum, and checks the 50 ms absolute
P99 and non-regression against baseline at each of P99, P99.9, and maximum.
It exits 0 only on pass, 1 on a valid measured failure, and 2 on invalid
evidence. The current trial returns **1** (absolute P99 and relative P99
fail). It is deliberately not presented as a green CI gate; the raw data
remain useful for replay and future measurement on an isolated host.

After rejecting the trial, a separate ten-drag smoke on the retained
product with `FLOORPLAN_TRACE_TASKS=1` matched 10/10 ACK, rAF and clock
chains, and captured renderer main-task slices in both gaps for all ten
samples. The calibration width was 1.077 ms. Its data are included as
`retainedProductTaskSmoke` in the evidence JSON, not in the scored or
100-drag diagnostic comparison.

#### Final Linux regression on the retained product

Locked Rust release build and all-target tests (3 passed), pytest with
and without FLOORPLAN_CORE_BIN (56 passed each, including Node cache and
preview assertions; one third-party pytest deprecation warning each),
both full Chromium modes, ten-drag task trace smoke, and local Linux
Router/Verify preflight/evidence E2E passed. The workspace benchmarks
passed full-report parity including their deliberate missing-binary
fallback: 20-job single/batch/cached median 282.10/117.25/38.25 ms;
edited full/cached median 81.51/36.59 ms. The 100k HTTP benchmark passed
twelve warm edits (46.48 ms median, 65.06 ms max). These results are also
slower than the previous environment despite retaining identical product
code. Do not interpret the cross-session difference as a product change.
The gate returns measured failure (exit 1, not invalid evidence) on
both this trial and the previous capture replay. No live Cadence,
Windows or physical screen validation was performed.

### Role-partitioned replay, direct-transform trial and evidence-read diagnosis

#### Reproducible Linux role affinity

The benchmark runner now uses one harness for both product checkouts
(`FLOORPLAN_PLUGIN_ROOT` selects the product), one locked release binary,
and one Chromium executable. It records revision, app content hash,
core/harness hash, browser version, CPU masks and session order in a
manifest. It refuses to reuse an output directory or enable trace,
profiling or deferred-evidence modes in the scored replay.

For example, on a Linux host with CPUs 0–8 available:

```sh
FLOORPLAN_DRIVER_CPUS=0-1 FLOORPLAN_BROWSER_CPUS=2-5 FLOORPLAN_SERVER_CPUS=6-8 \
  bash benchmarks/run_drag_replay.sh BASELINE_REPO CANDIDATE_REPO CORE_BIN CHROMIUM_BIN NEW_OUTPUT_DIR
python benchmarks/collect_drag_replay.py NEW_OUTPUT_DIR replay.json --candidate-label trial
python benchmarks/drag_latency_gate.py replay.json
```

The optional disjoint masks are validated against the process's allowed CPU
set. The role wrappers use taskset for Chromium and Python (the latter
includes its Node/Rust children), and taskset for the Playwright driver.
Omit all three masks to retain the original unrestricted scheduling.
This is affinity, **not exclusive CPU reservation**; other host processes
can still run on those CPUs. The collector checks all 200 samples of every
metric in each session and rejects scored output without the explicit
non-diagnostic marker. The gate also rejects records explicitly marked
diagnostic or deferred evidence.

#### Direct transform trial (baseline e3e7818)

Hypothesis: applying the ghost's compositor-only transform directly in
the input task can remove the application-owned rAF callback and its
dependency on the next frame. The trial skipped redundant identical
positions, computed database coordinate offsets once, started the original
read-only audit, applied the transform without reading layout, and
invalidated an old verdict immediately. The original request sequencing,
pointer capture, report parity, and complete evidence retrieval were
unchanged. Both standard browser modes passed the trial's regression
that held application rAF callbacks and checked that live and final ghost
coordinates updated immediately without cancellation. This tests the DOM
transform, not physical pixel presentation.

The scored replay used the 0–1 / 2–5 / 6–8 role partition for both versions,
Chrome for Testing headless shell 151.0.7922.34 and the same locked Rust
1.101.0 release binary. The original endpoint-to-endpoint timer and eager
Playwright evidence retrieval remained in place. Five alternating
200-drag sessions per version completed without concurrent regression
suites, adding 100,000 synthetic wires to the demo (1,034 visible
rectangles). Each session compared all warm reports and summary headers
to the independent full audit for its 12 unique edits and checked that
source plan bytes were unchanged: 2,000/2,000 reports matched. No cutoff,
outlier removal or time substitution.

| Pooled metric in ms | Baseline | Direct transform trial |
|---|---:|---:|
| E2E P50 | 63.429 | 62.593 |
| E2E P95 | 121.330 | 133.927 |
| E2E P99 | 228.335 | 255.315 |
| E2E P99.9 | 306.804 | 380.974 |
| E2E maximum | 372.678 | 598.272 |
| At most 50 ms | 140/1000 | 169/1000 |
| Input dispatch P99 | 127.438 | 164.280 |
| Driver move P99 | 85.030 | 128.581 |
| Two-frame wait P99 | 51.906 | 83.074 |
| Browser presentation P99 | 111.600 | 132.100 |
| Server timing P99 | 35.479 | 49.212 |

Nearest-rank P99 / maximum per session (ms):

| Round | Baseline | Trial |
|---:|---:|---:|
| 1 | 151.180 / 180.982 | 200.189 / 261.039 |
| 2 | 220.633 / 246.902 | 252.348 / 294.987 |
| 3 | 153.497 / 244.030 | 245.837 / 380.974 |
| 4 | 248.396 / 305.597 | 191.108 / 306.891 |
| 5 | 276.575 / 372.678 | 316.105 / 598.272 |

The median fell 1.32% but the P99 rose 11.82%, the P99.9 rose 24.18%,
and the maximum rose 60.53%. All four gate conditions failed, including
the absolute 50 ms target. The longest retained-baseline sample
(round 5, sample 63) took 372.68 ms, including 299.54 ms waiting for the
verdict after input release; browser presentation was already 46.4 ms
from input, and server work was 12.67 ms. The trial's longest sample
(round 5, sample 20) spent 545.69 ms in the driver mouse move alone.
This does not prove a single cause of the difference.

**Reject the direct-transform trial.** It is not enabled in the final
PR revision; preserve the code patch under
[direct-preview-transform.patch](experiments/direct-preview-transform.patch).
The scored arrays and manifest are in
[chromium-direct-replay.json](results/chromium-direct-replay.json).
The retained baseline's pooled tail is lower than the preceding
unpartitioned replay's tail, but the host/session is different; this is
not an estimate of a causal speedup from affinity.

#### Driver-side evidence retrieval, scheduling and GC

Separate diagnostics (100 continuous drags per case, independent full
report parity and unchanged source) enabled scheduler, frame, ACK and
body-read probes. None enter the scored data. The original product's
unrestricted and role-partitioned eager reads were followed by a
partitioned deferred-read diagnostic, a partitioned eager direct-transform
trial, and an additional retained-product driver-GC diagnostic.

`FLOORPLAN_DIAG_BODY=1` timestamps independent Playwright response-body
retrieval, includes payload length when available, and computes wall-clock
overlap with movement, dispatch, verdict and two-frame stages.
`FLOORPLAN_DEFER_EVIDENCE=1` is allowed only on the large diagnostic path:
the independent full body is read immediately **after** the existing timer,
and is still checked against the full audit on every warm sample before the
next gesture. This deliberately changes the diagnostic workload, not the
product, and can never be scored by the runner/collector/gate. It does not
cancel the HTTP response or skip verification.

`FLOORPLAN_DIAG_DRIVER=1` additionally observes Node GC entries and
event-loop utilization (active/idle **wall** time). GC intervals are clipped
to each driver interval and overlapping GC intervals are unioned. Unsupported
GC observation is null, not zero. This is also opt-in and diagnostic-only.
The scored harness retained the original eager retrieval; the later
diagnostic-only scheduler/GC additions do not add any CDP calls inside the
scored timer.

The process-affinity snapshots verified that the unrestricted driver and
Chromium threads had masks 0–8 while in the partitioned diagnostics, the
driver had mask 0–1 and browser, renderer, compositor, GPU and Viz threads
all had mask 2–5. The Python/worker wrapper assigned 6–8. This is not
exclusive isolation.

| Separate 100-drag diagnostic | E2E P50 / P99 / max (ms) | Driver move P99 / max (ms) | Body overlap with move / E2E (samples) | ACK / rAF / clock matches |
|---|---:|---:|---:|---:|
| Retained, unrestricted eager | 68.04 / 200.67 / 231.28 | 123.07 / 137.99 | 55 / 100 | 98 / 100 / 98 |
| Retained, partitioned eager | 63.35 / 188.15 / 340.92 | 95.99 / 271.40 | 59 / 100 | 99 / 100 / 99 |
| Retained, partitioned deferred | 74.30 / 292.68 / 315.45 | 87.54 / 122.81 | 0 / 0 | 100 / 100 / 100 |
| Direct trial, partitioned eager | 65.00 / 134.44 / 161.11 | 57.08 / 75.25 | 56 / 100 | 100 / 100 / 100 |
| Retained, partitioned eager + GC | 73.03 / 194.48 / 292.73 | 138.64 / 176.01 | 46 / 100 | 99 / 100 / 99 |

All 500 diagnostic warm reports and summary headers passed independent
full parity. Missing ACK/clock chains were preserved as null and did not
affect correctness validation. The trace includes additional scheduler
sampling during these diagnostic gestures; their timings should not be
compared to the uninstrumented scored table.

* Driver end-to-end runnable wait median fell from 1.145 ms (unrestricted)
  to 0.010 ms (partitioned eager). Its maximum still rose from 9.374 to
  11.512 ms. The driver move P99 fell in this single comparison, but the
  maximum and browser presentation maximum rose. The sample sets do not
  establish affinity as a general product speedup.
* In the partitioned eager diagnostic, 11,179-byte independent reports
  overlapped the move interval in 59/100 samples and the E2E interval in
  100/100 samples. Deferred mode eliminated both overlaps in 100/100
  samples and reduced move maximum, but **worsened E2E P99**. This does
  not support changing the original scoring method or claiming a
  consistent latency reduction from deferred retrieval.
* The partitioned eager sample 53 took 271.40 ms for the driver move.
  Send-to-ACK was 12.162 ms; the calibrated **post-ACK interval was
  244.37–245.72 ms**. The independent body read had **zero overlap with
  that move**, starting later. Driver main-thread CPU was 222.03 ms
  and runnable wait 11.51 ms over the complete dispatch interval;
  renderer and compositor CPU/scheduling counters overlapped it. These
  intervals cannot be added as sequential stages and don't identify
  which event-loop tasks consumed the CPU.
* In the separate retained-product driver-GC run the observer was
  supported, 100/100 gesture intervals were valid, and **zero observed
  Node GC intervals overlapped** movement, dispatch or E2E. Event-loop
  active wall time median/max were 17.19/82.46 ms. The slowest move
  (176.01 ms) had a calibrated 93.61–94.76 ms pre-send and
  37.47–38.62 ms post-ACK interval, no overlapping GC or body read.
  This is evidence against attributing these particular stalls to GC
  or body parsing, not proof that GC cannot affect other workloads.

The next step is to profile driver CPU/protocol queues on a dedicated
host with reserved cores, with the unmodified original timer still
retained. A physical browser presentation measurement is not available
here. The raw diagnostic timing, clock, scheduler and body arrays are in
[chromium-body-affinity-diagnostics.json](results/chromium-body-affinity-diagnostics.json)
and [chromium-driver-loop-diagnostics.json](results/chromium-driver-loop-diagnostics.json).

Final retained-tree Linux regression (same host, after restoring the product
source): locked release build passed; `cargo test --all-targets --locked`
passed all 3 tests; pytest passed 62 tests in each native and default
configuration (one dependency deprecation warning each); full Chromium
browser regression passed in both configurations; local Linux VCLI Router →
executor boundary → Verify E2E passed. Workspace batch and published demo
smoke passed; 100k HTTP benchmark passed with 12 local HTTP samples (median
44.63 ms, maximum 61.94 ms), six local edits, and unchanged report digest
`0ff281ea5479d4801787619f0cde2be4c30932fe00a481708caa1ee9449f8c01`.
These HTTP samples are not browser gesture latency. The scored trial failed
all four latency gates and is not enabled. No Windows, Cadence/OA live or
physical-screen verification was performed in this environment.

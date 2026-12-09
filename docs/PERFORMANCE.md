# Performance workload (MVP-0)

Use a fresh disposable local database named `atlas_benchmark`, never a personal
atlas. Apply migrations, build the API and database, then run:

```sh
ATLAS_BENCH_DISPOSABLE=1 node tests/benchmarks/workload.mjs 100 1000 5000
```

The script also requires `DATABASE_URL` to target the local benchmark database.
It refuses nonempty databases, does not delete data, and seeds deterministic
synthetic trips, ten visits and nine routes per trip, with 100 coordinates per
route. Each tier starts a fresh compiled Fastify process with a four-connection
pool. The reported times include real HTTP response transfer over loopback.
CPU and RSS are measured in the API child process, not in the database or
benchmark client. PostgreSQL database size is reported separately. The native
archive has an existing 64 MiB limit; refusal above that limit is intentional
and not successful export.

Run on a dedicated disposable database on the intended class of machine to
compare commits. Compare equivalent fixture sizes, runtime versions, settings
and hardware. Do not infer production capacity from local microbenchmarks or
CI timings alone. Browser rendering, real external routing, concurrent users,
database RSS/CPU and backup/restore under load remain separate measurements.

## Shared VPS runtime diagnostics

The workload and hard-container benchmarks distinguish V8 heap used/total,
external memory, ArrayBuffers and RSS. ArrayBuffers are included in external
memory; do not add them together. The memory breakdown is a point-in-time
sample, not an allocation peak. The cgroup peak is cumulative for that
container and excludes the separate PostgreSQL service.

The Dec 9, 2026 comparison in PR #144 used 1,000 synthetic trips, 9,000
routes, a 384 MiB API container, one CPU and no additional swap. Both profiles
used a 256 MiB old-space cap and completed without OOM. The semi-space 4 MiB
profile reached 297.25 MiB cgroup peak; the 16 MiB profile reached 322.68 MiB.
The former is a candidate, not a production default. The fixed profile order
can favor the second run through database cache warming. Repeat with the
current build and measure PostgreSQL and the other VPS services separately.

During deployment, send SIGTERM and allow active requests to drain before
forcing a stop. The API closes its database pool through the Fastify close hook.
The compiled Linux smoke test verifies a clean signal exit. The supervisor's
stop timeout must account for long-running requests; this does not guarantee
that every request finishes before a forced stop. No public exposure, container
resource limits or production deployment are enabled by these changes.

## Geographic calculation admission

Route proposal creation shares the existing two-unit heavy-operation budget.
A calculation reserves both units before body parsing and retains them through
provider decoding, database persistence and response completion. This bounds
concurrent large route responses and prevents overlap with a full map or
archive operation in the same API process. Contention returns HTTP 503 with
Retry-After: 2 without contacting the provider or queueing requests. Mutations
are not retried automatically. Lightweight reads and health remain available.
Tests verify admission and release after provider refusal; real peak savings
and latency trade-offs still require workload measurements. A slow provider
can temporarily delay heavy map reads and exports.

## Deferred editor JavaScript

The owner editor and its Mantine providers load in a separate dynamic chunk
only after successful authentication (or in local/demo mode). Public map
visitors and unauthenticated login screens do not request that chunk. Global
styles are retained in the initial build to preserve styling precedence.
A compiled browser regression checks the actual network requests before and
after login. This reduces initial JavaScript transfer and parsing, not server
heap directly. The exact transfer saving depends on compression and cache.

The Dec 9 CI build comparison measured initial production JS at 461.07 kB
before and 243.18 kB after splitting (gzip: 140.65 to 76.86 kB). The deferred
editor is 216.93 kB (gzip: 63.99 kB). MapLibre's separate 1,056.52 kB chunk
and initial CSS are unchanged. These are build sizes, not measured page
load times or reductions of total owner-mode transfer.

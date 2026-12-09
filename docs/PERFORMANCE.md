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

## Trip activity query comparison

A dedicated synthetic benchmark compares the three correlated activity
subqueries against grouped child-table scans. It requires a fresh local
atlas_benchmark database, migrated schema and explicit disposable opt-in.
Alternating execution order reduces warm-cache bias; exact result equality
is checked, including trips without child rows. This isolates the activity
portion of listTrips, not the complete endpoint or database memory use.
The Dec 9, 2026 CI comparison (run 48262111073) gave identical results at all
three tiers. Median client-observed times and shared buffer hits:

| Trips | Correlated median | Grouped median | Correlated hits | Grouped hits |
| --- | --- | --- | --- | --- |
| 100 | 2.17 ms | 1.36 ms | 607 | 32 |
| 1,000 | 13.26 ms | 8.61 ms | 8,963 | 305 |
| 5,000 | 79.35 ms | 53.39 ms | 51,022 | 2,722 |

All EXPLAIN samples had zero shared reads. These are warm-cache synthetic
measurements, not full endpoint results. The selected implementation combines
day date and activity aggregation in the same pass and uses grouped visit/Leg
activity joins. Archived children contribute activity as before, but archived
days do not contribute dates. No migration or new index is required.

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

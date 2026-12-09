# Trip activity query comparison

A dedicated synthetic benchmark compares the three correlated activity
subqueries against grouped child-table scans. It requires a fresh local
atlas_benchmark database, migrated schema and explicit disposable opt-in.
Alternating execution order reduces warm-cache bias; exact result equality
is checked, including trips without child rows. This isolates the activity
portion of listTrips, not the complete endpoint or database memory use.
The Dec 9, 2026 CI comparison (run 48262111073) gave identical results at all
three tiers. Median client-observed times and shared buffer hits:

| Trips | Correlated median | Grouped median | Correlated hits | Grouped hits |
| ----- | ----------------- | -------------- | --------------- | ------------ |
| 100   | 2.17 ms           | 1.36 ms        | 607             | 32           |
| 1,000 | 13.26 ms          | 8.61 ms        | 8,963           | 305          |
| 5,000 | 79.35 ms          | 53.39 ms       | 51,022          | 2,722        |

All EXPLAIN samples had zero shared reads. These are warm-cache synthetic
measurements, not full endpoint results. The selected implementation combines
day date and activity aggregation in the same pass and uses grouped visit/Leg
activity joins. Archived children contribute activity as before, but archived
days do not contribute dates. No migration or new index is required.

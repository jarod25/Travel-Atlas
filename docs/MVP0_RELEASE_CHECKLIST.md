# MVP-0 release and deployment checklist

This checklist distinguishes implementation and automated evidence from
acceptance of an actual deployment. It is not authorization to publish private
travel data, deploy to the internet, or promote develop to main.

## Automated acceptance

Run the full CI against the exact release candidate. Keep links to the final
successful run and record the commit SHA in release notes. Use the
[packaged recipe candidate](MVP0_CANDIDATE.md) from the successful develop push.
Required checks:

- [ ] Formatting, lint, typecheck, unit and PostGIS integration tests.
- [ ] Production and demo builds, compiled API and combined startup smoke tests.
- [ ] Browser editor tests and production/admin/demo boundary tests.
- [ ] Actual loopback HTTPS owner authentication test using disposable PostGIS.
- [ ] Day 0 synthetic routing, review, persistence and archive/restore tests.
- [ ] Memory-budget checks for the API and archive workloads when runtime or
      database behavior changes.

The real HTTPS browser test uses an ephemeral certificate and disposable
database; it does not prove the actual VPS configuration. The synthetic
routing tests do not prove the real provider results or historical accuracy.

## Manual acceptance before release

- [ ] Complete the live Day 0 provider acceptance using approved endpoints and
      disposable databases; follow [Lot 6](LOT6_RECETTE.md).
- [ ] Verify desktop and Android editing, map rendering and touch navigation.
- [ ] Review public map geometry and labels privately, including the risk of
      disclosing a home or other sensitive location. Publish nothing by default.
- [ ] Check the documented demo limitations against the intended release scope.
- [ ] Confirm the staging hostname with the owner; do not assume DNS is set up.

## Actual VPS acceptance

The three environments are production at travel.jarod-kohler.com, demo at
travel.jarod-kohler.dev, and private staging (provisional hostname
travel.staging.jarod-kohler.dev). Production's public map and /admin use the
same origin. Only the production and staging editors need persistent APIs.

- [ ] Provision distinct databases, non-superuser runtime roles and migration
      credentials. Verify cross-database access is denied, not just misconfigured.
- [ ] Set independent expected identities, owner credentials and HTTPS origins
      per environment. Verify wrong identity prevents API startup.
- [ ] Serve compiled assets and expose only the reverse proxy. Configure TLS,
      timeouts, request size and rate limits, and no-store for private API responses.
- [ ] Serve only the fixed approved public projection path on production;
      verify withdrawal and that archives and private drafts cannot be downloaded.
- [ ] Verify the public map shows no admin link; owner signs in directly at
      /admin. Test wrong-origin requests, logout and expiry using real HTTPS.
- [ ] Confirm demo never routes to an API or database and reload resets edits.
- [ ] Review external basemap/provider policy, availability and privacy risks.
- [ ] Measure idle and active memory, CPU and PostgreSQL connection use with
      the other VPS workloads running. Validate archive/import peak limits.
- [ ] Back up and restore to an isolated database before importing real data.
- [ ] Verify actual DNS, certificates and routing from external clients.

Do not promote to main for a public release until the required checks are
complete and the owner has approved the release. Record any accepted
limitations explicitly rather than marking unverified items complete.

References: [deployment isolation](DEPLOYMENT_ISOLATION.md),
[public projection](PUBLIC_PROJECTION.md), [demo](DEMO.md),
[performance](PERFORMANCE.md).

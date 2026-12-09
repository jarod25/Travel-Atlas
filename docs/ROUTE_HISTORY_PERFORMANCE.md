# Route history read projection

The editor requests `GET /api/v1/legs/:legId/routes?summary=true`. The existing
full response remains the default for API callers and verification tools.

The summary preserves proposal IDs, status, provider, profile, waypoints,
version IDs, selection eligibility and stored version distances. Only pending
proposals include their geometry and calculated distance, because only those
are previewed. Historical proposal geometry/distance and saved version geometry
are null in the summary, not deleted in PostgreSQL. Map selection and exports
still use the original stored geometry. The browser aborts the initial history
request when changing the selected Leg.

The regression checks full/summary parity for all retained fields, verifies
that the original geometry is unchanged, confirms a smaller response, and
checks that the editor uses the summary. It does not measure production CPU
or peak RSS. Histories can still grow in metadata and pending geometry size;
this is a targeted projection optimization rather than a pagination system.

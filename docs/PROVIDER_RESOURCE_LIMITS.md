# Provider resource limits

A route response has the existing 16 MiB decoded-body limit and now a shared
200,000-coordinate limit across all line segments or Valhalla waypoint Legs.
Previously the coordinate limit applied independently to each segment.
The parser rejects oversized itineraries instead of truncating, approximating
or persisting them. Valid geometry keeps its exact existing coordinate order.
The Valhalla decoder no longer builds a second normalized coordinate array.

This is a deliberate limit on newly calculated provider responses, not on
existing stored geometry or exact GeoJSON exports. It may reject an unusually
long multi-segment route that was previously accepted. Split a genuine journey
only at justified intermediate stops, never invent stops to evade the limit.
Tests exercise the total limit on both provider formats. Peak memory savings
have not been measured; JSON parsing of a bounded response still allocates
its input representation.

# Editor read scope

Explore filters and the Trips list do not load editor-only day lists,
timelines, archived visits or combined-day summaries. Entering the editor
still loads these data. Switching away cancels obsolete browser reads using
AbortSignal; it does not guarantee cancellation of SQL already running on
the server. Cross-day connection prefetches are disabled in demo mode.

This avoids unrelated requests during map exploration, without caching private
records or weakening consistency on editor entry. The browser regression
observes the request paths while filtering Explore and opening the editor.
No measured end-to-end latency or RSS saving is claimed.

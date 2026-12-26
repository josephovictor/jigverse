# CAESAR Telemetry v0.1 — Missingness & Operational Notes

1. **Pre-handler UI interactions (missed by design):**
   - Hovering over cells, selecting/deselecting rack tiles without tapping a board cell, or clicking disabled controls before `handlePiecePlacement` are not recorded as `placement_attempted`.
   - Phaser frame renders and animations are never logged as player actions.
2. **Abrupt tab close / browser crash:**
   - When a tab closes or refreshes without clicking **Exit**, completing the board, or timing out, no `session_ended` event is guaranteed. Server diagnostics explicitly classify such runs as `completion_status: "incomplete_unknown"`. Reloading starts a fresh `session_id`.
3. **Collector disabled / kill switch active / queue overflow:**
   - When `VITE_TELEMETRY_ENABLED` is `false` (the default), `VITE_TELEMETRY_KILL_SWITCH` is `true`, or server `TELEMETRY_INGEST_ENABLED` is `false` (`503`), the client drops telemetry gracefully and gameplay continues unchanged.
   - If offline longer than the bounded queue (`MAX_QUEUE_SIZE = 100`), oldest unsent events are evicted and `sequence_number` gaps appear in server diagnostics (`has_sequence_gaps: true`, `missing_sequences: [...]`).
4. **Out-of-order batch arrivals:**
   - If network retries deliver Batch 2 before Batch 1, the server preserves client `sequence_number` ordering for export while setting `out_of_order: true` and recording separate `received_at` timestamps.
5. **Known pinned 2D rules behavior:**
   - In `GameLogic.reconcileSinglePlayerMilestone`, `nextCheckRevealProgress` advances in `0.2` IEEE-754 floating-point steps (`0.2 + 0.2 + 0.2 = 0.6000000000000001`). On a 5x5 board, the nominal 60% milestone triggers at 16 occupied cells (`0.64`) rather than 15 (`0.60`). Telemetry records the actual reveal without altering game rules.

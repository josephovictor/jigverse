# CAESAR Telemetry v0.1 — Verification Report

## Build & Fixture Summary
- **Baseline:** `josephovictor/jigsawverse` (`b685028`), 2D Assemble Single Player (`Phaser 3.90` + `GameLogic`)
- **Feature Default State:** OFF (`VITE_TELEMETRY_ENABLED=false`), staging-only (`VITE_TELEMETRY_ENV=staging`), separate client kill switch (`VITE_TELEMETRY_KILL_SWITCH`) and server kill switch (`TELEMETRY_INGEST_ENABLED`).

## Pinned 5 × 5 Fixture: Expected vs. Observed Counts
| Metric | Expected | Observed (`telemetry.test.js`) |
| --- | --- | --- |
| Final filled cells | 25 | 25 |
| Accepted placements | 26 | 26 |
| Rejected attempts | 1 | 1 |
| Automatic system tile returns | 1 (at 20% milestone) | 1 (`system_removed_count: 1`) |
| Nominal 60% milestone trigger | 16 occupied cells (pinned rules) | 16 |
| Applied hints | 1 (`position`, category only) | 1 (`hint_category: "position"`) |
| Session end | 1 (`completed`) | 1 (`completed`) |

## Reliability & Security Checks Verified
- Stable retry IDs (`event_id`, `sequence_number`, `session_id`, `action_id`) with zero duplicate rows on server retry.
- Out-of-order batch arrivals flagged (`out_of_order: true`) while preserving sequence order on export.
- Missing batch sequence numbers detected and reported (`has_sequence_gaps: true`, `missing_sequences`).
- Cross-actor write/read rejected (`403 Forbidden`); frontend reviewer query flags rejected (`403 Forbidden`) unless server-authorized.
- Play continues unaffected when collector returns `503` or telemetry is disabled.

## Staging Physical-Device Checklist (Pre-Merge Gate)
Before enabling in shared staging, verify a complete 5 × 5 round on:
1. Desktop browser (`1280×800`+)
2. Physical mobile device (`320×568` / `390×844` viewport + touch input) — confirm `visibilitychange` on app switch, explicit exit, timeout, and tab close.

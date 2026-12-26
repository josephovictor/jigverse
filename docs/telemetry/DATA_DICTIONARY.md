# CAESAR Telemetry v0.1 — Field Dictionary

## Run / Session Metadata
| Field | Type | Allowed Values / Format | Notes |
| --- | --- | --- | --- |
| `schema_version` | string | `"v0.1"` | Contract version for export compatibility |
| `session_id` | UUID | RFC 4122 v4 | Random per puzzle round; reload starts a new run |
| `mode` | string | `"SINGLE_PLAYER"` | Only 2D Solo Assemble is in v0.1 scope |
| `task_catalogue_id` | string | Safe ID (`[a-zA-Z0-9._:-]{1,64}`) | Built-in catalogue key or `"custom-upload"`; never a URL or filename |
| `build_version` | string | Safe version tag | From `VITE_APP_BUILD_VERSION` |
| `rules_version` | string | `"assemble-2d-v1"` | Pinned 2D Assemble rules identifier |
| `board_size` | string | `"5x5"`, `"10x10"`, etc. | Grid dimensions (`rows x cols`) |
| `renderer` | string | `"phaser_2d"` | Active renderer identifier |

## Event Envelope Fields
| Field | Type | Notes |
| --- | --- | --- |
| `event_id` | UUID | Unique per event; reused across retries for server deduplication |
| `sequence_number` | integer | 1-based monotonic counter within a run |
| `event_name` | string | Strictly allowlisted to the 7 v0.1 events |
| `action_id` | UUID \| null | Pairs `placement_attempted` with `placement_resolved` |
| `client_elapsed_ms` | integer | Milliseconds elapsed since `session_started` |
| `received_at` | ISO-8601 | Server receipt timestamp (separate from client sequence/elapsed time) |
| `out_of_order` | boolean | Server flag indicating `sequence_number <= max_seq_seen` at arrival |

## Event-Specific Payload Fields
| `event_name` | Allowed Fields | Notes |
| --- | --- | --- |
| `session_started` | `mode`, `task_catalogue_id`, `build_version`, `rules_version`, `board_size`, `renderer` | Emitted once when playable solo round starts |
| `placement_attempted` | *(none)* | Player placement reached `handlePiecePlacement` |
| `placement_resolved` | `outcome`: `"accepted"` \| `"rejected"` | Acceptance means tile entered board; never records correctness |
| `feedback_revealed` | `milestone_marker`, `system_removed_count` | System milestone reveal; tile returns attributed to system, not player |
| `hint_applied` | `hint_category`: `"position"` \| `"edge"` \| `"corner"` \| `"region"` | Recorded only when `useHint` succeeds; no piece or target exported |
| `visibility_changed` | `visibility_state`: `"hidden"` \| `"visible"` | Raw visibility transition; never relabeled as distraction or quitting |
| `session_ended` | `end_reason`: `"completed"` \| `"timeout"` \| `"quit"` | Explicit round conclusion |

## Excluded by Design (Never Collected or Exported)
- Personal data: names, emails, DOBs, contacts, account IDs (`actor_id` stripped before export), raw `userAgent`, IP/location.
- Solution & hidden engine state: `pieceId`, `gridIndex`, `correct`, `correctPosition`, `clueTarget`, `edgePieceIds`, `cornerPieceIds`, `region`, `score`, `accuracy`, `streak`, `grid`, `playerARack`, `piecePool`, `imageUrl`.

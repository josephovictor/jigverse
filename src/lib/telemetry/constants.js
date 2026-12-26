// =====================================================
// CAESAR TELEMETRY v0.1 — CONSTANTS & STRICT ALLOWLISTS
// =====================================================

export const TELEMETRY_SCHEMA_VERSION = 'v0.1';
export const TELEMETRY_RULES_VERSION = 'assemble-2d-v1';
export const TELEMETRY_RENDERER = 'phaser_2d';
export const TELEMETRY_ALLOWED_MODE = 'SINGLE_PLAYER';

export const EVENT_NAMES = Object.freeze({
  SESSION_STARTED: 'session_started',
  PLACEMENT_ATTEMPTED: 'placement_attempted',
  PLACEMENT_RESOLVED: 'placement_resolved',
  FEEDBACK_REVEALED: 'feedback_revealed',
  HINT_APPLIED: 'hint_applied',
  VISIBILITY_CHANGED: 'visibility_changed',
  SESSION_ENDED: 'session_ended'
});

export const ALLOWED_EVENT_NAMES = new Set(Object.values(EVENT_NAMES));

export const ALLOWED_PLACEMENT_OUTCOMES = new Set(['accepted', 'rejected']);
export const ALLOWED_HINT_CATEGORIES = new Set(['position', 'edge', 'corner', 'region']);
export const ALLOWED_VISIBILITY_STATES = new Set(['hidden', 'visible']);
export const ALLOWED_END_REASONS = new Set(['completed', 'timeout', 'quit']);

export const SESSION_METADATA_FIELDS = Object.freeze([
  'session_id',
  'schema_version',
  'mode',
  'task_catalogue_id',
  'build_version',
  'rules_version',
  'board_size',
  'renderer'
]);

export const EVENT_ENVELOPE_FIELDS = Object.freeze([
  'event_id',
  'session_id',
  'sequence_number',
  'event_name',
  'client_elapsed_ms',
  'action_id',
  'payload'
]);

export const ALLOWED_PAYLOAD_FIELDS = Object.freeze({
  [EVENT_NAMES.SESSION_STARTED]: [
    'mode',
    'task_catalogue_id',
    'build_version',
    'rules_version',
    'board_size',
    'renderer'
  ],
  [EVENT_NAMES.PLACEMENT_ATTEMPTED]: [],
  [EVENT_NAMES.PLACEMENT_RESOLVED]: ['outcome'],
  [EVENT_NAMES.FEEDBACK_REVEALED]: ['milestone_marker', 'system_removed_count'],
  [EVENT_NAMES.HINT_APPLIED]: ['hint_category'],
  [EVENT_NAMES.VISIBILITY_CHANGED]: ['visibility_state'],
  [EVENT_NAMES.SESSION_ENDED]: ['end_reason']
});

// Explicitly forbidden keys (PII, raw tile IDs, answer targets, scores, engine state)
export const FORBIDDEN_TELEMETRY_KEYS = new Set([
  'pieceId',
  'piece_id',
  'tileId',
  'tile_id',
  'gridIndex',
  'grid_index',
  'correct',
  'isCorrect',
  'is_correct',
  'correctPosition',
  'correct_position',
  'score',
  'scores',
  'revealedScores',
  'accuracy',
  'streak',
  'bestStreak',
  'timeRemaining',
  'timeBonus',
  'imageUrl',
  'image_url',
  'avatarUrl',
  'avatar_url',
  'userAgent',
  'user_agent',
  'email',
  'name',
  'displayName',
  'display_name',
  'username',
  'userId',
  'user_id',
  'accountId',
  'account_id',
  'dob',
  'dateOfBirth',
  'location',
  'ip',
  'clueTarget',
  'clue_target',
  'edgePieceIds',
  'cornerPieceIds',
  'region',
  'grid',
  'playerARack',
  'playerBRack',
  'piecePool',
  'moveHistory',
  'engineState'
]);

export const DEFAULT_TELEMETRY_LIMITS = Object.freeze({
  MAX_QUEUE_SIZE: 100,
  MAX_BATCH_SIZE: 10,
  MAX_RETRIES: 3,
  BASE_RETRY_DELAY_MS: 250,
  MAX_EVENTS_PER_SESSION: 1000
});

// =====================================================
// CAESAR TELEMETRY v0.1 — ALLOWLIST SANITIZER
// =====================================================

import {
  ALLOWED_END_REASONS,
  ALLOWED_EVENT_NAMES,
  ALLOWED_HINT_CATEGORIES,
  ALLOWED_PAYLOAD_FIELDS,
  ALLOWED_PLACEMENT_OUTCOMES,
  ALLOWED_VISIBILITY_STATES,
  EVENT_NAMES,
  FORBIDDEN_TELEMETRY_KEYS,
  TELEMETRY_ALLOWED_MODE,
  TELEMETRY_RENDERER,
  TELEMETRY_RULES_VERSION,
  TELEMETRY_SCHEMA_VERSION
} from './constants.js';

const SAFE_ID_REGEX = /^[a-zA-Z0-9._:-]{1,64}$/;
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const BOARD_SIZE_REGEX = /^\d{1,2}x\d{1,2}$/;

export function isValidUuid(value) {
  return typeof value === 'string' && UUID_REGEX.test(value);
}

export function sanitizeTaskCatalogueId(value) {
  if (typeof value !== 'string') return 'synthetic-fixture';
  const trimmed = value.trim();
  // Never accept URLs, data URIs, or file paths as a task_catalogue_id
  if (
    trimmed.includes('://') ||
    trimmed.startsWith('data:') ||
    trimmed.startsWith('blob:') ||
    trimmed.includes('/') ||
    trimmed.includes('\\')
  ) {
    return 'custom-upload';
  }
  return SAFE_ID_REGEX.test(trimmed) ? trimmed : 'custom-upload';
}

export function sanitizeSafeString(value, fallback = 'unknown', maxLen = 64) {
  if (typeof value !== 'string') return fallback;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maxLen) return fallback;
  if (trimmed.includes('://') || trimmed.startsWith('data:') || trimmed.startsWith('blob:')) {
    return fallback;
  }
  return SAFE_ID_REGEX.test(trimmed) ? trimmed : fallback;
}

export function sanitizeBoardSize(value) {
  if (typeof value === 'string' && BOARD_SIZE_REGEX.test(value.trim())) {
    return value.trim();
  }
  if (value && typeof value === 'object' && Number.isInteger(value.rows) && Number.isInteger(value.cols)) {
    return `${value.rows}x${value.cols}`;
  }
  return '5x5';
}

export function containsForbiddenKeys(obj) {
  if (!obj || typeof obj !== 'object') return [];
  const found = [];
  for (const [key, val] of Object.entries(obj)) {
    if (FORBIDDEN_TELEMETRY_KEYS.has(key)) {
      found.push(key);
    }
    if (val && typeof val === 'object') {
      found.push(...containsForbiddenKeys(val));
    }
  }
  return found;
}

export function sanitizeSessionMetadata(raw = {}) {
  const sessionId = isValidUuid(raw.session_id) ? raw.session_id : null;
  if (!sessionId) {
    throw new Error('Telemetry session requires a valid UUID session_id');
  }

  return {
    session_id: sessionId,
    schema_version: TELEMETRY_SCHEMA_VERSION,
    mode: raw.mode === TELEMETRY_ALLOWED_MODE ? TELEMETRY_ALLOWED_MODE : TELEMETRY_ALLOWED_MODE,
    task_catalogue_id: sanitizeTaskCatalogueId(raw.task_catalogue_id),
    build_version: sanitizeSafeString(raw.build_version, '0.1.0-staging', 48),
    rules_version: sanitizeSafeString(raw.rules_version, TELEMETRY_RULES_VERSION, 48),
    board_size: sanitizeBoardSize(raw.board_size),
    renderer: raw.renderer === TELEMETRY_RENDERER ? TELEMETRY_RENDERER : TELEMETRY_RENDERER
  };
}

export function sanitizeEventPayload(eventName, rawPayload = {}) {
  if (!ALLOWED_EVENT_NAMES.has(eventName)) {
    throw new Error(`Unsupported telemetry event name: ${String(eventName)}`);
  }

  const forbidden = containsForbiddenKeys(rawPayload);
  if (forbidden.length > 0) {
    throw new Error(`Forbidden telemetry fields detected: ${forbidden.join(', ')}`);
  }

  const allowedKeys = ALLOWED_PAYLOAD_FIELDS[eventName] || [];
  const clean = {};

  switch (eventName) {
    case EVENT_NAMES.SESSION_STARTED: {
      clean.mode = rawPayload.mode === TELEMETRY_ALLOWED_MODE ? TELEMETRY_ALLOWED_MODE : TELEMETRY_ALLOWED_MODE;
      clean.task_catalogue_id = sanitizeTaskCatalogueId(rawPayload.task_catalogue_id);
      clean.build_version = sanitizeSafeString(rawPayload.build_version, '0.1.0-staging', 48);
      clean.rules_version = sanitizeSafeString(rawPayload.rules_version, TELEMETRY_RULES_VERSION, 48);
      clean.board_size = sanitizeBoardSize(rawPayload.board_size);
      clean.renderer = TELEMETRY_RENDERER;
      break;
    }
    case EVENT_NAMES.PLACEMENT_ATTEMPTED:
      break;
    case EVENT_NAMES.PLACEMENT_RESOLVED: {
      if (!ALLOWED_PLACEMENT_OUTCOMES.has(rawPayload.outcome)) {
        throw new Error(`Invalid placement outcome: ${String(rawPayload.outcome)}`);
      }
      clean.outcome = rawPayload.outcome;
      break;
    }
    case EVENT_NAMES.FEEDBACK_REVEALED: {
      const marker = sanitizeSafeString(rawPayload.milestone_marker, 'milestone', 32);
      const removed = Number.isInteger(rawPayload.system_removed_count) && rawPayload.system_removed_count >= 0
        ? rawPayload.system_removed_count
        : 0;
      clean.milestone_marker = marker;
      clean.system_removed_count = removed;
      break;
    }
    case EVENT_NAMES.HINT_APPLIED: {
      if (!ALLOWED_HINT_CATEGORIES.has(rawPayload.hint_category)) {
        throw new Error(`Invalid hint category: ${String(rawPayload.hint_category)}`);
      }
      clean.hint_category = rawPayload.hint_category;
      break;
    }
    case EVENT_NAMES.VISIBILITY_CHANGED: {
      if (!ALLOWED_VISIBILITY_STATES.has(rawPayload.visibility_state)) {
        throw new Error(`Invalid visibility state: ${String(rawPayload.visibility_state)}`);
      }
      clean.visibility_state = rawPayload.visibility_state;
      break;
    }
    case EVENT_NAMES.SESSION_ENDED: {
      if (!ALLOWED_END_REASONS.has(rawPayload.end_reason)) {
        throw new Error(`Invalid session end reason: ${String(rawPayload.end_reason)}`);
      }
      clean.end_reason = rawPayload.end_reason;
      break;
    }
    default:
      break;
  }

  // Final allowlist verification pass
  const finalPayload = {};
  for (const key of allowedKeys) {
    if (Object.prototype.hasOwnProperty.call(clean, key)) {
      finalPayload[key] = clean[key];
    }
  }
  return finalPayload;
}

export function sanitizeTelemetryEvent(rawEvent) {
  if (!rawEvent || typeof rawEvent !== 'object') {
    throw new Error('Telemetry event must be an object');
  }
  if (!isValidUuid(rawEvent.event_id)) {
    throw new Error('Telemetry event requires a valid UUID event_id');
  }
  if (!isValidUuid(rawEvent.session_id)) {
    throw new Error('Telemetry event requires a valid UUID session_id');
  }
  if (!Number.isInteger(rawEvent.sequence_number) || rawEvent.sequence_number < 1) {
    throw new Error('Telemetry event requires a positive integer sequence_number');
  }
  if (!Number.isFinite(rawEvent.client_elapsed_ms) || rawEvent.client_elapsed_ms < 0) {
    throw new Error('Telemetry event requires a non-negative client_elapsed_ms');
  }

  const eventName = rawEvent.event_name;
  const requiresActionId =
    eventName === EVENT_NAMES.PLACEMENT_ATTEMPTED ||
    eventName === EVENT_NAMES.PLACEMENT_RESOLVED;

  let actionId = null;
  if (rawEvent.action_id !== null && rawEvent.action_id !== undefined) {
    if (!isValidUuid(rawEvent.action_id)) {
      throw new Error('action_id must be a valid UUID when provided');
    }
    actionId = rawEvent.action_id;
  } else if (requiresActionId) {
    throw new Error(`${eventName} requires a valid UUID action_id`);
  }

  const sanitizedPayload = sanitizeEventPayload(eventName, rawEvent.payload || {});

  return {
    event_id: rawEvent.event_id,
    session_id: rawEvent.session_id,
    sequence_number: rawEvent.sequence_number,
    event_name: eventName,
    client_elapsed_ms: Math.round(rawEvent.client_elapsed_ms),
    action_id: actionId,
    payload: sanitizedPayload
  };
}

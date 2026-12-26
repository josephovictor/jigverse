// =====================================================
// CAESAR TELEMETRY v0.1 — BOUNDED CLIENT QUEUE & RETRY
// =====================================================

import {
  DEFAULT_TELEMETRY_LIMITS,
  EVENT_NAMES,
  TELEMETRY_ALLOWED_MODE,
  TELEMETRY_RENDERER,
  TELEMETRY_RULES_VERSION,
  TELEMETRY_SCHEMA_VERSION
} from './constants.js';
import { sanitizeSessionMetadata, sanitizeTelemetryEvent } from './sanitizer.js';

export function generateUuid() {
  if (typeof globalThis !== 'undefined' && globalThis.crypto?.randomUUID) {
    return globalThis.crypto.randomUUID();
  }
  // RFC4122 v4 fallback for environments without crypto.randomUUID
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (ch) => {
    const r = (Math.random() * 16) | 0;
    const v = ch === 'x' ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

export function resolveTelemetryConfig(overrides = {}) {
  const env = typeof import.meta !== 'undefined' && import.meta.env ? import.meta.env : {};

  // Feature is OFF by default and staging-only unless explicitly opted-in via config
  const enabledFlag = overrides.enabled !== undefined
    ? Boolean(overrides.enabled)
    : env.VITE_TELEMETRY_ENABLED === 'true';

  const environment = overrides.environment !== undefined
    ? overrides.environment
    : (env.VITE_TELEMETRY_ENV || 'production');

  const killSwitchActive = overrides.killSwitchActive !== undefined
    ? Boolean(overrides.killSwitchActive)
    : env.VITE_TELEMETRY_KILL_SWITCH === 'true';

  const isStaging = environment === 'staging';

  return {
    enabled: enabledFlag && isStaging && !killSwitchActive,
    environment,
    killSwitchActive,
    ingestUrl: overrides.ingestUrl || env.VITE_TELEMETRY_INGEST_URL || '/api/telemetry/ingest',
    buildVersion: overrides.buildVersion || env.VITE_APP_BUILD_VERSION || '0.1.0-staging'
  };
}

export function createDefaultTransport({ ingestUrl, getAuthToken }) {
  return async ({ session, events, keepalive = false }) => {
    if (typeof fetch !== 'function') {
      return { ok: false, status: 0, error: 'fetch_unavailable' };
    }
    try {
      const headers = { 'Content-Type': 'application/json' };
      const token = typeof getAuthToken === 'function' ? await getAuthToken() : null;
      if (token) {
        headers.Authorization = `Bearer ${token}`;
      }
      const response = await fetch(ingestUrl, {
        method: 'POST',
        headers,
        body: JSON.stringify({ session, events }),
        keepalive
      });
      return { ok: response.ok, status: response.status };
    } catch (err) {
      return { ok: false, status: 0, error: err?.message || 'network_error' };
    }
  };
}

export function createTelemetryClient(options = {}) {
  const config = resolveTelemetryConfig(options);
  const maxQueueSize = options.maxQueueSize ?? DEFAULT_TELEMETRY_LIMITS.MAX_QUEUE_SIZE;
  const maxBatchSize = options.maxBatchSize ?? DEFAULT_TELEMETRY_LIMITS.MAX_BATCH_SIZE;
  const maxRetries = options.maxRetries ?? DEFAULT_TELEMETRY_LIMITS.MAX_RETRIES;
  const baseRetryDelayMs = options.baseRetryDelayMs ?? DEFAULT_TELEMETRY_LIMITS.BASE_RETRY_DELAY_MS;
  const nowFn = options.nowFn || (() => Date.now());
  const transport = options.transport || createDefaultTransport({
    ingestUrl: config.ingestUrl,
    getAuthToken: options.getAuthToken
  });

  let sessionMeta = null;
  let sessionStartMs = null;
  let sequenceCounter = 0;
  let sessionEnded = false;
  let disabledAtRuntime = !config.enabled;

  // Bounded queue holding immutable sanitized events (preserves stable IDs on retry)
  const queue = [];
  const recordedEvents = []; // bounded inspection copy for verification/tests only
  let sentCount = 0;
  let droppedCount = 0;
  let retryCount = 0;
  let flushInFlight = null;
  let retryTimer = null;
  let consecutiveFailures = 0;

  const scheduleRetry = () => {
    if (disabledAtRuntime || retryTimer || queue.length === 0) return;
    if (consecutiveFailures > maxRetries) {
      // Stop retrying after maxRetries so gameplay stays lightweight; keep bounded state
      return;
    }
    const delay = baseRetryDelayMs * Math.pow(2, Math.max(0, consecutiveFailures - 1));
    retryTimer = setTimeout(() => {
      retryTimer = null;
      void flush();
    }, delay);
  };

  const enqueue = (eventName, payload = {}, actionId = null) => {
    if (disabledAtRuntime || !sessionMeta) return null;
    if (sequenceCounter >= DEFAULT_TELEMETRY_LIMITS.MAX_EVENTS_PER_SESSION) {
      droppedCount++;
      return null;
    }

    const nextSeq = ++sequenceCounter;
    const elapsedMs = Math.max(0, nowFn() - sessionStartMs);

    let sanitized;
    try {
      sanitized = sanitizeTelemetryEvent({
        event_id: generateUuid(),
        session_id: sessionMeta.session_id,
        sequence_number: nextSeq,
        event_name: eventName,
        client_elapsed_ms: elapsedMs,
        action_id: actionId,
        payload
      });
    } catch {
      // Never throw into gameplay loop if sanitization rejects an unexpected input
      droppedCount++;
      return null;
    }

    if (queue.length >= maxQueueSize) {
      // Drop oldest unsent event to preserve bounded memory
      queue.shift();
      droppedCount++;
    }

    queue.push(sanitized);
    if (recordedEvents.length < DEFAULT_TELEMETRY_LIMITS.MAX_EVENTS_PER_SESSION) {
      recordedEvents.push(sanitized);
    }

    if (queue.length >= maxBatchSize) {
      void flush();
    }

    return sanitized;
  };

  const flush = async ({ keepalive = false } = {}) => {
    if (disabledAtRuntime || !sessionMeta) return { ok: true, sent: 0 };
    if (flushInFlight) return flushInFlight;
    if (queue.length === 0) return { ok: true, sent: 0 };

    flushInFlight = (async () => {
      let totalSent = 0;
      while (queue.length > 0 && !disabledAtRuntime) {
        const batch = queue.slice(0, maxBatchSize);
        const result = await transport({
          session: sessionMeta,
          events: batch,
          keepalive
        });

        if (result?.ok) {
          // Remove the exact batch that succeeded; IDs remain identical across any retries
          queue.splice(0, batch.length);
          sentCount += batch.length;
          totalSent += batch.length;
          consecutiveFailures = 0;
        } else if (result?.status === 401 || result?.status === 403 || result?.status === 503) {
          // Server off-switch (503) or auth rejection: stop retrying gracefully without blocking play
          consecutiveFailures++;
          if (result.status === 503) {
            disabledAtRuntime = true;
          }
          return { ok: false, sent: totalSent, status: result.status };
        } else {
          consecutiveFailures++;
          retryCount++;
          scheduleRetry();
          return { ok: false, sent: totalSent, status: result?.status || 0 };
        }
      }
      return { ok: true, sent: totalSent };
    })();

    try {
      return await flushInFlight;
    } finally {
      flushInFlight = null;
    }
  };

  const startSession = (meta = {}) => {
    if (disabledAtRuntime || sessionMeta) return sessionMeta?.session_id || null;

    const rawSession = {
      session_id: meta.session_id || generateUuid(),
      schema_version: TELEMETRY_SCHEMA_VERSION,
      mode: meta.mode || TELEMETRY_ALLOWED_MODE,
      task_catalogue_id: meta.task_catalogue_id || 'custom-upload',
      build_version: meta.build_version || config.buildVersion,
      rules_version: meta.rules_version || TELEMETRY_RULES_VERSION,
      board_size: meta.board_size || '5x5',
      renderer: TELEMETRY_RENDERER
    };

    try {
      sessionMeta = sanitizeSessionMetadata(rawSession);
    } catch {
      disabledAtRuntime = true;
      return null;
    }

    sessionStartMs = nowFn();
    sequenceCounter = 0;
    sessionEnded = false;

    enqueue(EVENT_NAMES.SESSION_STARTED, {
      mode: sessionMeta.mode,
      task_catalogue_id: sessionMeta.task_catalogue_id,
      build_version: sessionMeta.build_version,
      rules_version: sessionMeta.rules_version,
      board_size: sessionMeta.board_size,
      renderer: sessionMeta.renderer
    });

    void flush();
    return sessionMeta.session_id;
  };

  const recordPlacementAttempt = () => {
    if (disabledAtRuntime || !sessionMeta || sessionEnded) return null;
    const actionId = generateUuid();
    enqueue(EVENT_NAMES.PLACEMENT_ATTEMPTED, {}, actionId);
    return actionId;
  };

  const recordPlacementResolved = (actionId, outcome) => {
    if (disabledAtRuntime || !sessionMeta || sessionEnded || !actionId) return null;
    return enqueue(EVENT_NAMES.PLACEMENT_RESOLVED, { outcome }, actionId);
  };

  const recordFeedbackRevealed = ({ milestoneMarker, systemRemovedCount = 0 }) => {
    if (disabledAtRuntime || !sessionMeta || sessionEnded) return null;
    return enqueue(EVENT_NAMES.FEEDBACK_REVEALED, {
      milestone_marker: milestoneMarker,
      system_removed_count: systemRemovedCount
    });
  };

  const recordHintApplied = (hintCategory) => {
    if (disabledAtRuntime || !sessionMeta || sessionEnded) return null;
    return enqueue(EVENT_NAMES.HINT_APPLIED, { hint_category: hintCategory });
  };

  const recordVisibilityChanged = (visibilityState) => {
    if (disabledAtRuntime || !sessionMeta || sessionEnded) return null;
    return enqueue(EVENT_NAMES.VISIBILITY_CHANGED, { visibility_state: visibilityState });
  };

  const endSession = (endReason) => {
    if (disabledAtRuntime || !sessionMeta || sessionEnded) return null;
    sessionEnded = true;
    const event = enqueue(EVENT_NAMES.SESSION_ENDED, { end_reason: endReason });
    void flush({ keepalive: true });
    return event;
  };

  const dispose = () => {
    if (retryTimer) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
  };

  const getStats = () => ({
    enabled: !disabledAtRuntime,
    sessionId: sessionMeta?.session_id || null,
    sequenceCounter,
    queuedCount: queue.length,
    sentCount,
    droppedCount,
    retryCount,
    sessionEnded
  });

  const getQueuedBatchSnapshot = () => queue.map((ev) => ({ ...ev, payload: { ...ev.payload } }));
  const getRecordedEvents = () => recordedEvents.map((ev) => ({ ...ev, payload: { ...ev.payload } }));

  return {
    isEnabled: () => !disabledAtRuntime,
    getSessionMetadata: () => (sessionMeta ? { ...sessionMeta } : null),
    startSession,
    recordPlacementAttempt,
    recordPlacementResolved,
    recordFeedbackRevealed,
    recordHintApplied,
    recordVisibilityChanged,
    endSession,
    flush,
    dispose,
    getStats,
    getQueuedBatchSnapshot,
    getRecordedEvents
  };
}

// =====================================================
// CAESAR TELEMETRY v0.1 — STAGING INGEST & EXPORT STORE
// =====================================================

import crypto from 'node:crypto';
import {
  ALLOWED_EVENT_NAMES,
  EVENT_NAMES,
  TELEMETRY_SCHEMA_VERSION
} from '../lib/telemetry/constants.js';
import {
  containsForbiddenKeys,
  sanitizeSessionMetadata,
  sanitizeTelemetryEvent
} from '../lib/telemetry/sanitizer.js';

export interface TelemetryIngestResult {
  status: number;
  body: Record<string, unknown>;
}

export interface TelemetryExportOptions {
  format?: 'jsonl' | 'csv';
  sessionId?: string;
}

export function createStagingTokenManager(secretOverride?: string) {
  const secret = secretOverride || process.env.TELEMETRY_TOKEN_SECRET || crypto.randomBytes(32).toString('hex');

  const signToken = (actorId: string, role: 'actor' | 'reviewer' = 'actor', ttlSeconds = 3600) => {
    const payload = {
      sub: actorId,
      role,
      exp: Math.floor(Date.now() / 1000) + ttlSeconds
    };
    const encoded = Buffer.from(JSON.stringify(payload)).toString('base64url');
    const sig = crypto.createHmac('sha256', secret).update(encoded).digest('base64url');
    return `${encoded}.${sig}`;
  };

  const verifyToken = (token: string | undefined | null) => {
    if (!token || typeof token !== 'string') return null;
    const parts = token.split('.');
    if (parts.length !== 2) return null;
    const [encoded, sig] = parts;
    const expected = crypto.createHmac('sha256', secret).update(encoded).digest('base64url');
    const sigBuf = Buffer.from(sig);
    const expBuf = Buffer.from(expected);
    if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
      return null;
    }
    try {
      const parsed = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
      if (!parsed?.sub || typeof parsed.exp !== 'number') return null;
      if (parsed.exp < Math.floor(Date.now() / 1000)) return null;
      return {
        actorId: String(parsed.sub),
        role: parsed.role === 'reviewer' ? 'reviewer' : 'actor'
      };
    } catch {
      return null;
    }
  };

  return { signToken, verifyToken };
}

export function createTelemetryStore(options: {
  ingestEnabled?: boolean;
  maxBatchSize?: number;
  maxEventsPerSession?: number;
  rateLimitPerMinute?: number;
  nowFn?: () => number;
} = {}) {
  let ingestEnabled = options.ingestEnabled ?? (process.env.TELEMETRY_INGEST_ENABLED !== 'false');
  const maxBatchSize = options.maxBatchSize ?? 50;
  const maxEventsPerSession = options.maxEventsPerSession ?? 1000;
  const rateLimitPerMinute = options.rateLimitPerMinute ?? 120;
  const nowFn = options.nowFn || (() => Date.now());

  // Separate staging tables in memory (mirrors telemetry_sessions & telemetry_events)
  const sessions = new Map<string, {
    actor_id: string;
    meta: ReturnType<typeof sanitizeSessionMetadata>;
    created_at: string;
    last_received_at: string;
    max_seq_seen: number;
    out_of_order_count: number;
  }>();

  // Map<session_id, Map<event_id, storedEvent>>
  const eventsBySession = new Map<string, Map<string, {
    event_id: string;
    session_id: string;
    sequence_number: number;
    event_name: string;
    client_elapsed_ms: number;
    action_id: string | null;
    payload: Record<string, unknown>;
    received_at: string;
    arrival_order: number;
    out_of_order: boolean;
  }>>();

  // Rate limit tracking: Map<actor_id, number[]>
  const rateWindows = new Map<string, number[]>();
  let globalArrivalCounter = 0;

  const setIngestEnabled = (enabled: boolean) => {
    ingestEnabled = Boolean(enabled);
  };

  const isIngestEnabled = () => ingestEnabled;

  const checkRateLimit = (actorId: string) => {
    const now = nowFn();
    const cutoff = now - 60_000;
    const recent = (rateWindows.get(actorId) || []).filter((ts) => ts > cutoff);
    if (recent.length >= rateLimitPerMinute) {
      rateWindows.set(actorId, recent);
      return false;
    }
    recent.push(now);
    rateWindows.set(actorId, recent);
    return true;
  };

  const ingestBatch = (actorId: string | null | undefined, body: unknown): TelemetryIngestResult => {
    if (!ingestEnabled) {
      return {
        status: 503,
        body: { error: 'Telemetry ingestion is currently disabled' }
      };
    }

    if (!actorId || typeof actorId !== 'string') {
      return { status: 401, body: { error: 'Authentication required' } };
    }

    if (!checkRateLimit(actorId)) {
      return { status: 429, body: { error: 'Telemetry rate limit exceeded' } };
    }

    if (!body || typeof body !== 'object') {
      return { status: 400, body: { error: 'Request body must be a JSON object' } };
    }

    const { session: rawSession, events: rawEvents } = body as {
      session?: Record<string, unknown>;
      events?: unknown[];
    };

    if (!rawSession || !Array.isArray(rawEvents)) {
      return { status: 400, body: { error: 'Body must include session object and events array' } };
    }

    if (rawEvents.length === 0 || rawEvents.length > maxBatchSize) {
      return {
        status: 400,
        body: { error: `Batch must contain between 1 and ${maxBatchSize} events` }
      };
    }

    // Reject any forbidden fields before processing
    const forbiddenInSession = containsForbiddenKeys(rawSession);
    if (forbiddenInSession.length > 0) {
      return {
        status: 400,
        body: { error: `Forbidden session fields: ${forbiddenInSession.join(', ')}` }
      };
    }

    let cleanSession: ReturnType<typeof sanitizeSessionMetadata>;
    try {
      cleanSession = sanitizeSessionMetadata(rawSession);
    } catch (err) {
      return { status: 400, body: { error: (err as Error).message } };
    }

    // Ownership check: another staging actor cannot write to an existing session
    const existingSession = sessions.get(cleanSession.session_id);
    if (existingSession && existingSession.actor_id !== actorId) {
      return { status: 403, body: { error: 'Session belongs to another actor' } };
    }

    // Validate and sanitize every event in the batch atomically before storing
    const sanitizedEvents: ReturnType<typeof sanitizeTelemetryEvent>[] = [];
    for (const rawEv of rawEvents) {
      if (!rawEv || typeof rawEv !== 'object') {
        return { status: 400, body: { error: 'Each event must be an object' } };
      }
      const forbiddenInEvent = containsForbiddenKeys(rawEv);
      if (forbiddenInEvent.length > 0) {
        return {
          status: 400,
          body: { error: `Forbidden telemetry fields: ${forbiddenInEvent.join(', ')}` }
        };
      }
      if (!(ALLOWED_EVENT_NAMES as Set<string>).has(String((rawEv as { event_name?: unknown }).event_name || ''))) {
        return {
          status: 400,
          body: { error: `Unapproved event_name: ${String((rawEv as { event_name?: unknown }).event_name)}` }
        };
      }
      let cleanEv: ReturnType<typeof sanitizeTelemetryEvent>;
      try {
        cleanEv = sanitizeTelemetryEvent(rawEv);
      } catch (err) {
        return { status: 400, body: { error: (err as Error).message } };
      }
      if (cleanEv.session_id !== cleanSession.session_id) {
        return { status: 400, body: { error: 'Event session_id does not match batch session' } };
      }
      sanitizedEvents.push(cleanEv);
    }

    const receivedAt = new Date(nowFn()).toISOString();
    let sessionRecord = existingSession;
    if (!sessionRecord) {
      sessionRecord = {
        actor_id: actorId,
        meta: cleanSession,
        created_at: receivedAt,
        last_received_at: receivedAt,
        max_seq_seen: 0,
        out_of_order_count: 0
      };
      sessions.set(cleanSession.session_id, sessionRecord);
      eventsBySession.set(cleanSession.session_id, new Map());
    } else {
      sessionRecord.last_received_at = receivedAt;
    }

    const sessionEvents = eventsBySession.get(cleanSession.session_id)!;
    if (sessionEvents.size + sanitizedEvents.length > maxEventsPerSession) {
      return { status: 429, body: { error: 'Session event limit exceeded' } };
    }

    let inserted = 0;
    let deduplicated = 0;
    let outOfOrderInBatch = 0;

    for (const ev of sanitizedEvents) {
      // Idempotency: retrying the same event_id does not create duplicate rows
      if (sessionEvents.has(ev.event_id)) {
        deduplicated++;
        continue;
      }

      // Check for duplicate sequence_number with a different event_id
      const duplicateSeq = Array.from(sessionEvents.values()).some(
        (existing) => existing.sequence_number === ev.sequence_number
      );
      if (duplicateSeq) {
        deduplicated++;
        continue;
      }

      const isOutOfOrder = ev.sequence_number <= sessionRecord.max_seq_seen;
      if (isOutOfOrder) {
        sessionRecord.out_of_order_count++;
        outOfOrderInBatch++;
      } else {
        sessionRecord.max_seq_seen = ev.sequence_number;
      }

      sessionEvents.set(ev.event_id, {
        ...ev,
        received_at: receivedAt,
        arrival_order: ++globalArrivalCounter,
        out_of_order: isOutOfOrder
      });
      inserted++;
    }

    return {
      status: 200,
      body: {
        ok: true,
        session_id: cleanSession.session_id,
        inserted,
        deduplicated,
        out_of_order: outOfOrderInBatch
      }
    };
  };

  const getSessionDiagnostics = (sessionId: string, actorId?: string, isReviewer = false) => {
    const session = sessions.get(sessionId);
    if (!session) return { status: 404, body: { error: 'Session not found' } };
    if (!isReviewer && session.actor_id !== actorId) {
      return { status: 403, body: { error: 'Access denied' } };
    }

    const events = Array.from(eventsBySession.get(sessionId)?.values() || []).sort(
      (a, b) => a.sequence_number - b.sequence_number
    );

    const missingSequences: number[] = [];
    const seenSeq = new Set(events.map((e) => e.sequence_number));
    const maxSeq = events.length > 0 ? events[events.length - 1].sequence_number : 0;
    for (let s = 1; s <= maxSeq; s++) {
      if (!seenSeq.has(s)) {
        missingSequences.push(s);
      }
    }

    const endEvents = events.filter((e) => e.event_name === EVENT_NAMES.SESSION_ENDED);
    const completionStatus =
      endEvents.length === 1
        ? String(endEvents[0].payload?.end_reason || 'ended')
        : endEvents.length > 1
          ? 'multiple_ends_unexpected'
          : 'incomplete_unknown';

    return {
      status: 200,
      body: {
        session_id: session.meta.session_id,
        schema_version: TELEMETRY_SCHEMA_VERSION,
        metadata: session.meta,
        event_count: events.length,
        max_sequence_number: maxSeq,
        missing_sequences: missingSequences,
        has_sequence_gaps: missingSequences.length > 0,
        out_of_order_count: session.out_of_order_count,
        completion_status: completionStatus
      }
    };
  };

  // Least-privilege research export: strips actor_id completely
  const exportResearchData = (
    options: TelemetryExportOptions & { isReviewer: boolean }
  ) => {
    if (!options.isReviewer) {
      return { status: 403, body: { error: 'Reviewer authorization required for export' } };
    }

    const targetSessions = options.sessionId
      ? (sessions.has(options.sessionId) ? [sessions.get(options.sessionId)!] : [])
      : Array.from(sessions.values());

    const rows: Record<string, unknown>[] = [];
    const sessionSummaries: Record<string, unknown>[] = [];

    for (const s of targetSessions) {
      const events = Array.from(eventsBySession.get(s.meta.session_id)?.values() || []).sort(
        (a, b) => a.sequence_number - b.sequence_number
      );
      const diag = getSessionDiagnostics(s.meta.session_id, undefined, true);
      if (diag.status === 200) {
        sessionSummaries.push(diag.body);
      }

      for (const ev of events) {
        rows.push({
          schema_version: s.meta.schema_version,
          session_id: ev.session_id,
          mode: s.meta.mode,
          task_catalogue_id: s.meta.task_catalogue_id,
          build_version: s.meta.build_version,
          rules_version: s.meta.rules_version,
          board_size: s.meta.board_size,
          renderer: s.meta.renderer,
          event_id: ev.event_id,
          sequence_number: ev.sequence_number,
          event_name: ev.event_name,
          action_id: ev.action_id,
          client_elapsed_ms: ev.client_elapsed_ms,
          received_at: ev.received_at,
          out_of_order: ev.out_of_order,
          outcome: ev.payload?.outcome ?? null,
          milestone_marker: ev.payload?.milestone_marker ?? null,
          system_removed_count: ev.payload?.system_removed_count ?? null,
          hint_category: ev.payload?.hint_category ?? null,
          visibility_state: ev.payload?.visibility_state ?? null,
          end_reason: ev.payload?.end_reason ?? null
        });
      }
    }

    if (options.format === 'csv') {
      const columns = [
        'schema_version',
        'session_id',
        'mode',
        'task_catalogue_id',
        'build_version',
        'rules_version',
        'board_size',
        'renderer',
        'event_id',
        'sequence_number',
        'event_name',
        'action_id',
        'client_elapsed_ms',
        'received_at',
        'out_of_order',
        'outcome',
        'milestone_marker',
        'system_removed_count',
        'hint_category',
        'visibility_state',
        'end_reason'
      ];
      const escapeCsv = (val: unknown) => {
        if (val === null || val === undefined) return '';
        const str = String(val);
        return /[",\n]/.test(str) ? `"${str.replace(/"/g, '""')}"` : str;
      };
      const lines = [
        columns.join(','),
        ...rows.map((r) => columns.map((col) => escapeCsv(r[col])).join(','))
      ];
      return {
        status: 200,
        contentType: 'text/csv; charset=utf-8',
        text: lines.join('\n'),
        summaries: sessionSummaries
      };
    }

    return {
      status: 200,
      contentType: 'application/x-ndjson; charset=utf-8',
      text: rows.map((r) => JSON.stringify(r)).join('\n'),
      summaries: sessionSummaries,
      rows
    };
  };

  const listSessions = (isReviewer = false) => {
    if (!isReviewer) {
      return { status: 403, body: { error: 'Reviewer authorization required' } };
    }
    const items = Array.from(sessions.values())
      .map((s) => {
        const diag = getSessionDiagnostics(s.meta.session_id, undefined, true);
        return diag.status === 200
          ? { ...diag.body, created_at: s.created_at, last_received_at: s.last_received_at }
          : null;
      })
      .filter(Boolean)
      .sort((a, b) => String((b as { last_received_at?: string }).last_received_at || '').localeCompare(String((a as { last_received_at?: string }).last_received_at || '')));
    return { status: 200, body: { sessions: items } };
  };

  return {
    isIngestEnabled,
    setIngestEnabled,
    ingestBatch,
    getSessionDiagnostics,
    listSessions,
    exportResearchData
  };
}

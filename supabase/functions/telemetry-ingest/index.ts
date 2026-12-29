// =====================================================
// SUPABASE EDGE FUNCTION: telemetry-ingest (STAGING ONLY)
// =====================================================
// Validates Supabase JWT, enforces session ownership, strict allowlists,
// batch/session limits, idempotent deduplication, out-of-order tracking,
// and server kill switch.

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const TELEMETRY_SCHEMA_VERSION = 'v0.1';
const TELEMETRY_RULES_VERSION = 'assemble-2d-v1';
const TELEMETRY_RENDERER = 'phaser_2d';
const TELEMETRY_ALLOWED_MODE = 'SINGLE_PLAYER';
const MAX_BATCH_SIZE = 50;
const MAX_EVENTS_PER_SESSION = 1000;

const ALLOWED_EVENTS = new Set([
  'session_started',
  'placement_attempted',
  'placement_resolved',
  'feedback_revealed',
  'hint_applied',
  'visibility_changed',
  'session_ended'
]);

const ALLOWED_PAYLOAD_FIELDS: Record<string, string[]> = {
  session_started: [
    'mode',
    'task_catalogue_id',
    'build_version',
    'rules_version',
    'board_size',
    'renderer'
  ],
  placement_attempted: [],
  placement_resolved: ['outcome'],
  feedback_revealed: ['milestone_marker', 'system_removed_count'],
  hint_applied: ['hint_category'],
  visibility_changed: ['visibility_state'],
  session_ended: ['end_reason']
};

const ALLOWED_PLACEMENT_OUTCOMES = new Set(['accepted', 'rejected']);
const ALLOWED_HINT_CATEGORIES = new Set(['position', 'edge', 'corner', 'region']);
const ALLOWED_VISIBILITY_STATES = new Set(['hidden', 'visible']);
const ALLOWED_END_REASONS = new Set(['completed', 'timeout', 'quit']);

// Mirrors FORBIDDEN_TELEMETRY_KEYS in src/lib/telemetry/constants.js
const FORBIDDEN_KEYS = new Set([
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

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SAFE_ID_RE = /^[a-zA-Z0-9._:-]{1,64}$/;
const BOARD_SIZE_RE = /^\d{1,2}x\d{1,2}$/;

const corsHeaders = {
  'Access-Control-Allow-Origin': Deno.env.get('TELEMETRY_ALLOWED_ORIGIN') || '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS'
};

function jsonResponse(body: Record<string, unknown>, status: number) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' }
  });
}

function findForbiddenKeys(obj: unknown): string[] {
  if (!obj || typeof obj !== 'object') return [];
  const found: string[] = [];
  for (const [k, v] of Object.entries(obj)) {
    if (FORBIDDEN_KEYS.has(k)) found.push(k);
    if (v && typeof v === 'object') {
      found.push(...findForbiddenKeys(v));
    }
  }
  return found;
}

function sanitizeTaskCatalogueId(value: unknown): string {
  if (typeof value !== 'string') return 'custom-upload';
  const trimmed = value.trim();
  if (
    trimmed.includes('://') ||
    trimmed.startsWith('data:') ||
    trimmed.startsWith('blob:') ||
    trimmed.includes('/') ||
    trimmed.includes('\\')
  ) {
    return 'custom-upload';
  }
  return SAFE_ID_RE.test(trimmed) ? trimmed : 'custom-upload';
}

function sanitizeSafeString(value: unknown, fallback: string, maxLen: number): string {
  if (typeof value !== 'string') return fallback;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maxLen) return fallback;
  if (trimmed.includes('://') || trimmed.startsWith('data:') || trimmed.startsWith('blob:')) {
    return fallback;
  }
  return SAFE_ID_RE.test(trimmed) ? trimmed : fallback;
}

function sanitizeBoardSize(value: unknown): string {
  if (typeof value === 'string' && BOARD_SIZE_RE.test(value.trim())) {
    return value.trim();
  }
  if (
    value &&
    typeof value === 'object' &&
    Number.isInteger((value as { rows?: unknown }).rows) &&
    Number.isInteger((value as { cols?: unknown }).cols)
  ) {
    return `${(value as { rows: number }).rows}x${(value as { cols: number }).cols}`;
  }
  return '5x5';
}

function validateAndSanitizePayload(
  eventName: string,
  rawPayload: unknown
): { ok: true; payload: Record<string, unknown> } | { ok: false; error: string } {
  if (rawPayload === null || rawPayload === undefined) {
    rawPayload = {};
  }
  if (typeof rawPayload !== 'object' || Array.isArray(rawPayload)) {
    return { ok: false, error: 'Event payload must be an object' };
  }

  const payload = rawPayload as Record<string, unknown>;
  const allowedKeys = ALLOWED_PAYLOAD_FIELDS[eventName] || [];
  const allowedSet = new Set(allowedKeys);
  const unexpectedKeys = Object.keys(payload).filter((k) => !allowedSet.has(k));
  if (unexpectedKeys.length > 0) {
    return { ok: false, error: `Unapproved payload fields for ${eventName}: ${unexpectedKeys.join(', ')}` };
  }

  switch (eventName) {
    case 'session_started':
      return {
        ok: true,
        payload: {
          mode: TELEMETRY_ALLOWED_MODE,
          task_catalogue_id: sanitizeTaskCatalogueId(payload.task_catalogue_id),
          build_version: sanitizeSafeString(payload.build_version, '0.1.0-staging', 48),
          rules_version: sanitizeSafeString(payload.rules_version, TELEMETRY_RULES_VERSION, 48),
          board_size: sanitizeBoardSize(payload.board_size),
          renderer: TELEMETRY_RENDERER
        }
      };
    case 'placement_attempted':
      return { ok: true, payload: {} };
    case 'placement_resolved':
      if (!ALLOWED_PLACEMENT_OUTCOMES.has(String(payload.outcome || ''))) {
        return { ok: false, error: `Invalid placement outcome: ${String(payload.outcome)}` };
      }
      return { ok: true, payload: { outcome: String(payload.outcome) } };
    case 'feedback_revealed': {
      const removed = payload.system_removed_count;
      const cleanRemoved = typeof removed === 'number' && Number.isInteger(removed) && removed >= 0
        ? removed
        : 0;
      return {
        ok: true,
        payload: {
          milestone_marker: sanitizeSafeString(payload.milestone_marker, 'milestone', 32),
          system_removed_count: cleanRemoved
        }
      };
    }
    case 'hint_applied':
      if (!ALLOWED_HINT_CATEGORIES.has(String(payload.hint_category || ''))) {
        return { ok: false, error: `Invalid hint category: ${String(payload.hint_category)}` };
      }
      return { ok: true, payload: { hint_category: String(payload.hint_category) } };
    case 'visibility_changed':
      if (!ALLOWED_VISIBILITY_STATES.has(String(payload.visibility_state || ''))) {
        return { ok: false, error: `Invalid visibility state: ${String(payload.visibility_state)}` };
      }
      return { ok: true, payload: { visibility_state: String(payload.visibility_state) } };
    case 'session_ended':
      if (!ALLOWED_END_REASONS.has(String(payload.end_reason || ''))) {
        return { ok: false, error: `Invalid session end reason: ${String(payload.end_reason)}` };
      }
      return { ok: true, payload: { end_reason: String(payload.end_reason) } };
    default:
      return { ok: false, error: `Unapproved event_name: ${eventName}` };
  }
}

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { status: 200, headers: corsHeaders });
  }

  if (Deno.env.get('TELEMETRY_INGEST_ENABLED') === 'false') {
    return jsonResponse({ error: 'Telemetry ingestion disabled' }, 503);
  }

  if (req.method !== 'POST') {
    return jsonResponse({ error: 'Method not allowed' }, 405);
  }

  const authHeader = req.headers.get('Authorization') || '';
  if (!authHeader.startsWith('Bearer ')) {
    return jsonResponse({ error: 'Unauthorized' }, 401);
  }

  const supabase = createClient(
    Deno.env.get('SUPABASE_URL') ?? '',
    Deno.env.get('SUPABASE_ANON_KEY') ?? '',
    { global: { headers: { Authorization: authHeader } } }
  );

  const { data: { user }, error: authError } = await supabase.auth.getUser();
  if (authError || !user) {
    return jsonResponse({ error: 'Invalid session token' }, 401);
  }

  let body: { session?: Record<string, unknown>; events?: unknown[] };
  try {
    body = await req.json();
  } catch {
    return jsonResponse({ error: 'Invalid JSON' }, 400);
  }

  const { session, events } = body || {};
  if (!session || typeof session !== 'object' || !Array.isArray(events) || events.length === 0 || events.length > MAX_BATCH_SIZE) {
    return jsonResponse({ error: `Batch must include session object and between 1 and ${MAX_BATCH_SIZE} events` }, 400);
  }

  const forbiddenInSession = findForbiddenKeys(session);
  if (forbiddenInSession.length > 0) {
    return jsonResponse({ error: `Forbidden session fields: ${forbiddenInSession.join(', ')}` }, 400);
  }

  const sessionId = String(session.session_id || '');
  if (!UUID_RE.test(sessionId)) {
    return jsonResponse({ error: 'Telemetry session requires a valid UUID session_id' }, 400);
  }

  if (session.mode !== undefined && session.mode !== TELEMETRY_ALLOWED_MODE) {
    return jsonResponse({ error: `Unsupported mode: ${String(session.mode)}` }, 400);
  }
  if (session.renderer !== undefined && session.renderer !== TELEMETRY_RENDERER) {
    return jsonResponse({ error: `Unsupported renderer: ${String(session.renderer)}` }, 400);
  }

  // Validate every event atomically before mutating storage
  const validatedEvents: Array<{
    event_id: string;
    sequence_number: number;
    event_name: string;
    client_elapsed_ms: number;
    action_id: string | null;
    payload: Record<string, unknown>;
  }> = [];

  for (const rawEv of events) {
    if (!rawEv || typeof rawEv !== 'object' || Array.isArray(rawEv)) {
      return jsonResponse({ error: 'Each event must be an object' }, 400);
    }
    const ev = rawEv as Record<string, unknown>;

    const forbiddenInEvent = findForbiddenKeys(ev);
    if (forbiddenInEvent.length > 0) {
      return jsonResponse({ error: `Forbidden telemetry fields: ${forbiddenInEvent.join(', ')}` }, 400);
    }

    const eventId = String(ev.event_id || '');
    const eventName = String(ev.event_name || '');
    if (!UUID_RE.test(eventId)) {
      return jsonResponse({ error: 'Telemetry event requires a valid UUID event_id' }, 400);
    }
    if (ev.session_id !== undefined && String(ev.session_id) !== sessionId) {
      return jsonResponse({ error: 'Event session_id does not match batch session' }, 400);
    }
    if (!ALLOWED_EVENTS.has(eventName)) {
      return jsonResponse({ error: `Unapproved event_name: ${eventName}` }, 400);
    }
    if (!Number.isInteger(ev.sequence_number) || (ev.sequence_number as number) < 1) {
      return jsonResponse({ error: 'Telemetry event requires a positive integer sequence_number' }, 400);
    }
    if (typeof ev.client_elapsed_ms !== 'number' || !Number.isFinite(ev.client_elapsed_ms) || ev.client_elapsed_ms < 0) {
      return jsonResponse({ error: 'Telemetry event requires a non-negative client_elapsed_ms' }, 400);
    }

    const requiresActionId = eventName === 'placement_attempted' || eventName === 'placement_resolved';
    let actionId: string | null = null;
    if (ev.action_id !== null && ev.action_id !== undefined) {
      if (!UUID_RE.test(String(ev.action_id))) {
        return jsonResponse({ error: 'action_id must be a valid UUID when provided' }, 400);
      }
      actionId = String(ev.action_id);
    } else if (requiresActionId) {
      return jsonResponse({ error: `${eventName} requires a valid UUID action_id` }, 400);
    }

    const payloadResult = validateAndSanitizePayload(eventName, ev.payload);
    if (!payloadResult.ok) {
      return jsonResponse({ error: payloadResult.error }, 400);
    }

    validatedEvents.push({
      event_id: eventId,
      sequence_number: ev.sequence_number as number,
      event_name: eventName,
      client_elapsed_ms: Math.round(ev.client_elapsed_ms),
      action_id: actionId,
      payload: payloadResult.payload
    });
  }

  // Upsert session owned by caller (RLS hides rows owned by other actors,
  // so a unique-violation 23505 on insert indicates cross-actor collision -> 403)
  const { data: existingSession } = await supabase
    .from('telemetry_sessions')
    .select('session_id, actor_id')
    .eq('session_id', sessionId)
    .maybeSingle();

  if (existingSession && existingSession.actor_id !== user.id) {
    return jsonResponse({ error: 'Session belongs to another actor' }, 403);
  }

  if (!existingSession) {
    const { error: sessionErr } = await supabase.from('telemetry_sessions').insert({
      session_id: sessionId,
      actor_id: user.id,
      schema_version: TELEMETRY_SCHEMA_VERSION,
      mode: TELEMETRY_ALLOWED_MODE,
      task_catalogue_id: sanitizeTaskCatalogueId(session.task_catalogue_id),
      build_version: sanitizeSafeString(session.build_version, '0.1.0-staging', 48),
      rules_version: sanitizeSafeString(session.rules_version, TELEMETRY_RULES_VERSION, 48),
      board_size: sanitizeBoardSize(session.board_size),
      renderer: TELEMETRY_RENDERER
    });
    if (sessionErr) {
      if (sessionErr.code === '23505' || sessionErr.code === '42501') {
        return jsonResponse({ error: 'Session belongs to another actor' }, 403);
      }
      return jsonResponse({ error: 'Failed to register session' }, 400);
    }
  }

  // Query current session count and highest seen sequence number for limit & out-of-order tracking
  const [{ count: existingCount }, { data: maxSeqRow }] = await Promise.all([
    supabase
      .from('telemetry_events')
      .select('event_id', { count: 'exact', head: true })
      .eq('session_id', sessionId),
    supabase
      .from('telemetry_events')
      .select('sequence_number')
      .eq('session_id', sessionId)
      .order('sequence_number', { ascending: false })
      .limit(1)
      .maybeSingle()
  ]);

  if ((existingCount ?? 0) + validatedEvents.length > MAX_EVENTS_PER_SESSION) {
    return jsonResponse({ error: 'Session event limit exceeded' }, 429);
  }

  const incomingIds = validatedEvents.map((e) => e.event_id);
  const incomingSeqs = validatedEvents.map((e) => e.sequence_number);

  const [{ data: existingById }, { data: existingBySeq }] = await Promise.all([
    supabase
      .from('telemetry_events')
      .select('event_id')
      .eq('session_id', sessionId)
      .in('event_id', incomingIds),
    supabase
      .from('telemetry_events')
      .select('sequence_number')
      .eq('session_id', sessionId)
      .in('sequence_number', incomingSeqs)
  ]);

  const seenIds = new Set((existingById ?? []).map((r) => String(r.event_id)));
  const seenSeqs = new Set((existingBySeq ?? []).map((r) => Number(r.sequence_number)));
  let maxSeqSeen = maxSeqRow ? Number(maxSeqRow.sequence_number) : 0;

  let deduplicated = 0;
  let outOfOrderInBatch = 0;
  const rowsToInsert = [];

  for (const ev of validatedEvents) {
    if (seenIds.has(ev.event_id) || seenSeqs.has(ev.sequence_number)) {
      deduplicated++;
      continue;
    }

    const isOutOfOrder = ev.sequence_number <= maxSeqSeen;
    if (isOutOfOrder) {
      outOfOrderInBatch++;
    } else {
      maxSeqSeen = ev.sequence_number;
    }

    seenIds.add(ev.event_id);
    seenSeqs.add(ev.sequence_number);

    rowsToInsert.push({
      session_id: sessionId,
      event_id: ev.event_id,
      sequence_number: ev.sequence_number,
      event_name: ev.event_name,
      client_elapsed_ms: ev.client_elapsed_ms,
      action_id: ev.action_id,
      payload: ev.payload,
      out_of_order: isOutOfOrder
    });
  }

  if (rowsToInsert.length > 0) {
    const { error: insertErr } = await supabase
      .from('telemetry_events')
      .upsert(rowsToInsert, { onConflict: 'session_id,event_id', ignoreDuplicates: true });

    if (insertErr && insertErr.code !== '23505') {
      return jsonResponse({ error: 'Failed to store telemetry batch' }, 400);
    }
  }

  return jsonResponse({
    ok: true,
    session_id: sessionId,
    inserted: rowsToInsert.length,
    deduplicated,
    out_of_order: outOfOrderInBatch
  }, 200);
});

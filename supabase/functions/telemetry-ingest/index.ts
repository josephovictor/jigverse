// =====================================================
// SUPABASE EDGE FUNCTION: telemetry-ingest (STAGING ONLY)
// =====================================================
// Validates Supabase JWT, enforces session ownership, strict allowlist,
// batch size limit, idempotent upsert, and server kill switch.

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const ALLOWED_EVENTS = new Set([
  'session_started',
  'placement_attempted',
  'placement_resolved',
  'feedback_revealed',
  'hint_applied',
  'visibility_changed',
  'session_ended'
]);

const FORBIDDEN_KEYS = new Set([
  'pieceId', 'piece_id', 'tileId', 'tile_id', 'gridIndex', 'grid_index',
  'correct', 'isCorrect', 'correctPosition', 'score', 'scores', 'accuracy',
  'streak', 'imageUrl', 'image_url', 'userAgent', 'user_agent', 'email',
  'name', 'username', 'userId', 'user_id', 'dob', 'location', 'clueTarget',
  'edgePieceIds', 'cornerPieceIds', 'region', 'grid', 'playerARack', 'piecePool'
]);

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function hasForbiddenKeys(obj: unknown): boolean {
  if (!obj || typeof obj !== 'object') return false;
  for (const [k, v] of Object.entries(obj)) {
    if (FORBIDDEN_KEYS.has(k)) return true;
    if (v && typeof v === 'object' && hasForbiddenKeys(v)) return true;
  }
  return false;
}

Deno.serve(async (req: Request) => {
  if (Deno.env.get('TELEMETRY_INGEST_ENABLED') === 'false') {
    return new Response(JSON.stringify({ error: 'Telemetry ingestion disabled' }), {
      status: 503,
      headers: { 'Content-Type': 'application/json' }
    });
  }

  if (req.method !== 'POST') {
    return new Response(JSON.stringify({ error: 'Method not allowed' }), {
      status: 405,
      headers: { 'Content-Type': 'application/json' }
    });
  }

  const authHeader = req.headers.get('Authorization') || '';
  if (!authHeader.startsWith('Bearer ')) {
    return new Response(JSON.stringify({ error: 'Unauthorized' }), {
      status: 401,
      headers: { 'Content-Type': 'application/json' }
    });
  }

  const supabase = createClient(
    Deno.env.get('SUPABASE_URL') ?? '',
    Deno.env.get('SUPABASE_ANON_KEY') ?? '',
    { global: { headers: { Authorization: authHeader } } }
  );

  const { data: { user }, error: authError } = await supabase.auth.getUser();
  if (authError || !user) {
    return new Response(JSON.stringify({ error: 'Invalid session token' }), {
      status: 401,
      headers: { 'Content-Type': 'application/json' }
    });
  }

  let body: { session?: Record<string, unknown>; events?: Record<string, unknown>[] };
  try {
    body = await req.json();
  } catch {
    return new Response(JSON.stringify({ error: 'Invalid JSON' }), {
      status: 400,
      headers: { 'Content-Type': 'application/json' }
    });
  }

  const { session, events } = body;
  if (!session || !Array.isArray(events) || events.length === 0 || events.length > 50) {
    return new Response(JSON.stringify({ error: 'Invalid batch envelope' }), {
      status: 400,
      headers: { 'Content-Type': 'application/json' }
    });
  }

  if (!UUID_RE.test(String(session.session_id || '')) || hasForbiddenKeys(session)) {
    return new Response(JSON.stringify({ error: 'Invalid or forbidden session metadata' }), {
      status: 400,
      headers: { 'Content-Type': 'application/json' }
    });
  }

  // Upsert session owned by caller (RLS prevents cross-actor overwrites)
  const { data: existingSession } = await supabase
    .from('telemetry_sessions')
    .select('session_id, actor_id')
    .eq('session_id', session.session_id)
    .maybeSingle();

  if (existingSession && existingSession.actor_id !== user.id) {
    return new Response(JSON.stringify({ error: 'Forbidden session ownership' }), {
      status: 403,
      headers: { 'Content-Type': 'application/json' }
    });
  }

  if (!existingSession) {
    const { error: sessionErr } = await supabase.from('telemetry_sessions').insert({
      session_id: session.session_id,
      actor_id: user.id,
      schema_version: 'v0.1',
      mode: 'SINGLE_PLAYER',
      task_catalogue_id: String(session.task_catalogue_id || 'custom-upload').slice(0, 64),
      build_version: String(session.build_version || '0.1.0-staging').slice(0, 48),
      rules_version: String(session.rules_version || 'assemble-2d-v1').slice(0, 48),
      board_size: String(session.board_size || '5x5').slice(0, 12),
      renderer: 'phaser_2d'
    });
    if (sessionErr) {
      return new Response(JSON.stringify({ error: 'Failed to register session' }), {
        status: 400,
        headers: { 'Content-Type': 'application/json' }
      });
    }
  }

  const rows = [];
  for (const ev of events) {
    if (
      !UUID_RE.test(String(ev.event_id || '')) ||
      !ALLOWED_EVENTS.has(String(ev.event_name || '')) ||
      !Number.isInteger(ev.sequence_number) ||
      (ev.sequence_number as number) < 1 ||
      hasForbiddenKeys(ev)
    ) {
      return new Response(JSON.stringify({ error: 'Invalid or forbidden telemetry event' }), {
        status: 400,
        headers: { 'Content-Type': 'application/json' }
      });
    }
    rows.push({
      session_id: session.session_id,
      event_id: ev.event_id,
      sequence_number: ev.sequence_number,
      event_name: ev.event_name,
      client_elapsed_ms: Math.max(0, Math.round(Number(ev.client_elapsed_ms || 0))),
      action_id: UUID_RE.test(String(ev.action_id || '')) ? ev.action_id : null,
      payload: ev.payload ?? {}
    });
  }

  const { error: insertErr } = await supabase
    .from('telemetry_events')
    .upsert(rows, { onConflict: 'session_id,event_id', ignoreDuplicates: true });

  if (insertErr) {
    return new Response(JSON.stringify({ error: 'Failed to store telemetry batch' }), {
      status: 400,
      headers: { 'Content-Type': 'application/json' }
    });
  }

  return new Response(JSON.stringify({ ok: true, accepted: rows.length }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' }
  });
});

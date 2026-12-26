// =====================================================
// SUPABASE EDGE FUNCTION: telemetry-export (REVIEWER ONLY)
// =====================================================
// Verifies reviewer authorization in telemetry_reviewers table,
// strips actor_id, and exports JSONL or CSV with missingness flags.

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

Deno.serve(async (req: Request) => {
  if (req.method !== 'GET') {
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
    return new Response(JSON.stringify({ error: 'Unauthorized' }), {
      status: 401,
      headers: { 'Content-Type': 'application/json' }
    });
  }

  // Server-side least-privilege check (never trust a frontend flag)
  const { data: reviewerRow } = await supabase
    .from('telemetry_reviewers')
    .select('user_id')
    .eq('user_id', user.id)
    .maybeSingle();

  if (!reviewerRow) {
    return new Response(JSON.stringify({ error: 'Reviewer permission required' }), {
      status: 403,
      headers: { 'Content-Type': 'application/json' }
    });
  }

  const url = new URL(req.url);
  const sessionId = url.searchParams.get('session_id');
  const format = url.searchParams.get('format') === 'csv' ? 'csv' : 'jsonl';

  let sessionQuery = supabase
    .from('telemetry_sessions')
    .select('session_id, schema_version, mode, task_catalogue_id, build_version, rules_version, board_size, renderer')
    .order('created_at', { ascending: true });

  if (sessionId) {
    sessionQuery = sessionQuery.eq('session_id', sessionId);
  }

  const { data: sessions, error: sessErr } = await sessionQuery;
  if (sessErr || !sessions) {
    return new Response(JSON.stringify({ error: 'Export failed' }), {
      status: 500,
      headers: { 'Content-Type': 'application/json' }
    });
  }

  const sessionMap = new Map(sessions.map((s) => [s.session_id, s]));
  let eventQuery = supabase
    .from('telemetry_events')
    .select('session_id, event_id, sequence_number, event_name, action_id, client_elapsed_ms, payload, received_at')
    .order('session_id', { ascending: true })
    .order('sequence_number', { ascending: true });

  if (sessionId) {
    eventQuery = eventQuery.eq('session_id', sessionId);
  }

  const { data: events, error: evErr } = await eventQuery;
  if (evErr || !events) {
    return new Response(JSON.stringify({ error: 'Export failed' }), {
      status: 500,
      headers: { 'Content-Type': 'application/json' }
    });
  }

  const rows = events.map((ev) => {
    const s = sessionMap.get(ev.session_id) ?? {};
    const payload = (ev.payload ?? {}) as Record<string, unknown>;
    return {
      schema_version: s.schema_version ?? 'v0.1',
      session_id: ev.session_id,
      mode: s.mode ?? 'SINGLE_PLAYER',
      task_catalogue_id: s.task_catalogue_id ?? null,
      build_version: s.build_version ?? null,
      rules_version: s.rules_version ?? null,
      board_size: s.board_size ?? null,
      renderer: s.renderer ?? 'phaser_2d',
      event_id: ev.event_id,
      sequence_number: ev.sequence_number,
      event_name: ev.event_name,
      action_id: ev.action_id,
      client_elapsed_ms: ev.client_elapsed_ms,
      received_at: ev.received_at,
      outcome: payload.outcome ?? null,
      milestone_marker: payload.milestone_marker ?? null,
      system_removed_count: payload.system_removed_count ?? null,
      hint_category: payload.hint_category ?? null,
      visibility_state: payload.visibility_state ?? null,
      end_reason: payload.end_reason ?? null
    };
  });

  if (format === 'csv') {
    const cols = Object.keys(rows[0] ?? { session_id: '' });
    const escape = (v: unknown) => (v == null ? '' : /[",\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v));
    const csv = [cols.join(','), ...rows.map((r) => cols.map((c) => escape((r as Record<string, unknown>)[c])).join(','))].join('\n');
    return new Response(csv, {
      status: 200,
      headers: { 'Content-Type': 'text/csv; charset=utf-8' }
    });
  }

  return new Response(rows.map((r) => JSON.stringify(r)).join('\n'), {
    status: 200,
    headers: { 'Content-Type': 'application/x-ndjson; charset=utf-8' }
  });
});

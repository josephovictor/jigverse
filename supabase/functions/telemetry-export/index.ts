// =====================================================
// SUPABASE EDGE FUNCTION: telemetry-export (REVIEWER ONLY)
// =====================================================
// Verifies reviewer authorization in telemetry_reviewers table,
// strips actor_id, includes out_of_order flag per row, and returns
// per-session diagnostics in X-Telemetry-Summaries.

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const EXPORT_COLUMNS = [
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

const corsHeaders = {
  'Access-Control-Allow-Origin': Deno.env.get('TELEMETRY_ALLOWED_ORIGIN') || '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Access-Control-Expose-Headers': 'X-Telemetry-Summaries'
};

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { status: 200, headers: corsHeaders });
  }

  if (req.method !== 'GET') {
    return new Response(JSON.stringify({ error: 'Method not allowed' }), {
      status: 405,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' }
    });
  }

  const authHeader = req.headers.get('Authorization') || '';
  if (!authHeader.startsWith('Bearer ')) {
    return new Response(JSON.stringify({ error: 'Unauthorized' }), {
      status: 401,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' }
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
      headers: { ...corsHeaders, 'Content-Type': 'application/json' }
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
      headers: { ...corsHeaders, 'Content-Type': 'application/json' }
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
      headers: { ...corsHeaders, 'Content-Type': 'application/json' }
    });
  }

  let eventQuery = supabase
    .from('telemetry_events')
    .select('session_id, event_id, sequence_number, event_name, action_id, client_elapsed_ms, payload, received_at, out_of_order')
    .order('session_id', { ascending: true })
    .order('sequence_number', { ascending: true });

  if (sessionId) {
    eventQuery = eventQuery.eq('session_id', sessionId);
  }

  const { data: events, error: evErr } = await eventQuery;
  if (evErr || !events) {
    return new Response(JSON.stringify({ error: 'Export failed' }), {
      status: 500,
      headers: { ...corsHeaders, 'Content-Type': 'application/json' }
    });
  }

  const eventsBySession = new Map<string, typeof events>();
  for (const ev of events) {
    const bucket = eventsBySession.get(ev.session_id) ?? [];
    bucket.push(ev);
    eventsBySession.set(ev.session_id, bucket);
  }

  const rows: Record<string, unknown>[] = [];
  const summaries: Record<string, unknown>[] = [];

  for (const s of sessions) {
    const sessionEvents = (eventsBySession.get(s.session_id) ?? []).sort(
      (a, b) => Number(a.sequence_number) - Number(b.sequence_number)
    );

    const missingSequences: number[] = [];
    const seenSeq = new Set(sessionEvents.map((e) => Number(e.sequence_number)));
    const maxSeq = sessionEvents.length > 0
      ? Number(sessionEvents[sessionEvents.length - 1].sequence_number)
      : 0;
    for (let seq = 1; seq <= maxSeq; seq++) {
      if (!seenSeq.has(seq)) {
        missingSequences.push(seq);
      }
    }

    const outOfOrderCount = sessionEvents.filter((e) => Boolean(e.out_of_order)).length;
    const endEvents = sessionEvents.filter((e) => e.event_name === 'session_ended');
    const completionStatus =
      endEvents.length === 1
        ? String((endEvents[0].payload as Record<string, unknown> | null)?.end_reason || 'ended')
        : endEvents.length > 1
          ? 'multiple_ends_unexpected'
          : 'incomplete_unknown';

    summaries.push({
      session_id: s.session_id,
      schema_version: s.schema_version ?? 'v0.1',
      metadata: {
        session_id: s.session_id,
        schema_version: s.schema_version ?? 'v0.1',
        mode: s.mode ?? 'SINGLE_PLAYER',
        task_catalogue_id: s.task_catalogue_id ?? null,
        build_version: s.build_version ?? null,
        rules_version: s.rules_version ?? null,
        board_size: s.board_size ?? null,
        renderer: s.renderer ?? 'phaser_2d'
      },
      event_count: sessionEvents.length,
      max_sequence_number: maxSeq,
      missing_sequences: missingSequences,
      has_sequence_gaps: missingSequences.length > 0,
      out_of_order_count: outOfOrderCount,
      completion_status: completionStatus
    });

    for (const ev of sessionEvents) {
      const payload = (ev.payload ?? {}) as Record<string, unknown>;
      rows.push({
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
        out_of_order: Boolean(ev.out_of_order),
        outcome: payload.outcome ?? null,
        milestone_marker: payload.milestone_marker ?? null,
        system_removed_count: payload.system_removed_count ?? null,
        hint_category: payload.hint_category ?? null,
        visibility_state: payload.visibility_state ?? null,
        end_reason: payload.end_reason ?? null
      });
    }
  }

  const summariesHeader = JSON.stringify(summaries);

  if (format === 'csv') {
    const escape = (v: unknown) =>
      v == null ? '' : /[",\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v);
    const csv = [
      EXPORT_COLUMNS.join(','),
      ...rows.map((r) => EXPORT_COLUMNS.map((c) => escape(r[c])).join(','))
    ].join('\n');
    return new Response(csv, {
      status: 200,
      headers: {
        ...corsHeaders,
        'Content-Type': 'text/csv; charset=utf-8',
        'X-Telemetry-Summaries': summariesHeader
      }
    });
  }

  return new Response(rows.map((r) => JSON.stringify(r)).join('\n'), {
    status: 200,
    headers: {
      ...corsHeaders,
      'Content-Type': 'application/x-ndjson; charset=utf-8',
      'X-Telemetry-Summaries': summariesHeader
    }
  });
});

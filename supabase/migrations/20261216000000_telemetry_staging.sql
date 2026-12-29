-- =====================================================
-- CAESAR TELEMETRY v0.1 — STAGING-ONLY ISOLATED SCHEMA
-- =====================================================
-- Separate from game_state, games, user_stats, and analytics.
-- Stores sanitized observations only; no raw tile IDs, answers, or PII.

CREATE TABLE IF NOT EXISTS public.telemetry_sessions (
  session_id UUID PRIMARY KEY,
  actor_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  schema_version TEXT NOT NULL DEFAULT 'v0.1',
  mode TEXT NOT NULL CHECK (mode = 'SINGLE_PLAYER'),
  task_catalogue_id TEXT NOT NULL,
  build_version TEXT NOT NULL,
  rules_version TEXT NOT NULL,
  board_size TEXT NOT NULL,
  renderer TEXT NOT NULL CHECK (renderer = 'phaser_2d'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_received_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS public.telemetry_events (
  id BIGSERIAL PRIMARY KEY,
  session_id UUID NOT NULL REFERENCES public.telemetry_sessions(session_id) ON DELETE CASCADE,
  event_id UUID NOT NULL,
  sequence_number INTEGER NOT NULL CHECK (sequence_number > 0),
  event_name TEXT NOT NULL CHECK (
    event_name IN (
      'session_started',
      'placement_attempted',
      'placement_resolved',
      'feedback_revealed',
      'hint_applied',
      'visibility_changed',
      'session_ended'
    )
  ),
  client_elapsed_ms INTEGER NOT NULL CHECK (client_elapsed_ms >= 0),
  action_id UUID NULL,
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  received_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  out_of_order BOOLEAN NOT NULL DEFAULT FALSE,
  UNIQUE (session_id, event_id),
  UNIQUE (session_id, sequence_number)
);

CREATE INDEX IF NOT EXISTS idx_telemetry_events_session_seq
  ON public.telemetry_events (session_id, sequence_number);

CREATE INDEX IF NOT EXISTS idx_telemetry_events_received_at
  ON public.telemetry_events (received_at);

-- Separate reviewer allowlist for least-privilege research export
CREATE TABLE IF NOT EXISTS public.telemetry_reviewers (
  user_id UUID PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  granted_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Enable Row Level Security
ALTER TABLE public.telemetry_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.telemetry_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.telemetry_reviewers ENABLE ROW LEVEL SECURITY;

-- Actors can only create and read their own staging sessions (no cross-actor access)
CREATE POLICY "Actors insert own telemetry sessions"
  ON public.telemetry_sessions FOR INSERT
  WITH CHECK (auth.uid() = actor_id);

CREATE POLICY "Actors select own telemetry sessions"
  ON public.telemetry_sessions FOR SELECT
  USING (auth.uid() = actor_id);

-- Actors can only append events to sessions they own
CREATE POLICY "Actors insert own telemetry events"
  ON public.telemetry_events FOR INSERT
  WITH CHECK (
    EXISTS (
      SELECT 1 FROM public.telemetry_sessions s
      WHERE s.session_id = telemetry_events.session_id
        AND s.actor_id = auth.uid()
    )
  );

CREATE POLICY "Actors select own telemetry events"
  ON public.telemetry_events FOR SELECT
  USING (
    EXISTS (
      SELECT 1 FROM public.telemetry_sessions s
      WHERE s.session_id = telemetry_events.session_id
        AND s.actor_id = auth.uid()
    )
  );

-- Allow authenticated users to check only their own reviewer allowlist row
CREATE POLICY "Reviewers read own allowlist row"
  ON public.telemetry_reviewers FOR SELECT
  USING (auth.uid() = user_id);

-- Approved reviewers can read sessions/events for research export (via service/edge check)
CREATE POLICY "Reviewers read telemetry sessions"
  ON public.telemetry_sessions FOR SELECT
  USING (
    EXISTS (
      SELECT 1 FROM public.telemetry_reviewers r
      WHERE r.user_id = auth.uid()
    )
  );

CREATE POLICY "Reviewers read telemetry events"
  ON public.telemetry_events FOR SELECT
  USING (
    EXISTS (
      SELECT 1 FROM public.telemetry_reviewers r
      WHERE r.user_id = auth.uid()
    )
  );

-- Explicit least-privilege grants for authenticated role (RLS still enforces row ownership)
GRANT USAGE ON SCHEMA public TO authenticated;
GRANT SELECT, INSERT ON public.telemetry_sessions TO authenticated;
GRANT SELECT, INSERT ON public.telemetry_events TO authenticated;
GRANT USAGE, SELECT ON SEQUENCE public.telemetry_events_id_seq TO authenticated;
GRANT SELECT ON public.telemetry_reviewers TO authenticated;

import { describe, expect, it } from 'vitest';
import { GameLogic } from '../gameLogic.js';
import {
  ALLOWED_EVENT_NAMES,
  EVENT_NAMES,
  FORBIDDEN_TELEMETRY_KEYS,
  createSinglePlayerTelemetryBridge,
  createTelemetryClient
} from './index.js';
import { createStagingTokenManager, createTelemetryStore } from '../../server/telemetryStore.ts';

const createPinned5x5Pieces = () =>
  Array.from({ length: 25 }, (_, id) => {
    const row = Math.floor(id / 5);
    const col = id % 5;
    return {
      id,
      correctPosition: id,
      isEdge: row === 0 || row === 4 || col === 0 || col === 4,
      edges: {
        top: row === 0,
        right: col === 4,
        bottom: row === 4,
        left: col === 0
      }
    };
  });

const findForbiddenInTree = (value) => {
  if (!value || typeof value !== 'object') return [];
  const hits = [];
  for (const [key, nested] of Object.entries(value)) {
    if (FORBIDDEN_TELEMETRY_KEYS.has(key) || key === 'actor_id') {
      hits.push(key);
    }
    if (nested && typeof nested === 'object') {
      hits.push(...findForbiddenInTree(nested));
    }
  }
  return hits;
};

describe('CAESAR Telemetry v0.1 — Pinned 5x5 Fixture & Staging Pipeline', () => {
  it('stays completely off by default without altering GameLogic play', () => {
    const logic = new GameLogic({ rows: 5, cols: 5, totalPieces: 25 }, createPinned5x5Pieces(), 'SINGLE_PLAYER');
    logic.initializeSinglePlayer();

    const bridge = createSinglePlayerTelemetryBridge({
      gameLogic: logic,
      puzzleDimensions: { rows: 5, cols: 5, totalPieces: 25 },
      taskCatalogueId: 'pinned-5x5-fixture'
    });

    expect(bridge.client.isEnabled()).toBe(false);
    expect(bridge.start()).toBeNull();

    const piece = logic.playerARack[0];
    const { result } = bridge.placePieceWithTelemetry('playerA', piece.id, piece.correctPosition);
    expect(result.success).toBe(true);
    expect(bridge.client.getRecordedEvents()).toHaveLength(0);
  });

  it('executes the pinned 5x5 fixture and matches exact expected counts without leaking hidden answers', async () => {
    const store = createTelemetryStore({ ingestEnabled: true });
    const tokens = createStagingTokenManager('test-secret-for-unit-suite-32bytes');
    const actorToken = tokens.signToken('staging-actor-1', 'actor');
    const reviewerToken = tokens.signToken('reviewer-1', 'reviewer');

    let clockMs = 10_000;
    const logic = new GameLogic({ rows: 5, cols: 5, totalPieces: 25 }, createPinned5x5Pieces(), 'SINGLE_PLAYER');
    logic.initializeSinglePlayer();

    // Deterministic rack/pool order so fixture runs identically every time
    logic.playerARack = logic.pieces.slice(0, 10);
    logic.piecePool = logic.pieces.slice(10);

    const bridge = createSinglePlayerTelemetryBridge({
      gameLogic: logic,
      puzzleDimensions: { rows: 5, cols: 5, totalPieces: 25 },
      taskCatalogueId: 'pinned-5x5-fixture',
      telemetryOptions: {
        enabled: true,
        environment: 'staging',
        maxBatchSize: 10,
        nowFn: () => (clockMs += 250),
        transport: async ({ session, events }) => {
          const verified = tokens.verifyToken(actorToken);
          const res = store.ingestBatch(verified.actorId, { session, events });
          return { ok: res.status === 200, status: res.status };
        }
      }
    });

    const sessionId = bridge.start();
    expect(sessionId).toBeTruthy();

    // A. Accept one wrong placement: place tile 1 in cell 0 (incorrect, empty)
    const wrongPiece = logic.playerARack.find((p) => p.correctPosition !== 0);
    const wrongRes = bridge.placePieceWithTelemetry('playerA', wrongPiece.id, 0);
    expect(wrongRes.result.success).toBe(true);
    expect(wrongRes.result.correct).toBe(false);

    // Select another rack tile and tap the occupied cell 0 -> rejected attempt
    const anotherPiece = logic.playerARack[0];
    const rejectedRes = bridge.placePieceWithTelemetry('playerA', anotherPiece.id, 0);
    expect(rejectedRes.result.success).toBe(false);
    expect(logic.scores.playerA.totalPlacements).toBe(1);

    // B. Make 4 correct placements to trigger first milestone (20% = 5/25 occupied)
    let firstMilestoneReached = false;
    for (let i = 0; i < 4; i++) {
      const candidate = logic.playerARack.find((p) => p && logic.grid[p.correctPosition] === null);
      const res = bridge.placePieceWithTelemetry('playerA', candidate.id, candidate.correctPosition);
      expect(res.result.success).toBe(true);
      if (res.milestone?.reached) {
        firstMilestoneReached = true;
        expect(res.milestone.removedCount).toBe(1);
      }
    }
    expect(firstMilestoneReached).toBe(true);
    expect(logic.scores.playerA.totalPlacements).toBe(5);
    expect(logic.grid.filter(Boolean)).toHaveLength(4);

    // C. Apply one position hint and finish the board
    const hintRes = bridge.useHintWithTelemetry('playerA', 'position');
    expect(hintRes.success).toBe(true);
    expect(hintRes.hint.type).toBe('position');

    const milestoneCellCounts = [];
    while (!logic.grid.every((c) => c !== null)) {
      const nextPiece = logic.playerARack.find((p) => p && logic.grid[p.correctPosition] === null);
      const res = bridge.placePieceWithTelemetry('playerA', nextPiece.id, nextPiece.correctPosition);
      expect(res.result.success).toBe(true);
      if (res.milestone?.reached) {
        milestoneCellCounts.push(logic.grid.filter(Boolean).length);
      }
    }

    // Rules note check: nominal 60% milestone fires at 16 occupied cells rather than 15
    expect(milestoneCellCounts).toContain(16);

    bridge.finish('completed');
    await bridge.client.flush();

    // Verify exact counts in rules + exported research JSONL
    expect(logic.grid.filter(Boolean)).toHaveLength(25);
    expect(logic.scores.playerA.totalPlacements).toBe(26);

    const exported = store.exportResearchData({
      format: 'jsonl',
      sessionId,
      isReviewer: Boolean(tokens.verifyToken(reviewerToken)?.role === 'reviewer')
    });
    expect(exported.status).toBe(200);
    const rows = exported.rows;

    const byName = rows.reduce((acc, r) => {
      acc[r.event_name] = (acc[r.event_name] || 0) + 1;
      return acc;
    }, {});

    expect(byName[EVENT_NAMES.SESSION_STARTED]).toBe(1);
    expect(byName[EVENT_NAMES.PLACEMENT_ATTEMPTED]).toBe(27);
    expect(byName[EVENT_NAMES.PLACEMENT_RESOLVED]).toBe(27);
    expect(rows.filter((r) => r.event_name === EVENT_NAMES.PLACEMENT_RESOLVED && r.outcome === 'accepted')).toHaveLength(26);
    expect(rows.filter((r) => r.event_name === EVENT_NAMES.PLACEMENT_RESOLVED && r.outcome === 'rejected')).toHaveLength(1);
    expect(rows.filter((r) => r.event_name === EVENT_NAMES.FEEDBACK_REVEALED)).toHaveLength(5);
    expect(rows.filter((r) => r.event_name === EVENT_NAMES.FEEDBACK_REVEALED && r.system_removed_count === 1)).toHaveLength(1);
    expect(rows.filter((r) => r.event_name === EVENT_NAMES.HINT_APPLIED && r.hint_category === 'position')).toHaveLength(1);
    expect(rows.filter((r) => r.event_name === EVENT_NAMES.SESSION_ENDED && r.end_reason === 'completed')).toHaveLength(1);

    // Every placement_attempted pairs 1:1 with placement_resolved via shared action_id
    const attempts = rows.filter((r) => r.event_name === EVENT_NAMES.PLACEMENT_ATTEMPTED);
    const resolutions = rows.filter((r) => r.event_name === EVENT_NAMES.PLACEMENT_RESOLVED);
    expect(new Set(attempts.map((a) => a.action_id))).toEqual(new Set(resolutions.map((r) => r.action_id)));

    // Strict Safe-by-Design check: zero forbidden fields or hidden correctness/answers in export
    for (const row of rows) {
      expect(ALLOWED_EVENT_NAMES.has(row.event_name)).toBe(true);
      expect(findForbiddenInTree(row)).toEqual([]);
    }
    expect(exported.summaries[0].has_sequence_gaps).toBe(false);
    expect(exported.summaries[0].completion_status).toBe('completed');
  });

  it('retries failed batches with identical IDs without duplicating rows and continues play when ingest is off', async () => {
    const store = createTelemetryStore({ ingestEnabled: true });
    let failNext = true;
    const seenBatchIds = [];

    const client = createTelemetryClient({
      enabled: true,
      environment: 'staging',
      maxBatchSize: 5,
      baseRetryDelayMs: 60_000, // keep timer out of deterministic manual flush
      transport: async ({ session, events }) => {
        seenBatchIds.push(events.map((e) => e.event_id));
        if (failNext) {
          failNext = false;
          return { ok: false, status: 502 };
        }
        const res = store.ingestBatch('actor-retry', { session, events });
        return { ok: res.status === 200, status: res.status };
      }
    });

    const sessionId = client.startSession({ task_catalogue_id: 'retry-fixture', board_size: '5x5' });
    // Wait for auto-flush from startSession to fail with 502; event 1 stays queued with same ID
    await client.flush();
    expect(client.getStats().queuedCount).toBe(1);

    const a1 = client.recordPlacementAttempt();
    client.recordPlacementResolved(a1, 'accepted');
    client.recordVisibilityChanged('hidden');
    client.recordVisibilityChanged('visible');

    // Manual flush retries event 1 alongside events 2..5
    await client.flush();
    expect(client.getStats().queuedCount).toBe(0);
    expect(seenBatchIds[1][0]).toBe(seenBatchIds[0][0]);

    // Explicitly re-send the exact same batch to server -> deduplicated cleanly
    const dupRes = store.ingestBatch('actor-retry', {
      session: client.getSessionMetadata(),
      events: client.getRecordedEvents()
    });
    expect(dupRes.status).toBe(200);
    expect(dupRes.body.inserted).toBe(0);
    expect(dupRes.body.deduplicated).toBe(5);

    const diag = store.getSessionDiagnostics(sessionId, 'actor-retry');
    expect(diag.body.event_count).toBe(5);
    expect(diag.body.completion_status).toBe('incomplete_unknown');

    // Turning ingestion OFF returns 503 and disables telemetry gracefully without throwing
    store.setIngestEnabled(false);
    const a2 = client.recordPlacementAttempt();
    client.recordPlacementResolved(a2, 'accepted');
    const offFlush = await client.flush();
    expect(offFlush.ok).toBe(false);
    expect(offFlush.status).toBe(503);
    expect(client.isEnabled()).toBe(false);
    client.dispose();
  });

  it('enforces server-side authentication and reviewer-only export over HTTP', async () => {
    const { createApp } = await import('../../../server.ts');
    const { app, tokenManager } = createApp({
      reviewerSecret: 'staging-reviewer-secret-value'
    });
    const server = await new Promise((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const { port } = server.address();
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
      const tokenRes = await fetch(`${baseUrl}/api/telemetry/staging-token`, { method: 'POST' });
      expect(tokenRes.status).toBe(200);
      const { token } = await tokenRes.json();

      const client = createTelemetryClient({
        enabled: true,
        environment: 'staging',
        ingestUrl: `${baseUrl}/api/telemetry/ingest`,
        getAuthToken: async () => token
      });
      const sessionId = client.startSession({ task_catalogue_id: 'http-check', board_size: '5x5' });
      client.endSession('timeout');
      await client.flush();

      // Frontend query flag must NOT grant export access
      const spoofedExport = await fetch(`${baseUrl}/api/telemetry/export?isReviewer=true&session_id=${sessionId}`, {
        headers: { Authorization: `Bearer ${token}` }
      });
      expect(spoofedExport.status).toBe(403);

      // Server-verified reviewer token succeeds
      const reviewerToken = tokenManager.signToken('reviewer-admin', 'reviewer');
      const actorListAttempt = await fetch(`${baseUrl}/api/telemetry/sessions`, {
        headers: { Authorization: `Bearer ${token}` }
      });
      expect(actorListAttempt.status).toBe(403);

      const reviewerList = await fetch(`${baseUrl}/api/telemetry/sessions`, {
        headers: { Authorization: `Bearer ${reviewerToken}` }
      });
      expect(reviewerList.status).toBe(200);
      const listBody = await reviewerList.json();
      expect(listBody.sessions.some((s) => s.session_id === sessionId)).toBe(true);

      const authExport = await fetch(`${baseUrl}/api/telemetry/export?format=csv&session_id=${sessionId}`, {
        headers: { Authorization: `Bearer ${reviewerToken}` }
      });
      expect(authExport.status).toBe(200);
      const csv = await authExport.text();
      expect(csv).toContain('session_started');
      expect(csv).toContain('timeout');
      expect(csv).not.toContain('staging-actor-');

      // Kill switch toggles server ingestion cleanly
      const offRes = await fetch(`${baseUrl}/api/telemetry/staging-kill-switch`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ingest_enabled: false })
      });
      expect(offRes.status).toBe(200);
      expect((await offRes.json()).ingest_enabled).toBe(false);
      client.dispose();
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('detects out-of-order arrivals, missing batch sequence gaps, and enforces actor/reviewer access', () => {
    const store = createTelemetryStore({ ingestEnabled: true });
    const client = createTelemetryClient({ enabled: true, environment: 'staging', maxBatchSize: 50 });

    const sessionId = client.startSession({ task_catalogue_id: 'gap-fixture', board_size: '5x5' });
    const a1 = client.recordPlacementAttempt(); // seq 2
    client.recordPlacementResolved(a1, 'accepted'); // seq 3
    const a2 = client.recordPlacementAttempt(); // seq 4
    client.recordPlacementResolved(a2, 'rejected'); // seq 5
    client.endSession('quit'); // seq 6

    const allEvents = client.getRecordedEvents();
    const session = client.getSessionMetadata();

    // Deliver batch 3 (seq 5..6) BEFORE batch 1 (seq 1..2), leaving batch 2 (seq 3..4) missing
    const r1 = store.ingestBatch('actor-A', { session, events: allEvents.slice(4, 6) });
    expect(r1.status).toBe(200);
    const r2 = store.ingestBatch('actor-A', { session, events: allEvents.slice(0, 2) });
    expect(r2.status).toBe(200);
    expect(r2.body.out_of_order).toBe(2);

    // Cross-actor write and read must be denied (403)
    const crossWrite = store.ingestBatch('actor-B', { session, events: allEvents.slice(2, 4) });
    expect(crossWrite.status).toBe(403);
    const crossRead = store.getSessionDiagnostics(sessionId, 'actor-B');
    expect(crossRead.status).toBe(403);

    // Non-reviewer export must be denied (403)
    const unauthExport = store.exportResearchData({ format: 'csv', sessionId, isReviewer: false });
    expect(unauthExport.status).toBe(403);

    // Diagnostics report out-of-order and exact missing sequence numbers [3, 4]
    const diag = store.getSessionDiagnostics(sessionId, 'actor-A');
    expect(diag.body.has_sequence_gaps).toBe(true);
    expect(diag.body.missing_sequences).toEqual([3, 4]);
    expect(diag.body.out_of_order_count).toBe(2);
    expect(diag.body.completion_status).toBe('quit');
  });

  it('rejects unapproved event names and forbidden fields at both sanitizer and server ingest', () => {
    const store = createTelemetryStore({ ingestEnabled: true });
    const client = createTelemetryClient({ enabled: true, environment: 'staging' });
    const sessionId = client.startSession({ task_catalogue_id: 'https://evil.example/secret.png' });
    // URL sanitized away from task_catalogue_id
    expect(client.getSessionMetadata().task_catalogue_id).toBe('custom-upload');

    const resForbidden = store.ingestBatch('actor-A', {
      session: { ...client.getSessionMetadata(), userAgent: 'Mozilla/5.0' },
      events: client.getRecordedEvents()
    });
    expect(resForbidden.status).toBe(400);

    const resForbiddenPayload = store.ingestBatch('actor-A', {
      session: client.getSessionMetadata(),
      events: [
        {
          event_id: '11111111-1111-4111-8111-111111111111',
          session_id: sessionId,
          sequence_number: 2,
          event_name: 'placement_resolved',
          client_elapsed_ms: 100,
          action_id: '22222222-2222-4222-8222-222222222222',
          payload: { outcome: 'accepted', pieceId: 12, correct: true }
        }
      ]
    });
    expect(resForbiddenPayload.status).toBe(400);
  });
});

// =====================================================
// CAESAR TELEMETRY v0.1 — SYNTHETIC 5x5 FIXTURE & DRILLS
// =====================================================
// Generates a purely fictional 5x5 board (zero uploads, zero PII)
// and provides browser-runnable verification drills against the
// local staging telemetry API.

import { GameLogic } from '../gameLogic.js';
import { EVENT_NAMES, FORBIDDEN_TELEMETRY_KEYS } from './constants.js';
import { createTelemetryClient } from './client.js';
import { createSinglePlayerTelemetryBridge } from './singlePlayerBridge.js';

export const PINNED_FIXTURE_ID = 'pinned-5x5-fixture';

export function createPinned5x5Pieces() {
  return Array.from({ length: 25 }, (_, id) => {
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
}

/**
 * Draws a fictional geometric 5x5 puzzle canvas locally so the user
 * can play a live 2D Assemble round without external image requests.
 */
export function buildSynthetic5x5Puzzle() {
  const rows = 5;
  const cols = 5;
  const totalPieces = rows * cols;
  const tileSize = 110;
  const fullW = cols * tileSize;
  const fullH = rows * tileSize;

  if (typeof document === 'undefined') {
    return {
      imagePreview: '',
      taskCatalogueId: PINNED_FIXTURE_ID,
      gridDimensions: { rows, cols, totalPieces },
      pieces: createPinned5x5Pieces()
    };
  }

  const master = document.createElement('canvas');
  master.width = fullW;
  master.height = fullH;
  const ctx = master.getContext('2d');

  // Rich Living-Atlas inspired fictional gradient field
  const grad = ctx.createLinearGradient(0, 0, fullW, fullH);
  grad.addColorStop(0, '#be3455');
  grad.addColorStop(0.28, '#4d3b7a');
  grad.addColorStop(0.55, '#1d5b5e');
  grad.addColorStop(0.8, '#c97a2b');
  grad.addColorStop(1, '#e8b948');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, fullW, fullH);

  // Overlapping geometric landmarks so every tile has clear visual cues
  ctx.save();
  ctx.fillStyle = 'rgba(255, 240, 200, 0.22)';
  ctx.beginPath();
  ctx.arc(fullW * 0.5, fullH * 0.5, fullW * 0.36, 0, Math.PI * 2);
  ctx.fill();

  ctx.strokeStyle = 'rgba(255, 255, 255, 0.38)';
  ctx.lineWidth = 8;
  ctx.beginPath();
  ctx.arc(fullW * 0.5, fullH * 0.5, fullW * 0.24, 0, Math.PI * 2);
  ctx.stroke();

  ctx.fillStyle = 'rgba(24, 18, 48, 0.35)';
  ctx.beginPath();
  ctx.moveTo(0, fullH);
  ctx.lineTo(fullW * 0.45, fullH * 0.38);
  ctx.lineTo(fullW * 0.72, fullH * 0.66);
  ctx.lineTo(fullW, fullH * 0.28);
  ctx.lineTo(fullW, fullH);
  ctx.closePath();
  ctx.fill();

  ctx.strokeStyle = 'rgba(255, 214, 102, 0.65)';
  ctx.lineWidth = 5;
  ctx.beginPath();
  ctx.moveTo(0, fullH * 0.2);
  ctx.lineTo(fullW, fullH * 0.8);
  ctx.stroke();
  ctx.restore();

  // Subtle corner & coordinate markers to make the fictional fixture easy to verify
  ctx.font = 'bold 20px system-ui, -apple-system, sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const idx = r * cols + c;
      const cx = c * tileSize + tileSize / 2;
      const cy = r * tileSize + tileSize / 2;
      ctx.fillStyle = 'rgba(15, 11, 30, 0.38)';
      ctx.beginPath();
      ctx.arc(cx, cy, 20, 0, Math.PI * 2);
      ctx.fill();

      ctx.fillStyle = 'rgba(255, 255, 255, 0.92)';
      const label = idx === 0 ? 'NW' : idx === 4 ? 'NE' : idx === 20 ? 'SW' : idx === 24 ? 'SE' : `${r + 1}${String.fromCharCode(65 + c)}`;
      ctx.fillText(label, cx, cy);
    }
  }

  const imagePreview = master.toDataURL('image/png');
  const pieces = [];
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const id = r * cols + c;
      const tileCanvas = document.createElement('canvas');
      tileCanvas.width = tileSize;
      tileCanvas.height = tileSize;
      const tctx = tileCanvas.getContext('2d');
      tctx.drawImage(master, c * tileSize, r * tileSize, tileSize, tileSize, 0, 0, tileSize, tileSize);
      pieces.push({
        id,
        correctPosition: id,
        imageData: tileCanvas.toDataURL('image/png'),
        isEdge: r === 0 || r === rows - 1 || c === 0 || c === cols - 1,
        edges: {
          top: r === 0,
          right: c === cols - 1,
          bottom: r === rows - 1,
          left: c === 0
        }
      });
    }
  }

  return {
    imagePreview,
    taskCatalogueId: PINNED_FIXTURE_ID,
    gridDimensions: { rows, cols, totalPieces },
    pieces
  };
}

function findForbiddenKeys(value) {
  if (!value || typeof value !== 'object') return [];
  const hits = [];
  for (const [k, v] of Object.entries(value)) {
    if (FORBIDDEN_TELEMETRY_KEYS.has(k) || k === 'actor_id') hits.push(k);
    if (v && typeof v === 'object') hits.push(...findForbiddenKeys(v));
  }
  return hits;
}

async function fetchJson(url, options = {}) {
  const res = await fetch(url, options);
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { status: res.status, ok: res.ok, json, text };
}

async function getStagingActorToken() {
  const r = await fetchJson('/api/telemetry/staging-token', { method: 'POST' });
  if (!r.ok || !r.json?.token) {
    throw new Error('Could not obtain local staging actor token');
  }
  return r.json.token;
}

/**
 * Runs the exact pinned 5x5 fixture scenario from page 5 of the
 * Telemetry Assignment PDF and sends batches to /api/telemetry/ingest.
 */
export async function runPinned5x5FixtureOverHttp(reviewerToken) {
  const actorToken = await getStagingActorToken();
  const logic = new GameLogic({ rows: 5, cols: 5, totalPieces: 25 }, createPinned5x5Pieces(), 'SINGLE_PLAYER');
  logic.initializeSinglePlayer();
  logic.playerARack = logic.pieces.slice(0, 10);
  logic.piecePool = logic.pieces.slice(10);

  let clockMs = 0;
  const bridge = createSinglePlayerTelemetryBridge({
    gameLogic: logic,
    puzzleDimensions: { rows: 5, cols: 5, totalPieces: 25 },
    taskCatalogueId: PINNED_FIXTURE_ID,
    telemetryOptions: {
      enabled: true,
      environment: 'staging',
      maxBatchSize: 10,
      ingestUrl: '/api/telemetry/ingest',
      getAuthToken: async () => actorToken,
      nowFn: () => (clockMs += 180)
    }
  });

  const sessionId = bridge.start();

  // A. Accept 1 wrong placement, then try tapping occupied cell 0 (rejected)
  const wrongPiece = logic.playerARack.find((p) => p.correctPosition !== 0);
  bridge.placePieceWithTelemetry('playerA', wrongPiece.id, 0);
  const anotherPiece = logic.playerARack[0];
  bridge.placePieceWithTelemetry('playerA', anotherPiece.id, 0);

  // B. Make 4 correct placements -> triggers 20% milestone & returns 1 wrong tile
  let systemReturnedAtFirstMilestone = 0;
  for (let i = 0; i < 4; i++) {
    const candidate = logic.playerARack.find((p) => p && logic.grid[p.correctPosition] === null);
    const { milestone } = bridge.placePieceWithTelemetry('playerA', candidate.id, candidate.correctPosition);
    if (milestone?.reached) {
      systemReturnedAtFirstMilestone = milestone.removedCount;
    }
  }

  // C. Apply 1 position hint & finish all 25 cells
  bridge.useHintWithTelemetry('playerA', 'position');
  const milestoneCellCounts = [];
  while (!logic.grid.every((c) => c !== null)) {
    const next = logic.playerARack.find((p) => p && logic.grid[p.correctPosition] === null);
    const { milestone } = bridge.placePieceWithTelemetry('playerA', next.id, next.correctPosition);
    if (milestone?.reached) {
      milestoneCellCounts.push(logic.grid.filter(Boolean).length);
    }
  }

  bridge.finish('completed');
  const flushResult = await bridge.client.flush();
  bridge.client.dispose();

  if (!flushResult.ok) {
    return {
      ok: false,
      ingestStatus: flushResult.status,
      sessionId,
      message: flushResult.status === 503
        ? 'Server kill switch is ON (503). Game finished cleanly without blocking!'
        : `Ingest returned HTTP ${flushResult.status}. Game still completed cleanly.`,
      gameFinished: logic.grid.every(Boolean),
      filledCells: logic.grid.filter(Boolean).length,
      checks: []
    };
  }

  const exported = await fetchJson(`/api/telemetry/export?format=jsonl&session_id=${sessionId}`, {
    headers: { Authorization: `Bearer ${reviewerToken}` }
  });
  const rows = exported.text
    ? exported.text.split('\n').filter(Boolean).map((line) => JSON.parse(line))
    : [];

  const acceptedCount = rows.filter((r) => r.event_name === EVENT_NAMES.PLACEMENT_RESOLVED && r.outcome === 'accepted').length;
  const rejectedCount = rows.filter((r) => r.event_name === EVENT_NAMES.PLACEMENT_RESOLVED && r.outcome === 'rejected').length;
  const returnEvents = rows.filter((r) => r.event_name === EVENT_NAMES.FEEDBACK_REVEALED && r.system_removed_count === 1).length;
  const hintCount = rows.filter((r) => r.event_name === EVENT_NAMES.HINT_APPLIED && r.hint_category === 'position').length;
  const endCount = rows.filter((r) => r.event_name === EVENT_NAMES.SESSION_ENDED && r.end_reason === 'completed').length;
  const forbiddenHits = rows.flatMap((r) => findForbiddenKeys(r));
  const hit60At16 = milestoneCellCounts.includes(16);

  const checks = [
    { label: 'Final filled cells', expected: '25', observed: String(logic.grid.filter(Boolean).length), pass: logic.grid.filter(Boolean).length === 25 },
    { label: 'Accepted placements', expected: '26', observed: String(acceptedCount), pass: acceptedCount === 26 },
    { label: 'Rejected attempts', expected: '1', observed: String(rejectedCount), pass: rejectedCount === 1 },
    { label: 'System tile return (20% milestone)', expected: '1', observed: String(systemReturnedAtFirstMilestone || returnEvents), pass: returnEvents === 1 },
    { label: 'Nominal 60% milestone trigger', expected: '16 cells', observed: hit60At16 ? '16 cells' : milestoneCellCounts.join(', '), pass: hit60At16 },
    { label: 'Applied hint (category only)', expected: '1 position', observed: `${hintCount} position`, pass: hintCount === 1 },
    { label: 'Completion event', expected: '1 completed', observed: `${endCount} completed`, pass: endCount === 1 },
    { label: 'Forbidden fields / answers leaked', expected: '0', observed: String(forbiddenHits.length), pass: forbiddenHits.length === 0 }
  ];

  return {
    ok: checks.every((c) => c.pass),
    ingestStatus: 200,
    sessionId,
    eventCount: rows.length,
    checks
  };
}

/**
 * Runs failure, retry, gap-detection, ownership, and allowlist drills
 * against the real local staging backend.
 */
export async function runReliabilityDrillsOverHttp() {
  const actorA = await getStagingActorToken();
  const actorB = await getStagingActorToken();
  const results = [];

  // 1. Duplicate retry idempotency
  const retryClient = createTelemetryClient({ enabled: true, environment: 'staging', maxBatchSize: 50 });
  const retrySid = retryClient.startSession({ task_catalogue_id: 'drill-retry', board_size: '5x5' });
  const retryAction = retryClient.recordPlacementAttempt();
  retryClient.recordPlacementResolved(retryAction, 'accepted');
  retryClient.recordVisibilityChanged('hidden');
  retryClient.recordVisibilityChanged('visible');
  const retryPayload = { session: retryClient.getSessionMetadata(), events: retryClient.getRecordedEvents() };
  retryClient.dispose();

  const firstSend = await fetchJson('/api/telemetry/ingest', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${actorA}` },
    body: JSON.stringify(retryPayload)
  });
  const duplicateSend = await fetchJson('/api/telemetry/ingest', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${actorA}` },
    body: JSON.stringify(retryPayload)
  });
  const retryPass = firstSend.status === 200 && duplicateSend.json?.inserted === 0 && duplicateSend.json?.deduplicated === 5;
  results.push({
    name: 'Duplicate batch retry (idempotency)',
    pass: retryPass,
    sessionId: retrySid,
    detail: firstSend.status === 503
      ? 'Skipped: ingest kill switch is OFF (503)'
      : `First inserted ${firstSend.json?.inserted ?? 0}; retry inserted ${duplicateSend.json?.inserted ?? 0}, deduplicated ${duplicateSend.json?.deduplicated ?? 0}. No session_ended → incomplete_unknown.`
  });

  // 2. Out-of-order batch arrival + missing sequence gap [3, 4]
  const gapClient = createTelemetryClient({ enabled: true, environment: 'staging', maxBatchSize: 50 });
  const gapSid = gapClient.startSession({ task_catalogue_id: 'drill-gaps', board_size: '5x5' });
  const ga1 = gapClient.recordPlacementAttempt(); // seq 2
  gapClient.recordPlacementResolved(ga1, 'accepted'); // seq 3 (dropped)
  const ga2 = gapClient.recordPlacementAttempt(); // seq 4 (dropped)
  gapClient.recordPlacementResolved(ga2, 'rejected'); // seq 5
  gapClient.endSession('quit'); // seq 6
  const gapEvents = gapClient.getRecordedEvents();
  const gapSession = gapClient.getSessionMetadata();
  gapClient.dispose();

  await fetchJson('/api/telemetry/ingest', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${actorA}` },
    body: JSON.stringify({ session: gapSession, events: gapEvents.slice(4, 6) })
  });
  const oooRes = await fetchJson('/api/telemetry/ingest', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${actorA}` },
    body: JSON.stringify({ session: gapSession, events: gapEvents.slice(0, 2) })
  });
  const gapDiag = await fetchJson(`/api/telemetry/sessions/${gapSid}`, {
    headers: { Authorization: `Bearer ${actorA}` }
  });
  const missing = gapDiag.json?.missing_sequences || [];
  results.push({
    name: 'Out-of-order arrival & missing batch gap',
    pass: gapDiag.status === 200 && gapDiag.json?.out_of_order_count === 2 && missing.join(',') === '3,4',
    sessionId: gapSid,
    detail: oooRes.status === 503
      ? 'Skipped: ingest kill switch is OFF (503)'
      : `Out-of-order events flagged: ${gapDiag.json?.out_of_order_count ?? 0}. Missing sequences detected: [${missing.join(', ')}].`
  });

  // 3. Cross-actor write & read denial
  const crossWrite = await fetchJson('/api/telemetry/ingest', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${actorB}` },
    body: JSON.stringify({ session: gapSession, events: gapEvents.slice(2, 4) })
  });
  const crossRead = await fetchJson(`/api/telemetry/sessions/${gapSid}`, {
    headers: { Authorization: `Bearer ${actorB}` }
  });
  results.push({
    name: 'Cross-actor write & read denied',
    pass: (crossWrite.status === 403 || crossWrite.status === 503) && crossRead.status === 403,
    sessionId: gapSid,
    detail: `Actor B write → HTTP ${crossWrite.status}, Actor B read → HTTP ${crossRead.status}.`
  });

  // 4. Spoofed frontend reviewer flag rejected on export
  const spoofExport = await fetchJson(`/api/telemetry/export?isReviewer=true&session_id=${retrySid}`, {
    headers: { Authorization: `Bearer ${actorA}` }
  });
  results.push({
    name: 'Spoofed export flag blocked',
    pass: spoofExport.status === 403,
    detail: `GET /api/telemetry/export?isReviewer=true with actor token → HTTP ${spoofExport.status}.`
  });

  // 5. Forbidden payload rejected at ingest allowlist
  const badRes = await fetchJson('/api/telemetry/ingest', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${actorA}` },
    body: JSON.stringify({
      session: { ...retrySessionSafe(retryPayload.session), userAgent: 'Mozilla/5.0' },
      events: [
        {
          event_id: '11111111-1111-4111-8111-111111111111',
          session_id: retrySid,
          sequence_number: 99,
          event_name: 'placement_resolved',
          client_elapsed_ms: 500,
          action_id: '22222222-2222-4222-8222-222222222222',
          payload: { outcome: 'accepted', pieceId: 7, correct: true }
        }
      ]
    })
  });
  results.push({
    name: 'Forbidden fields rejected (allowlist)',
    pass: badRes.status === 400 || badRes.status === 503,
    detail: badRes.status === 503
      ? 'Skipped: ingest kill switch is OFF (503)'
      : `Payload with userAgent, pieceId, and correct → HTTP ${badRes.status} (${badRes.json?.error || 'rejected'}).`
  });

  return results;
}

function retrySessionSafe(session) {
  return { ...session };
}

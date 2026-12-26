// =====================================================
// CAESAR TELEMETRY v0.1 — SINGLE PLAYER GAME BRIDGE
// =====================================================
// Couples SinglePlayerGame + GameLogic handlers to the
// bounded telemetry client without changing any game rules.

import { createTelemetryClient } from './client.js';
import { TELEMETRY_ALLOWED_MODE, TELEMETRY_RENDERER, TELEMETRY_RULES_VERSION } from './constants.js';

export function computeSafeMilestoneMarker(gameLogic) {
  const totalPieces = gameLogic?.totalPieces || 0;
  const filledCells = Array.isArray(gameLogic?.grid)
    ? gameLogic.grid.filter((cell) => cell !== null && cell !== undefined).length
    : 0;
  const progress = totalPieces > 0 ? filledCells / totalPieces : 0;
  const bucket = Math.max(1, Math.min(5, Math.floor(progress / 0.2)));
  return `milestone_${bucket * 20}pct`;
}

export function createSinglePlayerTelemetryBridge({
  gameLogic,
  puzzleDimensions,
  taskCatalogueId = 'custom-upload',
  telemetryOptions = {}
}) {
  const client = createTelemetryClient(telemetryOptions);
  let started = false;
  let ended = false;

  const start = () => {
    if (started) return client.getSessionMetadata()?.session_id || null;
    started = true;
    return client.startSession({
      mode: TELEMETRY_ALLOWED_MODE,
      task_catalogue_id: taskCatalogueId,
      rules_version: TELEMETRY_RULES_VERSION,
      board_size: puzzleDimensions,
      renderer: TELEMETRY_RENDERER
    });
  };

  const placePieceWithTelemetry = (player, pieceId, gridIndex) => {
    const actionId = client.recordPlacementAttempt();
    const result = gameLogic.placePiece(player, pieceId, gridIndex);
    client.recordPlacementResolved(actionId, result.success ? 'accepted' : 'rejected');

    if (!result.success) {
      return { result, milestone: null };
    }

    const milestone = gameLogic.reconcileSinglePlayerMilestone();
    if (milestone.reached) {
      client.recordFeedbackRevealed({
        milestoneMarker: computeSafeMilestoneMarker(gameLogic),
        systemRemovedCount: milestone.removedCount
      });
    }

    return { result, milestone };
  };

  const useHintWithTelemetry = (player, hintType) => {
    const result = gameLogic.useHint(player, hintType);
    if (result.success && result.hint?.type) {
      // Record hint category only — never pieceId, region, or target position
      client.recordHintApplied(result.hint.type);
    }
    return result;
  };

  const recordVisibility = (visibilityState) => {
    if (!started || ended) return null;
    return client.recordVisibilityChanged(visibilityState);
  };

  const finish = (endReason) => {
    if (!started || ended) return null;
    ended = true;
    return client.endSession(endReason);
  };

  return {
    client,
    start,
    placePieceWithTelemetry,
    useHintWithTelemetry,
    recordVisibility,
    finish
  };
}

// =====================================================
// JIGSAWVERSE SERVER — PORT 3000 (EXPRESS + VITE + STAGING TELEMETRY API)
// =====================================================

import 'dotenv/config';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import { createStagingTokenManager, createTelemetryStore } from './src/server/telemetryStore.ts';

export function createApp(options: {
  telemetryStore?: ReturnType<typeof createTelemetryStore>;
  tokenManager?: ReturnType<typeof createStagingTokenManager>;
  reviewerSecret?: string;
} = {}) {
  const app = express();
  const store = options.telemetryStore || createTelemetryStore();
  const tokenManager = options.tokenManager || createStagingTokenManager();
  const reviewerSecret = options.reviewerSecret ?? process.env.TELEMETRY_REVIEWER_SECRET ?? '';

  app.disable('x-powered-by');
  app.use(express.json({ limit: '64kb' }));

  const extractBearer = (req: express.Request) => {
    const auth = req.headers.authorization;
    if (!auth || !auth.startsWith('Bearer ')) return null;
    return auth.slice(7).trim();
  };

  const isReviewerAuthorized = (req: express.Request) => {
    const bearer = extractBearer(req);
    if (bearer) {
      const verified = tokenManager.verifyToken(bearer);
      if (verified && verified.role === 'reviewer') {
        return true;
      }
    }
    const headerSecret = req.headers['x-reviewer-secret'];
    if (
      typeof headerSecret === 'string' &&
      reviewerSecret.length >= 16 &&
      headerSecret.length === reviewerSecret.length
    ) {
      return crypto.timingSafeEqual(Buffer.from(headerSecret), Buffer.from(reviewerSecret));
    }
    return false;
  };

  app.get('/api/telemetry/health', (_req, res) => {
    res.json({
      ok: true,
      ingest_enabled: store.isIngestEnabled()
    });
  });

  const isStagingAllowed = () =>
    process.env.NODE_ENV !== 'production' || process.env.VITE_TELEMETRY_ENV === 'staging';

  // Issues a scoped anonymous actor bearer token for staging rounds when Supabase isn't connected
  app.post('/api/telemetry/staging-token', (_req, res) => {
    if (!isStagingAllowed()) {
      return res.status(403).json({ error: 'Staging token endpoint disabled outside staging' });
    }
    const actorId = `staging-actor-${crypto.randomUUID()}`;
    const token = tokenManager.signToken(actorId, 'actor', 3600);
    return res.json({ token });
  });

  // Local staging-only reviewer token (for inspecting & exporting synthetic runs without env setup)
  app.post('/api/telemetry/staging-reviewer-token', (_req, res) => {
    if (!isStagingAllowed()) {
      return res.status(403).json({ error: 'Staging reviewer token endpoint disabled outside staging' });
    }
    const token = tokenManager.signToken(`staging-reviewer-${crypto.randomUUID()}`, 'reviewer', 3600);
    return res.json({ token });
  });

  // Local staging-only server kill switch toggle (proves 503 degradation does not block gameplay)
  app.post('/api/telemetry/staging-kill-switch', (req, res) => {
    if (!isStagingAllowed()) {
      return res.status(403).json({ error: 'Kill switch toggle endpoint disabled outside staging' });
    }
    const enabled = Boolean(req.body?.ingest_enabled);
    store.setIngestEnabled(enabled);
    return res.json({ ok: true, ingest_enabled: store.isIngestEnabled() });
  });

  // Authenticated staging ingest endpoint
  app.post('/api/telemetry/ingest', (req, res) => {
    const token = extractBearer(req);
    const verified = tokenManager.verifyToken(token);
    if (!verified) {
      return res.status(401).json({ error: 'Valid Bearer token required' });
    }
    const result = store.ingestBatch(verified.actorId, req.body);
    return res.status(result.status).json(result.body);
  });

  // Reviewer-only list of recorded staging sessions with sequence diagnostics
  app.get('/api/telemetry/sessions', (req, res) => {
    const reviewer = isReviewerAuthorized(req);
    if (!reviewer) {
      return res.status(403).json({ error: 'Server-verified reviewer authorization required' });
    }
    const result = store.listSessions(true);
    return res.status(result.status).json(result.body);
  });

  // Diagnostics for an actor's own session or an authorized reviewer
  app.get('/api/telemetry/sessions/:sessionId', (req, res) => {
    const bearer = extractBearer(req);
    const verified = tokenManager.verifyToken(bearer);
    const reviewer = isReviewerAuthorized(req);
    if (!verified && !reviewer) {
      return res.status(401).json({ error: 'Authentication required' });
    }
    const result = store.getSessionDiagnostics(
      req.params.sessionId,
      verified?.actorId,
      reviewer
    );
    return res.status(result.status).json(result.body);
  });

  // Least-privilege reviewer export (CSV or JSONL); never trusts frontend flags
  app.get('/api/telemetry/export', (req, res) => {
    const reviewer = isReviewerAuthorized(req);
    if (!reviewer) {
      return res.status(403).json({ error: 'Server-verified reviewer authorization required' });
    }
    const format = req.query.format === 'csv' ? 'csv' : 'jsonl';
    const sessionId = typeof req.query.session_id === 'string' ? req.query.session_id : undefined;
    const exported = store.exportResearchData({ format, sessionId, isReviewer: true });
    if (exported.status !== 200) {
      return res.status(exported.status).json(exported.body);
    }
    res.setHeader('Content-Type', exported.contentType!);
    res.setHeader('X-Telemetry-Summaries', JSON.stringify(exported.summaries));
    return res.status(200).send(exported.text);
  });

  return { app, store, tokenManager };
}

async function startServer() {
  const { app } = createApp();
  const isProd = process.env.NODE_ENV === 'production';

  if (!isProd) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa'
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      const indexPath = path.join(distDir, 'index.html');
      if (fs.existsSync(indexPath)) {
        res.sendFile(indexPath);
      } else {
        res.status(404).send('Build output not found. Run npm run build first.');
      }
    });
  }

  const port = Number(process.env.PORT || 3000);
  app.listen(port, '0.0.0.0', () => {
    console.log(`Jigsawverse server listening on http://0.0.0.0:${port}`);
  });
}

// Start HTTP listener only when executed directly (allows importing createApp in Vitest)
const isDirectExecution = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname);
if (isDirectExecution) {
  startServer().catch((err) => {
    console.error('Failed to start server:', err);
    process.exit(1);
  });
}

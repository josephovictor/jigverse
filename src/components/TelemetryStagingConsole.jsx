import { useState, useEffect, useCallback } from 'react';
import {
  ArrowLeft,
  Play,
  FlaskConical,
  ShieldCheck,
  Download,
  RefreshCw,
  Power,
  CheckCircle2,
  XCircle,
  AlertTriangle
} from 'lucide-react';
import {
  runPinned5x5FixtureOverHttp,
  runReliabilityDrillsOverHttp
} from '../lib/telemetry/syntheticFixture';

const TelemetryStagingConsole = ({
  initialSessionId = null,
  onLaunchSyntheticRound,
  onBack
}) => {
  const [reviewerToken, setReviewerToken] = useState(null);
  const [ingestEnabled, setIngestEnabled] = useState(true);
  const [sessions, setSessions] = useState([]);
  const [selectedSessionId, setSelectedSessionId] = useState(initialSessionId);
  const [sessionRows, setSessionRows] = useState([]);
  const [sessionDiag, setSessionDiag] = useState(null);
  const [fixtureResult, setFixtureResult] = useState(null);
  const [drillResults, setDrillResults] = useState(null);
  const [busyAction, setBusyAction] = useState(null);
  const [notice, setNotice] = useState(null);

  const ensureReviewerToken = useCallback(async () => {
    if (reviewerToken) return reviewerToken;
    const res = await fetch('/api/telemetry/staging-reviewer-token', { method: 'POST' });
    if (!res.ok) throw new Error('Staging reviewer token unavailable');
    const data = await res.json();
    setReviewerToken(data.token);
    return data.token;
  }, [reviewerToken]);

  const refreshHealth = useCallback(async () => {
    try {
      const res = await fetch('/api/telemetry/health');
      if (res.ok) {
        const data = await res.json();
        setIngestEnabled(Boolean(data.ingest_enabled));
      }
    } catch {
      // leave previous state
    }
  }, []);

  const refreshSessions = useCallback(async (tokenOverride = null, focusId = null) => {
    try {
      const token = tokenOverride || (await ensureReviewerToken());
      const res = await fetch('/api/telemetry/sessions', {
        headers: { Authorization: `Bearer ${token}` }
      });
      if (!res.ok) return;
      const data = await res.json();
      const list = data.sessions || [];
      setSessions(list);
      const nextId = focusId || selectedSessionId || list[0]?.session_id || null;
      if (nextId) {
        setSelectedSessionId(nextId);
      }
    } catch {
      // non-blocking
    }
  }, [ensureReviewerToken, selectedSessionId]);

  const loadSessionDetail = useCallback(async (sessionId, tokenOverride = null) => {
    if (!sessionId) {
      setSessionRows([]);
      setSessionDiag(null);
      return;
    }
    try {
      const token = tokenOverride || (await ensureReviewerToken());
      const [diagRes, expRes] = await Promise.all([
        fetch(`/api/telemetry/sessions/${sessionId}`, {
          headers: { Authorization: `Bearer ${token}` }
        }),
        fetch(`/api/telemetry/export?format=jsonl&session_id=${sessionId}`, {
          headers: { Authorization: `Bearer ${token}` }
        })
      ]);
      if (diagRes.ok) {
        setSessionDiag(await diagRes.json());
      }
      if (expRes.ok) {
        const text = await expRes.text();
        const rows = text
          ? text.split('\n').filter(Boolean).map((line) => JSON.parse(line))
          : [];
        setSessionRows(rows);
      }
    } catch {
      // non-blocking
    }
  }, [ensureReviewerToken]);

  useEffect(() => {
    let active = true;
    const init = async () => {
      await refreshHealth();
      try {
        const token = await ensureReviewerToken();
        if (active) {
          await refreshSessions(token, initialSessionId);
        }
      } catch (err) {
        if (active) setNotice({ type: 'error', text: err.message });
      }
    };
    init();
    return () => {
      active = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (selectedSessionId && reviewerToken) {
      loadSessionDetail(selectedSessionId, reviewerToken);
    }
  }, [selectedSessionId, reviewerToken, loadSessionDetail]);

  const handleToggleKillSwitch = async () => {
    setBusyAction('killswitch');
    setNotice(null);
    try {
      const next = !ingestEnabled;
      const res = await fetch('/api/telemetry/staging-kill-switch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ingest_enabled: next })
      });
      if (!res.ok) throw new Error('Could not toggle server kill switch');
      const data = await res.json();
      setIngestEnabled(Boolean(data.ingest_enabled));
      setNotice({
        type: data.ingest_enabled ? 'ok' : 'warn',
        text: data.ingest_enabled
          ? 'Staging ingestion enabled (accepting validated batches).'
          : 'Server kill switch OFF (ingest returns HTTP 503; gameplay still runs uninterrupted).'
      });
    } catch (err) {
      setNotice({ type: 'error', text: err.message });
    } finally {
      setBusyAction(null);
    }
  };

  const handleRunFixture = async () => {
    setBusyAction('fixture');
    setNotice(null);
    try {
      const token = await ensureReviewerToken();
      const res = await runPinned5x5FixtureOverHttp(token);
      setFixtureResult(res);
      await refreshSessions(token, res.ingestStatus === 200 ? res.sessionId : null);
      if (res.ingestStatus === 200) {
        await loadSessionDetail(res.sessionId, token);
      }
      setNotice({
        type: res.ok ? 'ok' : res.ingestStatus === 503 ? 'warn' : 'error',
        text: res.message || (res.ok
          ? `Pinned 5×5 fixture verified (${res.eventCount} sanitized events stored locally).`
          : 'One or more fixture checks did not match expected counts.')
      });
    } catch (err) {
      setNotice({ type: 'error', text: err.message });
    } finally {
      setBusyAction(null);
    }
  };

  const handleRunDrills = async () => {
    setBusyAction('drills');
    setNotice(null);
    try {
      const token = await ensureReviewerToken();
      const res = await runReliabilityDrillsOverHttp();
      setDrillResults(res);
      await refreshSessions(token);
      const passed = res.filter((d) => d.pass).length;
      setNotice({
        type: passed === res.length ? 'ok' : 'warn',
        text: `Reliability & security drills: ${passed}/${res.length} passed against the local server.`
      });
    } catch (err) {
      setNotice({ type: 'error', text: err.message });
    } finally {
      setBusyAction(null);
    }
  };

  const handleExportDownload = async (format) => {
    setBusyAction(`export-${format}`);
    setNotice(null);
    try {
      const token = await ensureReviewerToken();
      const query = new URLSearchParams({ format });
      if (selectedSessionId) query.set('session_id', selectedSessionId);
      const res = await fetch(`/api/telemetry/export?${query.toString()}`, {
        headers: { Authorization: `Bearer ${token}` }
      });
      if (!res.ok) throw new Error(`Export failed (HTTP ${res.status})`);
      const content = await res.text();
      const blob = new Blob([content], {
        type: format === 'csv' ? 'text/csv;charset=utf-8' : 'application/x-ndjson;charset=utf-8'
      });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `jigsawverse-telemetry-${selectedSessionId ? selectedSessionId.slice(0, 8) : 'all'}.${format}`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      setNotice({ type: 'ok', text: `Downloaded sanitized ${format.toUpperCase()} export.` });
    } catch (err) {
      setNotice({ type: 'error', text: err.message });
    } finally {
      setBusyAction(null);
    }
  };

  return (
    <div className="max-w-6xl mx-auto space-y-6">
      {/* Top Bar */}
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <button
            onClick={onBack}
            className="flex items-center gap-2 text-purple-300 hover:text-white transition-colors text-sm mb-2"
          >
            <ArrowLeft className="w-4 h-4" />
            Back to Menu
          </button>
          <h2 className="text-2xl sm:text-3xl font-bold text-white">
            Local Staging Telemetry Lab
          </h2>
          <p className="text-purple-200/80 text-sm mt-1">
            Run 2D Assemble v0.1 telemetry locally with fictional 5×5 data—no environment variables required yet.
          </p>
        </div>

        <button
          onClick={handleToggleKillSwitch}
          disabled={busyAction !== null}
          className={`flex items-center gap-2 px-4 py-2.5 rounded-xl font-semibold text-sm border transition-all active:scale-95 ${
            ingestEnabled
              ? 'bg-emerald-500/15 border-emerald-400/40 text-emerald-200 hover:bg-emerald-500/25'
              : 'bg-red-500/15 border-red-400/40 text-red-200 hover:bg-red-500/25'
          }`}
        >
          <Power className="w-4 h-4" />
          <span>Server Ingest: {ingestEnabled ? 'ON' : 'OFF (503)'}</span>
        </button>
      </div>

      {notice && (
        <div
          className={`rounded-xl px-4 py-3 text-sm border flex items-center gap-2.5 ${
            notice.type === 'ok'
              ? 'bg-emerald-500/15 border-emerald-400/30 text-emerald-200'
              : notice.type === 'warn'
                ? 'bg-amber-500/15 border-amber-400/30 text-amber-200'
                : 'bg-red-500/15 border-red-400/30 text-red-200'
          }`}
        >
          {notice.type === 'ok' ? (
            <CheckCircle2 className="w-4 h-4 flex-shrink-0" />
          ) : notice.type === 'warn' ? (
            <AlertTriangle className="w-4 h-4 flex-shrink-0" />
          ) : (
            <XCircle className="w-4 h-4 flex-shrink-0" />
          )}
          <span>{notice.text}</span>
        </div>
      )}

      {/* Primary Local Workflows */}
      <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
        <div className="bg-slate-900/70 backdrop-blur-md rounded-2xl p-5 border border-purple-500/25 flex flex-col justify-between gap-4">
          <div>
            <div className="w-10 h-10 rounded-xl bg-cyan-500/20 flex items-center justify-center mb-3">
              <Play className="w-5 h-5 text-cyan-300" />
            </div>
            <h3 className="text-white font-semibold text-lg mb-1">Play Live 5×5 Round</h3>
            <p className="text-slate-300 text-sm">
              Opens the real Phaser 2D Assemble board with a fictional geometric fixture and live staging telemetry enabled.
            </p>
          </div>
          <button
            onClick={onLaunchSyntheticRound}
            disabled={busyAction !== null}
            className="w-full py-2.5 rounded-xl bg-cyan-600 hover:bg-cyan-500 text-white font-semibold text-sm transition-all active:scale-95"
          >
            Start Synthetic Round
          </button>
        </div>

        <div className="bg-slate-900/70 backdrop-blur-md rounded-2xl p-5 border border-purple-500/25 flex flex-col justify-between gap-4">
          <div>
            <div className="w-10 h-10 rounded-xl bg-emerald-500/20 flex items-center justify-center mb-3">
              <FlaskConical className="w-5 h-5 text-emerald-300" />
            </div>
            <h3 className="text-white font-semibold text-lg mb-1">Run Pinned 5×5 Fixture</h3>
            <p className="text-slate-300 text-sm">
              Replays the exact assignment sequence (1 wrong drop, 1 reject, 20% return, 16-cell 60% milestone, 1 hint, completion).
            </p>
          </div>
          <button
            onClick={handleRunFixture}
            disabled={busyAction !== null}
            className="w-full py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white font-semibold text-sm transition-all active:scale-95 flex items-center justify-center gap-2"
          >
            {busyAction === 'fixture' && <RefreshCw className="w-4 h-4 animate-spin" />}
            Verify Fixture Counts
          </button>
        </div>

        <div className="bg-slate-900/70 backdrop-blur-md rounded-2xl p-5 border border-purple-500/25 flex flex-col justify-between gap-4">
          <div>
            <div className="w-10 h-10 rounded-xl bg-purple-500/20 flex items-center justify-center mb-3">
              <ShieldCheck className="w-5 h-5 text-purple-300" />
            </div>
            <h3 className="text-white font-semibold text-lg mb-1">Run Failure & Access Drills</h3>
            <p className="text-slate-300 text-sm">
              Tests duplicate retries, out-of-order batches, missing sequence gaps, cross-actor 403s, and forbidden field rejection.
            </p>
          </div>
          <button
            onClick={handleRunDrills}
            disabled={busyAction !== null}
            className="w-full py-2.5 rounded-xl bg-purple-600 hover:bg-purple-500 text-white font-semibold text-sm transition-all active:scale-95 flex items-center justify-center gap-2"
          >
            {busyAction === 'drills' && <RefreshCw className="w-4 h-4 animate-spin" />}
            Run Security Drills
          </button>
        </div>
      </div>

      {/* Fixture Verification Results */}
      {fixtureResult && fixtureResult.checks?.length > 0 && (
        <div className="bg-slate-900/70 backdrop-blur-md rounded-2xl p-5 border border-slate-700/80">
          <div className="flex flex-wrap items-center justify-between gap-2 mb-4">
            <h3 className="text-white font-semibold text-lg">Pinned 5×5 Fixture: Expected vs. Observed</h3>
            <span className="text-xs font-mono text-slate-300">
              session: {fixtureResult.sessionId.slice(0, 13)}…
            </span>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
            {fixtureResult.checks.map((check) => (
              <div
                key={check.label}
                className="bg-slate-800/70 rounded-xl p-3 border border-slate-700/70"
              >
                <div className="flex items-center justify-between gap-2 mb-1">
                  <span className="text-xs text-slate-300">{check.label}</span>
                  {check.pass ? (
                    <CheckCircle2 className="w-4 h-4 text-emerald-400 flex-shrink-0" />
                  ) : (
                    <XCircle className="w-4 h-4 text-red-400 flex-shrink-0" />
                  )}
                </div>
                <div className="text-sm font-semibold text-white">
                  Observed: {check.observed}
                </div>
                <div className="text-xs text-slate-400">Expected: {check.expected}</div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Reliability & Security Drill Results */}
      {drillResults && (
        <div className="bg-slate-900/70 backdrop-blur-md rounded-2xl p-5 border border-slate-700/80">
          <h3 className="text-white font-semibold text-lg mb-4">Reliability & Security Drill Results</h3>
          <div className="space-y-2.5">
            {drillResults.map((drill) => (
              <div
                key={drill.name}
                className="bg-slate-800/70 rounded-xl px-4 py-3 border border-slate-700/70 flex flex-col sm:flex-row sm:items-center justify-between gap-2"
              >
                <div className="flex items-start gap-2.5">
                  {drill.pass ? (
                    <CheckCircle2 className="w-4 h-4 text-emerald-400 mt-0.5 flex-shrink-0" />
                  ) : (
                    <XCircle className="w-4 h-4 text-red-400 mt-0.5 flex-shrink-0" />
                  )}
                  <div>
                    <div className="text-sm font-semibold text-white">{drill.name}</div>
                    <div className="text-xs text-slate-300">{drill.detail}</div>
                  </div>
                </div>
                <span className={`text-xs font-semibold ${drill.pass ? 'text-emerald-300' : 'text-red-300'}`}>
                  {drill.pass ? 'PASS' : 'FAIL'}
                </span>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Recorded Sessions & Sanitized Export */}
      <div className="bg-slate-900/70 backdrop-blur-md rounded-2xl p-5 border border-slate-700/80">
        <div className="flex flex-wrap items-center justify-between gap-3 mb-4">
          <div>
            <h3 className="text-white font-semibold text-lg">Stored Staging Sessions & Research Export</h3>
            <p className="text-xs text-slate-400">
              In-memory local staging store. Actor IDs, raw tile IDs, answers, and scores are excluded from every export.
            </p>
          </div>
          <div className="flex items-center gap-2">
            <button
              onClick={() => refreshSessions()}
              className="px-3 py-2 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-medium border border-slate-700 flex items-center gap-1.5"
            >
              <RefreshCw className="w-3.5 h-3.5" />
              Refresh
            </button>
            <button
              onClick={() => handleExportDownload('jsonl')}
              disabled={sessions.length === 0 || busyAction !== null}
              className="px-3 py-2 rounded-lg bg-purple-600/80 hover:bg-purple-500 disabled:opacity-40 text-white text-xs font-medium flex items-center gap-1.5"
            >
              <Download className="w-3.5 h-3.5" />
              Export JSONL
            </button>
            <button
              onClick={() => handleExportDownload('csv')}
              disabled={sessions.length === 0 || busyAction !== null}
              className="px-3 py-2 rounded-lg bg-cyan-600/80 hover:bg-cyan-500 disabled:opacity-40 text-white text-xs font-medium flex items-center gap-1.5"
            >
              <Download className="w-3.5 h-3.5" />
              Export CSV
            </button>
          </div>
        </div>

        {sessions.length === 0 ? (
          <div className="text-center py-10 text-slate-400 text-sm border border-dashed border-slate-700 rounded-xl">
            No staging sessions recorded yet. Start a synthetic 5×5 round or click Verify Fixture Counts above.
          </div>
        ) : (
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
            {/* Session list */}
            <div className="lg:col-span-4 space-y-2 max-h-[360px] overflow-y-auto pr-1">
              {sessions.map((s) => {
                const active = s.session_id === selectedSessionId;
                return (
                  <button
                    key={s.session_id}
                    onClick={() => setSelectedSessionId(s.session_id)}
                    className={`w-full text-left rounded-xl p-3 border transition-colors ${
                      active
                        ? 'bg-purple-500/20 border-purple-400/50'
                        : 'bg-slate-800/60 border-slate-700/70 hover:bg-slate-800'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2 mb-1">
                      <span className="text-xs font-semibold text-white truncate">
                        {s.metadata?.task_catalogue_id || 'staging-session'}
                      </span>
                      <span className="text-[11px] font-mono text-slate-300">
                        {s.event_count} ev
                      </span>
                    </div>
                    <div className="text-[11px] font-mono text-slate-400 truncate mb-1">
                      {s.session_id}
                    </div>
                    <div className="flex flex-wrap gap-x-3 gap-y-0.5 text-[11px]">
                      <span className={s.completion_status === 'incomplete_unknown' ? 'text-amber-300' : 'text-emerald-300'}>
                        {s.completion_status}
                      </span>
                      {s.has_sequence_gaps && (
                        <span className="text-red-300">
                          gaps: [{s.missing_sequences.join(',')}]
                        </span>
                      )}
                      {s.out_of_order_count > 0 && (
                        <span className="text-amber-300">
                          out-of-order: {s.out_of_order_count}
                        </span>
                      )}
                    </div>
                  </button>
                );
              })}
            </div>

            {/* Session event stream */}
            <div className="lg:col-span-8 bg-slate-950/60 rounded-xl border border-slate-800 overflow-hidden">
              {sessionDiag && (
                <div className="px-4 py-2.5 bg-slate-800/70 border-b border-slate-700/70 flex flex-wrap gap-x-5 gap-y-1 text-xs text-slate-300">
                  <span>Board: <strong className="text-white">{sessionDiag.metadata?.board_size}</strong></span>
                  <span>Renderer: <strong className="text-white">{sessionDiag.metadata?.renderer}</strong></span>
                  <span>Rules: <strong className="text-white">{sessionDiag.metadata?.rules_version}</strong></span>
                  <span>Status: <strong className="text-white">{sessionDiag.completion_status}</strong></span>
                  <span>Gaps: <strong className={sessionDiag.has_sequence_gaps ? 'text-red-300' : 'text-emerald-300'}>
                    {sessionDiag.has_sequence_gaps ? `[${sessionDiag.missing_sequences.join(', ')}]` : 'none'}
                  </strong></span>
                </div>
              )}
              <div className="overflow-x-auto max-h-[310px] overflow-y-auto">
                <table className="w-full text-left text-xs">
                  <thead className="sticky top-0 bg-slate-900 text-slate-400 border-b border-slate-800">
                    <tr>
                      <th className="px-3 py-2 font-medium">#</th>
                      <th className="px-3 py-2 font-medium">Event</th>
                      <th className="px-3 py-2 font-medium">Detail</th>
                      <th className="px-3 py-2 font-medium">Action ID</th>
                      <th className="px-3 py-2 font-medium text-right">Elapsed</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-800/80 font-mono">
                    {sessionRows.map((row) => {
                      const detail =
                        row.outcome ||
                        (row.milestone_marker ? `${row.milestone_marker} (returned ${row.system_removed_count})` : null) ||
                        row.hint_category ||
                        row.visibility_state ||
                        row.end_reason ||
                        '—';
                      return (
                        <tr key={row.event_id} className="hover:bg-slate-800/40">
                          <td className="px-3 py-2 text-slate-400">
                            {row.sequence_number}
                            {row.out_of_order && <span className="text-amber-300 ml-1" title="Arrived out of order">*</span>}
                          </td>
                          <td className="px-3 py-2 text-purple-200">{row.event_name}</td>
                          <td className="px-3 py-2 text-cyan-200">{detail}</td>
                          <td className="px-3 py-2 text-slate-400">
                            {row.action_id ? row.action_id.slice(0, 8) : '—'}
                          </td>
                          <td className="px-3 py-2 text-slate-400 text-right">{row.client_elapsed_ms} ms</td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
};

export default TelemetryStagingConsole;

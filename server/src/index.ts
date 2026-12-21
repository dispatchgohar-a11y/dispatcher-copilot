import dotenv from 'dotenv';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Fastify from 'fastify';
import cors from '@fastify/cors';
import fastifyStatic from '@fastify/static';
import websocket from '@fastify/websocket';
import { ConfigStore } from './config-store.js';
import { DeepgramStreamClient } from './deepgram-client.js';
import { GroqClient } from './groq-client.js';
import { getRecentServerErrors, logServerEvent } from './logger.js';
import { formatReadableReportTxt } from './report-generator.js';
import { BUILD_ID } from './build-info.js';
import { CallSessionEngine } from './state-machine.js';
import type { CallMode, CallOutcome, CarrierProfilesStore, EffortLogEntry, RateConfig } from './types.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.resolve(__dirname, '../../.env') });
dotenv.config();
const PWA_DIST = path.resolve(__dirname, '../../pwa/dist');

const PORT = Number(process.env.PORT || 3001);
// Localhost by default: this server holds call history, profiles and
// API-key-backed proxies — it must not be reachable from the LAN unless
// the operator explicitly sets HOST.
export const HOST = process.env.HOST || '127.0.0.1';
const DEEPGRAM_API_KEY = process.env.DEEPGRAM_API_KEY || '';
const DEEPGRAM_WS_URL = process.env.DEEPGRAM_WS_URL || 'wss://api.eu.deepgram.com/v1/listen';
const GROQ_API_KEY = process.env.GROQ_API_KEY || '';
const GROQ_BASE_URL = process.env.GROQ_BASE_URL || 'https://api.groq.com/openai/v1';
const GROQ_HARD_MODEL = process.env.GROQ_HARD_MODEL || 'openai/gpt-oss-120b';
const GROQ_FAST_MODEL = process.env.GROQ_FAST_MODEL || 'openai/gpt-oss-20b';

export async function buildApp() {
  const app = Fastify({ logger: false });
  // CORS restricted to local origins (the PWA is served same-origin;
  // Vite dev runs on localhost). Reflecting any origin let any website
  // read call history / profiles from the operator's browser.
  await app.register(cors, {
    origin: /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/,
  });
  await app.register(websocket);

  const store = new ConfigStore();
  // Template only (health/config). Every session gets groqTemplate.fork():
  // a shared singleton let one call abort another's Groq turn and leaked
  // repeat-suppression memory across calls/brokers.
  const groqTemplate = new GroqClient(GROQ_API_KEY, GROQ_BASE_URL, GROQ_HARD_MODEL, GROQ_FAST_MODEL);
  const activeSessions = new Map<string, CallSessionEngine>();
  const activeDeepgrams = new Map<string, DeepgramStreamClient>();
  const activeSockets = new Map<string, { close: () => void; readyState: number }>();
  const sessionGroqs = new Map<string, GroqClient>();
  const sessionLastSeenAt = new Map<string, number>();
  // Sessions survive a WS drop for resume, but not forever: without a TTL
  // every call leaked its engine + Groq state for the life of the process.
  const SESSION_TTL_MS = 10 * 60 * 1000;
  const touchSession = (sessionId: string) => sessionLastSeenAt.set(sessionId, Date.now());
  const expireSession = (sessionId: string) => {
    activeDeepgrams.get(sessionId)?.close();
    activeDeepgrams.delete(sessionId);
    const sock = activeSockets.get(sessionId);
    activeSockets.delete(sessionId);
    try {
      sock?.close();
    } catch {
      // ignore
    }
    sessionGroqs.get(sessionId)?.resetSessionState();
    sessionGroqs.delete(sessionId);
    activeSessions.delete(sessionId);
    sessionLastSeenAt.delete(sessionId);
  };
  const createSession = (sessionId: string | undefined, callMode: CallMode, nowOverride?: Date) => {
    const sessionGroq = groqTemplate.fork();
    const session = new CallSessionEngine(store, sessionGroq, sessionId, callMode, nowOverride);
    activeSessions.set(session.sessionId, session);
    sessionGroqs.set(session.sessionId, sessionGroq);
    touchSession(session.sessionId);
    return session;
  };
  const sessionSweep = setInterval(() => {
    const now = Date.now();
    for (const [sessionId, lastSeen] of [...sessionLastSeenAt.entries()]) {
      // A live socket means a live call, however quiet; only expire
      // disconnected/mock sessions idle past the resume window.
      if (activeSockets.has(sessionId)) continue;
      if (now - lastSeen > SESSION_TTL_MS) {
        logServerEvent('SESSION_EXPIRED', `session=${sessionId} idle>${SESSION_TTL_MS}ms — cleaned up`);
        expireSession(sessionId);
      }
    }
  }, 60 * 1000);
  sessionSweep.unref?.();

  // Serve built PWA in production
  if (fs.existsSync(PWA_DIST)) {
    await app.register(fastifyStatic, {
      root: PWA_DIST,
      prefix: '/',
      // index.html / sw.js / registerSW.js must never be HTTP-cached, or
      // UPDATE.bat builds a new screen the browser never loads (Test 44).
      setHeaders: (res, filePath) => {
        if (/(?:index\.html|sw\.js|registerSW\.js|manifest\.webmanifest)$/.test(filePath)) {
          res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
        }
      },
    });
  }

  app.get('/api/health', async (_req, reply) => {
    reply.header('Cache-Control', 'no-store, no-cache, must-revalidate');
    const deepgramConfigured = Boolean(DEEPGRAM_API_KEY && DEEPGRAM_API_KEY.trim());
    const groqConfigured = groqTemplate.isConfigured();
    // ok=true means ONLY "this server process is up" (UPDATE/Start verify
    // pid/uptime/port-owner against it). Missing API keys are a degraded
    // WARNING, not a dead server: offline/type-in still works, so ok must
    // not flip false and make the bats report a failed start/update.
    // ready/warnings carry the flag truth for whoever displays it.
    const warnings: string[] = [];
    if (!deepgramConfigured) warnings.push('DEEPGRAM_API_KEY missing — Offline/Type-In only');
    if (!groqConfigured) warnings.push('GROQ_API_KEY missing — template replies only');
    return {
      ok: true,
      build_id: BUILD_ID,
      ready: deepgramConfigured && groqConfigured,
      warnings,
      pid: process.pid,
      uptime_sec: Math.round(process.uptime()),
      started_at_iso: new Date(Date.now() - process.uptime() * 1000).toISOString(),
      deepgram_configured: deepgramConfigured,
      groq_configured: groqConfigured,
      models: groqTemplate.getModelInfo(),
      privacy: 'LOCAL_ONLY',
      recent_errors: getRecentServerErrors().slice(0, 5),
    };
  });

  app.get('/api/logs', async (_req, reply) => {
    reply.header('Cache-Control', 'no-store');
    return { recent_errors: getRecentServerErrors() };
  });

  app.get('/api/config/rates', async () => store.getRateConfig());
  app.put<{ Body: RateConfig }>('/api/config/rates', async (req) => store.saveRateConfig(req.body));

  app.get('/api/config/locations', async () => store.getLocations());

  app.get('/api/config/profiles', async () => store.getCarrierStore());
  app.put<{ Body: CarrierProfilesStore }>('/api/config/profiles', async (req) =>
    store.saveCarrierStore(req.body)
  );
  app.get('/api/agreement', async (_req, reply) => {
    const filePath = path.resolve(__dirname, '../../data/carrier-agreement.txt');
    const text = fs.existsSync(filePath) ? fs.readFileSync(filePath, 'utf-8') : '';
    reply.header('Content-Type', 'text/plain; charset=utf-8');
    return text;
  });

  app.get<{ Querystring: { q?: string } }>('/api/calls', async (req) => {
    const q = (req.query.q || '').trim().toLowerCase();
    const calls = store.getCallsHistory();
    if (!q) return calls;
    return calls.filter((c) =>
      [c.broker_name, c.broker_company, c.origin, c.destination, c.outcome]
        .join(' ')
        .toLowerCase()
        .includes(q)
    );
  });

  app.patch<{ Params: { id: string }; Body: { outcome?: CallOutcome; rate_con_received?: boolean; next_action?: string } }>(
    '/api/calls/:id',
    async (req, reply) => {
      const existing = store.getCallsHistory().find((c) => c.id === req.params.id);
      if (!existing) return reply.code(404).send({ error: 'Call report not found' });
      const updated = {
        ...existing,
        ...(req.body.outcome ? { outcome: req.body.outcome } : {}),
        ...(typeof req.body.rate_con_received === 'boolean'
          ? { rate_con_received: req.body.rate_con_received }
          : {}),
        ...(req.body.next_action ? { next_action: req.body.next_action } : {}),
      };
      return store.upsertCallReport(updated);
    }
  );

  app.get<{ Params: { id: string } }>('/api/calls/:id/report.txt', async (req, reply) => {
    const existing = store.getCallsHistory().find((c) => c.id === req.params.id);
    if (!existing) return reply.code(404).send({ error: 'Call report not found' });
    reply.header('Content-Type', 'text/plain; charset=utf-8');
    reply.header('Content-Disposition', `attachment; filename="call-report-${existing.id}.txt"`);
    return formatReadableReportTxt(existing);
  });

  app.get('/api/callbacks', async () => store.getCallbacks());
  app.patch<{ Params: { id: string }; Body: { status: 'PENDING' | 'DONE' } }>(
    '/api/callbacks/:id',
    async (req, reply) => {
      const updated = store.updateCallbackStatus(req.params.id, req.body.status);
      if (!updated) return reply.code(404).send({ error: 'Callback not found' });
      return updated;
    }
  );

  app.get('/api/carrier-leads', async () => store.getCarrierLeads());
  app.patch<{ Params: { id: string }; Body: { status?: 'ACTIVE' | 'CONVERTED' | 'PAUSED' | 'OPTED_OUT'; cadence_day?: 0 | 1 | 2 | 3 | 4 | 7 | 14 | 30; opted_out?: boolean } }>(
    '/api/carrier-leads/:id',
    async (req, reply) => {
      const updated = store.updateCarrierLead(req.params.id, req.body || {});
      if (!updated) return reply.code(404).send({ error: 'Carrier lead not found' });
      return updated;
    }
  );
  app.get('/api/refused-loads', async () => store.getRefusedLoads());
  app.get('/api/effort-log', async () => store.getEffortLog());
  app.post<{ Body: Omit<EffortLogEntry, 'id' | 'timestamp_iso'> }>('/api/effort-log', async (req) =>
    store.addEffortEntry(req.body)
  );
  app.get('/api/scorecard/weekly', async () => store.computeWeeklyScorecard());

  // Scripted/Offline turn endpoint (also used for type-in fallback & deterministic tests)
  app.post<{
    Body: {
      session_id?: string;
      action?: 'start' | 'turn' | 'repeat' | 'end';
      text?: string;
      outcome?: CallOutcome;
      call_mode?: CallMode;
      test_now_iso?: string;
    };
  }>('/api/mock-turn', async (req) => {
    const { session_id, action = 'turn', text = '', outcome, call_mode = 'BROKER', test_now_iso } = req.body || {};
    const nowOverride = test_now_iso ? new Date(test_now_iso) : undefined;
    let session = session_id ? activeSessions.get(session_id) : undefined;
    if (session && action === 'start') {
      // Restarting an id must not leak/duplicate its old DG stream, socket
      // or Groq state beside the fresh session.
      expireSession(session.sessionId);
      session = undefined;
    }
    if (!session) {
      session = createSession(session_id, call_mode, nowOverride);
      if (!DEEPGRAM_API_KEY) {
        session.setOfflineStatus(true, 'API keys not set — running local offline engine');
      }
      if (action === 'start') {
        return { directive: session.startCall() };
      }
    }
    touchSession(session.sessionId);
    if (action === 'repeat') {
      return { directive: session.repeatPrompt() };
    }
    if (action === 'end') {
      // Same settle gate as WS end_call: a pending Groq enhancement must
      // land (or be cancelled) before finalize, never after the report.
      await session.settlePendingEnhancements(3000);
      session.cancelPendingEnhancements();
      const report = session.finalizeReport(outcome);
      expireSession(session.sessionId);
      return { report };
    }
    const directive =
      (await session.handleFinalTurn(text, Date.now())) ||
      session.getLastDirective() ||
      session.repeatPrompt();
    // HTTP response is the final line for this turn (fast local answer);
    // any Groq enhancement has no push channel here and must not block it.
    return { directive: { ...directive, streaming: false } };
  });

  // Live Call WebSocket Proxy
  app.get('/ws/call', { websocket: true }, (socket, req) => {
    const url = new URL(req.url, 'http://localhost');
    const requestedSessionId = url.searchParams.get('session_id') || undefined;
    const encoding = url.searchParams.get('encoding') === 'webm' ? 'webm' : 'linear16';
    const captureMode = url.searchParams.get('mode') === 'mic_fallback' ? 'mic_fallback' : 'tab_audio';
    const rawMode = url.searchParams.get('call_mode');
    const callMode: CallMode =
      rawMode === 'CARRIER_SALES' || rawMode === 'PROBLEM' || rawMode === 'EMERGENCY' ? rawMode : 'BROKER';
    const testNowIso = url.searchParams.get('test_now_iso');
    const nowOverride = testNowIso ? new Date(testNowIso) : undefined;

    const isResumedSession = Boolean(requestedSessionId && activeSessions.has(requestedSessionId));
    let session = requestedSessionId ? activeSessions.get(requestedSessionId) : undefined;
    if (!session) {
      session = createSession(requestedSessionId, callMode, nowOverride);
    }
    touchSession(session.sessionId);
    // Duplicate-DG / duplicate-socket guard: a reconnect (or capture
    // mode/encoder change) for the same session supersedes the old
    // connection. The old DG stream and socket are closed first, so two
    // streams can never transcribe the same call into the same session.
    const prevSocket = activeSockets.get(session.sessionId);
    const prevDg = activeDeepgrams.get(session.sessionId);
    if (prevDg) {
      prevDg.close();
      activeDeepgrams.delete(session.sessionId);
    }
    if (prevSocket && prevSocket !== (socket as unknown as { close: () => void; readyState: number })) {
      try {
        prevSocket.close();
      } catch {
        // ignore
      }
    }
    activeSockets.set(session.sessionId, socket);
    let callEnded = false;
    const isCurrentConnection = () =>
      activeSockets.get(session!.sessionId) === (socket as unknown as { close: () => void; readyState: number });
    // In-flight turn processing (DG callbacks are fire-and-forget): end_call
    // must await these, or finalizeReport races the last spoken turn.
    const inFlightTurns = new Set<Promise<unknown>>();
    const trackTurn = <T,>(work: Promise<T>): Promise<T> => {
      const tracked = work.catch((err) => {
        logServerEvent('TURN_ERROR', `Turn processing failed: ${err?.message || String(err)}`, true);
        return undefined as T;
      });
      inFlightTurns.add(tracked);
      void tracked.finally(() => inFlightTurns.delete(tracked));
      return tracked;
    };
    const settleInFlightTurns = async (deadlineMs: number) => {
      const deadline = Date.now() + deadlineMs;
      while (inFlightTurns.size > 0 && Date.now() < deadline) {
        await Promise.race([
          Promise.allSettled([...inFlightTurns]),
          new Promise((r) => setTimeout(r, Math.max(0, deadline - Date.now()))),
        ]);
      }
    };

    let lastAudioAt = Date.now();
    let pendingUtteranceText = '';
    let fluxInterimText = '';
    let lastFinalEvalAt = 0;
    let lastConfiguredPatience: 'patient' | 'fast' = 'patient';
    let fluxActiveTurnIdx: number | null = null;
    let fluxTurnStartedAt = 0;
    let fluxForcedTurnIdx: number | null = null;
    // Interim partials must never freeze SAY THIS: force-flush a non-stop
    // turn after 12s (split-turn ack/bridge in the engine covers the cut).
    const CONTINUOUS_TURN_WATCHDOG_MS = 12000;
    // Stuck-turn timers: the watchdog above was only checked when a new
    // interim arrived, so a turn that went silent mid-flight (DG stall,
    // no EndOfTurn, no UtteranceEnd) froze SAY THIS forever.
    let fluxTurnTimer: NodeJS.Timeout | null = null;
    let novaPendingTimer: NodeJS.Timeout | null = null;
    let dgWasConnected = false;
    const clearTurnTimers = () => {
      if (fluxTurnTimer) clearTimeout(fluxTurnTimer);
      if (novaPendingTimer) clearTimeout(novaPendingTimer);
      fluxTurnTimer = null;
      novaPendingTimer = null;
    };
    const armFluxTurnTimer = () => {
      if (fluxTurnTimer) return; // one timer per turn, from its start
      fluxTurnTimer = setTimeout(() => {
        fluxTurnTimer = null;
        if (callEnded || !isCurrentConnection()) return;
        if (fluxActiveTurnIdx !== null && fluxForcedTurnIdx !== fluxActiveTurnIdx) {
          fluxForcedTurnIdx = fluxActiveTurnIdx;
          dg.forceEndTurn();
        }
      }, CONTINUOUS_TURN_WATCHDOG_MS);
      fluxTurnTimer.unref?.();
    };
    const armNovaPendingTimer = () => {
      if (novaPendingTimer) clearTimeout(novaPendingTimer);
      novaPendingTimer = setTimeout(() => {
        novaPendingTimer = null;
        if (callEnded || !isCurrentConnection()) return;
        if (pendingUtteranceText.trim().length > 0) {
          const toProcess = pendingUtteranceText.trim();
          pendingUtteranceText = '';
          lastFinalEvalAt = Date.now();
          void processTurn(toProcess, Date.now());
        }
      }, 2500);
      novaPendingTimer.unref?.();
    };
    // Stale DG turn state reset: after a DG drop/reconnect the new stream
    // restarts turn_index at 0; leftover flux/pending state from the dead
    // stream must not merge into (or force-flush) the new stream's turns.
    const resetDgTurnState = (flushPending: boolean) => {
      clearTurnTimers();
      fluxActiveTurnIdx = null;
      fluxTurnStartedAt = 0;
      fluxForcedTurnIdx = null;
      const pending = (pendingUtteranceText.trim() || fluxInterimText.trim());
      pendingUtteranceText = '';
      fluxInterimText = '';
      if (pending.length > 0 && flushPending && !callEnded) {
        // Speech heard before the drop (incl. Flux interim) is real:
        // process it instead of silently losing the turn.
        void processTurn(pending, Date.now());
      }
    };

    const syncStagePatience = (stage: string, force = false) => {
      const wantPatient = stage === 'DISCOVERY' || stage === 'GREETING' || stage === 'IDLE';
      const targetMode = wantPatient ? 'patient' : 'fast';
      if (force || targetMode !== lastConfiguredPatience) {
        lastConfiguredPatience = targetMode;
        dg.configureStage({
          // Was 0.85/8000 + 0.78/5000: after the speaker stopped, SAY THIS
          // could sit on the old line for seconds (tests 25/26/27).
          thresholds: wantPatient
            ? { eot_threshold: 0.8, eot_timeout_ms: 3500 }
            : { eot_threshold: 0.75, eot_timeout_ms: 2500 },
        });
      }
    };

    // Sequence guard on EVERY path: a directive stamped with an older
    // turn's sequence (late Groq enhancement) never overwrites a newer
    // turn's SAY THIS. Fast lines + enhancements share the turn sequence.
    const sendDirective = (directive: { sequence_id: number; stage: string } | null | undefined) => {
      if (!directive || callEnded || !isCurrentConnection() || socket.readyState !== 1) return;
      if (directive.sequence_id < session!.getCurrentSequenceId()) return;
      socket.send(JSON.stringify({ type: 'directive', directive }));
      syncStagePatience(directive.stage);
    };

    // Every final turn goes through here so end_call can await it and a
    // throwing turn can never become an unhandled rejection that kills
    // the socket handler / loses the report.
    const processTurn = (text: string, receivedAtMs: number, meta?: unknown) =>
      trackTurn(
        (async () => {
          touchSession(session!.sessionId);
          const directive = await session!.handleFinalTurn(
            text,
            receivedAtMs,
            (partial) => sendDirective(partial),
            meta as never
          );
          sendDirective(directive);
          return directive;
        })()
      );

    logServerEvent('WS_CALL_OPEN', `session=${session.sessionId} mode=${captureMode} call_mode=${callMode} enc=${encoding} resumed=${isResumedSession}`);
    const dg = new DeepgramStreamClient(
      DEEPGRAM_API_KEY,
      DEEPGRAM_WS_URL,
      encoding,
      {
        onStatus: (st) => {
          if (!isCurrentConnection()) return;
          if (st.connected && !dgWasConnected) {
            resetDgTurnState(false);
          } else if (!st.connected && dgWasConnected) {
            resetDgTurnState(true);
          }
          dgWasConnected = st.connected;
          session!.setOfflineStatus(st.offline, st.reason);
          if (socket.readyState === 1) {
            socket.send(
              JSON.stringify({
                type: 'status',
                offline_mode: st.offline,
                reconnecting: st.reconnecting,
                offline_reason: st.reason,
                retry_in_sec: st.retry_in_sec ?? null,
                deepgram_connected: st.connected,
                stt_engine: st.engine,
              })
            );
          }
        },
        onStartOfTurn: ({ text, turnIndex, receivedAtMs }) => {
          if (!isCurrentConnection()) return;
          if (fluxActiveTurnIdx !== turnIndex) {
            fluxActiveTurnIdx = turnIndex;
            fluxTurnStartedAt = receivedAtMs;
            fluxForcedTurnIdx = null;
            if (fluxTurnTimer) clearTimeout(fluxTurnTimer);
            fluxTurnTimer = null;
          }
          armFluxTurnTimer();
          if (text?.trim()) fluxInterimText = text.trim();
          if (captureMode === 'mic_fallback' && session!.isReadAloudEcho(text)) return;
          if (text && text.trim().length > 0 && socket.readyState === 1) {
            socket.send(JSON.stringify({ type: 'broker_speaking', text: text.trim() }));
          }
          session!.handleInterim(text, receivedAtMs);
        },
        onEndOfTurn: async ({ text, turnIndex, sequenceId, trigger, confidence, receivedAtMs }) => {
          if (!isCurrentConnection()) return;
          fluxInterimText = '';
          fluxActiveTurnIdx = null;
          fluxTurnStartedAt = 0;
          fluxForcedTurnIdx = null;
          if (fluxTurnTimer) clearTimeout(fluxTurnTimer);
          fluxTurnTimer = null;
          if (captureMode === 'mic_fallback' && session!.isReadAloudEcho(text)) {
            if (socket.readyState === 1) {
              socket.send(JSON.stringify({ type: 'echo_filtered', text }));
            }
            return;
          }

          if (socket.readyState === 1) {
            socket.send(
              JSON.stringify({
                type: 'transcript',
                text,
                is_final: true,
                turn_index: turnIndex,
                sequence_id: sequenceId,
                trigger,
                confidence,
              })
            );
          }

          // Fast line + Groq enhancement arrive via the partial callback;
          // the returned directive (template turns) goes through the same
          // sequence guard. Null = backchannel or already pushed.
          await processTurn(text, receivedAtMs, { turnIndex, sequenceId, trigger, confidence });
        },
        onTranscript: async ({ text, isFinal, speechFinal, turnIndex, receivedAtMs }) => {
          if (!isCurrentConnection()) return;
          // Speakerphone Mic Mode: Echo Gate filters out dispatcher reading SAY THIS aloud
          if (captureMode === 'mic_fallback' && session!.isReadAloudEcho(text)) {
            if (socket.readyState === 1) {
              socket.send(JSON.stringify({ type: 'echo_filtered', text }));
            }
            if (speechFinal) pendingUtteranceText = '';
            return;
          }

          // Partials / Flux Update: LIVE CAPTIONS ONLY — never reasoned from!
          if (!isFinal) {
            if (typeof turnIndex === 'number') {
              if (fluxActiveTurnIdx !== turnIndex) {
                fluxActiveTurnIdx = turnIndex;
                fluxTurnStartedAt = receivedAtMs;
                fluxForcedTurnIdx = null;
                if (fluxTurnTimer) clearTimeout(fluxTurnTimer);
                fluxTurnTimer = null;
              }
              armFluxTurnTimer();
              if (
                fluxTurnStartedAt > 0 &&
                receivedAtMs - fluxTurnStartedAt >= CONTINUOUS_TURN_WATCHDOG_MS &&
                fluxForcedTurnIdx !== turnIndex
              ) {
                // Non-stop monologue safeguard (0ms pauses >28s): force semantic flush so SAY THIS never freezes
                fluxForcedTurnIdx = turnIndex;
                dg.forceEndTurn();
              }
            }
            if (typeof turnIndex === 'number' && text.trim()) fluxInterimText = text.trim();
            const combinedInterim = `${pendingUtteranceText} ${text}`.trim();
            if (socket.readyState === 1) {
              socket.send(JSON.stringify({ type: 'transcript', text: combinedInterim, is_final: false }));
            }
            return;
          }

          // Nova-3 fallback path (when encoding === 'webm' or Flux unavailable): buffer fragments cleanly
          pendingUtteranceText = `${pendingUtteranceText} ${text}`.trim();
          if (captureMode === 'mic_fallback' && session!.isReadAloudEcho(pendingUtteranceText)) {
            if (socket.readyState === 1) {
              socket.send(JSON.stringify({ type: 'echo_filtered', text: pendingUtteranceText }));
            }
            pendingUtteranceText = '';
            return;
          }

          if (socket.readyState === 1) {
            socket.send(JSON.stringify({ type: 'transcript', text: pendingUtteranceText, is_final: true }));
          }

          armNovaPendingTimer();
          const wordCount = pendingUtteranceText.split(/\s+/).length;
          const shouldFlushFallback =
            speechFinal ||
            (wordCount >= 14 && receivedAtMs - lastFinalEvalAt >= 1500);

          if (shouldFlushFallback) {
            if (novaPendingTimer) clearTimeout(novaPendingTimer);
            novaPendingTimer = null;
            const toProcess = pendingUtteranceText;
            pendingUtteranceText = '';
            lastFinalEvalAt = receivedAtMs;
            await processTurn(toProcess, receivedAtMs);
          }
        },
        onUtteranceEnd: async (receivedAtMs) => {
          if (!isCurrentConnection()) return;
          if (novaPendingTimer) clearTimeout(novaPendingTimer);
          novaPendingTimer = null;
          if (pendingUtteranceText.trim().length > 0) {
            const toProcess = pendingUtteranceText.trim();
            pendingUtteranceText = '';
            lastFinalEvalAt = receivedAtMs;
            await processTurn(toProcess, receivedAtMs);
          }
        },
      },
      {
        preferredEngine: process.env.DEEPGRAM_STT_MODE === 'nova3' ? 'nova3' : 'flux',
        carrierMc: store.getActiveProfile()?.mc_number,
      }
    );

    activeDeepgrams.set(session.sessionId, dg);
    const initialDir = isResumedSession ? (session.getLastDirective() || session.startCall()) : session.startCall();
    // Force-apply current stage thresholds to the fresh DG socket (stored
    // by the DG client and reapplied on open + every internal reconnect).
    syncStagePatience(initialDir.stage, true);
    dg.connect();
    if (socket.readyState === 1) {
      socket.send(JSON.stringify({ type: 'directive', directive: initialDir }));
    }

    socket.on('message', async (raw, isBinary) => {
      // A superseded socket (reconnect / capture-mode change) must not feed
      // audio, turns or an end_call into the live connection's session.
      if (!isCurrentConnection()) return;
      if (isBinary) {
        if (callEnded) return;
        lastAudioAt = Date.now();
        touchSession(session!.sessionId);
        const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw as ArrayBuffer);
        dg.sendAudio(buf);
        return;
      }

      let msg: { type?: string; text?: string; outcome?: CallOutcome; rate_con_received?: boolean };
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        return; // malformed control message
      }
      try {
        touchSession(session!.sessionId);
        if (msg.type === 'text_turn' && typeof msg.text === 'string') {
          if (!callEnded) await processTurn(msg.text, Date.now());
        } else if (msg.type === 'repeat') {
          if (!callEnded && socket.readyState === 1) {
            socket.send(JSON.stringify({ type: 'directive', directive: session!.repeatPrompt() }));
          }
        } else if (msg.type === 'end_call') {
          if (callEnded) return;
          // Ack BEFORE the flush/settle work: the PWA now knows a server
          // report is pending and must not invent an offline-guess report
          // while it waits (its timeout is longer than this settle path).
          if (socket.readyState === 1) {
            socket.send(JSON.stringify({ type: 'end_call_ack', session_id: session!.sessionId }));
          }
          let reportSent = false;
          try {
            // ForceEndTurn before CloseStream so the very last spoken turn
            // enters the report — then AWAIT that turn's processing (the DG
            // callback is fire-and-forget; flushing alone races finalize).
            clearTurnTimers();
            await dg.flushActiveTurn(600);
            await settleInFlightTurns(3000);
            if (pendingUtteranceText.trim().length > 0 || fluxInterimText.trim().length > 0) {
              const pending = (pendingUtteranceText.trim() || fluxInterimText.trim());
              pendingUtteranceText = '';
              fluxInterimText = '';
              await processTurn(pending, Date.now());
              await settleInFlightTurns(1000);
            }
            // groqEnhance returns null immediately, so in-flight turns do
            // NOT cover it: settle enhancements explicitly (bounded by
            // their 2600ms deadline), then close the gate BEFORE finalize
            // so no late enhancement can swap SAY THIS after the report.
            await session!.settlePendingEnhancements(3000);
            callEnded = true;
            session!.cancelPendingEnhancements();
            sessionGroqs.get(session!.sessionId)?.abortPending();
            const report = session!.finalizeReport(msg.outcome, Boolean(msg.rate_con_received));
            if (socket.readyState === 1) {
              socket.send(JSON.stringify({ type: 'call_report', report }));
              reportSent = true;
            }
          } catch (err: any) {
            logServerEvent('END_CALL_ERROR', `end_call failed: ${err?.message || String(err)}`, true);
            if (!reportSent) {
              // Still deliver a report rather than leaving the PWA hanging.
              try {
                const report = session!.finalizeReport(msg.outcome, Boolean(msg.rate_con_received));
                callEnded = true;
                if (socket.readyState === 1) {
                  socket.send(JSON.stringify({ type: 'call_report', report }));
                }
              } catch {
                callEnded = true;
              }
            }
          } finally {
            callEnded = true;
            // Identity-checked cleanup: never delete a newer connection's
            // session/DG/socket that reused this session id.
            if (isCurrentConnection()) {
              expireSession(session!.sessionId);
            } else {
              dg.close();
            }
          }
        } else if (msg.type === 'ping') {
          if (socket.readyState === 1) {
            socket.send(JSON.stringify({ type: 'pong', ts: Date.now(), last_audio_age_ms: Date.now() - lastAudioAt }));
          }
        }
      } catch (err: any) {
        logServerEvent('WS_MESSAGE_ERROR', `Control message failed: ${err?.message || String(err)}`, true);
      }
    });

    socket.on('close', () => {
      clearTurnTimers();
      if (!isCurrentConnection()) {
        // Superseded socket closing: its DG was already closed when the new
        // connection took over; touch nothing belonging to the new one.
        dg.close();
        return;
      }
      activeSockets.delete(session!.sessionId);
      if (activeDeepgrams.get(session!.sessionId) === dg) {
        activeDeepgrams.delete(session!.sessionId);
      }
      dg.close();
      // Session kept for resume; TTL sweep expires it if never resumed.
      touchSession(session!.sessionId);
    });
  });

  // Loopback-only diagnostic endpoint for live reconnect verification
  app.post('/api/debug/drop-deepgram', async (req, reply) => {
    const ip = req.ip || '';
    if (!/^(127\.0\.0\.1|::1|::ffff:127\.0\.0\.1)$/.test(ip)) {
      reply.code(403);
      return { ok: false, error: 'Loopback only' };
    }
    let dropped = 0;
    for (const dgClient of activeDeepgrams.values()) {
      if (dgClient.simulateMidCallDrop('Simulated DNS/network drop')) dropped += 1;
    }
    return { ok: true, dropped };
  });

  return app;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const app = await buildApp();
  await app.listen({ port: PORT, host: HOST });
  console.log(`Live Call Copilot ready at http://localhost:${PORT} (bound ${HOST}:${PORT})`);
}

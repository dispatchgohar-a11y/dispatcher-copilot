import React, { useCallback, useEffect, useRef, useState } from 'react';
import { History, PhoneCall, Settings } from 'lucide-react';
import { AudioCaptureManager, type CaptureMode, type CaptureStatus } from './audio/capture-manager';
import { CopilotTtsSpeaker } from './audio/tts-speaker';
import { HistoryScreen } from './components/HistoryScreen';
import { LiveScreen } from './components/LiveScreen';
import { PostCallModal } from './components/PostCallModal';
import { ProfileConfigScreen } from './components/ProfileConfigScreen';
import { evaluateOfflineBrowserTurn, resetOfflineSeqForSession } from './offline-engine';
import { acceptServerSequence, isBrokerStillSpeaking, mergeCallReports, shouldArchivePrevious, shouldDropAudioChunk } from './call-infra';
import type {
  CallbackReminder,
  CallMode,
  CallOutcome,
  CallReport,
  CarrierFollowUpRecord,
  CarrierProfilesStore,
  CopilotDirective,
  EffortLogEntry,
  RateConfig,
  RefusedLoadEntry,
  SayHistoryItem,
  WeeklyScorecard,
} from './types';

type TabView = 'live' | 'history' | 'config';

const LS_CALLS_KEY = 'copilot_local_calls_v1';
const LS_TTS_MUTED_KEY = 'copilot_tts_muted_v1';

export function App() {
  const [tab, setTab] = useState<TabView>('live');
  const [callActive, setCallActive] = useState(false);
  const [callMode, setCallMode] = useState<CallMode>('BROKER');
  const [captureMode, setCaptureMode] = useState<CaptureMode>('tab_audio');
  const [captureStatus, setCaptureStatus] = useState<CaptureStatus>({
    state: 'idle',
    mode: 'tab_audio',
    encoder: 'linear16',
    userSpeaking: false,
    message: null,
  });

  const [directive, setDirective] = useState<CopilotDirective | null>(null);
  const [sayHistory, setSayHistory] = useState<SayHistoryItem[]>([]);
  const [liveTranscript, setLiveTranscript] = useState('');
  const [audioLostBanner, setAudioLostBanner] = useState<string | null>(null);
  const [echoFilteredNotice, setEchoFilteredNotice] = useState<string | null>(null);
  const [activeReport, setActiveReport] = useState<CallReport | null>(null);
  const [calls, setCalls] = useState<CallReport[]>([]);
  const [callbacks, setCallbacks] = useState<CallbackReminder[]>([]);
  const [carrierLeads, setCarrierLeads] = useState<CarrierFollowUpRecord[]>([]);
  const [effortLog, setEffortLog] = useState<EffortLogEntry[]>([]);
  const [refusedLoads, setRefusedLoads] = useState<RefusedLoadEntry[]>([]);
  const [weeklyScorecard, setWeeklyScorecard] = useState<WeeklyScorecard | null>(null);
  const [profileStore, setProfileStore] = useState<CarrierProfilesStore | null>(null);
  const [rateConfig, setRateConfig] = useState<RateConfig | null>(null);
  const [ttsMuted, setTtsMuted] = useState<boolean>(() => {
    try {
      return localStorage.getItem(LS_TTS_MUTED_KEY) === 'true';
    } catch {
      return false;
    }
  });
  const [ttsSpeaking, setTtsSpeaking] = useState(false);

  const wsRef = useRef<WebSocket | null>(null);
  const captureRef = useRef<AudioCaptureManager | null>(null);
  const ttsSpeakerRef = useRef<CopilotTtsSpeaker | null>(null);
  const ttsMutedRef = useRef(ttsMuted);
  const lastSpokenKeyRef = useRef('');
  // One spoken line per turn: a second, different final line for the same
  // turn (Groq enhancement after the fast line was spoken, reconnect
  // re-send) must not be spoken over the first.
  const spokenTurnsRef = useRef<Set<string>>(new Set());
  const repeatSpeakArmedRef = useRef<{ text: string; at: number } | null>(null);
  const startingRef = useRef(false);
  const endingRef = useRef(false);
  const callGenRef = useRef(0);
  const callStartedAtRef = useRef<number>(Date.now());
  const endReportWaiterRef = useRef<{ ws: WebSocket; resolve: (got: boolean) => void; acked: boolean } | null>(null);
  const lastDirectiveAtRef = useRef(0);
  const prevUserSpeakingRef = useRef(false);
  const sessionIdRef = useRef<string>(`call-${Date.now()}`);
  const offlineLinesRef = useRef<string[]>([]);
  const callActiveRef = useRef(false);
  // Timestamped: audio buffered while the WS is down is dropped after 3s
  // instead of being transcribed as if the broker just said it.
  const pendingChunksRef = useRef<Array<{ chunk: ArrayBuffer; at: number }>>([]);
  const wsReconnectTimerRef = useRef<number | null>(null);
  const wsPingTimerRef = useRef<number | null>(null);
  const wsOpenCountRef = useRef(0);
  const sttWasReconnectingRef = useRef(false);
  // TTS broker-speaking gate state.
  const brokerSpeakingRef = useRef(false);
  const lastBrokerInterimAtRef = useRef(0);
  const deferredTtsTimerRef = useRef<number | null>(null);
  // AUDIO LOST banner: ONE derived value from typed sources (no sticky banner).
  // Priority: SERVER BAND > TAB/MIC capture > speech-server (Deepgram) reconnect.
  // Each source clears only on positive proof it recovered (health OK, WS open,
  // transcript/directive arriving, capture active) — never by another source.
  type BannerKind = 'server' | 'capture' | 'stt';
  const bannerSourcesRef = useRef<Partial<Record<BannerKind, string>>>({});
  const setBannerSource = (kind: BannerKind, message: string | null) => {
    if (message) bannerSourcesRef.current[kind] = message;
    else delete bannerSourcesRef.current[kind];
    const src = bannerSourcesRef.current;
    setAudioLostBanner(src.server || src.capture || src.stt || null);
  };
  const clearAllBannerSources = () => {
    bannerSourcesRef.current = {};
    setAudioLostBanner(null);
  };
  const activeEncoderRef = useRef<'linear16' | 'webm'>('linear16');
  const activeModeRef = useRef<CaptureMode>('tab_audio');
  const finalTranscriptAccRef = useRef<string>('');
  const highestSequenceIdRef = useRef<number>(-1);
  const topDisplayedRef = useRef<{
    say_this: string;
    decision_badge: string;
    turn_index?: number;
    streaming: boolean;
  } | null>(null);

  const applyDirective = useCallback((dir: CopilotDirective) => {
    const nextText = (dir.say_this || '').trim();
    const prevTop = topDisplayedRef.current;
    if (prevTop && shouldArchivePrevious(prevTop, nextText, Boolean(dir.streaming), dir.turn_index)) {
      setSayHistory((prev) => {
        if (prev[0]?.say_this === prevTop.say_this) return prev;
        const entry: SayHistoryItem = {
          id: `prev-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          say_this: prevTop.say_this,
          decision_badge: prevTop.decision_badge || 'PREVIOUS',
          turn_index: prevTop.turn_index,
        };
        return [entry, ...prev].slice(0, 2);
      });
    }
    if (nextText) {
      topDisplayedRef.current = {
        say_this: nextText,
        decision_badge: dir.decision_badge || 'READY',
        turn_index: dir.turn_index,
        streaming: Boolean(dir.streaming),
      };
    }
    setDirective(dir);
  }, []);

  const loadLocalData = useCallback(async () => {
    try {
      const healthRes = await fetch('/api/health', { cache: 'no-store' });
      if (!healthRes.ok) {
        setBannerSource(
          'server',
          callActiveRef.current
            ? 'AUDIO LOST — SERVER BAND HAI (Port 3001 off) — Start-Copilot.bat chalayein'
            : 'SERVER BAND HAI (Port 3001 off) — Start-Copilot.bat chalayein'
        );
      } else {
        // Health OK is proof the server is back, mid-call too (was sticky before).
        setBannerSource('server', null);
      }
      const [callsRes, cbRes, profRes, rateRes, leadsRes, effRes, scRes, refRes] = await Promise.all([
        fetch('/api/calls', { cache: 'no-store' }),
        fetch('/api/callbacks', { cache: 'no-store' }),
        fetch('/api/config/profiles', { cache: 'no-store' }),
        fetch('/api/config/rates', { cache: 'no-store' }),
        fetch('/api/carrier-leads', { cache: 'no-store' }),
        fetch('/api/effort-log', { cache: 'no-store' }),
        fetch('/api/scorecard/weekly', { cache: 'no-store' }),
        fetch('/api/refused-loads', { cache: 'no-store' }),
      ]);
      if (callsRes.ok) {
        const serverList = (await callsRes.json()) as CallReport[];
        // Merge, never erase: offline-only reports saved while the server
        // was down exist only in localStorage and must survive this load.
        let localList: CallReport[] = [];
        try {
          localList = JSON.parse(localStorage.getItem(LS_CALLS_KEY) || '[]') as CallReport[];
        } catch {
          localList = [];
        }
        const merged = mergeCallReports(serverList, Array.isArray(localList) ? localList : []);
        setCalls(merged);
        localStorage.setItem(LS_CALLS_KEY, JSON.stringify(merged));
      }
      if (cbRes.ok) setCallbacks(await cbRes.json());
      if (profRes.ok) setProfileStore(await profRes.json());
      if (rateRes.ok) setRateConfig(await rateRes.json());
      if (leadsRes.ok) setCarrierLeads(await leadsRes.json());
      if (effRes.ok) setEffortLog(await effRes.json());
      if (scRes.ok) setWeeklyScorecard(await scRes.json());
      if (refRes.ok) setRefusedLoads(await refRes.json());
    } catch {
      // Server unreachable (fetch threw): say so instead of silently hiding it.
      setBannerSource(
        'server',
        callActiveRef.current
          ? 'AUDIO LOST — SERVER BAND HAI (Port 3001 off) — Start-Copilot.bat chalayein'
          : 'SERVER BAND HAI (Port 3001 off) — Start-Copilot.bat chalayein'
      );
      // Offline browser fallback from localStorage
      try {
        const cached = localStorage.getItem(LS_CALLS_KEY);
        if (cached) setCalls(JSON.parse(cached));
      } catch {
        // ignore
      }
    }
  }, []);

  useEffect(() => {
    void loadLocalData();
  }, [loadLocalData]);

  useEffect(() => {
    ttsMutedRef.current = ttsMuted;
  }, [ttsMuted]);

  useEffect(() => {
    const speaker = new CopilotTtsSpeaker({
      onSpeakingChange: (speaking) => {
        setTtsSpeaking(speaking);
        captureRef.current?.setTtsSuppression(speaking);
      },
    });
    ttsSpeakerRef.current = speaker;
    return () => {
      speaker.dispose();
      ttsSpeakerRef.current = null;
    };
  }, []);

  const maybeSpeakDirective = useCallback(
    (dir: CopilotDirective | null | undefined, force = false, deferAttempt = 0) => {
      if (!dir || dir.streaming || !callActiveRef.current || ttsMutedRef.current) return;
      const text = (dir.say_this || '').trim();
      if (!text) return;
      // Broker-speaking / Ali-reading gate: never speak over the broker
      // (or over Ali reading aloud). Defer briefly until quiet; a newer
      // directive supersedes the deferred one via the timer reset below.
      // `force` (Repeat) bypasses de-dupe ONLY — it must never bypass
      // this gate or the mute check above.
      if (
        isBrokerStillSpeaking({
          now: Date.now(),
          brokerSpeaking: brokerSpeakingRef.current,
          lastBrokerInterimAt: lastBrokerInterimAtRef.current,
        }) ||
          prevUserSpeakingRef.current
      ) {
        if (deferAttempt >= 8) return; // ~3.2s of speech: line is stale, drop TTS
        if (deferredTtsTimerRef.current) window.clearTimeout(deferredTtsTimerRef.current);
        deferredTtsTimerRef.current = window.setTimeout(() => {
          deferredTtsTimerRef.current = null;
          maybeSpeakDirective(dir, force, deferAttempt + 1);
        }, 400);
        return;
      }
      if (deferredTtsTimerRef.current) {
        window.clearTimeout(deferredTtsTimerRef.current);
        deferredTtsTimerRef.current = null;
      }
      const turnKey =
        typeof dir.sequence_id === 'number'
          ? `seq:${dir.sequence_id}`
          : typeof dir.turn_index === 'number'
          ? `turn:${dir.turn_index}`
          : null;
      if (!force && turnKey && spokenTurnsRef.current.has(turnKey)) return;
      const key = `${dir.turn_index ?? 'x'}::${text}`;
      if (!force && key === lastSpokenKeyRef.current) return;
      if (turnKey) spokenTurnsRef.current.add(turnKey);
      lastSpokenKeyRef.current = key;
      lastDirectiveAtRef.current = Date.now();
      ttsSpeakerRef.current?.speak(text);
    },
    []
  );

  const connectCallWebSocket = (
    encoder: 'linear16' | 'webm',
    mode: CaptureMode,
    sessionId: string
  ) => {
    if (wsReconnectTimerRef.current) {
      clearTimeout(wsReconnectTimerRef.current);
      wsReconnectTimerRef.current = null;
    }

    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const testNowIso = new URLSearchParams(window.location.search).get('test_now_iso');
    const wsUrl = `${proto}//${window.location.host}/ws/call?session_id=${encodeURIComponent(
      sessionId
    )}&encoding=${encoder}&mode=${mode}&call_mode=${callMode}${
      testNowIso ? `&test_now_iso=${encodeURIComponent(testNowIso)}` : ''
    }`;

    // Close any previous socket first; every handler below is identity-
    // guarded so a superseded socket can never apply directives/reports,
    // set banners, or schedule a reconnect over the live connection.
    const prevWs = wsRef.current;
    const ws = new WebSocket(wsUrl);
    ws.binaryType = 'arraybuffer';
    wsRef.current = ws;
    if (prevWs && prevWs !== ws) {
      try {
        prevWs.close();
      } catch {
        // ignore
      }
    }
    const isCurrentWs = () => wsRef.current === ws && sessionIdRef.current === sessionId;

    ws.onopen = () => {
      if (!isCurrentWs()) return;
      // WS open proves the SERVER is back, not Deepgram: do not clear the
      // stt banner here (AUDIO LOST gap) — status/transcript clears it.
      setBannerSource('server', null);
      wsOpenCountRef.current += 1;
      const isReconnect = wsOpenCountRef.current > 1;
      if (isReconnect && activeEncoderRef.current === 'webm') {
        // New DG stream cannot decode headerless WebM continuation chunks:
        // drop buffered ones and restart the recorder for a fresh header.
        pendingChunksRef.current = [];
        captureRef.current?.restartWebmRecorder();
      }
      const now = Date.now();
      pendingChunksRef.current = pendingChunksRef.current.filter((e) => now - e.at <= 3000);
      while (pendingChunksRef.current.length > 0 && ws.readyState === WebSocket.OPEN) {
        if (shouldDropAudioChunk(ws.bufferedAmount)) break;
        const entry = pendingChunksRef.current.shift()!;
        if (Date.now() - entry.at > 3000) continue;
        ws.send(entry.chunk);
      }
      // Client ping + half-open watchdog: server answers {type:'pong'};
      // any inbound message counts as proof of life. Silence >12s means
      // audio is vanishing into a dead socket — close to force reconnect.
      let lastWsMessageAt = Date.now();
      (ws as unknown as { __lastMsgAt: () => number }).__lastMsgAt = () => lastWsMessageAt;
      (ws as unknown as { __noteMsg: () => void }).__noteMsg = () => {
        lastWsMessageAt = Date.now();
      };
      if (wsPingTimerRef.current) window.clearInterval(wsPingTimerRef.current);
      wsPingTimerRef.current = window.setInterval(() => {
        if (!isCurrentWs() || ws.readyState !== WebSocket.OPEN) return;
        if (Date.now() - lastWsMessageAt > 12000) {
          try {
            ws.close();
          } catch {
            // ignore; onclose drives reconnect + banner
          }
          return;
        }
        try {
          ws.send(JSON.stringify({ type: 'ping' }));
        } catch {
          // ignore; watchdog above will close a dead socket
        }
      }, 4000);
    };

    ws.onmessage = (ev) => {
      if (!isCurrentWs()) return;
      (ws as unknown as { __noteMsg?: () => void }).__noteMsg?.();
      try {
        const msg = JSON.parse(ev.data);
        if (msg.type === 'pong') return;
        if (msg.type === 'directive' && msg.directive) {
          // Directive proves server live; only transcript/status proves STT live.
          setBannerSource('server', null);
          const seq = msg.directive.sequence_id;
          const seqVerdict = acceptServerSequence({
            watermark: highestSequenceIdRef.current,
            seq,
            turnIndex: msg.directive.turn_index,
          });
          if (!seqVerdict.accept) return;
          highestSequenceIdRef.current = seqVerdict.watermark;
          if (seqVerdict.serverRestart) {
            // Server restarted mid-call with a fresh session: spoken-turn
            // de-dupe and PEHLE WALA history from the dead session would
            // mute / pollute the new session's lines. Reset both.
            spokenTurnsRef.current = new Set();
            lastSpokenKeyRef.current = '';
            repeatSpeakArmedRef.current = null;
            topDisplayedRef.current = null;
            setSayHistory([]);
            finalTranscriptAccRef.current = '';
            setLiveTranscript('');
          }
          if (msg.directive.streaming && deferredTtsTimerRef.current) {
            window.clearTimeout(deferredTtsTimerRef.current);
            deferredTtsTimerRef.current = null;
          }
          applyDirective(msg.directive);
          // Repeat force applies ONLY to the repeated line itself, briefly:
          // a new turn arriving instead must not inherit the force.
          const armed = repeatSpeakArmedRef.current;
          repeatSpeakArmedRef.current = null;
          const forceSpeak = Boolean(
            armed &&
              Date.now() - armed.at <= 3000 &&
              (msg.directive.say_this || '').trim() === armed.text
          );
          maybeSpeakDirective(msg.directive, forceSpeak);
        } else if (msg.type === 'broker_speaking') {
          brokerSpeakingRef.current = true;
          lastBrokerInterimAtRef.current = Date.now();
          // Barge-in: the other side is talking — stop TTS now. The old
          // 150ms grace after TTS start let it talk over a broker who
          // started speaking right after the line began.
          repeatSpeakArmedRef.current = null;
          ttsSpeakerRef.current?.stop();
        } else if (msg.type === 'end_call_ack') {
          if (endReportWaiterRef.current?.ws === ws) {
            endReportWaiterRef.current.acked = true;
          }
        } else if (msg.type === 'transcript') {
          // Transcript arriving proves tab/mic -> server -> speech path is live.
          setBannerSource('server', null);
          setBannerSource('stt', null);
          const t = String(msg.text || '').trim();
          if (!msg.is_final && t.length > 0) {
            brokerSpeakingRef.current = true;
            lastBrokerInterimAtRef.current = Date.now();
            repeatSpeakArmedRef.current = null;
            ttsSpeakerRef.current?.stop();
          }
          if (msg.is_final) brokerSpeakingRef.current = false;
          if (msg.is_final) {
            finalTranscriptAccRef.current = `${finalTranscriptAccRef.current} ${t}`.trim().slice(-220);
            setLiveTranscript(finalTranscriptAccRef.current);
          } else {
            const combined = `${finalTranscriptAccRef.current} ${t}`.trim().slice(-220);
            setLiveTranscript(combined);
          }
          setEchoFilteredNotice(null);
        } else if (msg.type === 'echo_filtered') {
          setEchoFilteredNotice(`You (Read Aloud): "${msg.text}"`);
        } else if (msg.type === 'status') {
          if (msg.reconnecting) {
            sttWasReconnectingRef.current = true;
            const reason = String(msg.offline_reason || 'speech server reconnecting...');
            setBannerSource('stt', /^AUDIO LOST/i.test(reason) ? reason : `AUDIO LOST — ${reason}`);
          } else if (msg.deepgram_connected) {
            setBannerSource('stt', null);
            setBannerSource('server', null);
            if (sttWasReconnectingRef.current && activeEncoderRef.current === 'webm') {
              // DG internal reconnect = new stream: fresh WebM header needed.
              captureRef.current?.restartWebmRecorder();
            }
            sttWasReconnectingRef.current = false;
          } else if (msg.offline_mode || msg.offline_reason) {
            // Offline without reconnecting (e.g. no Deepgram key) previously
            // showed NO banner at all.
            const reason = String(msg.offline_reason || 'speech server offline — type-in ready');
            setBannerSource('stt', /^AUDIO LOST/i.test(reason) ? reason : `AUDIO LOST — ${reason}`);
          }
          setDirective((prev) =>
            prev
              ? {
                  ...prev,
                  offline_mode: Boolean(msg.offline_mode),
                  offline_reason: msg.offline_reason || null,
                }
              : prev
          );
        } else if (msg.type === 'call_report' && msg.report) {
          setActiveReport(msg.report);
          if (endReportWaiterRef.current?.ws === ws) {
            endReportWaiterRef.current.resolve(true);
            endReportWaiterRef.current = null;
          }
          void loadLocalData();
        }
      } catch {
        // ignore
      }
    };

    ws.onerror = () => {
      if (isCurrentWs() && callActiveRef.current) {
        setBannerSource('stt', 'AUDIO LOST — connection dropped, checking server...');
      }
    };

    ws.onclose = async () => {
      if (wsPingTimerRef.current) {
        window.clearInterval(wsPingTimerRef.current);
        wsPingTimerRef.current = null;
      }
      brokerSpeakingRef.current = false;
      if (!isCurrentWs()) return;
      if (endReportWaiterRef.current?.ws === ws) {
        endReportWaiterRef.current.resolve(false);
        endReportWaiterRef.current = null;
      }
      if (callActiveRef.current && !endingRef.current) {
        let serverAlive = false;
        try {
          const controller = new AbortController();
          const tid = window.setTimeout(() => controller.abort(), 1400);
          const hr = await fetch('/api/health', { cache: 'no-store', signal: controller.signal });
          window.clearTimeout(tid);
          serverAlive = hr.ok;
        } catch {
          serverAlive = false;
        }
        if (!callActiveRef.current || endingRef.current || !isCurrentWs()) return;
        if (serverAlive) {
          setBannerSource('server', null);
          setBannerSource('stt', 'AUDIO LOST — WebSocket reconnecting...');
        } else {
          setBannerSource('stt', null);
          setBannerSource(
            'server',
            'AUDIO LOST — SERVER BAND HAI (Port 3001 off) — Start-Copilot.bat chalayein (Offline Type-In active)'
          );
        }
        wsReconnectTimerRef.current = window.setTimeout(() => {
          wsReconnectTimerRef.current = null;
          if (callActiveRef.current && !endingRef.current && isCurrentWs()) {
            connectCallWebSocket(activeEncoderRef.current, activeModeRef.current, sessionIdRef.current);
          }
        }, serverAlive ? 800 : 2000);
      }
    };
  };

  const handleStartCall = async () => {
    // Double-start guard (synchronous, before any await): a second click
    // must not spawn a second capture manager + WS over the first.
    if (startingRef.current || callActiveRef.current || endingRef.current) return;
    startingRef.current = true;
    const gen = ++callGenRef.current;
    try {
      await handleStartCallInternal(gen);
    } catch {
      // Start errors are surfaced via capture status/banner inside.
    } finally {
      startingRef.current = false;
    }
  };

  const handleStartCallInternal = async (gen: number) => {
    const newSessionId = `call-${Date.now()}`;
    sessionIdRef.current = newSessionId;
    resetOfflineSeqForSession(newSessionId);
    callStartedAtRef.current = Date.now();
    offlineLinesRef.current = [];
    pendingChunksRef.current = [];
    finalTranscriptAccRef.current = '';
    highestSequenceIdRef.current = -1;
    lastSpokenKeyRef.current = '';
    spokenTurnsRef.current = new Set();
    repeatSpeakArmedRef.current = null;
    prevUserSpeakingRef.current = false;
    wsOpenCountRef.current = 0;
    sttWasReconnectingRef.current = false;
    brokerSpeakingRef.current = false;
    lastBrokerInterimAtRef.current = 0;
    if (deferredTtsTimerRef.current) {
      window.clearTimeout(deferredTtsTimerRef.current);
      deferredTtsTimerRef.current = null;
    }
    topDisplayedRef.current = null;
    setDirective(null);
    setSayHistory([]);
    setLiveTranscript('');
    clearAllBannerSources();
    setEchoFilteredNotice(null);
    setActiveReport(null);

    const mgr = new AudioCaptureManager({
      onAudioChunk: (chunk) => {
        if (gen !== callGenRef.current || endingRef.current) return;
        if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
          // Backpressure guard: a stalled socket must not queue stale
          // audio without bound; dropped chunks are already too old.
          if (!shouldDropAudioChunk(wsRef.current.bufferedAmount)) {
            wsRef.current.send(chunk);
          }
        } else if (callActiveRef.current) {
          const now = Date.now();
          pendingChunksRef.current.push({ chunk, at: now });
          pendingChunksRef.current = pendingChunksRef.current.filter((e) => now - e.at <= 3000);
          if (pendingChunksRef.current.length > 150) {
            pendingChunksRef.current.splice(0, pendingChunksRef.current.length - 150);
          }
        }
      },
      onStatusChange: (st) => {
        if (gen !== callGenRef.current) return;
        setCaptureStatus(st);
        // Capture recovery may switch mode (tab->mic) and/or encoder
        // (linear16->webm). The server fixed DG encoding + echo gate at WS
        // connect, so notify it by reconnecting the same session with the
        // new mode/encoder; buffered old-encoder chunks are dropped.
        if (
          callActiveRef.current &&
          !endingRef.current &&
          st.state === 'active' &&
          (st.mode !== activeModeRef.current || st.encoder !== activeEncoderRef.current)
        ) {
          activeModeRef.current = st.mode;
          activeEncoderRef.current = st.encoder;
          pendingChunksRef.current = [];
          connectCallWebSocket(st.encoder, st.mode, sessionIdRef.current);
        }
        if (st.userSpeaking && !prevUserSpeakingRef.current) {
          ttsSpeakerRef.current?.stop();
        }
        prevUserSpeakingRef.current = st.userSpeaking;
        if (st.state === 'recovering' || st.state === 'error') {
          const msg = st.message || 'AUDIO LOST — reconnecting...';
          setBannerSource('capture', /^AUDIO LOST/i.test(msg) ? msg : `AUDIO LOST — ${msg}`);
        } else if (st.state === 'active' || st.state === 'idle') {
          setBannerSource('capture', null);
        }
      },
    });
    captureRef.current = mgr;

    let encoder: 'linear16' | 'webm' = 'linear16';
    let actualMode: CaptureMode = captureMode;
    let captureError: string | null = null;
    try {
      const started = await mgr.start(captureMode);
      encoder = started.encoder;
      actualMode = started.mode;
    } catch (err: any) {
      captureError = err?.message || 'Audio capture unavailable — dobara START dabaein';
    }

    if (gen !== callGenRef.current) {
      // Ended/superseded while capture was starting: do not go live.
      mgr.stop();
      if (captureRef.current === mgr) captureRef.current = null;
      return;
    }
    if (captureError) {
      // Capture failed: the call is NOT live. Previously this still set
      // callActive + connected the WS and showed LIVE with no audio.
      // Stay on the pre-call screen with the error visible so Ali can
      // fix the share/mic and press START again.
      mgr.stop();
      if (captureRef.current === mgr) captureRef.current = null;
      callActiveRef.current = false;
      setCallActive(false);
      setCaptureStatus({
        state: 'error',
        mode: captureMode,
        encoder: 'linear16',
        userSpeaking: false,
        message: captureError,
      });
      setBannerSource(
        'capture',
        /^AUDIO LOST/i.test(captureError) ? captureError : `AUDIO LOST — ${captureError}`
      );
      return;
    }
    activeEncoderRef.current = encoder;
    activeModeRef.current = actualMode;
    callActiveRef.current = true;
    setCallActive(true);
    connectCallWebSocket(encoder, actualMode, newSessionId);
  };

  const handleEndCall = async () => {
    // Double-end guard + generation bump invalidates in-flight start,
    // fallback-text and capture callbacks for this call.
    if (endingRef.current) return;
    if (!callActiveRef.current && !startingRef.current) return;
    endingRef.current = true;
    callGenRef.current += 1;
    const endingSessionId = sessionIdRef.current;
    const wasActive = callActiveRef.current;
    try {
      await handleEndCallInternal(endingSessionId, wasActive);
    } catch {
      // End errors must never wedge the UI in ending state.
    } finally {
      endingRef.current = false;
    }
  };

  const handleEndCallInternal = async (endingSessionId: string, wasActive: boolean) => {
    callActiveRef.current = false;
    ttsSpeakerRef.current?.stop();
    lastSpokenKeyRef.current = '';
    repeatSpeakArmedRef.current = null;
    if (wsReconnectTimerRef.current) {
      clearTimeout(wsReconnectTimerRef.current);
      wsReconnectTimerRef.current = null;
    }
    if (wsPingTimerRef.current) {
      window.clearInterval(wsPingTimerRef.current);
      wsPingTimerRef.current = null;
    }
    if (deferredTtsTimerRef.current) {
      window.clearTimeout(deferredTtsTimerRef.current);
      deferredTtsTimerRef.current = null;
    }
    brokerSpeakingRef.current = false;
    captureRef.current?.stop();
    captureRef.current = null;
    setCaptureStatus({
      state: 'idle',
      mode: activeModeRef.current,
      encoder: activeEncoderRef.current,
      userSpeaking: false,
      message: null,
    });
    setCallActive(false);
    topDisplayedRef.current = null;
    setSayHistory([]);
    clearAllBannerSources();

    resetOfflineSeqForSession(endingSessionId);
    const endingWs = wsRef.current;
    if (endingWs && endingWs.readyState === WebSocket.OPEN) {
      // Wait for the actual call_report. Server settle path: DG flush
      // (600ms) + in-flight turns (3s) + pending turn + Groq enhancement
      // settle (3s) can legitimately exceed the old 6s timeout, which
      // then invented an offline-guess report while the real one was
      // still being built. 15s covers the settle with margin.
      // Identity-checked: the timeout can only close THIS call's socket,
      // never a new call started in the meantime.
      let endCallSent = false;
      const gotReport = await new Promise<boolean>((resolve) => {
        let done = false;
        const finish = (got: boolean) => {
          if (done) return;
          done = true;
          window.clearTimeout(timer);
          if (endReportWaiterRef.current?.ws === endingWs) endReportWaiterRef.current = null;
          resolve(got);
        };
        const timer = window.setTimeout(() => finish(false), 15000);
        endReportWaiterRef.current = { ws: endingWs, resolve: finish, acked: false };
        try {
          endingWs.send(JSON.stringify({ type: 'end_call' }));
          endCallSent = true;
        } catch {
          finish(false);
        }
      });
      if (wsRef.current === endingWs) {
        try {
          endingWs.close();
        } catch {
          // ignore
        }
        wsRef.current = null;
      }
      if (gotReport) return;
      if (endCallSent) {
        // The server accepted end_call (ack or not, the send succeeded):
        // its report is PENDING. Do NOT invent an offline-guess report
        // with a guessed outcome — poll the server history for the real
        // report instead and show it when it lands.
        if (sessionIdRef.current !== endingSessionId) return;
        setCaptureStatus({
          state: 'idle',
          mode: activeModeRef.current,
          encoder: activeEncoderRef.current,
          userSpeaking: false,
          message:
            'Report server se aa raha hai — History mein check karein. Offline guess report nahi banaya gaya.',
        });
        void (async () => {
          for (const delayMs of [2000, 5000, 10000]) {
            await new Promise((r) => window.setTimeout(r, delayMs));
            try {
              const res = await fetch('/api/calls', { cache: 'no-store' });
              if (!res.ok) continue;
              const list = (await res.json()) as CallReport[];
              const found = Array.isArray(list)
                ? list.find((c) => c.id === endingSessionId)
                : undefined;
              if (found) {
                await loadLocalData();
                if (sessionIdRef.current === endingSessionId && !callActiveRef.current) {
                  setCaptureStatus({
                    state: 'idle',
                    mode: activeModeRef.current,
                    encoder: activeEncoderRef.current,
                    userSpeaking: false,
                    message: null,
                  });
                  setActiveReport(found);
                }
                return;
              }
            } catch {
              // Server still unreachable: keep polling, never guess.
            }
          }
          void loadLocalData();
        })();
        return;
      }
      if (sessionIdRef.current !== endingSessionId) return;
    }
    if (!wasActive) return; // ended during start: no call, no report
    {
      // Offline fallback report save
      const profile = profileStore?.profiles.find(
        (p) => p.id === profileStore.active_profile_id
      ) || {
        id: 'offline',
        label: 'Default',
        carrier_name: '',
        mc_number: '',
        dot_number: '',
        driver_name: '',
        driver_phone: '',
        truck_number: '',
        trailer_number: '',
        equipment: 'dry_van' as const,
        trailer_length_ft: 53,
        current_city: 'Chicago, IL',
        dispatch_email: 'dispatchgohar@gmail.com',
        dispatch_phone: '',
      };

      // Real call start (not end time), formatted in each zone properly.
      const startedAt = new Date(callStartedAtRef.current);
      const fmtZone = (timeZone: string) =>
        startedAt.toLocaleString('en-US', { timeZone, hour12: true });
      const effectiveMode: CallMode = directive?.call_mode || callMode;
      const isCarrierOffline = effectiveMode === 'CARRIER_SALES';
      const offlineReport: CallReport = {
        id: endingSessionId,
        call_mode: effectiveMode,
        broker_name: directive?.facts.broker_name || '',
        broker_company: directive?.facts.broker_company || '',
        started_at_iso: startedAt.toISOString(),
        started_at_pkt: `${fmtZone('Asia/Karachi')} PKT`,
        started_at_us: `${fmtZone('America/Chicago')} CT`,
        us_timezone: 'CT',
        origin: isCarrierOffline ? 'N/A' : directive?.facts.origin || 'Unknown',
        destination: isCarrierOffline ? 'N/A' : directive?.facts.destination || 'Unknown',
        loaded_miles: isCarrierOffline ? null : directive?.facts.loaded_miles ?? null,
        deadhead_miles: isCarrierOffline ? null : directive?.facts.deadhead_miles ?? null,
        rate_offered_initial: isCarrierOffline ? null : directive?.facts.broker_offer ?? null,
        // Offline we have no booking confirmation: an offer is not an
        // agreed rate, and CLOSING stage (goodbye/email) is not BOOKED.
        rate_agreed: null,
        rate_per_mile: isCarrierOffline ? null : directive?.rate_badge?.rpm ?? null,
        equipment: directive?.facts.equipment || 'dry_van',
        pickup_datetime_us: isCarrierOffline ? 'N/A' : directive?.tz_display?.us || 'Not specified',
        pickup_datetime_pkt: isCarrierOffline ? 'N/A' : directive?.tz_display?.pkt || 'Not specified',
        delivery_datetime_us: isCarrierOffline ? 'N/A' : 'Not specified',
        detention_lumper_tonu_notes: [],
        outcome: isCarrierOffline
          ? directive?.stage === 'CALLBACK' || /SEND INFO/i.test(directive?.decision_badge || '')
            ? 'SEND_INFO'
            : 'CALLBACK'
          : effectiveMode === 'PROBLEM' || effectiveMode === 'EMERGENCY'
          ? 'IN_PROGRESS'
          : 'CALLBACK',
        rate_con_received: false,
        next_action: isCarrierOffline
          ? 'Send Gohar Dispatch $250/wk info & agreement, follow up tomorrow'
          : 'Saved locally in Offline Mode',
        carrier_report: isCarrierOffline
          ? {
              carrier_name: directive?.facts.broker_company || '',
              owner_name: directive?.facts.broker_name || '',
              trucks: directive?.facts.carrier_trucks_count ?? null,
              equipment: directive?.facts.equipment || 'dry_van',
              equipment_label: directive?.facts.equipment_label,
              home_base: 'Not specified',
              fee_discussed: '',
              objections: ['OFFLINE_SESSION'],
              preferences: directive?.facts.carrier_preferences,
              next_step: 'Follow up (offline session — confirm what was discussed)',
              send_info_requested:
                directive?.stage === 'CALLBACK' || /SEND INFO/i.test(directive?.decision_badge || ''),
            }
          : undefined,
        driver_email_draft:
          isCarrierOffline || !profile.carrier_name || !profile.mc_number
            ? ''
            : `Carrier: ${profile.carrier_name} | MC: ${profile.mc_number}`,
        transcript_lines: offlineLinesRef.current,
      };

      let localList: CallReport[] = [];
      try {
        localList = JSON.parse(localStorage.getItem(LS_CALLS_KEY) || '[]') as CallReport[];
      } catch {
        localList = [];
      }
      const nextList = mergeCallReports([offlineReport], [
        ...(Array.isArray(localList) ? localList : []),
        ...calls,
      ]);
      setCalls(nextList);
      localStorage.setItem(LS_CALLS_KEY, JSON.stringify(nextList));
      setActiveReport(offlineReport);
    }
  };

  const handleRepeat = () => {
    if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
      repeatSpeakArmedRef.current = {
        text: (directive?.say_this || '').trim(),
        at: Date.now(),
      };
      wsRef.current.send(JSON.stringify({ type: 'repeat' }));
    } else if (directive) {
      const updated: CopilotDirective = {
        ...directive,
        say_this:
          'Sorry, the line broke up for a second — could you please repeat the rate and pickup time?',
        why_ur: 'Audio clear nahi aaya — rate aur pickup time dobara poochho',
        decision_badge: 'ASK BROKER TO REPEAT',
      };
      applyDirective(updated);
      maybeSpeakDirective(updated, true);
    }
  };

  const handleSendFallbackText = async (text: string) => {
    const gen = callGenRef.current;
    const sessionId = sessionIdRef.current;
    setLiveTranscript(text);
    offlineLinesRef.current.push(`Broker: ${text}`);

    if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify({ type: 'text_turn', text }));
      return;
    }

    // Try REST fallback if WS dropped, otherwise pure browser-local offline engine
    try {
      const res = await fetch('/api/mock-turn', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ session_id: sessionId, action: 'turn', text, call_mode: callMode }),
      });
      // A response for an ended/superseded call must not overwrite the
      // live call's SAY THIS or be spoken into it.
      if (gen !== callGenRef.current || sessionIdRef.current !== sessionId || endingRef.current) return;
      if (res.ok) {
        const data = await res.json();
        if (gen !== callGenRef.current || sessionIdRef.current !== sessionId) return;
        if (data.directive) {
          applyDirective(data.directive);
          maybeSpeakDirective(data.directive);
          return;
        }
      }
    } catch {
      // fall through to browser-local engine
    }

    const activeProf = profileStore?.profiles.find(
      (p) => p.id === profileStore.active_profile_id
    ) || {
      id: 'offline',
      label: 'Default',
      carrier_name: '',
      mc_number: '',
      dot_number: '',
      driver_name: '',
      driver_phone: '',
      truck_number: '',
      trailer_number: '',
      equipment: 'dry_van' as const,
      trailer_length_ft: 53,
      current_city: 'Chicago, IL',
      dispatch_email: 'dispatchgohar@gmail.com',
      dispatch_phone: '',
    };
    if (gen !== callGenRef.current || sessionIdRef.current !== sessionId || endingRef.current) return;
    const offlineDir = evaluateOfflineBrowserTurn({
      sessionId,
      text,
      profile: activeProf,
      rateConfig,
      callMode,
    });
    applyDirective(offlineDir);
    maybeSpeakDirective(offlineDir);
  };

  const handleToggleTtsMute = () => {
    setTtsMuted((prev) => {
      const next = !prev;
      try {
        localStorage.setItem(LS_TTS_MUTED_KEY, String(next));
      } catch {
        // ignore
      }
      if (next) {
        ttsSpeakerRef.current?.stop();
      }
      return next;
    });
  };

  const handleReplayTts = () => {
    // Mute is mute: replay must not speak while TTS is muted, and never
    // talk over the broker/carrier while they are speaking (barge-in gate).
    if (ttsMutedRef.current || brokerSpeakingRef.current) return;
    const line =
      directive?.say_this || 'Hi, calling about your posted load — is it still available?';
    ttsSpeakerRef.current?.speak(line);
  };

  const handleReplayPreviousLine = (line: string) => {
    if (ttsMutedRef.current || brokerSpeakingRef.current) return;
    if (!line.trim()) return;
    ttsSpeakerRef.current?.speak(line);
  };

  const handleUpdateReport = async (
    id: string,
    patch: { outcome?: CallOutcome; rate_con_received?: boolean; next_action?: string }
  ) => {
    try {
      const res = await fetch(`/api/calls/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(patch),
      });
      if (res.ok) {
        const updated = (await res.json()) as CallReport;
        setActiveReport(updated);
        await loadLocalData();
        return;
      }
    } catch {
      // ignore offline
    }
    if (activeReport && activeReport.id === id) {
      const updated = { ...activeReport, ...patch };
      setActiveReport(updated);
      const next = calls.map((c) => (c.id === id ? updated : c));
      setCalls(next);
      localStorage.setItem(LS_CALLS_KEY, JSON.stringify(next));
    }
  };

  const handleToggleCallback = async (id: string, status: 'PENDING' | 'DONE') => {
    try {
      const res = await fetch(`/api/callbacks/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status }),
      });
      if (res.ok) await loadLocalData();
    } catch {
      // ignore
    }
  };

  const handleSaveProfiles = async (next: CarrierProfilesStore) => {
    const res = await fetch('/api/config/profiles', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(next),
    });
    if (res.ok) setProfileStore(await res.json());
  };

  const handleSaveRates = async (next: RateConfig) => {
    const res = await fetch('/api/config/rates', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(next),
    });
    if (res.ok) setRateConfig(await res.json());
  };

  const activeProfileEmailRaw =
    profileStore?.profiles.find((p) => p.id === profileStore.active_profile_id)?.dispatch_email || '';
  const activeDispatchEmail =
    !activeProfileEmailRaw || /yourcarrier\.com|gohardispatch@gmail\.com/i.test(activeProfileEmailRaw)
      ? 'dispatchgohar@gmail.com'
      : activeProfileEmailRaw;
  const dispatcherName = profileStore?.dispatcher?.name || 'Ali Gohar';
  const dispatcherCompany = profileStore?.dispatcher?.company || 'Gohar Dispatch';
  const dispatcherIdentity = `${dispatcherName} — ${dispatcherCompany} — ${activeDispatchEmail}`;

  return (
    <div className="flex min-h-screen flex-col bg-[#090D16] text-slate-100">
      {/* Top Navigation (Hidden during active call to eliminate mid-call distractions!) */}
      {!callActive && (
        <header className="no-print border-b border-slate-800 bg-slate-950/80 px-4 py-2.5">
          <div className="mx-auto flex max-w-4xl flex-wrap items-center justify-between gap-2">
            <div className="flex min-w-0 flex-wrap items-center gap-2 font-extrabold tracking-tight text-slate-100">
              <span className="inline-block h-3 w-3 shrink-0 rounded-full bg-emerald-400" />
              <span>{dispatcherIdentity}</span>
            </div>
            <nav className="flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                onClick={() => setTab('live')}
                className={`flex min-h-[44px] cursor-pointer items-center gap-1.5 rounded-lg px-3.5 py-2 text-xs font-bold transition ${
                  tab === 'live'
                    ? 'bg-emerald-500 text-slate-950'
                    : 'text-slate-200 hover:bg-slate-800'
                }`}
              >
                <PhoneCall className="h-4 w-4" />
                Live Call
              </button>
              <button
                type="button"
                onClick={() => setTab('history')}
                className={`flex min-h-[44px] cursor-pointer items-center gap-1.5 rounded-lg px-3.5 py-2 text-xs font-bold transition ${
                  tab === 'history'
                    ? 'bg-emerald-500 text-slate-950'
                    : 'text-slate-200 hover:bg-slate-800'
                }`}
              >
                <History className="h-4 w-4" />
                History &amp; Follow-ups
              </button>
              <button
                type="button"
                onClick={() => setTab('config')}
                className={`flex min-h-[44px] cursor-pointer items-center gap-1.5 rounded-lg px-3.5 py-2 text-xs font-bold transition ${
                  tab === 'config'
                    ? 'bg-emerald-500 text-slate-950'
                    : 'text-slate-200 hover:bg-slate-800'
                }`}
              >
                <Settings className="h-4 w-4" />
                Profile &amp; Rates
              </button>
            </nav>
          </div>
        </header>
      )}

      <main className="flex-1">
        {tab === 'live' && (
          <LiveScreen
            callActive={callActive}
            callMode={callMode}
            onChangeCallMode={setCallMode}
            dispatcherIdentity={dispatcherIdentity}
            rateConfig={rateConfig}
            captureMode={captureMode}
            onChangeCaptureMode={setCaptureMode}
            captureStatus={callActive ? { ...captureStatus, message: null } : captureStatus}
            audioLostBanner={audioLostBanner}
            echoFilteredNotice={echoFilteredNotice}
            directive={directive}
            sayHistory={sayHistory}
            liveTranscript={liveTranscript}
            onStartCall={() => void handleStartCall()}
            onEndCall={() => void handleEndCall()}
            onRepeat={handleRepeat}
            onSendFallbackText={(t) => void handleSendFallbackText(t)}
            ttsMuted={ttsMuted}
            ttsSpeaking={ttsSpeaking}
            onToggleTtsMute={handleToggleTtsMute}
            onReplayTts={handleReplayTts}
            onReplayPrevious={handleReplayPreviousLine}
          />
        )}

        {tab === 'history' && (
          <HistoryScreen
            calls={calls}
            callbacks={callbacks}
            carrierLeads={carrierLeads}
            effortLog={effortLog}
            refusedLoads={refusedLoads}
            weeklyScorecard={weeklyScorecard}
            onOptOutLead={async (id) => {
              const res = await fetch(`/api/carrier-leads/${encodeURIComponent(id)}`, {
                method: 'PATCH',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ opted_out: true }),
              });
              if (res.ok) await loadLocalData();
            }}
            onAddEffort={async (entry) => {
              const res = await fetch('/api/effort-log', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(entry),
              });
              if (res.ok) await loadLocalData();
            }}
            onSelectCall={(r) => setActiveReport(r)}
            onToggleCallback={handleToggleCallback}
          />
        )}

        {tab === 'config' && profileStore && rateConfig && (
          <ProfileConfigScreen
            profileStore={profileStore}
            rateConfig={rateConfig}
            onSaveProfiles={handleSaveProfiles}
            onSaveRates={handleSaveRates}
          />
        )}
      </main>

      {activeReport && (
        <PostCallModal
          key={activeReport.id}
          report={activeReport}
          onUpdateReport={handleUpdateReport}
          onClose={() => setActiveReport(null)}
        />
      )}
    </div>
  );
}

export default App;

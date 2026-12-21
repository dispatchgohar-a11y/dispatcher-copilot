import WebSocket from 'ws';
import { logServerEvent } from './logger.js';
import type { TurnTrigger } from './types.js';

export interface DeepgramEvents {
  onStartOfTurn?: (data: {
    text: string;
    turnIndex: number;
    sequenceId: number;
    receivedAtMs: number;
  }) => void;
  onTranscript: (data: {
    text: string;
    isFinal: boolean;
    speechFinal: boolean;
    turnIndex?: number;
    sequenceId?: number;
    receivedAtMs: number;
  }) => void;
  onEndOfTurn?: (data: {
    text: string;
    turnIndex: number;
    sequenceId: number;
    trigger: TurnTrigger;
    confidence: number;
    receivedAtMs: number;
  }) => void;
  onUtteranceEnd: (receivedAtMs: number) => void;
  onStatus: (status: {
    connected: boolean;
    offline: boolean;
    reconnecting: boolean;
    reason: string | null;
    retry_in_sec?: number | null;
    engine?: 'flux' | 'nova3';
  }) => void;
}

// Proper nouns and core freight keyterms only (cap <= 100, no commas/weights per Flux spec)
export const BASE_KEYTERMS: string[] = [
  'reefer',
  'dry van',
  'flatbed',
  'deadhead',
  'lumper',
  'detention',
  'TONU',
  'FCFS',
  'rate con',
  'rate confirmation',
  'MC number',
  'DOT number',
  'linehaul',
  'layover',
  'Miami',
  'Homestead',
  'Chicago',
  'Dallas',
  'Fort Worth',
  'Atlanta',
  'Columbus',
  'Indianapolis',
  'Memphis',
  'Harrisburg',
  'Lehigh Valley',
  'Los Angeles',
  'Inland Empire',
  'Houston',
  'Phoenix',
  'Denver',
  'Las Vegas',
  'Jacksonville',
  'Charlotte',
  'Nashville',
  'Detroit',
  'Seattle',
  'Salt Lake City',
  'Orlando',
  'Wyoming',
  'Midland',
  'Odessa',
  'Williston',
  'Savannah',
  'Charleston',
  'Philadelphia',
  'Knoxville',
  'Pennsylvania',
  'Tennessee',
  'TQL',
  'Coyote',
  'Landstar','brakes locked','air pressure','air leak','loose chain','tarp strap','crane fee','storage fee','state trooper','steel pipe','mile marker','breakdown coverage',
];

export interface FluxThresholds {
  eot_threshold: number;
  eot_timeout_ms: number;
}

const DG_CONNECT_TIMEOUT_MS = 3500;
const DG_HALF_OPEN_MS = 7000;
const STALE_AUDIO_MS = 45000; // keep speech through a reconnect; losing carrier/broker turns is worse than late transcription

export class DeepgramStreamClient {
  private ws: WebSocket | null = null;
  private keepAliveTimer: NodeJS.Timeout | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private countdownTimer: NodeJS.Timeout | null = null;
  private connectTimer: NodeJS.Timeout | null = null;
  private closed = false;
  private reconnectAttempts = 0;
  private useUsFallbackHost = false;
  private lastErrorWasDns = false;
  // Timestamped so audio buffered during an outage is dropped when stale
  // (>3s) instead of being transcribed as if the broker just said it.
  private pendingAudio: Array<{ chunk: Buffer; at: number }> = [];
  private lastPongAt = 0;
  // Last stage config from index.ts; a reconnected socket starts from
  // patient defaults, so this must be reapplied on every open.
  private lastStageConfig: { thresholds?: FluxThresholds; keyterms?: string[] } | null = null;
  private activeEngine: 'flux' | 'nova3';
  private activeTurnInFlight = false;
  private forceEndWaiters: Array<() => void> = [];
  private extraKeyterms: string[] = [];
  private hasOpenedOnce = false;
  private lastAudioSentAt = 0;

  constructor(
    private readonly apiKey: string,
    private readonly baseWsUrl: string,
    private readonly encoding: 'linear16' | 'webm',
    private readonly events: DeepgramEvents,
    options?: { preferredEngine?: 'flux' | 'nova3'; carrierMc?: string }
  ) {
    // Flux (/v2/listen) requires linear16/opus/ogg; MediaRecorder webm uses Nova-3 (/v1/listen)
    const pref = options?.preferredEngine || 'flux';
    this.activeEngine = encoding === 'linear16' && pref === 'flux' ? 'flux' : 'nova3';
    if (options?.carrierMc && options.carrierMc.trim().length >= 4) {
      this.extraKeyterms.push(options.carrierMc.trim());
    }
  }

  getEngine(): 'flux' | 'nova3' {
    return this.activeEngine;
  }

  private buildKeyterms(overrides?: string[]): string[] {
    const merged = [...BASE_KEYTERMS, ...this.extraKeyterms, ...(overrides || [])]
      .map((s) => s.replace(/,/g, '').trim())
      .filter((s) => s.length >= 2);
    return Array.from(new Set(merged)).slice(0, 95);
  }

  private resolveTargetUrl(): string {
    const activeBase =
      this.useUsFallbackHost && this.baseWsUrl.includes('api.eu.deepgram.com')
        ? this.baseWsUrl.replace('api.eu.deepgram.com', 'api.deepgram.com')
        : this.baseWsUrl;

    if (this.activeEngine === 'flux') {
      const fluxBase = activeBase.includes('/v1/listen')
        ? activeBase.replace('/v1/listen', '/v2/listen')
        : activeBase;
      const params = new URLSearchParams({
        model: 'flux-general-en',
        encoding: 'linear16',
        sample_rate: '16000',
        // Patient-stage defaults; index.ts reconfigures per stage.
        // 0.85/8000 left SAY THIS stuck seconds after speech ended.
        eot_threshold: '0.8',
        eot_timeout_ms: '3500',
      });
      // Eager mode stays OFF (eager_eot_threshold unset) to avoid partial hallucinations
      for (const kt of this.buildKeyterms()) {
        params.append('keyterm', kt);
      }
      return `${fluxBase}?${params.toString()}`;
    }

    // Nova-3 Fallback (/v1/listen): patient endpointing=500, utterance_end_ms=1000
    const params = new URLSearchParams({
      model: 'nova-3',
      language: 'en-US',
      smart_format: 'true',
      punctuate: 'true',
      interim_results: 'true',
      endpointing: '500',
      utterance_end_ms: '1000',
      vad_events: 'true',
    });
    if (this.encoding === 'linear16') {
      params.set('encoding', 'linear16');
      params.set('sample_rate', '16000');
      params.set('channels', '1');
    }
    for (const kt of this.buildKeyterms()) {
      params.append('keyterm', kt);
    }
    const novaBase = activeBase.includes('/v2/listen') ? activeBase.replace('/v2/listen', '/v1/listen') : activeBase;
    return `${novaBase}?${params.toString()}`;
  }

  private clearConnectTimer(): void {
    if (this.connectTimer) {
      clearTimeout(this.connectTimer);
      this.connectTimer = null;
    }
  }

  /** Detach + kill one socket; its late events must never touch the new one. */
  private killSocket(socket: WebSocket | null): void {
    if (!socket) return;
    if (this.ws === socket) this.ws = null;
    try {
      socket.removeAllListeners();
      // A late 'error' with zero listeners would throw in Node.
      socket.on('error', () => {});
    } catch {
      // ignore
    }
    // ws.close() on a CONNECTING socket can leave a zombie that opens
    // later; terminate() aborts the handshake outright.
    try {
      if (socket.readyState === WebSocket.OPEN) socket.close();
      else if (socket.readyState !== WebSocket.CLOSED) socket.terminate();
    } catch {
      try {
        socket.terminate();
      } catch {
        // ignore
      }
    }
  }

  connect(): void {
    if (this.closed) return;
    // Duplicate-DG guard: never open a second stream while one is
    // CONNECTING/OPEN (double transcripts, double billing).
    if (
      this.ws &&
      (this.ws.readyState === WebSocket.CONNECTING || this.ws.readyState === WebSocket.OPEN)
    ) {
      return;
    }
    if (this.ws) this.killSocket(this.ws);
    if (this.countdownTimer) {
      clearInterval(this.countdownTimer);
      this.countdownTimer = null;
    }
    if (!this.apiKey || this.apiKey.trim() === '') {
      this.events.onStatus({
        connected: false,
        offline: true,
        reconnecting: false,
        reason: 'DEEPGRAM_API_KEY not configured — Offline/Type-In Mode active',
        retry_in_sec: null,
        engine: this.activeEngine,
      });
      return;
    }

    const url = this.resolveTargetUrl();
    let openedOnce = false;
    let settled = false;
    try {
      const socket = new WebSocket(url, {
        headers: { Authorization: `Token ${this.apiKey}` },
      });
      this.ws = socket;
      const isCurrent = () => this.ws === socket && !this.closed;
      // Handshake watchdog: a CONNECTING socket that never opens/errors
      // would buffer audio forever with no reconnect ever scheduled.
      this.clearConnectTimer();
      this.connectTimer = setTimeout(() => {
        this.connectTimer = null;
        if (!isCurrent() || openedOnce) return;
        settled = true;
        logServerEvent('DEEPGRAM_CONNECT_TIMEOUT', `No open within ${DG_CONNECT_TIMEOUT_MS}ms`, true);
        if (!openedOnce && this.baseWsUrl.includes('api.eu.deepgram.com')) this.useUsFallbackHost = !this.useUsFallbackHost;
        this.killSocket(socket);
        this.scheduleReconnect('Deepgram connect timeout');
      }, DG_CONNECT_TIMEOUT_MS);

      socket.on('pong', () => {
        if (isCurrent()) this.lastPongAt = Date.now();
      });

      socket.on('open', () => {
        if (!isCurrent()) {
          this.killSocket(socket);
          return;
        }
        openedOnce = true;
        this.activeTurnInFlight = false;
        this.clearConnectTimer();
        this.lastPongAt = Date.now();
        this.reconnectAttempts = 0;
        this.lastErrorWasDns = false;
        if (this.countdownTimer) {
          clearInterval(this.countdownTimer);
          this.countdownTimer = null;
        }
        // Flush only fresh buffered audio; drop anything older than 45s.
        // WebM on a REconnect: buffered chunks are headerless continuation
        // of the dead stream — a new DG stream cannot decode them. Drop
        // them; the PWA restarts its recorder for a fresh EBML header.
        // (First open keeps them: the first chunk carries the header.)
        if (this.encoding === 'webm' && this.hasOpenedOnce) {
          this.pendingAudio = [];
        }
        this.hasOpenedOnce = true;
        const flushNow = Date.now();
        this.pendingAudio = this.pendingAudio.filter((e) => flushNow - e.at <= STALE_AUDIO_MS);
        while (this.pendingAudio.length > 0 && socket.readyState === WebSocket.OPEN) {
          const entry = this.pendingAudio.shift()!;
          if (Date.now() - entry.at > STALE_AUDIO_MS) continue;
          socket.send(entry.chunk);
          this.lastAudioSentAt = Date.now();
        }
        // Reapply stage thresholds/keyterms: the new socket would otherwise
        // silently revert to patient defaults mid-negotiation.
        if (this.lastStageConfig) this.configureStage(this.lastStageConfig);
        this.events.onStatus({
          connected: true,
          offline: false,
          reconnecting: false,
          reason: null,
          retry_in_sec: null,
          engine: this.activeEngine,
        });
        if (this.keepAliveTimer) clearInterval(this.keepAliveTimer);
        this.keepAliveTimer = setInterval(() => {
          if (!isCurrent() || socket.readyState !== WebSocket.OPEN) return;
          // Half-open detection: ping goes out every cycle; if no pong (or
          // message) comes back, the socket is dead even though it still
          // reports OPEN and audio is vanishing into it.
          if (Date.now() - this.lastPongAt > DG_HALF_OPEN_MS) {
            logServerEvent('DEEPGRAM_HALF_OPEN', `No pong/message for >${DG_HALF_OPEN_MS}ms — reconnecting`, true);
            if (this.keepAliveTimer) clearInterval(this.keepAliveTimer);
            this.keepAliveTimer = null;
            this.resolveForceEndWaiters();
            this.killSocket(socket);
            this.scheduleReconnect('Deepgram connection lost (half-open)');
            return;
          }
          try {
            socket.ping();
          } catch {
            // ignore; half-open check above will catch a dead socket
          }
          if (this.activeEngine === 'flux') {
            // Flux /v2/listen drops idle sockets after 10s with no audio frames (NET-0001).
            // Send a 20ms silent PCM frame when idle >3.5s so connection never dies mid-call.
            if (Date.now() - this.lastAudioSentAt > 3500) {
              try {
                socket.send(Buffer.alloc(640));
                this.lastAudioSentAt = Date.now();
              } catch {
                // ignore
              }
            }
          } else {
            try {
              socket.send(JSON.stringify({ type: 'KeepAlive' }));
            } catch {
              // ignore
            }
          }
        }, 3000);
      });

      socket.on('message', (raw) => {
        if (!isCurrent()) return;
        const now = Date.now();
        this.lastPongAt = now;
        try {
          const msg = JSON.parse(raw.toString());

          // Deepgram Flux /v2/listen TurnInfo events
          if (msg.type === 'TurnInfo') {
            const eventName = msg.event as string;
            const transcript = String(msg.transcript || '').trim();
            const turnIndex = Number(msg.turn_index ?? 0);
            const sequenceId = Number(msg.sequence_id ?? 0);

            if (eventName === 'StartOfTurn') {
              this.activeTurnInFlight = true;
              if (transcript.length > 0) {
                this.events.onStartOfTurn?.({
                  text: transcript,
                  turnIndex,
                  sequenceId,
                  receivedAtMs: now,
                });
                this.events.onTranscript({
                  text: transcript,
                  isFinal: false,
                  speechFinal: false,
                  turnIndex,
                  sequenceId,
                  receivedAtMs: now,
                });
              }
              return;
            }

            if (eventName === 'Update') {
              this.activeTurnInFlight = true;
              if (transcript.length > 0) {
                this.events.onTranscript({
                  text: transcript,
                  isFinal: false,
                  speechFinal: false,
                  turnIndex,
                  sequenceId,
                  receivedAtMs: now,
                });
              }
              return;
            }

            if (eventName === 'EndOfTurn') {
              this.activeTurnInFlight = false;
              const trigRaw = String(msg.trigger || 'model');
              const trigger: TurnTrigger =
                trigRaw === 'manual' ? 'manual' : trigRaw === 'timeout' ? 'timeout' : 'model';
              const confidence = Number(msg.end_of_turn_confidence ?? 0);
              if (transcript.length > 0) {
                if (this.events.onEndOfTurn) {
                  this.events.onEndOfTurn({
                    text: transcript,
                    turnIndex,
                    sequenceId,
                    trigger,
                    confidence,
                    receivedAtMs: now,
                  });
                } else {
                  this.events.onTranscript({
                    text: transcript,
                    isFinal: true,
                    speechFinal: true,
                    turnIndex,
                    sequenceId,
                    receivedAtMs: now,
                  });
                }
              }
              this.resolveForceEndWaiters();
              return;
            }
            return;
          }

          if (msg.type === 'Warning' && msg.code === 'FORCE_END_TURN_NO_ACTIVE_TURN') {
            this.activeTurnInFlight = false;
            this.resolveForceEndWaiters();
            return;
          }

          if (msg.type === 'Error') {
            const desc = String(msg.description || msg.message || 'Deepgram stream error');
            logServerEvent('DEEPGRAM_MSG_ERROR', desc, true);
            if (this.activeEngine === 'flux') {
              this.activeEngine = 'nova3';
            }
            settled = true;
            if (this.keepAliveTimer) clearInterval(this.keepAliveTimer);
            this.keepAliveTimer = null;
            this.resolveForceEndWaiters();
            this.killSocket(socket);
            this.scheduleReconnect(desc);
            return;
          }

          // Nova-3 /v1/listen events
          if (msg.type === 'UtteranceEnd') {
            this.events.onUtteranceEnd(now);
            return;
          }
          const alt = msg?.channel?.alternatives?.[0];
          const transcript = (alt?.transcript || '').trim();
          if (transcript.length > 0) {
            this.events.onTranscript({
              text: transcript,
              isFinal: Boolean(msg.is_final),
              speechFinal: Boolean(msg.speech_final),
              receivedAtMs: now,
            });
          }
        } catch {
          // Ignore malformed frames
        }
      });

      socket.on('unexpected-response', (_req, res) => {
        if (!isCurrent() || settled) return;
        settled = true;
        this.clearConnectTimer();
        // Close the failed socket: left alive it can still open later and
        // become a duplicate DG stream beside its replacement.
        this.killSocket(socket);
        const msg = `Deepgram HTTP ${res.statusCode} ${res.statusMessage || ''}`.trim();
        logServerEvent('DEEPGRAM_HTTP_ERROR', `${msg} (${url.split('?')[0]})`, true);
        if (this.activeEngine === 'flux' && res.statusCode && [400,401,403].includes(res.statusCode)) {
          this.activeEngine = 'nova3';
        }
        this.scheduleReconnect(msg);
      });

      socket.on('error', (err) => {
        if (!isCurrent() || settled) return;
        settled = true;
        this.clearConnectTimer();
        this.killSocket(socket);
        const msg = err?.message || 'socket error';
        logServerEvent('DEEPGRAM_WS_ERROR', `${msg} (${url.split('?')[0]})`, true);
        this.lastErrorWasDns = /ENOTFOUND|EAI_AGAIN|ETIMEDOUT/i.test(msg);
        if (!openedOnce && this.lastErrorWasDns && this.baseWsUrl.includes('api.eu.deepgram.com')) {
          this.useUsFallbackHost = !this.useUsFallbackHost;
        }
        this.scheduleReconnect(this.lastErrorWasDns ? 'Deepgram DNS/network' : msg);
      });

      socket.on('close', (code, reasonBuf) => {
        // A superseded socket closing must not clear the new socket's
        // keepalive or schedule a second reconnect.
        if (this.ws !== socket) return;
        this.ws = null;
        this.clearConnectTimer();
        if (this.keepAliveTimer) clearInterval(this.keepAliveTimer);
        this.keepAliveTimer = null;
        this.resolveForceEndWaiters();
        if (!this.closed && !settled) {
          settled = true;
          const rStr = reasonBuf ? reasonBuf.toString() : '';
          logServerEvent('DEEPGRAM_WS_CLOSE', `Closed code=${code} reason=${rStr || 'none'}`, code !== 1000);
          this.scheduleReconnect('Deepgram stream closed');
        }
      });
    } catch (err: any) {
      this.scheduleReconnect(err?.message || 'Deepgram init failed');
    }
  }

  configureStage(params: { thresholds?: FluxThresholds; keyterms?: string[] }): void {
    // Remember even while disconnected/connecting: reapplied on next open
    // instead of silently reverting to patient defaults after a reconnect.
    this.lastStageConfig = {
      thresholds: params.thresholds ?? this.lastStageConfig?.thresholds,
      keyterms: params.keyterms ?? this.lastStageConfig?.keyterms,
    };
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    if (this.activeEngine !== 'flux') return;
    try {
      const payload: Record<string, unknown> = { type: 'Configure' };
      if (this.lastStageConfig?.thresholds) payload.thresholds = this.lastStageConfig.thresholds;
      if (this.lastStageConfig?.keyterms && this.lastStageConfig.keyterms.length > 0) {
        payload.keyterms = this.buildKeyterms(this.lastStageConfig.keyterms);
      }
      this.ws.send(JSON.stringify(payload));
    } catch {
      // Non-fatal mid-stream configure failure
    }
  }

  private resolveForceEndWaiters(): void {
    while (this.forceEndWaiters.length > 0) {
      const fn = this.forceEndWaiters.shift();
      fn?.();
    }
  }

  forceEndTurn(): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    if (this.activeEngine !== 'flux') return;
    try {
      this.ws.send(JSON.stringify({ type: 'ForceEndTurn' }));
    } catch {
      // Non-fatal
    }
  }

  /**
   * Flush active turn cleanly on Flux BEFORE CloseStream (CloseStream alone does NOT emit EndOfTurn).
   */
  async flushActiveTurn(timeoutMs: number = 450): Promise<void> {
    const socket = this.ws;
    if (!socket || socket.readyState !== WebSocket.OPEN) return;
    if (this.activeEngine !== 'flux') return;
    await new Promise<void>((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        // Remove our waiter so a timed-out flush leaves nothing behind
        // for a later turn's EndOfTurn to trip over.
        const idx = this.forceEndWaiters.indexOf(waiter);
        if (idx >= 0) this.forceEndWaiters.splice(idx, 1);
        resolve();
      };
      const waiter = () => finish();
      const timer = setTimeout(finish, timeoutMs);
      this.forceEndWaiters.push(waiter);
      try {
        socket.send(JSON.stringify({ type: 'ForceEndTurn' }));
      } catch {
        finish();
      }
    });
  }

  /**
   * Simulates a mid-call Deepgram socket drop (for live reconnect verification).
   */
  simulateMidCallDrop(reason: string = 'Simulated mid-call Deepgram drop'): boolean {
    if (this.closed) return false;
    if (this.keepAliveTimer) {
      clearInterval(this.keepAliveTimer);
      this.keepAliveTimer = null;
    }
    this.clearConnectTimer();
    this.killSocket(this.ws);
    this.resolveForceEndWaiters();
    this.scheduleReconnect(reason);
    return true;
  }

  /** A dead/replaced stream has no active turn on the next socket. */
  private resetTurnState(): void {
    this.activeTurnInFlight = false;
    this.resolveForceEndWaiters();
  }

  private scheduleReconnect(reason: string): void {
    if (this.closed || this.reconnectTimer) return;
    this.resetTurnState();

    this.reconnectAttempts += 1;
    // Calm stepped backoff up to 5s — never gives up permanently so calls auto-recover without restart!
    const delayMs =
      this.reconnectAttempts === 1
        ? 250
        : this.reconnectAttempts === 2
        ? 2000
        : this.reconnectAttempts === 3
        ? 3000
        : 5000;
    let remainingSec = Math.max(1, Math.ceil(delayMs / 1000));
    const offlineFallbackActive = this.reconnectAttempts >= 3;

    const emitCountdown = () => {
      this.events.onStatus({
        connected: false,
        offline: offlineFallbackActive,
        reconnecting: true,
        retry_in_sec: remainingSec,
        reason: `AUDIO LOST (${reason}) — retrying in ${remainingSec}s (type-in ready)`,
        engine: this.activeEngine,
      });
    };
    emitCountdown();

    if (this.countdownTimer) clearInterval(this.countdownTimer);
    if (remainingSec > 1) {
      this.countdownTimer = setInterval(() => {
        remainingSec = Math.max(1, remainingSec - 1);
        emitCountdown();
      }, 1000);
    }

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.countdownTimer) {
        clearInterval(this.countdownTimer);
        this.countdownTimer = null;
      }
      if (!this.closed) {
        this.connect();
      }
    }, delayMs);
  }

  sendAudio(chunk: Buffer): void {
    if (this.closed) return;
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      // Backpressure: >1MB unsent means the DG socket is stalled; queued
      // audio is stale and must be dropped, not buffered without bound.
      if (this.ws.bufferedAmount > 1024 * 1024) return;
      try {
        this.ws.send(chunk);
        this.lastAudioSentAt = Date.now();
        return;
      } catch {
        // fall through to the timestamped buffer
      }
    }
    const now = Date.now();
    this.pendingAudio.push({ chunk, at: now });
    // Drop stale audio (>45s) instead of transcribing old speech as new.
    while (this.pendingAudio.length > 0 && now - this.pendingAudio[0].at > STALE_AUDIO_MS) {
      this.pendingAudio.shift();
    }
    if (this.pendingAudio.length > 600) {
      this.pendingAudio.splice(0, this.pendingAudio.length - 600);
    }
  }

  close(): void {
    this.closed = true;
    // Capture BEFORE resetTurnState clears it, or the ForceEndTurn below
    // is dead code and the last spoken turn never flushes on close.
    const turnWasInFlight = this.activeTurnInFlight;
    this.resetTurnState();
    this.clearConnectTimer();
    if (this.keepAliveTimer) clearInterval(this.keepAliveTimer);
    this.keepAliveTimer = null;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    if (this.countdownTimer) clearInterval(this.countdownTimer);
    this.countdownTimer = null;
    this.pendingAudio = [];
    const socket = this.ws;
    this.ws = null;
    if (!socket) return;
    if (socket.readyState === WebSocket.OPEN) {
      try {
        if (this.activeEngine === 'flux' && turnWasInFlight) {
          socket.send(JSON.stringify({ type: 'ForceEndTurn' }));
        }
        socket.send(JSON.stringify({ type: 'CloseStream' }));
      } catch {
        // ignore
      }
    }
    // CONNECTING/CLOSING sockets are terminated too — previously they were
    // left as zombies that could open after the call ended and stream on.
    this.killSocket(socket);
  }
}

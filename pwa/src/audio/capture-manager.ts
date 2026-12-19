export type CaptureMode = 'tab_audio' | 'mic_fallback';
export type EncoderUsed = 'linear16' | 'webm';

export interface CaptureStatus {
  state: 'idle' | 'active' | 'recovering' | 'error';
  mode: CaptureMode;
  encoder: EncoderUsed;
  userSpeaking: boolean;
  message: string | null;
}

export interface CaptureCallbacks {
  onAudioChunk: (chunk: ArrayBuffer) => void;
  onStatusChange: (status: CaptureStatus) => void;
}

/**
 * Manages laptop-first TINE/YouTube tab audio capture (getDisplayMedia) + local user mic VAD,
 * plus Speakerphone Mic Fallback (with echoCancellation disabled so speaker audio is heard).
 * Never uses browser Web Speech API.
 */
export class AudioCaptureManager {
  private brokerStream: MediaStream | null = null;
  private displayVideoTracks: MediaStreamTrack[] = [];
  private localMicStream: MediaStream | null = null;
  private audioCtx: AudioContext | null = null;
  private vadCtx: AudioContext | null = null;
  private workletNode: AudioWorkletNode | null = null;
  private mediaRecorder: MediaRecorder | null = null;
  private vadTimer: number | null = null;
  private chunkWatchdogTimer: number | null = null;
  private muteGraceTimer: number | null = null;
  private errorRetryTimer: number | null = null;
  private errorRetryCount = 0;
  // Single source of truth for capture state: VAD/unmute events must never
  // overwrite a recovering/error state with a false "active" (sticky/false-clear banner).
  private currentState: CaptureStatus['state'] = 'idle';
  private currentMessage: string | null = null;
  private wakeLock: WakeLockSentinel | null = null;

  private activeMode: CaptureMode = 'tab_audio';
  private activeEncoder: EncoderUsed = 'linear16';
  private stoppedByUser = false;
  // Generation guards: stop() (or a newer start/recovery) invalidates every
  // in-flight async step, so a stream/encoder acquired after stop can never
  // come alive, emit 'active' after 'idle', or send stale chunks.
  private lifecycleGen = 0;
  private pipelineGen = 0;
  private startInFlight = false;
  private recoveryAttempts = 0;
  private lastChunkAt = 0;
  private isRecovering = false;
  private ttsSuppressed = false;

  constructor(private readonly callbacks: CaptureCallbacks) {}

  setTtsSuppression(suppress: boolean): void {
    this.ttsSuppressed = suppress;
    // WebM TTS suppression is MIC_FALLBACK ONLY: in tab_audio the TTS
    // plays into Ali's headphones and is not in the captured tab stream,
    // so pausing the recorder there only deletes broker speech.
    // Mic mode: dropping chunks while TTS speaks tears the WebM stream
    // (missing clusters, timestamp jump). Pause instead — no chunks are
    // produced and resume continues the same valid WebM stream.
    // (linear16 sends explicit silence frames; WebM has no equivalent.)
    const recorder = this.mediaRecorder;
    if (!recorder) return;
    try {
      if (suppress && this.activeMode === 'mic_fallback' && recorder.state === 'recording') recorder.pause();
      else if ((!suppress || this.activeMode !== 'mic_fallback') && recorder.state === 'paused') {
        this.lastChunkAt = Date.now();
        recorder.resume();
      }
    } catch {
      // Recorder state raced teardown; chunk watchdog covers a dead one.
    }
  }

  /**
   * Restart the WebM recorder so the next chunk carries a fresh EBML
   * header. Required after any transport/DG reconnect: a new Deepgram
   * stream cannot decode headerless WebM continuation chunks. No-op for
   * linear16 (raw PCM needs no header).
   */
  restartWebmRecorder(): void {
    if (this.stoppedByUser || this.isRecovering || this.activeEncoder !== 'webm') return;
    const stream = this.brokerStream;
    if (!stream || !stream.getAudioTracks().some((t) => t.readyState === 'live')) return;
    const old = this.mediaRecorder;
    this.mediaRecorder = null;
    if (old) {
      old.ondataavailable = null;
      old.onerror = null;
      old.onstop = null;
      if (old.state !== 'inactive') {
        try {
          old.stop();
        } catch {
          // ignore
        }
      }
    }
    this.lastChunkAt = Date.now();
    this.startWebmRecorder(stream, this.lifecycleGen, this.pipelineGen);
  }

  private startWebmRecorder(stream: MediaStream, gen: number, pipeline: number): void {
    const isLivePipeline = () =>
      !this.stoppedByUser && gen === this.lifecycleGen && pipeline === this.pipelineGen;
    const mimeType = MediaRecorder.isTypeSupported('audio/webm;codecs=opus')
      ? 'audio/webm;codecs=opus'
      : 'audio/webm';
    const recorder = new MediaRecorder(stream, { mimeType });
    this.mediaRecorder = recorder;
    recorder.ondataavailable = async (ev) => {
      // Identity guard: a superseded recorder's final chunk must not be
      // delivered into the new stream (headerless / wrong-stream audio).
      if (this.mediaRecorder !== recorder) return;
      if (isLivePipeline() && ev.data && ev.data.size > 0) {
        this.noteChunkArrived();
        if (this.activeMode === 'mic_fallback' && this.ttsSuppressed) return;
        const buf = await ev.data.arrayBuffer();
        if (isLivePipeline() && this.mediaRecorder === recorder) {
          this.callbacks.onAudioChunk(buf);
        }
      }
    };
    recorder.onerror = () => {
      if (this.mediaRecorder === recorder && !this.stoppedByUser) {
        this.safeRecovery('WebM recorder error');
      }
    };
    recorder.onstop = () => {
      // Unexpected stop (not our restart/teardown, which nulls onstop):
      // surface it instead of silently sending no audio forever.
      if (this.mediaRecorder === recorder && !this.stoppedByUser && !this.isRecovering) {
        this.safeRecovery('WebM recorder stopped unexpectedly');
      }
    };
    recorder.start(150);
    if (this.ttsSuppressed && this.activeMode === 'mic_fallback') {
      try {
        recorder.pause();
      } catch {
        // ignore
      }
    }
  }

  private safeRecovery(reason: string): void {
    void this.attemptAutoRecovery(reason).catch(() => {
      // Recovery reports through status; never an unhandled rejection.
    });
  }

  private assertLive(gen: number): void {
    if (this.stoppedByUser || gen !== this.lifecycleGen) {
      throw new Error('Capture stopped');
    }
  }

  async start(preferredMode: CaptureMode = 'tab_audio'): Promise<{ encoder: EncoderUsed; mode: CaptureMode }> {
    if (this.startInFlight || this.currentState === 'active' || this.currentState === 'recovering') {
      return { encoder: this.activeEncoder, mode: this.activeMode };
    }
    this.startInFlight = true;
    const gen = ++this.lifecycleGen;
    try {
      return await this.startInternal(preferredMode, gen);
    } finally {
      this.startInFlight = false;
    }
  }

  private async startInternal(
    preferredMode: CaptureMode,
    gen: number
  ): Promise<{ encoder: EncoderUsed; mode: CaptureMode }> {
    this.stoppedByUser = false;
    this.recoveryAttempts = 0;
    this.errorRetryCount = 0;
    this.isRecovering = false;
    this.activeMode = preferredMode;
    await this.requestWakeLock();
    this.assertLive(gen);

    if (preferredMode === 'tab_audio' && navigator.mediaDevices?.getDisplayMedia) {
      let displayStream: MediaStream;
      try {
        displayStream = await navigator.mediaDevices.getDisplayMedia({
          video: true,
          audio: {
            echoCancellation: false,
            noiseSuppression: false,
            autoGainControl: false,
            suppressLocalAudioPlayback: false,
          } as MediaTrackConstraints,
        });
      } catch (err: any) {
        if (this.stoppedByUser || gen !== this.lifecycleGen) throw err;
        // User cancelled Chrome picker or permission denied -> fall back cleanly to Speakerphone Mic if available
        this.activeMode = 'mic_fallback';
        try {
          this.brokerStream = await this.acquireSpeakerphoneMicStream();
          this.assertLive(gen);
        } catch (micErr: any) {
          if (this.stoppedByUser || gen !== this.lifecycleGen) {
            this.brokerStream?.getTracks().forEach((t) => t.stop());
            this.brokerStream = null;
            throw micErr;
          }
          const msg = `Tab share cancelled (${err?.message || 'denied'}) — Speakerphone Mic bhi available nahi hai.`;
          this.emitStatus('error', msg);
          throw new Error(msg);
        }
        return this.finishStart(gen);
      }

      if (this.stoppedByUser || gen !== this.lifecycleGen) {
        displayStream.getTracks().forEach((t) => t.stop());
        throw new Error('Capture stopped');
      }
      if (displayStream.getAudioTracks().length === 0) {
        displayStream.getTracks().forEach((t) => t.stop());
        const msg =
          "NO TAB AUDIO DETECTED! Dobara START dabaein aur Chrome picker mein 'Also share tab audio' ✓ zaroor tick karein.";
        this.emitStatus('error', msg);
        throw new Error(msg);
      }

      // CRITICAL FIX: Keep display video tracks alive (disabled, not stopped!) so Windows Chrome
      // does NOT kill the tab-audio capture pipeline when video stops. Stop them only on endCall().
      this.displayVideoTracks = displayStream.getVideoTracks();
      this.displayVideoTracks.forEach((vt) => {
        vt.enabled = false;
        vt.onended = () => {
          if (!this.stoppedByUser) {
            this.safeRecovery('Shared tab closed');
          }
        };
      });

      this.brokerStream = new MediaStream(displayStream.getAudioTracks());
      // Local mic strictly for detecting when Ali Gohar is speaking (never sent to Deepgram)
      void this.startLocalMicVad();
    } else {
      this.activeMode = 'mic_fallback';
      this.brokerStream = await this.acquireSpeakerphoneMicStream();
      if (this.stoppedByUser || gen !== this.lifecycleGen) {
        this.brokerStream.getTracks().forEach((t) => t.stop());
        this.brokerStream = null;
        throw new Error('Capture stopped');
      }
    }

    return this.finishStart(gen);
  }

  private async finishStart(gen: number): Promise<{ encoder: EncoderUsed; mode: CaptureMode }> {
    if (!this.brokerStream) {
      throw new Error('No audio stream acquired');
    }
    this.assertLive(gen);
    this.attachWatchdog(this.brokerStream);
    this.lastChunkAt = Date.now();
    this.activeEncoder = await this.startEncoderPipeline(this.brokerStream, gen);
    this.assertLive(gen);
    this.startChunkWatchdog();

    this.emitStatus(
      'active',
      this.activeMode === 'tab_audio'
        ? 'TINE / Tab Audio connected (Headset safe)'
        : 'Speakerphone Mic active (Echo gate ON)'
    );

    return { encoder: this.activeEncoder, mode: this.activeMode };
  }

  /**
   * Speakerphone Mic mode: echoCancellation & noiseSuppression MUST be FALSE
   * so Chrome does not cancel out the broker's voice coming from the laptop speaker.
   */
  private async acquireSpeakerphoneMicStream(): Promise<MediaStream> {
    if (!navigator.mediaDevices?.getUserMedia) {
      throw new Error('Microphone API unavailable — use Type-In Fallback Box below.');
    }
    return navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: true,
        channelCount: 1,
      },
    });
  }

  /**
   * Local-only Mic VAD for Tab Audio mode (detects when user is reading aloud).
   */
  private async startLocalMicVad(): Promise<void> {
    const gen = this.lifecycleGen;
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
      if (this.stoppedByUser || gen !== this.lifecycleGen) {
        stream.getTracks().forEach((t) => t.stop());
        return;
      }
      this.localMicStream = stream;
      this.vadCtx = new AudioContext();
      if (this.vadCtx.state === 'suspended') {
        await this.vadCtx.resume();
      }
      const src = this.vadCtx.createMediaStreamSource(this.localMicStream);
      const analyser = this.vadCtx.createAnalyser();
      analyser.fftSize = 512;
      src.connect(analyser);
      const data = new Uint8Array(analyser.frequencyBinCount);
      let lastSpeaking = false;

      this.vadTimer = window.setInterval(() => {
        if (this.stoppedByUser) return;
        analyser.getByteTimeDomainData(data);
        let sum = 0;
        for (let i = 0; i < data.length; i++) {
          const v = (data[i] - 128) / 128;
          sum += v * v;
        }
        const rms = Math.sqrt(sum / data.length);
        const speaking = rms > 0.045;
        if (speaking !== lastSpeaking) {
          lastSpeaking = speaking;
          this.callbacks.onStatusChange({
            state: this.currentState,
            mode: this.activeMode,
            encoder: this.activeEncoder,
            userSpeaking: speaking,
            message: this.currentMessage,
          });
        }
      }, 150);
    } catch {
      // Optional local VAD mic failure never breaks broker tab audio
    }
  }

  private attachWatchdog(stream: MediaStream): void {
    const track = stream.getAudioTracks()[0];
    if (!track) return;

    track.onended = () => {
      if (!this.stoppedByUser) {
        this.safeRecovery('Audio track ended');
      }
    };

    // Chrome fires onmute whenever a tab has no audio playing yet (e.g. TINE dialing or paused YouTube).
    // Do NOT emit "AUDIO LOST — reconnecting..." while track.readyState === 'live' — tab silence is normal!
    track.onmute = () => {
      if (this.stoppedByUser) return;
      if (this.muteGraceTimer) clearTimeout(this.muteGraceTimer);
      this.muteGraceTimer = window.setTimeout(() => {
        if (this.stoppedByUser || this.isRecovering) return;
        if (track.readyState !== 'live') {
          this.safeRecovery('Audio track ended while muted');
          return;
        }
        if (track.muted && this.currentState === 'active') {
          // Tab silence is NOT audio lost: live track, just no caller sound yet.
          this.emitStatus(
            'active',
            this.activeMode === 'tab_audio'
              ? 'Tab Audio Live · waiting for caller sound...'
              : 'Speakerphone Mic Live · standby'
          );
        }
      }, 2500);
    };

    track.onunmute = () => {
      if (this.muteGraceTimer) {
        clearTimeout(this.muteGraceTimer);
        this.muteGraceTimer = null;
      }
      if (this.stoppedByUser || this.isRecovering) return;
      if (this.currentState === 'error' && track.readyState === 'live') {
        // Sound source came back after an error: retry recovery immediately.
        this.recoveryAttempts = 0;
        this.errorRetryCount = 0;
        this.safeRecovery('Audio source returned');
        return;
      }
      if (this.currentState === 'active') {
        this.emitStatus(
          'active',
          this.activeMode === 'tab_audio'
            ? 'TINE / Tab Audio active (Headset safe)'
            : 'Speakerphone Mic active (Echo gate ON)'
        );
      }
    };
  }

  private startChunkWatchdog(): void {
    if (this.chunkWatchdogTimer) clearInterval(this.chunkWatchdogTimer);
    this.chunkWatchdogTimer = window.setInterval(() => {
      if (this.stoppedByUser || this.isRecovering) return;
      if (this.mediaRecorder?.state === 'paused') {
        // TTS suppression pause: intentional silence, not a stall.
        this.lastChunkAt = Date.now();
        return;
      }
      const age = Date.now() - this.lastChunkAt;
      if (age > 7500) {
        this.safeRecovery('Audio stream stalled (no frames > 7.5s)');
      }
    }, 2000);
  }

  private teardownEncoderOnly(): void {
    // Invalidate the pipeline first: recorder.stop() fires a final
    // ondataavailable and worklet messages can already be queued — neither
    // may deliver a stale/wrong-encoder chunk after teardown.
    this.pipelineGen += 1;
    if (this.chunkWatchdogTimer) {
      clearInterval(this.chunkWatchdogTimer);
      this.chunkWatchdogTimer = null;
    }
    if (this.mediaRecorder) {
      this.mediaRecorder.ondataavailable = null;
      this.mediaRecorder.onerror = null;
      this.mediaRecorder.onstop = null;
      if (this.mediaRecorder.state !== 'inactive') {
        try {
          this.mediaRecorder.stop();
        } catch {
          // ignore
        }
      }
    }
    this.mediaRecorder = null;
    if (this.workletNode) {
      this.workletNode.port.onmessage = null;
      this.workletNode.disconnect();
      this.workletNode = null;
    }
    if (this.audioCtx) {
      void this.audioCtx.close().catch(() => {});
      this.audioCtx = null;
    }
  }

  private lostLabel(mode: CaptureMode = this.activeMode): string {
    return mode === 'tab_audio' ? 'TAB AUDIO BAND' : 'MIC BAND';
  }

  private scheduleErrorRetry(): void {
    // Error banner must not stick forever: slow auto-retry (capped, so a denied
    // mic permission does not prompt-loop), cleared the moment audio is live.
    if (this.errorRetryTimer || this.stoppedByUser || this.errorRetryCount >= 6) return;
    this.errorRetryTimer = window.setTimeout(() => {
      this.errorRetryTimer = null;
      if (this.stoppedByUser || this.currentState !== 'error') return;
      this.errorRetryCount += 1;
      this.recoveryAttempts = 0;
      this.safeRecovery('Auto-retry after audio error');
    }, 8000);
  }

  private noteChunkArrived(): void {
    this.lastChunkAt = Date.now();
    if (!this.stoppedByUser && !this.isRecovering && this.currentState !== 'active') {
      // Frames flowing again = audio live: auto-clear any lost/error banner.
      this.recoveryAttempts = 0;
      this.errorRetryCount = 0;
      if (this.errorRetryTimer) {
        clearTimeout(this.errorRetryTimer);
        this.errorRetryTimer = null;
      }
      this.emitStatus('active', 'Audio Live · reconnected automatically');
    }
  }

  async attemptAutoRecovery(reason: string): Promise<boolean> {
    if (this.stoppedByUser || this.isRecovering) return false;
    if (this.recoveryAttempts >= 5) {
      this.emitStatus(
        'error',
        `AUDIO LOST — ${this.lostLabel()} (${reason}) — Type-In Fallback Box use karein, auto-retry chal raha hai`
      );
      this.scheduleErrorRetry();
      return false;
    }

    this.isRecovering = true;
    const gen = this.lifecycleGen;
    this.recoveryAttempts += 1;
    this.emitStatus(
      'recovering',
      `AUDIO LOST — ${this.lostLabel()} (${reason}) — reconnecting (#${this.recoveryAttempts})...`
    );

    const savedMode = this.activeMode;
    const liveTabAudioTrack = this.brokerStream?.getAudioTracks().find((t) => t.readyState === 'live');

    // If Tab Audio itself is still live (only encoder/AudioContext hiccuped), preserve Tab Audio instead of downgrading to Mic!
    if (savedMode === 'tab_audio' && liveTabAudioTrack && this.brokerStream) {
      this.teardownEncoderOnly();
      await new Promise((r) => setTimeout(r, 250));
      if (this.stoppedByUser || gen !== this.lifecycleGen) {
        this.isRecovering = false;
        return false;
      }
      try {
        this.lastChunkAt = Date.now();
        const stream = this.brokerStream;
        this.activeEncoder = await this.startEncoderPipeline(stream, gen);
        this.assertLive(gen);
        this.startChunkWatchdog();
        this.isRecovering = false;
        this.recoveryAttempts = 0;
        // Status carries mode+encoder: App reconnects the server WS if
        // either changed, so DG encoding/echo-gate match the new pipeline.
        this.emitStatus('active', 'Audio Live · Tab Audio encoder recovered');
        return true;
      } catch {
        if (this.stoppedByUser || gen !== this.lifecycleGen) {
          this.isRecovering = false;
          return false;
        }
        // Fall through to full stream recovery below
      }
    }

    this.teardownPipelinesOnly();

    await new Promise((r) => setTimeout(r, 400));
    if (this.stoppedByUser || gen !== this.lifecycleGen) {
      this.isRecovering = false;
      return false;
    }

    try {
      // If tab audio stream itself ended, auto-fallback to Speakerphone Mic so call continues seamlessly
      const micStream = await this.acquireSpeakerphoneMicStream();
      if (this.stoppedByUser || gen !== this.lifecycleGen) {
        // Stop raced the mic acquisition: kill the just-acquired stream,
        // never emit 'active' after 'idle'.
        micStream.getTracks().forEach((t) => t.stop());
        this.isRecovering = false;
        return false;
      }
      this.activeMode = 'mic_fallback';
      this.brokerStream = micStream;
      this.attachWatchdog(this.brokerStream);
      this.lastChunkAt = Date.now();
      this.activeEncoder = await this.startEncoderPipeline(this.brokerStream, gen);
      this.assertLive(gen);
      this.startChunkWatchdog();
      this.isRecovering = false;
      this.recoveryAttempts = 0;
      this.emitStatus('active', 'Audio reconnected automatically (Speakerphone Mic)');
      return true;
    } catch {
      this.isRecovering = false;
      if (this.stoppedByUser || gen !== this.lifecycleGen) return false;
      this.emitStatus(
        'error',
        'AUDIO LOST — MIC BAND (mic recovery failed) — Type-In Fallback Box active, auto-retry chal raha hai'
      );
      this.scheduleErrorRetry();
      return false;
    }
  }

  private async startEncoderPipeline(stream: MediaStream, gen: number): Promise<EncoderUsed> {
    const pipeline = ++this.pipelineGen;
    const isLivePipeline = () =>
      !this.stoppedByUser && gen === this.lifecycleGen && pipeline === this.pipelineGen;
    try {
      // Native hardware sampleRate (typically 48kHz on Windows) prevents MediaStreamSource rate mismatch!
      const ctx = new AudioContext({ latencyHint: 'interactive' });
      this.audioCtx = ctx;
      if (ctx.state === 'suspended') {
        await ctx.resume();
      }
      await ctx.audioWorklet.addModule('/audio-processor.js');
      if (!isLivePipeline()) {
        // Stop/teardown raced the worklet load: do not resurrect a pipeline.
        if (this.audioCtx === ctx) this.audioCtx = null;
        await ctx.close().catch(() => {});
        throw new Error('Capture stopped');
      }
      const source = ctx.createMediaStreamSource(stream);
      const worklet = new AudioWorkletNode(ctx, 'linear16-pcm-processor');
      worklet.onprocessorerror = () => {
        if (isLivePipeline()) this.safeRecovery('Audio worklet processor error');
      };
      this.workletNode = worklet;
      worklet.port.onmessage = (e) => {
        if (isLivePipeline() && e.data instanceof ArrayBuffer) {
          this.noteChunkArrived();
          if (this.activeMode === 'mic_fallback' && this.ttsSuppressed) {
            this.callbacks.onAudioChunk(new ArrayBuffer(e.data.byteLength));
          } else {
            this.callbacks.onAudioChunk(e.data);
          }
        }
      };
      source.connect(worklet);

      const muteGain = ctx.createGain();
      muteGain.gain.value = 0;
      worklet.connect(muteGain);
      muteGain.connect(ctx.destination);
      return 'linear16';
    } catch (err) {
      if (!isLivePipeline()) throw err;
      this.startWebmRecorder(stream, gen, pipeline);
      return 'webm';
    }
  }

  private teardownPipelinesOnly(): void {
    this.teardownEncoderOnly();
    if (this.muteGraceTimer) {
      clearTimeout(this.muteGraceTimer);
      this.muteGraceTimer = null;
    }
    if (this.brokerStream) {
      this.brokerStream.getTracks().forEach((t) => t.stop());
      this.brokerStream = null;
    }
    this.displayVideoTracks.forEach((t) => t.stop());
    this.displayVideoTracks = [];
  }

  stop(): void {
    // Invalidate in-flight start/recovery/encoder work BEFORE teardown so
    // nothing acquired afterwards can come alive or emit after 'idle'.
    this.lifecycleGen += 1;
    this.pipelineGen += 1;
    this.stoppedByUser = true;
    this.isRecovering = false;
    if (this.errorRetryTimer) {
      clearTimeout(this.errorRetryTimer);
      this.errorRetryTimer = null;
    }
    this.teardownPipelinesOnly();
    if (this.vadTimer) {
      clearInterval(this.vadTimer);
      this.vadTimer = null;
    }
    if (this.vadCtx) {
      void this.vadCtx.close().catch(() => {});
      this.vadCtx = null;
    }
    if (this.localMicStream) {
      this.localMicStream.getTracks().forEach((t) => t.stop());
      this.localMicStream = null;
    }
    if (this.wakeLock) {
      void this.wakeLock.release();
      this.wakeLock = null;
    }
    this.emitStatus('idle', null);
  }

  private emitStatus(state: CaptureStatus['state'], message: string | null): void {
    if (this.stoppedByUser && state !== 'idle') return;
    this.currentState = state;
    this.currentMessage = message;
    if (state === 'active') {
      this.errorRetryCount = 0;
      if (this.errorRetryTimer) {
        clearTimeout(this.errorRetryTimer);
        this.errorRetryTimer = null;
      }
    }
    this.callbacks.onStatusChange({
      state,
      mode: this.activeMode,
      encoder: this.activeEncoder,
      userSpeaking: false,
      message,
    });
  }

  private async requestWakeLock(): Promise<void> {
    try {
      if ('wakeLock' in navigator) {
        this.wakeLock = await navigator.wakeLock.request('screen');
      }
    } catch {
      // Ignore if unsupported
    }
  }
}

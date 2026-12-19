import React, { useState } from 'react';
import {
  AlertTriangle,
  Clock,
  History,
  Mic,
  Monitor,
  PhoneOff,
  Play,
  RefreshCw,
  Send,
  ShieldAlert,
  Volume2,
  VolumeX,
  WifiOff,
} from 'lucide-react';
import type { CaptureMode, CaptureStatus } from '../audio/capture-manager';
import type { CallMode, CopilotDirective, RateConfig, SayHistoryItem } from '../types';

function computeRateStaleness(rc: RateConfig | null): { weekLabel: string; basisLabel: string; isStale: boolean; ageDays: number } {
  const updated = rc?.updated_at || '';
  const ts = Date.parse(updated);
  const ageDays = Number.isFinite(ts) ? Math.max(0, Math.floor((Date.now() - ts) / (1000 * 60 * 60 * 24))) : 0;
  const threshold = rc?.stale_after_days ?? 10;
  return {
    weekLabel: rc?.week_label || (updated ? `Week of ${updated}` : 'DAT Spot Weekly Config'),
    basisLabel: (rc?.basis || 'all_in').toUpperCase().replace('_', '-'),
    isStale: Boolean(updated) && ageDays > threshold,
    ageDays,
  };
}

interface LiveScreenProps {
  callActive: boolean;
  callMode: CallMode;
  onChangeCallMode: (m: CallMode) => void;
  dispatcherIdentity?: string;
  rateConfig: RateConfig | null;
  captureMode: CaptureMode;
  onChangeCaptureMode: (m: CaptureMode) => void;
  captureStatus: CaptureStatus;
  audioLostBanner: string | null;
  echoFilteredNotice: string | null;
  directive: CopilotDirective | null;
  sayHistory?: SayHistoryItem[];
  liveTranscript: string;
  onStartCall: () => void;
  onEndCall: () => void;
  onRepeat: () => void;
  onSendFallbackText: (text: string) => void;
  ttsMuted: boolean;
  ttsSpeaking: boolean;
  onToggleTtsMute: () => void;
  onReplayTts: () => void;
  onReplayPrevious?: (text: string) => void;
}

export const LiveScreen: React.FC<LiveScreenProps> = ({
  callActive,
  callMode,
  onChangeCallMode,
  dispatcherIdentity = 'Ali Gohar — Gohar Dispatch — dispatchgohar@gmail.com',
  rateConfig,
  captureMode,
  onChangeCaptureMode,
  captureStatus,
  audioLostBanner,
  echoFilteredNotice,
  directive,
  sayHistory = [],
  liveTranscript,
  onStartCall,
  onEndCall,
  onRepeat,
  onSendFallbackText,
  ttsMuted,
  ttsSpeaking,
  onToggleTtsMute,
  onReplayTts,
  onReplayPrevious,
}) => {
  const [typedInput, setTypedInput] = useState('');

  const handleSubmitTyped = (e: React.FormEvent) => {
    e.preventDefault();
    const val = typedInput.trim();
    if (!val) return;
    onSendFallbackText(val);
    setTypedInput('');
  };

  if (!callActive) {
    const rateMeta = computeRateStaleness(rateConfig);
    return (
      <div className="mx-auto flex w-full max-w-3xl flex-col items-center justify-center gap-6 px-4 py-8 sm:py-14">
        <div className="w-full rounded-2xl border border-slate-800 bg-slate-900/70 p-6 text-center shadow-2xl sm:p-10">
          <div className="mb-3 inline-flex flex-wrap items-center justify-center gap-2 rounded-full border border-emerald-500/40 bg-emerald-500/10 px-4 py-1.5 text-sm font-semibold text-emerald-300">
            <span className="h-2.5 w-2.5 rounded-full bg-emerald-400" />
            READY — {rateMeta.weekLabel} ({rateMeta.basisLabel})
          </div>

          {rateMeta.isStale && (
            <div
              data-testid="stale-rate-warning"
              className="mt-2 rounded-xl border-2 border-amber-400 bg-amber-950/80 px-4 py-2.5 text-xs font-extrabold text-amber-100 sm:text-sm"
            >
              STALE RATE CONFIG ({rateMeta.ageDays} days old) — Profile &amp; Rates tab mein is haftay ke DAT spot numbers update karein!
            </div>
          )}

          {/* Pre-Call Mode Toggle ONLY (zero mid-call questions!) */}
          <div className="mt-4 flex flex-wrap items-center justify-center gap-2">
            <button
              type="button"
              data-testid="call-mode-broker"
              onClick={() => onChangeCallMode('BROKER')}
              className={`min-h-[44px] cursor-pointer rounded-xl border px-4 py-2 text-xs font-extrabold uppercase tracking-wide transition ${
                callMode === 'BROKER'
                  ? 'border-emerald-400 bg-emerald-500/20 text-emerald-200'
                  : 'border-slate-700 bg-slate-800/70 text-slate-300 hover:bg-slate-800'
              }`}
            >
              Broker Load Call
            </button>
            <button
              type="button"
              data-testid="call-mode-carrier"
              onClick={() => onChangeCallMode('CARRIER_SALES')}
              className={`min-h-[44px] cursor-pointer rounded-xl border px-4 py-2 text-xs font-extrabold uppercase tracking-wide transition ${
                callMode === 'CARRIER_SALES'
                  ? 'border-sky-400 bg-sky-500/20 text-sky-200'
                  : 'border-slate-700 bg-slate-800/70 text-slate-300 hover:bg-slate-800'
              }`}
            >
              Carrier Sales Call
            </button>
            <button
              type="button"
              data-testid="call-mode-problem"
              onClick={() => onChangeCallMode('PROBLEM')}
              className={`min-h-[44px] cursor-pointer rounded-xl border px-4 py-2 text-xs font-extrabold uppercase tracking-wide transition ${
                callMode === 'PROBLEM'
                  ? 'border-amber-400 bg-amber-500/20 text-amber-200'
                  : 'border-slate-700 bg-slate-800/70 text-slate-300 hover:bg-slate-800'
              }`}
            >
              Problem Call
            </button>
            <button
              type="button"
              data-testid="call-mode-emergency"
              onClick={() => onChangeCallMode('EMERGENCY')}
              className={`min-h-[44px] cursor-pointer rounded-xl border px-4 py-2 text-xs font-extrabold uppercase tracking-wide transition ${
                callMode === 'EMERGENCY'
                  ? 'border-rose-400 bg-rose-500/20 text-rose-200'
                  : 'border-slate-700 bg-slate-800/70 text-slate-300 hover:bg-slate-800'
              }`}
            >
              Emergency
            </button>
          </div>

          <h1 className="mt-2 text-2xl font-bold text-slate-100 sm:text-3xl">
            Live Call Copilot
          </h1>
          <div
            data-testid="dispatcher-identity-bar"
            className="mx-auto mt-2 inline-flex max-w-full flex-wrap items-center justify-center gap-2 rounded-lg border border-emerald-500/30 bg-slate-950/80 px-3 py-1.5 text-xs font-bold text-emerald-200 sm:text-sm"
          >
            <span className="h-2 w-2 shrink-0 rounded-full bg-emerald-400" />
            <span className="break-words">{dispatcherIdentity}</span>
          </div>
          <p className="mt-2 text-sm text-slate-300 sm:text-base">
            TINE call ko Tab A mein kholein, aur yahan <strong className="text-slate-100">START</strong> daba kar{' '}
            <strong className="text-emerald-300">&ldquo;Also share tab audio&rdquo;</strong> select karein.
          </p>

          <button
            type="button"
            onClick={onStartCall}
            data-testid="start-call-btn"
            className="mt-7 flex min-h-[112px] w-full cursor-pointer items-center justify-center gap-4 rounded-2xl bg-emerald-500 px-6 py-6 text-2xl font-extrabold tracking-wide text-slate-950 shadow-lg shadow-emerald-500/25 transition hover:bg-emerald-400 active:scale-[0.99] sm:text-4xl"
          >
            <Play className="h-9 w-9 fill-slate-950 sm:h-11 sm:w-11" />
            START CALL
          </button>

          {captureStatus.message && (
            <div className="mt-4 rounded-xl border border-rose-500/50 bg-rose-950/60 px-4 py-3 text-sm font-medium text-rose-200">
              {captureStatus.message}
            </div>
          )}

          <div className="mt-6 flex flex-wrap items-center justify-center gap-3">
            <button
              type="button"
              onClick={() => onChangeCaptureMode('tab_audio')}
              className={`flex min-h-[44px] cursor-pointer items-center gap-2 rounded-xl border px-4 py-2 text-sm font-semibold transition ${
                captureMode === 'tab_audio'
                  ? 'border-emerald-400 bg-emerald-500/15 text-emerald-200'
                  : 'border-slate-700 bg-slate-800/70 text-slate-300 hover:bg-slate-800'
              }`}
            >
              <Monitor className="h-4 w-4" />
              TINE Tab Audio (Default)
            </button>
            <button
              type="button"
              onClick={() => onChangeCaptureMode('mic_fallback')}
              className={`flex min-h-[44px] cursor-pointer items-center gap-2 rounded-xl border px-4 py-2 text-sm font-semibold transition ${
                captureMode === 'mic_fallback'
                  ? 'border-amber-400 bg-amber-500/15 text-amber-200'
                  : 'border-slate-700 bg-slate-800/70 text-slate-300 hover:bg-slate-800'
              }`}
            >
              <Mic className="h-4 w-4" />
              Speakerphone Mic Fallback
            </button>
          </div>
        </div>

        <div className="w-full rounded-xl border border-slate-800/80 bg-slate-900/40 p-4 text-xs text-slate-300 sm:text-sm">
          <p className="font-semibold text-slate-200">Quick Laptop Steps:</p>
          <ol className="mt-1.5 list-inside list-decimal space-y-1 text-slate-300">
            <li>Tab 1: TINE calling service open rakhein.</li>
            <li>Tab 2: Yahan <span className="font-semibold text-emerald-300">START CALL</span> dabaein → Chrome picker mein TINE tab + <span className="font-semibold text-emerald-300">Share tab audio ✓</span> chunein.</li>
            <li>Copilot khud faisla karega — aapko sirf <span className="font-semibold text-slate-100">SAY THIS</span> padhna hai.</li>
            <li data-testid="headphone-hint" className="font-semibold text-emerald-300">
              Headphones pehno — copilot ki awaaz sirf tumko aayegi, broker ko nahi.
            </li>
          </ol>
        </div>
      </div>
    );
  }

  const effectiveMode: CallMode = directive?.call_mode || callMode;
  const rateBadge = directive?.rate_badge ?? null;
  const verdictStyle =
    rateBadge?.verdict === 'GOOD'
      ? 'border-emerald-400 bg-emerald-500/20 text-emerald-200'
      : rateBadge?.verdict === 'FAIR'
      ? 'border-amber-400 bg-amber-500/20 text-amber-200'
      : 'border-rose-400 bg-rose-500/20 text-rose-200';

  return (
    <div className="mx-auto flex w-full max-w-4xl flex-col gap-3 px-3 py-3 sm:px-5 sm:py-4">
      {/* Persistent Top Dispatcher Identity Bar (visible on call open & throughout active call) */}
      <div
        data-testid="dispatcher-identity-bar"
        className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-emerald-500/30 bg-slate-950/90 px-3.5 py-2 text-xs font-bold text-emerald-200 sm:text-sm"
      >
        <div className="flex min-w-0 items-center gap-2">
          <span className="h-2 w-2 shrink-0 rounded-full bg-emerald-400" />
          <span className="break-words">{dispatcherIdentity}</span>
        </div>
        <span
          data-testid="live-mode-pill"
          className="rounded bg-slate-800 px-2 py-0.5 text-[11px] font-semibold uppercase tracking-wide text-slate-300"
        >
          {effectiveMode === 'CARRIER_SALES'
            ? 'Carrier Sales'
            : effectiveMode === 'PROBLEM'
            ? 'Problem Call'
            : effectiveMode === 'EMERGENCY'
            ? 'Emergency'
            : 'Broker Load'}
        </span>
      </div>

      {/* Top Call Bar (fixed-height non-jumping badges) */}
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-slate-800 bg-slate-900/90 px-3 py-2">
        <div className="flex flex-wrap items-center gap-2">
          <span
            className={`inline-flex w-[142px] items-center justify-center gap-2 rounded-full px-3 py-1 text-xs font-bold uppercase ${
              captureStatus.state === 'active'
                ? 'bg-rose-500/20 text-rose-200'
                : captureStatus.state === 'recovering'
                ? 'bg-amber-500/20 text-amber-200'
                : 'bg-slate-700 text-slate-200'
            }`}
          >
            <span className="h-2.5 w-2.5 shrink-0 animate-pulse rounded-full bg-rose-400" />
            <span className="truncate">
              {captureStatus.state === 'recovering'
                ? 'RECOVERING'
                : captureStatus.state === 'error'
                ? 'AUDIO LOST'
                : captureStatus.state !== 'active'
                ? 'NOT LIVE'
                : captureStatus.mode === 'tab_audio'
                ? 'LIVE (TINE TAB)'
                : 'LIVE (MIC)'}
            </span>
          </span>

          <span
            data-testid="mic-speaking-slot"
            className={`inline-flex w-[108px] items-center justify-center rounded-full px-2.5 py-1 text-xs font-semibold transition-colors ${
              captureStatus.userSpeaking
                ? 'bg-sky-500/25 text-sky-200'
                : 'bg-slate-800/80 text-slate-400'
            }`}
          >
            {captureStatus.userSpeaking ? 'You Reading...' : 'Mic Standby'}
          </span>

          {directive && (
            <span
              data-testid="latency-readout"
              className="whitespace-nowrap rounded-md border border-slate-700 bg-slate-800 px-2 py-0.5 font-mono text-xs text-slate-200"
            >
              {directive.latency_ms} ms · {directive.path_type}
              {typeof directive.turn_index === 'number' ? ` · T${directive.turn_index}` : ''}
              {directive.board_status?.turn_trigger ? ` (${directive.board_status.turn_trigger})` : ''}
            </span>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={onToggleTtsMute}
            data-testid="tts-mute-btn"
            aria-pressed={ttsMuted}
            className={`flex min-h-[44px] cursor-pointer items-center gap-1.5 rounded-lg border px-3 py-2 text-xs font-bold transition ${
              ttsMuted
                ? 'border-slate-700 bg-slate-800 text-slate-300 hover:bg-slate-700'
                : ttsSpeaking
                ? 'border-emerald-400 bg-emerald-500/25 text-emerald-200'
                : 'border-emerald-500/50 bg-emerald-950/60 text-emerald-200 hover:bg-emerald-900/60'
            }`}
          >
            {ttsMuted ? <VolumeX className="h-4 w-4" /> : <Volume2 className="h-4 w-4" />}
            {ttsMuted ? 'Muted' : ttsSpeaking ? 'Speaking...' : 'Voice ON'}
          </button>
          <button
            type="button"
            onClick={onReplayTts}
            disabled={ttsMuted}
            data-testid="tts-replay-btn"
            className="flex min-h-[44px] cursor-pointer items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-800 px-3 py-2 text-xs font-semibold text-slate-200 hover:bg-slate-700"
          >
            <Volume2 className="h-4 w-4" />
            Hear
          </button>
          <button
            type="button"
            onClick={onRepeat}
            className="flex min-h-[44px] cursor-pointer items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-800 px-3 py-2 text-xs font-semibold text-slate-200 hover:bg-slate-700"
          >
            <RefreshCw className="h-4 w-4" />
            Repeat
          </button>
          <button
            type="button"
            onClick={onEndCall}
            data-testid="end-call-btn"
            className="flex min-h-[44px] cursor-pointer items-center gap-1.5 rounded-lg bg-rose-600 px-4 py-2 text-xs font-bold text-white hover:bg-rose-500"
          >
            <PhoneOff className="h-4 w-4" />
            END CALL
          </button>
        </div>
      </div>

      {/* PERMANENT FIXED-HEIGHT AUDIO STATUS SLOT (0px Layout Shift on Audio/DNS Reconnect!) */}
      <div
        data-testid="audio-status-slot"
        className={`flex h-[46px] min-h-[46px] max-h-[46px] items-center justify-between gap-2 overflow-hidden rounded-xl border px-4 text-xs font-bold transition-colors sm:text-sm ${
          audioLostBanner || (captureStatus.message && captureStatus.state !== 'active')
            ? 'border-2 border-rose-500 bg-rose-950/90 text-rose-100 shadow-lg'
            : directive?.offline_mode
            ? 'border border-amber-400/60 bg-amber-950/70 text-amber-100'
            : 'border-emerald-500/25 bg-slate-900/70 text-emerald-300'
        }`}
      >
        {audioLostBanner || (captureStatus.message && captureStatus.state !== 'active') ? (
          <div data-testid="audio-lost-banner" className="flex min-w-0 items-center gap-2.5">
            <AlertTriangle className="h-4 w-4 shrink-0 text-rose-400" />
            <span className="truncate whitespace-nowrap">
              {audioLostBanner || captureStatus.message}
            </span>
          </div>
        ) : directive?.offline_mode ? (
          <div data-testid="offline-banner" className="flex min-w-0 items-center gap-2">
            <WifiOff className="h-4 w-4 shrink-0 text-amber-300" />
            <span className="truncate whitespace-nowrap">
              OFFLINE MODE — {directive.offline_reason || 'Type-In fallback ready'}
            </span>
          </div>
        ) : (
          <div className="flex min-w-0 items-center gap-2">
            <span className="h-2 w-2 shrink-0 rounded-full bg-emerald-400" />
            <span className="truncate whitespace-nowrap">
              Audio Live · Connected &amp; Ready (Headset Safe)
            </span>
          </div>
        )}
      </div>

      {/* Broker Memory Banner */}
      {directive?.broker_memory_banner && (
        <div
          data-testid="broker-memory-banner"
          className="flex items-center gap-2 rounded-xl border border-sky-500/60 bg-sky-950/60 px-4 py-2.5 text-sm font-semibold text-sky-100"
        >
          <History className="h-5 w-5 shrink-0 text-sky-300" />
          <span>{directive.broker_memory_banner}</span>
        </div>
      )}

      {/* Missing Profile Field Warning */}
      {directive?.missing_profile_flag && (
        <div className="flex items-center gap-2 rounded-xl border border-rose-500 bg-rose-950/80 px-4 py-2.5 text-sm font-bold text-rose-100">
          <ShieldAlert className="h-5 w-5 shrink-0 text-rose-300" />
          <span>{directive.missing_profile_flag}</span>
        </div>
      )}

      {/* Unexpected Rate Jump Warning */}
      {directive?.board_status?.rate_jump_warning && (
        <div
          data-testid="rate-jump-warning"
          className="flex items-center gap-2.5 rounded-xl border-2 border-amber-400 bg-amber-950/90 px-4 py-2.5 text-sm font-extrabold text-amber-100 shadow-lg"
        >
          <AlertTriangle className="h-5 w-5 shrink-0 text-amber-300" />
          <span>{directive.board_status.rate_jump_warning}</span>
        </div>
      )}

      {/* Carrier Decision Flag (RED destination below round-trip OR Short-Haul below day floor) */}
      {directive?.carrier_decision_flag && (
        <div
          data-testid="carrier-decision-flag"
          className="flex items-center gap-3 rounded-xl border-2 border-amber-400 bg-amber-950/90 px-4 py-3 text-sm font-extrabold text-amber-100 shadow-lg sm:text-base"
        >
          <ShieldAlert className="h-6 w-6 shrink-0 text-amber-300" />
          <span>{directive.carrier_decision_flag}</span>
        </div>
      )}

      {/* Written Notice / Hard Refuse / ESTIMATE Banners */}
      {directive?.written_notice_reminder && (
        <div
          data-testid="written-notice-banner"
          className="flex items-center gap-2 rounded-xl border-2 border-rose-500 bg-rose-950/90 px-4 py-2.5 text-sm font-extrabold text-rose-100"
        >
          <AlertTriangle className="h-5 w-5 shrink-0 text-rose-300" />
          <span>{directive.written_notice_reminder}</span>
        </div>
      )}
      {(directive?.hard_refuse_reasons?.length ?? 0) > 0 && (
        <div
          data-testid="hard-refuse-banner"
          className="flex items-center gap-2 rounded-xl border-2 border-rose-500 bg-rose-950/90 px-4 py-2.5 text-sm font-extrabold text-rose-100"
        >
          <ShieldAlert className="h-5 w-5 shrink-0 text-rose-300" />
          <span>HARD REFUSE: {directive!.hard_refuse_reasons!.join(' · ')}</span>
        </div>
      )}
      {directive?.is_estimate && (directive?.estimate_reasons?.length ?? 0) > 0 && (
        <div
          data-testid="estimate-flag-banner"
          className="rounded-lg border border-amber-500/40 bg-amber-950/50 px-3 py-1.5 text-xs font-bold text-amber-200"
        >
          ESTIMATE: {directive!.estimate_reasons!.join(' · ')}
        </div>
      )}

      {/* DEAD AREA WARNING BANNER — MUST APPEAR ABOVE THE REPLY LINE */}
      {directive?.dead_area_warning && (
        <div
          data-testid="dead-area-warning"
          className="flex items-center gap-3 rounded-xl border-2 border-rose-500 bg-rose-950/90 px-4 py-3 text-base font-extrabold text-rose-100 shadow-lg"
        >
          <AlertTriangle className="h-6 w-6 shrink-0 text-rose-400" />
          <span>{directive.dead_area_warning}</span>
        </div>
      )}

      {/* Stale Rate Config Warning inside live call if > 10 days old */}
      {directive?.rate_config_meta?.is_stale && (
        <div
          data-testid="stale-rate-warning"
          className="rounded-lg border border-amber-500/50 bg-amber-950/60 px-3 py-1.5 text-xs font-bold text-amber-200"
        >
          DAT Config Stale ({directive.rate_config_meta.age_days}d old · {directive.rate_config_meta.week_label})
        </div>
      )}

      {/* Live Lane + Rate Badge + Dual Timezone Strip (or Carrier Outreach Header in CARRIER_SALES Mode) */}
      {(directive?.call_mode || callMode) === 'CARRIER_SALES' ? (
        <div
          data-testid="carrier-mode-summary"
          className="grid grid-cols-1 gap-3 rounded-xl border border-sky-500/30 bg-slate-900/90 p-3.5 sm:grid-cols-2 sm:items-center"
        >
          <div className="min-w-0">
            <div className="text-xs font-semibold uppercase tracking-wider text-sky-400">
              Carrier Sales Call
            </div>
            <div className="mt-0.5 truncate text-base font-bold text-slate-100 sm:text-lg">
              {directive?.facts.broker_name || directive?.facts.broker_company
                ? `${directive.facts.broker_name || 'Carrier'}${directive.facts.broker_company ? ` (${directive.facts.broker_company})` : ''}`
                : 'Owner-Op / Carrier Prospect'}
            </div>
            <div className="mt-0.5 text-xs text-slate-300">
              Fee: First load free · $250/truck/wk (Monday advance · $0 if 0 loads)
            </div>
          </div>
          <div className="min-w-0 sm:text-right">
            <div className="text-xs text-slate-300">
              Next Move:{' '}
              <span className="font-bold text-emerald-300">
                {directive?.decision_badge || 'CARRIER OPENER'}
              </span>
            </div>
          </div>
        </div>
      ) : (
      <div className="grid grid-cols-1 gap-3 rounded-xl border border-slate-800 bg-slate-900/90 p-3.5 sm:grid-cols-3 sm:items-center">
        <div className="min-w-0">
          <div className="text-xs font-semibold uppercase tracking-wider text-slate-400">
            Lane &amp; Equipment
          </div>
          <div className="mt-0.5 truncate text-base font-bold text-slate-100 sm:text-lg">
            {directive?.facts.origin || '—'} → {directive?.facts.destination || '—'}
          </div>
          <div className="mt-0.5 flex flex-wrap items-center gap-2 text-xs text-slate-300">
            <span className="uppercase">{(directive?.facts.equipment || 'dry_van').replace('_', ' ')}</span>
            {directive?.market_color && (
              <span
                data-testid="market-color-pill"
                className={`rounded px-1.5 py-0.5 text-[11px] font-extrabold ${
                  directive.market_color === 'RED'
                    ? 'bg-rose-500/25 text-rose-200'
                    : directive.market_color === 'GREEN'
                    ? 'bg-emerald-500/25 text-emerald-200'
                    : 'bg-amber-500/25 text-amber-200'
                }`}
              >
                {directive.market_color} MARKET
              </span>
            )}
            {directive?.broker_tone && directive.broker_tone !== 'NEUTRAL' && (
              <span data-testid="tone-badge" className="rounded bg-sky-500/20 px-1.5 py-0.5 text-[11px] font-bold text-sky-200">
                TONE: {directive.broker_tone}
              </span>
            )}
            {directive?.facts.loaded_miles && (
              <span className="whitespace-nowrap">· {directive.facts.loaded_miles.toLocaleString()} mi</span>
            )}
            {directive?.facts.deadhead_miles ? (
              <span className="whitespace-nowrap text-amber-300">
                (+{directive.facts.deadhead_miles} DH)
              </span>
            ) : null}
          </div>
        </div>

        {/* Live Rate Badge */}
        <div className="flex flex-wrap items-center gap-2 sm:justify-center">
          {rateBadge ? (
            <div
              data-testid="rate-badge"
              className={`flex flex-col items-center rounded-xl border-2 px-4 py-2 ${verdictStyle}`}
            >
              <div className="flex flex-wrap items-baseline justify-center gap-2 whitespace-nowrap">
                <span className="text-xl font-black sm:text-2xl">
                  ${rateBadge.rpm.toFixed(2)}/mi
                </span>
                <span className="rounded bg-slate-950/60 px-2 py-0.5 text-xs font-extrabold">
                  {rateBadge.verdict} · {(rateBadge.basis || 'all_in').toUpperCase().replace('_', '-')}
                </span>
                {rateBadge.is_short_haul && (
                  <span className="rounded bg-sky-500/25 px-1.5 py-0.5 text-[11px] font-bold text-sky-100">
                    DAY-FLOOR
                  </span>
                )}
              </div>
              <div className="mt-0.5 flex flex-wrap justify-center gap-x-2 text-center text-xs font-medium opacity-95">
                <span className="whitespace-nowrap">Offer ${rateBadge.offered_total.toLocaleString()}</span>
                <span className="whitespace-nowrap">· RT ${rateBadge.effective_rpm.toFixed(2)}/mi</span>
                {rateBadge.round_trip_target ? (
                  <span className="whitespace-nowrap font-bold text-amber-200">
                    · RED Target ${rateBadge.round_trip_target.toLocaleString()}
                  </span>
                ) : (
                  <span className="whitespace-nowrap">· Floor ${rateBadge.floor_total.toLocaleString()}</span>
                )}
              </div>
            </div>
          ) : directive?.stage === 'CLOSING' && directive?.facts.broker_offer ? (
            <div data-testid="state-rate-pill" className="rounded-xl border-2 border-emerald-400 bg-emerald-500/20 px-4 py-2 text-xs font-extrabold text-emerald-200">
              Rate KNOWN: ${directive.facts.broker_offer.toLocaleString()} Agreed
              {directive.board_status?.mc_state === 'EMPTY_ASKED' ? ' · Open: MC#' : ''}
            </div>
          ) : directive?.facts.broker_offer ? (
            <div data-testid="state-rate-pill" className="rounded-xl border border-amber-500/40 bg-amber-500/10 px-4 py-2 text-xs font-bold text-amber-200">
              Rate KNOWN: ${directive.facts.broker_offer.toLocaleString()}
              {directive.board_status?.mc_state === 'EMPTY_ASKED'
                ? ' · Open: MC#'
                : ' · Loaded miles open'}
            </div>
          ) : (
            <div className="rounded-xl border border-slate-800 bg-slate-950/60 px-4 py-2 text-xs font-medium text-slate-300">
              Waiting for rate &amp; miles...
            </div>
          )}
        </div>

        {/* Timezone Dual Display */}
        <div className="min-w-0 sm:text-right">
          {directive?.tz_display ? (
            <div className="inline-flex flex-col gap-0.5 text-xs">
              <span className="inline-flex items-center gap-1 font-bold text-slate-100 sm:justify-end">
                <Clock className="h-3.5 w-3.5 text-emerald-400" />
                {directive.tz_display.us}
                {!directive.tz_display.confirmed && (
                  <span className="rounded bg-amber-500/20 px-1.5 py-0.5 text-[10px] text-amber-200">
                    UNCONFIRMED TZ
                  </span>
                )}
              </span>
              <span className="text-slate-300">PKT: {directive.tz_display.pkt}</span>
            </div>
          ) : (
            <div className="text-xs text-slate-300">
              Decision:{' '}
              <span className="font-bold text-emerald-300">
                {directive?.decision_badge || 'LISTENING'}
              </span>
            </div>
          )}
        </div>
      </div>
      )}

      {/* MAIN TELEPROMPTER: SAY THIS (HUGE) + ROMAN URDU WHY */}
      <div className="rounded-2xl border-2 border-emerald-500/60 bg-slate-900 p-5 shadow-2xl sm:p-7">
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <span className="text-xs font-extrabold uppercase tracking-widest text-emerald-400">
            SAY THIS (READ ALOUD):
          </span>
          <span
            data-testid="decision-badge"
            className="rounded-lg bg-emerald-500/20 px-3 py-1 text-xs font-extrabold uppercase tracking-wide text-emerald-200 sm:text-sm"
          >
            {directive?.decision_badge || 'READY'}
          </span>
        </div>

        <div
          data-testid="say-this-text"
          className="text-2xl font-bold leading-snug text-white sm:text-4xl sm:leading-tight"
        >
          &ldquo;{directive?.say_this ||
            (effectiveMode === 'CARRIER_SALES'
              ? "Hi, I'm Ali Gohar with Gohar Dispatch — we find loads and handle packets for carriers like you. Are you looking for steady freight right now?"
              : effectiveMode === 'PROBLEM'
              ? 'Safety first: is the driver parked safely right now? Share the exact location, load number, and current time.'
              : effectiveMode === 'EMERGENCY'
              ? 'First: is everyone safe and has 911 been called? Tell me the exact location and load number right now.'
              : 'Hi, this is Ali Gohar with Gohar Dispatch — calling about your posted load, is it still available?')}&rdquo;
        </div>

        <div
          data-testid="why-ur-text"
          className="mt-4 rounded-xl border border-amber-500/30 bg-amber-500/10 px-4 py-2.5 text-base font-semibold text-amber-200 sm:text-lg"
        >
          WHY: {directive?.why_ur ||
            (effectiveMode === 'CARRIER_SALES'
              ? 'Carrier ko short intro do aur suno (no guarantee claim)'
              : effectiveMode === 'PROBLEM'
              ? 'Safety -> location/time (US+PKT) -> carrier decision -> broker update'
              : effectiveMode === 'EMERGENCY'
              ? 'EMERGENCY: Pehle 911/safety aur exact location/load# poochho — BOOKED kabhi nahi'
              : 'Broker se confirm karo ke load abhi available hai ya nahi')}
        </div>

        {/* SCREEN-ONLY SILENCE STATE (NEVER IN SAY THIS, NEVER SPOKEN BY TTS) */}
        {directive?.silence_banner && (
          <div
            data-testid="silence-banner"
            className="mt-3 flex items-center justify-center gap-2 rounded-xl border-2 border-sky-400 bg-sky-950/90 px-4 py-2.5 text-sm font-black tracking-wide text-sky-100 sm:text-base"
          >
            <Clock className="h-5 w-5 shrink-0 text-sky-300" />
            <span>{directive.silence_banner}</span>
          </div>
        )}

        <div
          data-testid="headphone-hint-live"
          className="mt-2 text-xs font-medium text-emerald-300/90"
        >
          Headphones pehno — copilot ki awaaz sirf tumko aayegi, broker ko nahi.
        </div>

        {directive?.backup_line && (
          <div className="mt-2.5 rounded-lg border border-slate-700/80 bg-slate-950/60 px-3.5 py-2 text-xs text-slate-200 sm:text-sm">
            <span className="font-bold text-slate-300">BACKUP: </span>
            &ldquo;{directive.backup_line}&rdquo;
          </div>
        )}

        {directive?.next_predictions && directive.next_predictions.length > 0 && (
          <div data-testid="next-predictions" className="mt-3 grid grid-cols-1 gap-2 sm:grid-cols-2">
            {directive.next_predictions.slice(0, 2).map((p, idx) => (
              <div
                key={idx}
                className="rounded-lg border border-slate-800 bg-slate-950/70 px-3 py-2 text-xs"
              >
                <div className="font-bold text-sky-300">Next likely: {p.broker_likely}</div>
                <div className="mt-0.5 text-slate-300">
                  <span className="font-semibold text-emerald-300">[{p.badge}]</span> {p.preloaded_reply}
                </div>
              </div>
            ))}
          </div>
        )}

        {directive?.board_status?.email_placeholder_warning && (
          <div className="mt-2.5 text-xs font-medium text-amber-300/90">
            Note: {directive.board_status.email_placeholder_warning}
          </div>
        )}
      </div>

      {/* PEHLE WALA (PREVIOUS SAY THIS HISTORY — strictly below main SAY THIS, 0px layout shift on top line!) */}
      {sayHistory.length > 0 && (
        <div
          data-testid="pehle-wala-box"
          className="rounded-xl border border-slate-800 bg-slate-950/75 px-4 py-3 shadow-md"
        >
          <div className="mb-2 flex items-center justify-between gap-2 text-xs font-extrabold uppercase tracking-wider text-slate-400">
            <span className="flex items-center gap-1.5">
              <History className="h-3.5 w-3.5 text-slate-400" />
              PEHLE WALA (Previous — Last {sayHistory.length})
            </span>
            <span className="text-[11px] font-medium text-slate-400">Pehle ye padho, phir upar wala</span>
          </div>
          <div className="space-y-2">
            {sayHistory.map((item, idx) => (
              <div
                key={item.id}
                data-testid="pehle-wala-item"
                className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-800/80 bg-slate-900/60 px-3 py-2 sm:flex-nowrap"
              >
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-1.5 text-[11px] font-bold text-slate-400">
                    <span>#{idx + 1} Previous</span>
                    <span className="rounded bg-slate-800 px-1.5 py-0.5 text-slate-300">
                      {item.decision_badge}
                    </span>
                  </div>
                  <div className="mt-0.5 text-sm leading-snug text-slate-300 sm:text-base">
                    &ldquo;{item.say_this}&rdquo;
                  </div>
                </div>
                <button
                  type="button"
                  data-testid={`pehle-wala-replay-${idx}`}
                  disabled={ttsMuted}
                  onClick={() => onReplayPrevious?.(item.say_this)}
                  aria-label={`Hear previous line ${idx + 1} again`}
                  className="flex min-h-[44px] min-w-[44px] shrink-0 cursor-pointer items-center justify-center gap-1 rounded-lg border border-slate-700 bg-slate-800 px-3 py-2 text-xs font-semibold text-slate-200 hover:bg-slate-700"
                >
                  <Volume2 className="h-4 w-4 text-emerald-300" />
                  <span>Hear</span>
                </button>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Small Live Transcript + Type-In Fallback Box */}
      <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-3">
        <div
          data-testid="live-transcript"
          className="mb-2.5 truncate text-xs text-slate-300 sm:text-sm"
        >
          <span data-testid="transcript-speaker-label" className="font-semibold text-slate-400">
            {effectiveMode === 'CARRIER_SALES'
              ? 'Carrier said: '
              : effectiveMode === 'PROBLEM' || effectiveMode === 'EMERGENCY'
              ? 'Caller said: '
              : 'Broker said: '}
          </span>
          {liveTranscript ||
            directive?.last_transcript ||
            (effectiveMode === 'CARRIER_SALES'
              ? '(Waiting for carrier voice...)'
              : effectiveMode === 'PROBLEM' || effectiveMode === 'EMERGENCY'
              ? '(Waiting for driver/broker update...)'
              : '(Waiting for broker voice...)')}
        </div>

        {echoFilteredNotice && (
          <div className="mb-2 truncate rounded-lg border border-sky-500/40 bg-sky-950/40 px-3 py-1 text-xs font-medium text-sky-200">
            Echo Gate Filtered: {echoFilteredNotice}
          </div>
        )}

        <form onSubmit={handleSubmitTyped} className="flex flex-wrap gap-2 sm:flex-nowrap">
          <input
            type="text"
            value={typedInput}
            onChange={(e) => setTypedInput(e.target.value)}
            data-testid="type-in-fallback"
            placeholder={
              effectiveMode === 'CARRIER_SALES'
                ? 'Type-in fallback if mic fails (e.g. Is first load free? / Where are you based?)...'
                : 'Type-in fallback if mic fails (e.g. Chicago to Miami 1000 miles pays 2400)...'
            }
            className="min-h-[44px] min-w-0 flex-1 rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-slate-100 placeholder-slate-400 focus:border-emerald-400 focus:outline-none"
          />
          <button
            type="submit"
            data-testid="type-in-submit"
            className="flex min-h-[44px] cursor-pointer items-center justify-center gap-1.5 rounded-lg bg-slate-700 px-4 py-2 text-sm font-semibold text-slate-100 hover:bg-slate-600"
          >
            <Send className="h-4 w-4" />
            Send
          </button>
        </form>
      </div>
    </div>
  );
};

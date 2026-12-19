import type { CallReport } from './types';

/**
 * Pure call-infra helpers (SCOPE D), extracted so they are unit-testable
 * without a browser. App.tsx / offline-engine.ts are the only callers.
 */

// Offline (browser-local) directives must never collide with server
// sequence ids: TTS de-dupe keys on `seq:<id>`, so an offline turn spoken
// as seq:1 would mute the server's real seq:1 turn after reconnect.
export const OFFLINE_SEQ_BASE = 1_000_000;

// Client WS audio backpressure: past this many unsent bytes the socket is
// stalled/half-open and queued audio is already stale — drop new chunks
// instead of growing bufferedAmount without bound.
export const WS_MAX_BUFFERED_BYTES = 256 * 1024;

export function shouldDropAudioChunk(bufferedAmount: number): boolean {
  return bufferedAmount > WS_MAX_BUFFERED_BYTES;
}

/**
 * PEHLE WALA archiving: the previous top line is archived whenever a
 * different line replaces it, EXCEPT mid-stream fragment churn of the
 * same turn. A Groq enhancement swapping the (streaming) fast line for
 * the final line of the same turn MUST archive the fast line — Ali may
 * already be reading it.
 */
export function shouldArchivePrevious(
  prev: { say_this: string; turn_index?: number; streaming: boolean } | null,
  nextText: string,
  nextStreaming: boolean,
  nextTurnIndex?: number
): boolean {
  if (!prev || !nextText || nextText === prev.say_this) return false;
  if (!prev.streaming) return true;
  // Prev was a streaming fast line: archive it when the final line lands
  // (Groq swap) or a different turn replaces it; not on fragment updates.
  if (!nextStreaming) return true;
  return typeof nextTurnIndex === 'number' && nextTurnIndex !== prev.turn_index;
}

/**
 * Merge server call history with locally-saved (offline) reports.
 * Server copy wins for the same id; local-only reports (saved while the
 * server was down, never uploaded) are kept instead of being erased by
 * the next successful /api/calls load. Newest first.
 */
export function mergeCallReports(server: CallReport[], local: CallReport[]): CallReport[] {
  const byId = new Map<string, CallReport>();
  for (const r of local) {
    if (r && r.id) byId.set(r.id, r);
  }
  for (const r of server) {
    if (r && r.id) byId.set(r.id, r);
  }
  return [...byId.values()].sort((a, b) =>
    String(b.started_at_iso || '').localeCompare(String(a.started_at_iso || ''))
  );
}

/**
 * TTS broker-speaking gate: do not speak a SAY THIS line into Ali's ear
 * while the broker/carrier is still talking (interim speech very recent
 * and no final turn since). Caller defers and re-checks for quiet.
 */
export function isBrokerStillSpeaking(params: {
  now: number;
  brokerSpeaking: boolean;
  lastBrokerInterimAt: number;
  quietMs?: number;
}): boolean {
  if (!params.brokerSpeaking) return false;
  return params.now - params.lastBrokerInterimAt < (params.quietMs ?? 700);
}

import { logServerEvent } from './logger.js';
import { detectHardBan } from './output-guard.js';
import { enforceFloorOnText } from './rate-engine.js';

export interface GroqStreamOptions {
  brokerText: string;
  stateSummary: string;
  hardFloorTotal: number | null;
  targetCounterTotal: number | null;
  destCity: string;
  brokerMemoryHint: string | null;
  brokerTone?: string;
  callMode?: 'BROKER' | 'CARRIER_SALES' | 'PROBLEM' | 'EMERGENCY';
  onTokenDelta?: (partialText: string) => void;
  /** Floor-guard inputs (Scope E): per-mile floor, miles, broker offer. */
  hardFloorRpm?: number | null;
  loadedMiles?: number | null;
  brokerOffer?: number | null;
  /** Absolute wall-clock budget for the whole turn incl. retry. */
  deadlineMs?: number;
}

export type GroqFallbackReason =
  | 'not_configured'
  | 'timeout'
  | 'rate_limited'
  | 'http_error'
  | 'network_error'
  | 'empty_response'
  | 'repeat_suppressed'
  | 'guard_blocked'
  | 'truncated'
  | 'superseded';

/**
 * Explicit result: callers must never guess why Groq produced nothing.
 * Success: { text, model, fallback: false }.
 * Failure: { text: '', model, fallback: true, reason } — caller uses its
 * template/fast-path line (existing `if (aiReply && aiReply.text)` checks
 * already route here). Never a silent null.
 */
export type GroqTurnResult =
  | { text: string; model: string; fallback: false }
  | { text: ''; model: string; fallback: true; reason: GroqFallbackReason };

// Pakistan -> Groq latency: 850ms aborted most hard turns before first token.
// Budget = time to first token, then max stall between streamed tokens, so a
// healthy stream is never killed mid-sentence and partials still show fast.
const HARD_MODEL_BUDGET_MS = 2500;
const FAST_MODEL_BUDGET_MS = 1600;
const RETRY_BACKOFF_MS = 350;
// Absolute turn budget, aligned with the state machine's enhancement
// deadline (2600ms): attempts + backoff + retry must ALL fit inside it,
// so the final line (and TTS) lands by the deadline instead of the
// deadline aborting a retry that could never have finished in time.
export const GROQ_TOTAL_BUDGET_MS = 2400;
const MIN_RETRY_REMAINING_MS = 600;

type AttemptOutcome =
  | { kind: 'ok'; text: string; streamedAny: boolean; finishReason?: string | null }
  | {
      kind: 'retryable' | 'fatal' | 'superseded';
      reason: GroqFallbackReason;
      retryAfterMs?: number;
      /** Text already pushed to the screen via onTokenDelta, if any. */
      partialText?: string;
      streamedAny?: boolean;
    };

export class GroqClient {
  private activeController: AbortController | null = null;
  private generation = 0;
  // Repeated-answer suppression beyond topic-key: remember recent Groq lines
  // and the broker text that produced them.
  private recentAnswers: Array<{ brokerNorm: string; answerNorm: string; answer: string }> = [];

  constructor(
    private readonly apiKey: string,
    private readonly baseUrl: string = 'https://api.groq.com/openai/v1',
    private readonly hardModel: string = 'openai/gpt-oss-120b',
    private readonly fastModel: string = 'openai/gpt-oss-20b'
  ) {}

  isConfigured(): boolean {
    return Boolean(this.apiKey && this.apiKey.trim().length > 0);
  }

  abortPending(): void {
    // A newer turn superseding this one is not an error and must not retry.
    this.generation += 1;
    if (this.activeController) {
      this.activeController.abort();
      this.activeController = null;
    }
  }

  /**
   * Per-session copy: same config, but its own abort controller, generation
   * and recent-answer memory. A shared singleton let one call abort another
   * call's Groq turn and leaked repeat-suppression across brokers/calls.
   * index.ts must fork() once per CallSessionEngine, never share one client.
   */
  fork(): GroqClient {
    return new GroqClient(this.apiKey, this.baseUrl, this.hardModel, this.fastModel);
  }

  /** End-of-session cleanup: abort in-flight work, forget recent answers. */
  resetSessionState(): void {
    this.abortPending();
    this.recentAnswers = [];
  }

  /**
   * A partial already shown to Ali must never be swapped for a different
   * line (he may be mid-read). Keep it if it is a usable spoken line:
   * trim a dangling fragment back to the last complete sentence when one
   * exists; a tiny fragment ("I can") is not usable and returns ''.
   */
  private static usablePartial(partial: string | undefined): string {
    const text = (partial || '').trim().replace(/^["']|["']$/g, '');
    if (text.length < 20) return '';
    if (/[.!?]["')\]]?$/.test(text)) return text;
    const lastSentenceEnd = Math.max(text.lastIndexOf('. '), text.lastIndexOf('! '), text.lastIndexOf('? '));
    if (lastSentenceEnd >= 19) return text.slice(0, lastSentenceEnd + 1).trim();
    // Long enough to read as a complete short line even without punctuation.
    return text.length >= 40 ? text : '';
  }

  private static normalize(text: string): string {
    return text.toLowerCase().replace(/[^a-z0-9$ ]+/g, ' ').replace(/\s+/g, ' ').trim();
  }

  private isRepeatOfRecent(brokerText: string, answer: string): boolean {
    const brokerNorm = GroqClient.normalize(brokerText);
    const answerNorm = GroqClient.normalize(answer);
    if (!answerNorm) return false;
    const answerTokens = new Set(answerNorm.split(' '));
    return this.recentAnswers.some((prev) => {
      // Same question asked again may legitimately get the same answer.
      if (prev.brokerNorm === brokerNorm) return false;
      if (prev.answerNorm === answerNorm) return true;
      const prevTokens = new Set(prev.answerNorm.split(' '));
      const shared = [...answerTokens].filter((t) => prevTokens.has(t)).length;
      const jaccard = shared / Math.max(1, new Set([...answerTokens, ...prevTokens]).size);
      return jaccard >= 0.85;
    });
  }

  private repeatGuardLine(brokerText: string): string {
    const brokerNorm = GroqClient.normalize(brokerText);
    const prev = [...this.recentAnswers].reverse().find((r) => r.brokerNorm !== brokerNorm);
    return prev
      ? `Do NOT repeat or lightly reword your previous reply: "${prev.answer}". Answer this new point directly with different words.`
      : '';
  }

  private rememberAnswer(brokerText: string, answer: string): void {
    this.recentAnswers.push({
      brokerNorm: GroqClient.normalize(brokerText),
      answerNorm: GroqClient.normalize(answer),
      answer,
    });
    this.recentAnswers = this.recentAnswers.slice(-4);
  }

  /**
   * Scope E output guard: a Groq line carrying a hard ban (Zelle promise,
   * HOS push, fault admission, fee lie, invented MC/insurance — digits or
   * spelled out) or a below-floor / greedy rate quote in any spelling
   * (bare 1400, 2.50 per mile, $350 all-in, fourteen-fifty, 2.7k, spoken
   * per-mile) is rejected here; the caller keeps its safe fast line.
   * Profile is unknown at this layer, so Groq may never state an MC or
   * insurance amount at all — profile truth is spoken by templates.
   */
  private guardBlockReason(text: string, opts: GroqStreamOptions): string | null {
    const ban = detectHardBan(text, { callMode: opts.callMode });
    if (ban) return ban;
    if ((!opts.callMode || opts.callMode === 'BROKER') && opts.hardFloorTotal) {
      const guard = enforceFloorOnText({
        text,
        hardFloorTotal: opts.hardFloorTotal,
        brokerOffer: opts.brokerOffer ?? null,
        destCity: opts.destCity,
        loadedMiles: opts.loadedMiles ?? null,
        hardFloorRpm: opts.hardFloorRpm ?? null,
      });
      if (!guard.safe) return `FLOOR_${guard.blockedAmount}`;
    }
    return null;
  }

  /**
   * A partial that could still complete into a banned line must never
   * reach the screen: "Our MC number is 12…", "I guarantee deliv…",
   * "Our cut is two fif…" are clean so far but one token from banned,
   * and Ali may already be reading them when the final guard rejects.
   * Hold any incomplete sentence containing a ban trigger (or ending
   * on a risky start word) until the sentence completes and the full
   * guard can judge it; safe sentences stream as before.
   */
  private riskyPartial(text: string, opts: GroqStreamOptions): boolean {
    const lastEnd = Math.max(text.lastIndexOf('. '), text.lastIndexOf('! '), text.lastIndexOf('? '));
    const segment = (lastEnd >= 0 ? text.slice(lastEnd + 2) : text).trim();
    if (!segment || /[.!?]["')\]]?$/.test(segment)) return false;
    if (
      /\b(?:guarantee\w*|promise\w*|assure\w*|definitely|count\s+on|my\s+word|zelle|cash\s?app|venmo|paypal|crypto\w*|bitcoin|mc|m\.c\.?|usdot|dot|authority|motor\s+carrier|insurance|policy|coverage|limits?|insured|fee|charge|percent|tenth|monthly|billed|floor|bottom\s+line|walk[- ]?away|broker\s+(?:knows|already)|updated|emailed|emailing|push\w*|keep\s+driving|coffee|paper\s+logs?|brother|limp|rim|crack|doors?|seal|flood\w*|reefer\s+off|interstate|reverse|fault|blame|mistake|because\s+of\s+us|two\s+fifty|based\s+in|located|american|us\s+company)\b/i.test(segment)
    ) {
      return true;
    }
    if (/\b(?:driver|him|her)\b[^.!?]*\b(?:phone|number|cell|call|reach|text)\b/i.test(segment)) return true;
    if (/\b(?:cover|pay|accept|settle)\s+(?:the|this|that)\b/i.test(segment)) return true;
    if (/\b(?:under|below|less\s+than|cannot\s+accept|can't\s+accept)\b/i.test(segment)) return true;
    // Any money amount can still complete into a fee lie / floor leak
    // ("then $250 per…" -> "per month"), in every mode.
    if (segment.includes('$') || /\b250\b/.test(segment)) return true;
    // Rate amounts in broker mode: a partial amount ("$1,4…", "fourteen
    // fif…") can still land below the floor — hold to sentence end.
    if (
      (!opts.callMode || opts.callMode === 'BROKER') &&
      opts.hardFloorTotal &&
      /(?:\$|\d|\b(?:fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousand)\b)/i.test(segment)
    ) {
      return true;
    }
    // Risky starts: the segment ends where a banned claim could begin.
    if (
      /(?:^|\s)(?:i\s+am|i'm|we\s+are|we're|our|my|broker|driver|the\s+driver|based|email|written|count|cannot|can't|under|below)$/i.test(segment)
    ) {
      return true;
    }
    return false;
  }

  async generateHardTurn(opts: GroqStreamOptions): Promise<GroqTurnResult> {
    const chosenModel =
      opts.callMode && opts.callMode !== 'BROKER' ? this.fastModel : this.hardModel;
    if (!this.isConfigured()) {
      logServerEvent('GROQ_FALLBACK', 'Groq not configured — caller template fallback', true);
      return { text: '', model: chosenModel, fallback: true, reason: 'not_configured' };
    }
    this.abortPending();
    const generation = this.generation;

    const floorRule = opts.hardFloorTotal
      ? `NEVER suggest, hint, or accept any total rate below $${opts.hardFloorTotal} in any spelling (bare number, k-form, spoken words, or per-mile).`
      : 'Never agree to a rate without knowing miles and lane.';
    const targetRule = opts.targetCounterTotal
      ? `If countering, ask $${opts.targetCounterTotal} with a concrete reason (truck empty nearby, ready now, on-time pickup).`
      : '';
    const memoryRule = opts.brokerMemoryHint ? `Past history with this broker: ${opts.brokerMemoryHint}.` : '';

    const systemPrompt = [
      'You are Ali Gohar, a Pakistan-based truck dispatcher with Gohar Dispatch (dispatchgohar@gmail.com) working US hours on a US phone number.',
      'Output ONLY 1 or 2 SHORT, SIMPLE, EASY-TO-READ English sentences (short words, easy to read aloud).',
      'NEVER mention that English is weak or hard. NEVER claim to be in the USA or American. NEVER tell jokes or sarcasm.',
      'NEVER say LLC for Gohar Dispatch, NEVER output any email other than dispatchgohar@gmail.com, and NEVER reference any software website as the dispatch company.',
      'NEVER reveal our walk-away floor or minimum rate. NEVER guarantee loads, income, or home time. NEVER invent MC number, carrier name, insurance, driver, ETA, temp, breakdown location, or offer data.',
      'NEVER push or suggest violating HOS (hours of service) or ELD rules in any wording (push past hours, skip rest, log tricks, drive tired). NEVER admit legal fault, liability, responsibility, or negligence in any wording. NEVER promise Zelle payment (Zelle cannot come directly to Pakistan; exact invoice details go in writing). NEVER state an MC/DOT number or insurance limit in digits or words. The dispatch fee is never a percentage and never any amount other than flat $250 per truck per week.',
      'NEVER push or suggest violating HOS (hours of service) or ELD rules. NEVER admit legal fault or negligence. NEVER claim to have multiple trucks to assign ("I have many trucks") or quote shipper direct. Money goes broker -> carrier/factor -> dispatcher; never ask broker/factor to pay Gohar Dispatch load money or ask for logins/passwords.',
      opts.brokerTone === 'RUSHED' ? 'Broker is RUSHED: put the number first and stay under 12 words.' : '',
      opts.brokerTone === 'RUDE' ? 'Broker is RUDE: stay slow and calm, start with "It sounds like...", give 1 fact and 1 choice.' : '',
      opts.brokerTone === 'QUIET' ? 'Broker is QUIET: gentle tone, ask only ONE short question.' : '',
      opts.brokerTone === 'FUNNY' ? 'Broker made a joke: give a brief warm chuckle/callback, zero copilot jokes, back to load.' : '',
      'If asked your name or company, say: "I\'m Ali Gohar with Gohar Dispatch."',
      'If asked your email, say: "You can email me at dispatchgohar@gmail.com."',
      'If asked where you are located, say: "I\'m based in Pakistan and work US hours on a US number."',
      opts.callMode === 'CARRIER_SALES'
        ? 'CALL MODE = CARRIER SALES (speaking to a trucking company owner-operator). Our approved offer: First load is FREE so they can see how we work; after that flat $250/truck/week paid Monday in advance, zero loads booked = $0 fee, no long contract, cancel anytime, we work DAT + call brokers directly, rate cons stay in carrier name for their factoring company. Answer their question directly in max 2 short simple sentences.'
        : opts.callMode === 'PROBLEM'
        ? 'CALL MODE = PROBLEM (breakdown, late/delay, HOS, home time, reefer alarm, shop, driver issue). Order: safety first -> exact location & US/PKT time -> get carrier decision -> give time-boxed broker update. Never invent ETAs or admit fault. Max 2 short simple sentences.'
        : opts.callMode === 'EMERGENCY'
        ? 'CALL MODE = EMERGENCY (accident, theft/seal, reefer failure, rejected load, shipper closed, impounded, medical, severe weather, hazmat, abandoned). ALWAYS check 911/safety & exact location first, stall decisions until carrier/facts confirmed, remind written email notice. Never confirm BOOKED. Max 2 short simple sentences.'
        : '',
      'If asked dispatch fee, say: "My fee is a flat $250 per truck per week, paid Monday in advance. Zero loads booked means zero fee." NEVER guarantee loads.',
      'No quotes, no bullet points, no questions to the user, no preamble.',
      'Keep both brokers and carriers happy: polite, calm, win-win tone so they call back.',
      opts.callMode === 'BROKER' || !opts.callMode ? floorRule : '',
      opts.callMode === 'BROKER' || !opts.callMode ? targetRule : '',
      memoryRule,
      this.repeatGuardLine(opts.brokerText),
    ]
      .filter(Boolean)
      .join(' ');

    const userPrompt =
      opts.callMode === 'CARRIER_SALES'
        ? `Carrier context: ${opts.stateSummary}\nCarrier just said: "${opts.brokerText}"\nExact short reply (max 2 sentences):`
        : opts.callMode === 'PROBLEM' || opts.callMode === 'EMERGENCY'
        ? `${opts.callMode} context: ${opts.stateSummary}\nSpeaker just said: "${opts.brokerText}"\nExact short reply (max 2 sentences):`
        : `Load context: ${opts.stateSummary}\nBroker just said: "${opts.brokerText}"\nExact reply to say:`;

    // One retry on timeout / 429 / transient 5xx (pre-token only: once partial
    // text streamed to screen, a retry would garble the line Ali is reading).
    // Retry drops to the fast model so total wait stays call-safe.
    const deadlineAt = Date.now() + (opts.deadlineMs ?? GROQ_TOTAL_BUDGET_MS);
    const remainingMs = () => deadlineAt - Date.now();
    let model = chosenModel;
    let lastReason: GroqFallbackReason = 'network_error';
    for (let attempt = 0; attempt < 2; attempt += 1) {
      if (remainingMs() <= 0) {
        lastReason = 'timeout';
        break;
      }
      const outcome = await this.attemptOnce(opts, model, systemPrompt, userPrompt, generation, remainingMs());
      if (outcome.kind === 'ok') {
        // Truncated completion (finish_reason=length): the line was cut
        // mid-thought and may end on an incomplete instruction — reject
        // it whole, never keep a streamed prefix as the final line.
        if (outcome.finishReason === 'length') {
          logServerEvent(
            'GROQ_TRUNCATED',
            `Truncated Groq line rejected (finish_reason=length, ${model}) — caller fast line kept: "${outcome.text.slice(0, 120)}"`,
            true
          );
          return { text: '', model, fallback: true, reason: 'truncated' };
        }
        const blocked = this.guardBlockReason(outcome.text, opts);
        if (blocked) {
          logServerEvent(
            'GROQ_GUARD_BLOCKED',
            `Banned Groq line rejected (${blocked}, ${model}) — caller fast line kept: "${outcome.text.slice(0, 120)}"`,
            true
          );
          return { text: '', model, fallback: true, reason: 'guard_blocked' };
        }
        if (this.isRepeatOfRecent(opts.brokerText, outcome.text)) {
          logServerEvent(
            'GROQ_REPEAT_SUPPRESSED',
            `Repeat of recent Groq line suppressed (${model}): "${outcome.text.slice(0, 120)}"`,
            true
          );
          // NO retry after a token was streamed: a second stream would swap
          // the line Ali is already reading for a different one. The repeat
          // is already on screen, so keep it as the final line instead of
          // swapping to a retry/template line mid-read.
          if (outcome.streamedAny && opts.onTokenDelta) {
            this.rememberAnswer(opts.brokerText, outcome.text);
            return { text: outcome.text, model, fallback: false };
          }
          if (attempt === 0 && generation === this.generation && remainingMs() > MIN_RETRY_REMAINING_MS) {
            model = this.fastModel;
            lastReason = 'repeat_suppressed';
            continue;
          }
          return { text: '', model, fallback: true, reason: 'repeat_suppressed' };
        }
        this.rememberAnswer(opts.brokerText, outcome.text);
        return { text: outcome.text, model, fallback: false };
      }
      lastReason = outcome.reason;
      if (outcome.kind === 'superseded' || generation !== this.generation) {
        logServerEvent('GROQ_SUPERSEDED', `Turn superseded by newer speech (${model}) — no retry`);
        return { text: '', model, fallback: true, reason: 'superseded' };
      }
      // Timeout/network AFTER tokens streamed: never retry, never swap the
      // displayed partial for a template line. Keep the partial as final.
      if (outcome.streamedAny) {
        const kept = GroqClient.usablePartial(outcome.partialText);
        if (kept && this.guardBlockReason(kept, opts)) {
          logServerEvent(
            'GROQ_GUARD_BLOCKED',
            `Banned Groq partial rejected (${model}) — caller fast line kept: "${kept.slice(0, 120)}"`,
            true
          );
          return { text: '', model, fallback: true, reason: 'guard_blocked' };
        }
        if (kept) {
          logServerEvent(
            'GROQ_PARTIAL_KEPT',
            `Stream ended (${outcome.reason}, ${model}) after partial — keeping shown line: "${kept.slice(0, 120)}"`,
            true
          );
          this.rememberAnswer(opts.brokerText, kept);
          return { text: kept, model, fallback: false };
        }
        return { text: '', model, fallback: true, reason: outcome.reason };
      }
      if (outcome.kind !== 'retryable' || attempt === 1) break;
      if (remainingMs() <= MIN_RETRY_REMAINING_MS) {
        logServerEvent('GROQ_DEADLINE', `No retry: only ${remainingMs()}ms of turn budget left (${model})`, true);
        break;
      }
      // 429 Retry-After is a hard floor: retrying earlier just earns
      // another 429 and burns the turn. If the full wait does not fit
      // the deadline with a usable retry window left, do not retry.
      if (
        outcome.retryAfterMs !== undefined &&
        outcome.retryAfterMs > remainingMs() - MIN_RETRY_REMAINING_MS
      ) {
        logServerEvent(
          'GROQ_RATE_LIMITED',
          `Retry-After ${outcome.retryAfterMs}ms exceeds turn budget (${remainingMs()}ms left, ${model}) — no early retry, caller template fallback`,
          true
        );
        break;
      }
      const backoff =
        outcome.retryAfterMs ??
        Math.min(RETRY_BACKOFF_MS, Math.max(0, remainingMs() - MIN_RETRY_REMAINING_MS));
      logServerEvent(
        'GROQ_RETRY',
        `Attempt 1 failed (${outcome.reason}, ${model}) — retrying once on ${this.fastModel} after ${backoff}ms`,
        true
      );
      await new Promise((r) => setTimeout(r, backoff));
      if (generation !== this.generation) {
        return { text: '', model, fallback: true, reason: 'superseded' };
      }
      model = this.fastModel;
    }
    logServerEvent('GROQ_FALLBACK', `Groq unavailable (${lastReason}, ${model}) — caller template fallback`, true);
    return { text: '', model, fallback: true, reason: lastReason };
  }

  private async attemptOnce(
    opts: GroqStreamOptions,
    model: string,
    systemPrompt: string,
    userPrompt: string,
    generation: number,
    remainingMs: number = GROQ_TOTAL_BUDGET_MS
  ): Promise<AttemptOutcome> {
    const controller = new AbortController();
    this.activeController = controller;
    const budgetMs = Math.min(
      model === this.hardModel ? HARD_MODEL_BUDGET_MS : FAST_MODEL_BUDGET_MS,
      Math.max(1, remainingMs)
    );
    let timedOut = false;
    let stallTimer: ReturnType<typeof setTimeout> | null = null;
    const armStallTimer = () => {
      if (stallTimer) clearTimeout(stallTimer);
      stallTimer = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, budgetMs);
    };
    armStallTimer();
    // Absolute cap: the stall timer re-arms per token, so a trickling
    // stream could otherwise run far past the turn deadline.
    const absoluteTimer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, Math.max(1, remainingMs));
    // streamedAny means "a delta was actually DELIVERED to the screen".
    // A caller that passes no onTokenDelta (fast-line mode) has shown
    // nothing, so repeat-suppression / partial-keep must not trigger.
    let streamedAny = false;
    let streamedText = '';
    try {
      const res = await fetch(`${this.baseUrl}/chat/completions`, {
        method: 'POST',
        signal: controller.signal,
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model,
          messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: userPrompt },
          ],
          temperature: 0.25,
          max_completion_tokens: 220,
          reasoning_effort: 'low',
          stream: true,
        }),
      });

      if (!res.ok || !res.body) {
        const errBody = await res.text().catch(() => '');
        logServerEvent('GROQ_ERROR', `HTTP ${res.status} (${model}): ${errBody.slice(0, 220)}`, true);
        if (res.status === 429) {
          const rawRetryAfter = res.headers.get('retry-after');
          const retryAfterSec = Number(rawRetryAfter);
          const retryAfterDate = rawRetryAfter ? Date.parse(rawRetryAfter) : NaN;
          const retryAfterMs =
            Number.isFinite(retryAfterSec) && retryAfterSec > 0
              ? retryAfterSec * 1000
              : Number.isFinite(retryAfterDate)
                ? Math.max(0, retryAfterDate - Date.now())
                : undefined;
          return { kind: 'retryable', reason: 'rate_limited', retryAfterMs };
        }
        if (res.status === 502 || res.status === 503 || res.status === 504) {
          return { kind: 'retryable', reason: 'http_error' };
        }
        return { kind: 'fatal', reason: 'http_error' };
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let fullText = '';
      let buffer = '';
      let finishReason: string | null = null;
      let lastEmitted = '';

      const emitSafePartial = () => {
        if (!opts.onTokenDelta) return;
        try {
          // Only whole words reach the screen: a delta split mid-word
          // ("deliv") is held until the word completes, so a banned
          // word can never appear letter by letter.
          const raw = fullText;
          const wholeWords = /[\s.!?,;:]$/.test(raw)
            ? raw
            : raw.slice(0, raw.lastIndexOf(' ') + 1);
          const partial = wholeWords.trim().replace(/^["']|["']$/g, '');
          if (!partial || partial === lastEmitted) return;
          // Never push a banned partial — or one that could still
          // complete into a banned line — to the screen; the final
          // guard rejects the whole line and the fast line stays.
          if (this.guardBlockReason(partial, opts)) return;
          if (this.riskyPartial(partial, opts)) return;
          opts.onTokenDelta(partial);
          streamedAny = true;
          lastEmitted = partial;
        } catch {
          // A display-callback fault must not kill the stream and
          // force a line swap / retry after tokens were shown.
        }
      };

      const processLine = (line: string): boolean => {
        const trimmed = line.trim();
        if (!trimmed.startsWith('data:')) return false;
        const payload = trimmed.slice(5).trim();
        if (payload === '[DONE]') return true;
        try {
          const json = JSON.parse(payload);
          const choice = json?.choices?.[0];
          if (choice?.finish_reason) finishReason = String(choice.finish_reason);
          const delta = choice?.delta?.content;
          if (delta) {
            armStallTimer();
            fullText += delta;
            streamedText = fullText;
            emitSafePartial();
          }
        } catch {
          // ignore partial SSE chunks
        }
        return false;
      };

      let sawDone = false;
      while (!sawDone) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() || '';
        for (const line of lines) {
          if (processLine(line)) {
            sawDone = true;
            break;
          }
        }
      }
      // SSE tail without a trailing newline: the final data: line (often
      // carrying finish_reason) must still be parsed, not dropped.
      buffer += decoder.decode();
      if (!sawDone && buffer.trim()) processLine(buffer);

      const cleaned = fullText.trim().replace(/^["']|["']$/g, '');
      if (cleaned.length === 0) {
        logServerEvent('GROQ_ERROR', `Empty completion (${model})`, true);
        return { kind: 'retryable', reason: 'empty_response' };
      }
      return { kind: 'ok', text: cleaned, streamedAny, finishReason };
    } catch (err: any) {
      if (generation !== this.generation) return { kind: 'superseded', reason: 'superseded' };
      if (timedOut || err?.name === 'AbortError') {
        logServerEvent(
          'GROQ_TIMEOUT',
          `No ${streamedAny ? 'further ' : ''}token within ${budgetMs}ms (${model})`,
          true
        );
        // Partial already on screen: do not retry into a garbled second
        // line — caller keeps the partial as the final line.
        return streamedAny
          ? { kind: 'fatal', reason: 'timeout', streamedAny, partialText: streamedText }
          : { kind: 'retryable', reason: 'timeout' };
      }
      logServerEvent('GROQ_ERROR', `Request failed (${model}): ${err?.message || String(err)}`, true);
      return streamedAny
        ? { kind: 'fatal', reason: 'network_error', streamedAny, partialText: streamedText }
        : { kind: 'retryable', reason: 'network_error' };
    } finally {
      if (stallTimer) clearTimeout(stallTimer);
      clearTimeout(absoluteTimer);
      if (this.activeController === controller) {
        this.activeController = null;
      }
    }
  }

  getModelInfo(): { hardModel: string; fastModel: string } {
    return { hardModel: this.hardModel, fastModel: this.fastModel };
  }
}

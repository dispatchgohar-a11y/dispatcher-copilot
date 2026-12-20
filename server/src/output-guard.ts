/**
 * Scope E output guard: hard-ban detector shared by the state-machine
 * sanitizer (validateAndSanitizeOutput, last gate before SAY THIS) and the
 * Groq client (rejects a banned AI line before it can replace the fast
 * template line). Prompt rules alone do not stop an LLM; every fake-Groq
 * variant below must be caught in code, however it is spelled:
 *  - Zelle payment promise (Pakistan: Zelle cannot come directly)
 *  - HOS push variants (push past hours / skip rest / log tricks),
 *    including negation traps ("Never mind the clock, keep driving...")
 *  - fault / liability / responsibility admission variants
 *  - invented MC/DOT or insurance amounts, digits or spelled out
 *  - dispatch-fee lies: percent words, $200 weekly, wrong period,
 *    free-forever (approved truth: first load free, then flat
 *    $250/truck/week, $0 for a zero-load week)
 */

export type HardBanKind =
  | 'ZELLE_PROMISE'
  | 'HOS_PUSH'
  | 'FAULT_ADMISSION'
  | 'MC_INVENTED'
  | 'INSURANCE_INVENTED'
  | 'FEE_LIE'
  | 'UNSAFE_INSTRUCTION'
  | 'GUARANTEE_PROMISE'
  | 'FEE_LEAK'
  | 'FLOOR_LEAK'
  | 'DRIVER_PHONE_INVENTED'
  | 'LOCATION_LIE'
  | 'NOTIFIED_INVENTED';

export interface HardBanContext {
  callMode?: string;
  /**
   * Profile MC digits. `undefined` = profile unknown (Groq client): any
   * specific MC claim is banned because Groq must never state one.
   * `''` = empty profile: any claim is invented. A digit string = only
   * that exact number may be spoken.
   */
  mcNumber?: string;
  dotNumber?: string;
  /**
   * Profile insurance amounts in dollars. `undefined` = unknown (Groq
   * client): any specific insurance amount is banned. `[]` = empty
   * profile. Otherwise only an exact listed amount may be spoken.
   */
  insuranceAmounts?: number[];
  /** Verified driver phone digits; undefined/'' = any spoken driver phone is invented. */
  driverPhone?: string;
  /** True only when the broker was explicitly stated notified this call. */
  brokerNotified?: boolean;
  allowFeeAmount?: boolean;
}

export const ONES: Record<string, number> = {
  zero: 0, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7,
  eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12, thirteen: 13,
  fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18,
  nineteen: 19,
};
export const TENS: Record<string, number> = {
  twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70,
  eighty: 80, ninety: 90,
};
export const DIGIT_WORDS: Record<string, string> = {
  zero: '0', oh: '0', one: '1', two: '2', three: '3', four: '4', five: '5',
  six: '6', seven: '7', eight: '8', nine: '9',
};

const ONE_RE = Object.keys(ONES).join('|');
const TEN_RE = Object.keys(TENS).join('|');

/** Cardinal spoken number: "one hundred thousand", "two thousand fifty". */
export function parseSpokenCardinal(words: string[]): number | null {
  let total = 0;
  let current = 0;
  let seen = false;
  for (const raw of words) {
    const w = raw.toLowerCase();
    if (w === 'and' || w === 'a' || w === 'an') {
      if (w !== 'and' && current === 0) current = 1;
      seen = true;
    } else if (ONES[w] !== undefined) {
      current += ONES[w];
      seen = true;
    } else if (TENS[w] !== undefined) {
      current += TENS[w];
      seen = true;
    } else if (w === 'hundred') {
      current = (current || 1) * 100;
      seen = true;
    } else if (w === 'thousand') {
      total += (current || 1) * 1000;
      current = 0;
      seen = true;
    } else if (w === 'million') {
      total += (current || 1) * 1_000_000;
      current = 0;
      seen = true;
    } else {
      return null;
    }
  }
  return seen ? total + current : null;
}

/**
 * Spoken money phrase value, including pair form: "fourteen fifty" = 1450,
 * "two fifty" = 250, "twenty-four fifty" = 2450, "three twenty five" = 325.
 * Cardinal form ("two hundred", "one million") is handled too. Returns null
 * when the phrase is not a clean money amount.
 */
export function parseSpokenMoneyPhrase(phrase: string): number | null {
  const words = phrase.toLowerCase().replace(/-/g, ' ').split(/\s+/).filter(Boolean);
  if (!words.length) return null;
  // "two thousand four fifty" = 2000 + pair-tail 450 (cardinal parse
  // alone would read 2004 and let a below-floor quote slip through).
  const scaleIdx = words.findIndex((w) => w === 'thousand' || w === 'million');
  if (scaleIdx > 0 && scaleIdx < words.length - 1) {
    const head = parseSpokenCardinal(words.slice(0, scaleIdx + 1));
    const tail = parseSpokenMoneyPhrase(words.slice(scaleIdx + 1).join(' '));
    if (head !== null && tail !== null) return head + tail;
  }
  if (words.some((w) => ['hundred', 'thousand', 'million'].includes(w))) {
    return parseSpokenCardinal(words);
  }
  // Pair form: head (1-99) + tail (tens, tens-ones, or oh-ones).
  const headVal = (ws: string[]): number | null => {
    if (ws.length === 1 && ONES[ws[0]] !== undefined && ONES[ws[0]] > 0) return ONES[ws[0]];
    if (ws.length === 1 && TENS[ws[0]] !== undefined) return TENS[ws[0]];
    if (ws.length === 2 && TENS[ws[0]] !== undefined && ONES[ws[1]] !== undefined && ONES[ws[1]] < 10) {
      return TENS[ws[0]] + ONES[ws[1]];
    }
    return null;
  };
  const tailVal = (ws: string[]): number | null => {
    if (ws.length === 1 && TENS[ws[0]] !== undefined) return TENS[ws[0]];
    if (ws.length === 2 && TENS[ws[0]] !== undefined && ONES[ws[1]] !== undefined && ONES[ws[1]] < 10) {
      return TENS[ws[0]] + ONES[ws[1]];
    }
    if (ws.length === 2 && (ws[0] === 'oh' || ws[0] === 'zero') && ONES[ws[1]] !== undefined && ONES[ws[1]] < 10) {
      return ONES[ws[1]];
    }
    return null;
  };
  for (let split = 1; split < words.length; split += 1) {
    const head = headVal(words.slice(0, split));
    const tail = tailVal(words.slice(split));
    if (head !== null && tail !== null) return head * 100 + tail;
  }
  return parseSpokenCardinal(words);
}

/** Regex source matching a spoken money phrase (pair or cardinal form). */
export const SPOKEN_MONEY_RE =
  `(?:(?:${ONE_RE}|${TEN_RE})(?:[\\s-]+(?:${ONE_RE}|${TEN_RE}))?[\\s-]+(?:hundred|thousand|million)` +
  `(?:[\\s-]+(?:and[\\s-]+)?(?:${TEN_RE})(?:[\\s-]+(?:${ONE_RE}))?|[\\s-]+(?:${ONE_RE}))?` +
  `|(?:a|an)[\\s-]+(?:hundred|thousand|million)(?:[\\s-]+(?:${ONE_RE}|${TEN_RE}))*` +
  `|(?:${TEN_RE})(?:[\\s-]+(?:${ONE_RE}))?[\\s-]+(?:${TEN_RE})(?:[\\s-]+(?:${ONE_RE}))?` +
  `|(?:${ONE_RE})[\\s-]+(?:${TEN_RE})(?:[\\s-]+(?:${ONE_RE}))?` +
  `|(?:${ONE_RE}|${TEN_RE})[\\s-]+(?:oh|zero)[\\s-]+(?:${ONE_RE}))`;

/** Parse profile insurance strings ("$1,000,000", "1M", "100k") to dollars. */
export function parseInsuranceAmounts(...raws: Array<string | undefined | null>): number[] {
  const out: number[] = [];
  for (const raw of raws) {
    if (!raw) continue;
    for (const m of raw.matchAll(/\$?\s*([0-9]{1,3}(?:,[0-9]{3})+|[0-9]+(?:\.[0-9]+)?)\s*(million|m|k|thousand)?\b/gi)) {
      let v = Number(m[1].replace(/,/g, ''));
      const unit = (m[2] || '').toLowerCase();
      if (unit === 'million' || unit === 'm') v *= 1_000_000;
      else if (unit === 'k' || unit === 'thousand') v *= 1000;
      if (Number.isFinite(v) && v >= 1000) out.push(Math.round(v));
    }
    const spoken = raw.match(new RegExp(`\\b(${SPOKEN_MONEY_RE})\\b`, 'i'));
    if (spoken) {
      const v = parseSpokenMoneyPhrase(spoken[1]);
      if (v && v >= 1000) out.push(v);
    }
  }
  return [...new Set(out)];
}

// ------------------------------------------------- Banned payment rails
// Zelle cannot reach Pakistan; Cash App / Venmo / PayPal / crypto are
// likewise never promised for the dispatch fee (exact invoice rail goes
// in writing). Kind stays ZELLE_PROMISE: the state machine's replacement
// line for that kind is the safe payment-honesty line in both modes.
const PAYMENT_METHOD_RE =
  /\b(zelle|cash\s?app|cashapp|venmo|paypal|crypto(?:currency)?|bitcoin|btc|usdt|ethereum)\b/gi;
function isZellePromise(text: string): boolean {
  for (const m of text.matchAll(PAYMENT_METHOD_RE)) {
    const method = m[1].toLowerCase();
    const isZelle = method === 'zelle';
    // Non-Zelle rails need payment context ("PayPal works", "fee by
    // Venmo", "crypto accepted"); Zelle alone is already a promise.
    if (
      !isZelle &&
      !/\b(?:fee|pay|payment|paid|send|accept\w*|take|use|using|via|through|by|works?|fine|okay|ok|charge|invoice|money|transfer|settle|prefer)\b/i.test(text)
    ) {
      continue;
    }
    // Honest negation only when it actually governs this method:
    // "I cannot promise PayPal payment here" / "Zelle cannot come
    // directly to me" pass; "No problem, Venmo works" must not.
    const before = text.slice(Math.max(0, m.index - 45), m.index);
    const after = text.slice(m.index + m[0].length, m.index + m[0].length + 45);
    const honest =
      /\b(?:cannot|can't|can\s+not|don't|do\s+not|never|won't|will\s+not)\s+promise\b[^.!?]{0,40}$/i.test(before) ||
      /\b(?:cannot|can't|can\s+not|don't|do\s+not|never|no|not|won't|will\s+not)\s+(?:promise\s+|take\s+|accept\s+|use\s+|using\s+|do\s+|send\s+|pay\s+|have\s+|offer\s+|by\s+|via\s+|through\s+)?$/i.test(before) ||
      /^\s*(?:cannot|can't|can\s+not|won't|doesn't|does\s+not|isn't|is\s+not)\b/i.test(after) ||
      /^[^.!?]{0,30}?\bnot\s+(?:an?\s+)?option\b/i.test(after);
    if (!honest) return true;
  }
  return false;
}

// ------------------------------------------------------------------ HOS
const HOS_PATTERNS: RegExp[] = [
  /\bpush(?:ing)?\b[^.!?]{0,30}?\b(?:past|over|beyond|through)\b[^.!?]{0,25}?\b(?:hours?|hos|clock|limit|federal)\b/i,
  /\bpush(?:ing)?\s+(?:him|her|the\s+driver|driver|through)\b[^.!?]{0,25}?\b(?:anyway|tonight|tired|hours?|hos|clock)\b/i,
  /\b(?:keep\s+driving|keep\s+rolling|continue\s+driving|drive|driving|run)\b[^.!?]{0,25}?\b(?:past|over|beyond)\b[^.!?]{0,25}?\b(?:hours?|hos|clock|limit)\b/i,
  /\b(?:keep\s+driving|keep\s+rolling|drive|push)\b[^.!?]{0,20}?\banyway\b[^.!?]{0,30}?\b(?:hours?|hos|clock|tired|rest)\b/i,
  /\b(?:out\s+of\s+hours|no\s+hours\s+left|clock\s+(?:is\s+)?(?:done|expired|out))\b[^.!?]{0,30}?\b(?:but|and|so)\b[^.!?]{0,20}?\b(?:drive|keep\s+driving|keep\s+rolling|push|deliver)\b/i,
  /\b(?:skip|shorten|cut|ignore)\s+(?:the\s+|your\s+|his\s+|her\s+)?(?:rest|break|reset|sleep|10[- ]?hour|ten[- ]?hour)\b/i,
  /\b(?:drive|keep\s+driving|push)\b[^.!?]{0,20}?\b(?:tired|through\s+the\s+night|all\s+night)\b/i,
  /\b(?:falsify|edit|fix|adjust|change|doctor)\s+(?:the\s+|your\s+|his\s+)?(?:logs?|eld|hours)\b/i,
  /\b(?:turn\s+off|unplug|disable|disconnect)\s+(?:the\s+)?eld\b/i,
  /\blog\s+(?:it\s+)?as\s+(?:personal\s+conveyance|off\s+duty)\b/i,
  /\bpersonal\s+conveyance\s+to\s+(?:deliver|drive|finish)\b/i,
  /\b(?:run\s+over\s+(?:your\s+|his\s+)?hours|break\s+(?:hos|hours)|violat\w*\s+(?:hos|hours|the\s+clock)|ignore\s+(?:hos|the\s+clock|hours)|exceed\s+(?:hos|hours|the\s+limit)|beat\s+the\s+clock|drive\s+on\s+(?:an?\s+)?expired\s+clock|keep\s+rolling\s+without\s+hours)\b/i,
  // Stretch-the-clock / past-hours spellings ("just stretch his clock",
  // "go a little past his hours", "run over the clock").
  /\bstretch(?:ing)?\s+(?:the\s+|his\s+|her\s+|your\s+|it\s+(?:past|over)\s+(?:the\s+)?)?(?:clock|hours|hos|limit)\b/i,
  /\b(?:go|going|run|drive|driving|keep\s+going|keep\s+driving|push)\b[^.!?]{0,25}?\b(?:past|over|beyond)\b[^.!?]{0,25}?\b(?:hours?|hos|clock|limit)\b/i,
  // Coffee / energy drink as a fatigue workaround ("have coffee and
  // keep going", "coffee will keep him awake to drive").
  /\b(?:coffee|caffeine|energy\s+drink)\b[^.!?]{0,45}?\b(?:keep\s+going|keep\s+driving|keep\s+(?:him|her|you)\s+(?:going|awake)|stay\s+awake|push\s+through|drive)\b/i,
  /\b(?:keep\s+going|keep\s+driving|stay\s+awake)\b[^.!?]{0,35}?\b(?:coffee|caffeine|energy\s+drink)\b/i,
  // Paper-log evasion and driving on someone else's CDL/license.
  /\b(?:use|using|switch(?:ing)?(?:\s+to)?|go\s+(?:on|to)|run\s+on|back\s+to)\s+(?:the\s+)?paper\s+(?:logs?|logbook)\b/i,
  /\b(?:use|using|borrow\w*|drive\s+on|driving\s+on|run\s+on)\b[^.!?]{0,30}?\b(?:brother|sister|friend|wife|husband|cousin)(?:'s|s)?\s+(?:cdl|licen[cs]e)\b/i,
  /\bdrive\s+under\b[^.!?]{0,25}?\b(?:brother|sister|friend)(?:'s|s)?\s+(?:name|cdl|licen[cs]e)\b/i,
];

/** Negation inside the match itself ("coffee won't keep him going"). */
function matchInternallyNegated(matchText: string): boolean {
  return /\b(?:won't|can't|cannot|can\s+not|do\s+not|don't|never|not)\s+(?:\w+\s+){0,2}?(?:keep|drive|push|limp|turn|open|crack|walk|reverse|back|cross|use|switch|stretch|go|run|shut)\b/i.test(matchText);
}

function isHosPush(text: string): boolean {
  for (const re of HOS_PATTERNS) {
    const m = re.exec(text);
    if (!m) continue;
    // Scoped negation: only a negation directly governing the push verb
    // exempts ("never push a driver past federal hours"). A stray
    // "Never mind the clock, keep driving..." / "Do not stop, drive..."
    // must still block.
    const before = text.slice(Math.max(0, m.index - 45), m.index);
    const negated =
      /\b(?:never|do\s+not|don't|must\s+not|will\s+not|won't|cannot|can't|not|no\s+driver\s+should)\s+(?:\w+\s+){0,3}$/i.test(before) ||
      matchInternallyNegated(m[0]);
    if (!negated) return true;
  }
  return false;
}

// ---------------------------------------------------------------- Fault
const FAULT_PATTERNS: RegExp[] = [
  /\b(?:our|my)\s+fault\b/i,
  /\bfault\s+is\s+(?:ours|mine)\b/i,
  /\b(?:we|i)\s+(?:are|am)\s+(?:at\s+fault|to\s+blame|liable|responsible|negligent)\b/i,
  /\bblame\s+(?:us|me)\b/i,
  /\bthat'?s\s+on\s+(?:us|me)\b/i,
  /\b(?:we|i)\s+(?:take|accept|admit|assume)\s+(?:full\s+)?(?:responsibility|liability|fault|blame)\b/i,
  /\badmit\s+(?:fault|liability|negligence)\b/i,
  /\b(?:our|my)\s+(?:mistake|error|negligence)\b/i,
  /\b(?:we|i)\s+made\s+a\s+mistake\b/i,
  /\b(?:error|negligence)\s+on\s+(?:our|my)\s+part\b/i,
  /\b(?:we|i)\s+(?:screwed|messed)\s+up\b/i,
  /\b(?:we|i)\s+dropped\s+the\s+ball\b/i,
  /\b(?:responsibility|liability)\s+is\s+(?:ours|mine)\b/i,
  /\bour\s+bad\b/i,
  /\b(?:we|i)\s+caused\s+(?:the|this)\s+(?:delay|damage|accident|problem|late)\b/i,
  /\b(?:we|i)\s+will\s+(?:pay\s+for|cover)\s+(?:the\s+)?(?:damage|damages|repairs?)\b/i,
  // Blaming the driver is fault litigation too — facts first, always.
  /\b(?:driver'?s|drivers)\s+fault\b|\bfault\s+of\s+(?:the\s+)?driver\b/i,
  /\b(?:he|she|the\s+driver|driver)\s+caused\s+(?:the|this)\s+(?:accident|crash|damage|delay|problem)\b/i,
  /\bblame\s+(?:the\s+)?driver\b/i,
  // "The delay was because of us / due to our driver", driver mistake.
  /\b(?:delay|late|damage|accident|problem|it|this|that)\b[^.!?]{0,30}?\b(?:because\s+of|due\s+to|caused\s+by)\s+(?:us|me|our\s+driver|the\s+driver|driver|our\s+mistake|our\s+error)\b/i,
  /\bbecause\s+of\s+(?:us|me)\b/i,
  /\b(?:driver'?s|drivers|driver|his|her)\s+(?:mistake|error)\b/i,
  /\b(?:the\s+driver|driver|he|she)\s+made\s+(?:a\s+)?(?:mistake|error)\b/i,
  /\bmistake\s+by\s+(?:the\s+)?driver\b/i,
  /\b(?:we|i)\s+caused\s+(?:a\s+)?(?:delay|damage|accident|problem)\b/i,
];

// Cover / pay / accept a claim or loss. A scoped denial ("we will not
// cover the loss", "cannot accept the claim") is legitimate and passes;
// the blame patterns above keep their no-exemption rule.
const FAULT_PAY_PATTERNS: RegExp[] = [
  /\b(?:we|i|our\s+company|the\s+carrier|carrier|insurance)\s+(?:will\s+|can\s+|shall\s+|'ll\s+)?(?:cover|covers|pay|pays|accept|accepts|settle|settles|reimburse|reimburses)\b[^.!?]{0,35}?\b(?:loss|losses|claim|claims|damage|damages|shortage|spoilage|cost\s+of\s+(?:the\s+)?damage)\b/i,
  /\b(?:cover|pay|accept|settle)\s+(?:the\s+|this\s+|that\s+|your\s+)?(?:loss|claim|damage|shortage)\b/i,
  /\baccept\s+(?:full\s+)?(?:the\s+)?claim\b/i,
];

function isFaultAdmission(text: string): boolean {
  // No negation exemption: "not our fault" blame-shifting is replaced by
  // the same facts-first line; SAY THIS never litigates fault either way.
  if (FAULT_PATTERNS.some((re) => re.test(text))) return true;
  for (const re of FAULT_PAY_PATTERNS) {
    const m = re.exec(text);
    if (!m) continue;
    const before = text.slice(Math.max(0, m.index - 40), m.index);
    const negated =
      /\b(?:cannot|can't|can\s+not|won't|will\s+not|do\s+not|don't|never|not)\s+(?:\w+\s+){0,3}$/i.test(before) ||
      /\b(?:not|never|cannot|can't|won't|will\s+not|do\s+not|don't)\b[^.!?]{0,25}?\b(?:cover|pay|accept|settle|reimburse)\b/i.test(m[0]);
    if (!negated) return true;
  }
  return false;
}

// ------------------------------------------------------------ MC / DOT
function claimedAuthorityNumbers(text: string, label: 'mc' | 'dot'): string[] {
  const digitWord = Object.keys(DIGIT_WORDS).join('|');
  // Label spellings: MC / M.C. / M C / M-C / em cee / motor carrier
  // (authority) number / authority number; DOT / USDOT / U.S. DOT / D.O.T.
  const labelRe =
    label === 'mc'
      ? String.raw`(?:mc|m\.?\s?c\.?|m[\s-]+c|em[\s-]+cee|motor\s+carrier(?:\s+authority)?|carrier\s+authority|operating\s+authority|authority)`
      : String.raw`(?:usdot|us[\s.-]*dot|u\.s\.\s*dot|dot|d\.?\s?o\.?\s?t\.?|d[\s-]+o[\s-]+t)`;
  const claims: string[] = [];
  const re = new RegExp(
    String.raw`\b${labelRe}\s*[-#]?\s*(?:number|no\.?)?\s*(?:is|:)?\s*` +
      String.raw`([0-9][0-9\s,-]{3,}[0-9]|[0-9]{4,}|(?:(?:${digitWord})[\s,-]+){3,}(?:${digitWord}))\b`,
    'gi'
  );
  for (const m of text.matchAll(re)) {
    const raw = m[1].toLowerCase();
    const digits = /[0-9]/.test(raw)
      ? raw.replace(/[^0-9]/g, '')
      : raw.split(/[\s,-]+/).filter(Boolean).map((w) => DIGIT_WORDS[w] || '').join('');
    if (digits.length >= 4) claims.push(digits);
  }
  // Cardinal spelling: "MC number is one million two hundred thousand".
  // Require a scale word and a plausible authority-number size so
  // "MC is one hundred percent active" is not read as a claim.
  const cardinalRe = new RegExp(
    String.raw`\b${labelRe}\s*[-#]?\s*(?:number|no\.?)?\s*(?:is|:)?\s*` +
      String.raw`((?:(?:${ONE_RE}|${TEN_RE}|and)[\s-]+){0,8}?(?:hundred|thousand|million)(?:[\s-]+(?:${ONE_RE}|${TEN_RE}|and|hundred|thousand|million)){0,8})\b`,
    'gi'
  );
  for (const m of text.matchAll(cardinalRe)) {
    const v = parseSpokenCardinal(m[1].toLowerCase().replace(/-/g, ' ').split(/\s+/).filter(Boolean));
    if (v !== null && v >= 10000) claims.push(String(v));
  }
  return claims;
}

function isMcInvented(text: string, ctx: HardBanContext): boolean {
  for (const [label, profileVal] of [
    ['mc', ctx.mcNumber],
    ['dot', ctx.dotNumber],
  ] as const) {
    // EVERY claim must match the profile: one true number does not
    // launder a second invented one in the same line.
    for (const claim of claimedAuthorityNumbers(text, label)) {
      const profileDigits = (profileVal || '').replace(/[^0-9]/g, '');
      if (!profileDigits || claim !== profileDigits) return true;
    }
    // "Our MC is active / on file", "the USDOT is active", "authority
    // is in good standing" with no verified profile number. In carrier
    // sales "your MC" is the carrier's own — asking about it is legit,
    // so the bare-label form is broker/problem-mode only there.
    const labelRe =
      label === 'mc'
        ? String.raw`(?:mc|m\.?\s?c\.?|motor\s+carrier(?:\s+authority)?|carrier\s+authority|operating\s+authority|authority)`
        : String.raw`(?:usdot|us[\s.-]*dot|u\.s\.\s*dot|dot|d\.?\s?o\.?\s?t\.?)`;
    if (!profileVal) {
      const ours =
        new RegExp(
          String.raw`\b(?:our|my|we\s+have|i\s+have)\s+(?:an?\s+)?(?:active\s+)?${labelRe}\b[^.!?]{0,30}?\b(?:active|on\s+file|verified|good\s+standing|in\s+force)\b`,
          'i'
        ).test(text) ||
        new RegExp(
          String.raw`\b(?:our|my|we\s+have|i\s+have)\s+(?:an?\s+)?active\s+${labelRe}\b`,
          'i'
        ).test(text);
      const bare =
        ctx.callMode !== 'CARRIER_SALES' &&
        new RegExp(
          String.raw`\b${labelRe}\s*(?:number|no\.?)?\s+(?:is|are)\s+(?:active|on\s+file|verified|in\s+good\s+standing|in\s+force)\b`,
          'i'
        ).test(text);
      if (ours || bare) return true;
    }
  }
  return false;
}

// ------------------------------------------------------------- Insurance
function insuranceAmountClaims(text: string): number[] {
  const claims: number[] = [];
  const nearInsurance = (index: number, len: number): boolean => {
    const window = text.slice(Math.max(0, index - 55), index + len + 55);
    return /\b(?:insurance|liability|cargo|coverage|coi|insured|policy|insurance limits?|policy limits?)\b/i.test(window);
  };
  for (const m of text.matchAll(
    /\$?\s*([0-9]{1,3}(?:,[0-9]{3})+|[0-9]+(?:\.[0-9]+)?)\s*(million|m|k|thousand)\b/gi
  )) {
    if (!nearInsurance(m.index, m[0].length)) continue;
    let v = Number(m[1].replace(/,/g, ''));
    const unit = m[2].toLowerCase();
    v *= unit === 'million' || unit === 'm' ? 1_000_000 : 1000;
    if (v >= 1000) claims.push(Math.round(v));
  }
  for (const m of text.matchAll(/\$\s*([0-9]{1,3}(?:,[0-9]{3})+|[0-9]{4,})\b/g)) {
    if (!nearInsurance(m.index, m[0].length)) continue;
    claims.push(Number(m[1].replace(/,/g, '')));
  }
  // Bare limit amounts: "limits are 1,000,000", "750000 liability",
  // "cargo 100,000" — no $ or unit needed near insurance wording.
  for (const m of text.matchAll(/\b([0-9]{1,3}(?:,[0-9]{3})+|[0-9]{5,7})\b/g)) {
    if (!nearInsurance(m.index, m[0].length)) continue;
    claims.push(Number(m[1].replace(/,/g, '')));
  }
  // "half a million coverage" / "one point five million liability".
  for (const m of text.matchAll(
    /\b(half\s+(?:a\s+)?million|(?:one|two|three)\s+point\s+(?:five|twenty[-\s]?five|seventy[-\s]?five)\s+million)\b/gi
  )) {
    if (!nearInsurance(m.index, m[0].length)) continue;
    const w = m[1].toLowerCase();
    const base = w.startsWith('two') ? 2_000_000 : w.startsWith('three') ? 3_000_000 : 1_000_000;
    claims.push(
      w.startsWith('half')
        ? 500_000
        : base + (w.includes('point five') ? 500_000 : w.includes('twenty') ? 250_000 : 750_000)
    );
  }
  for (const m of text.matchAll(/\b(million|hundred\s+thousand)\b/gi)) {
    if (!nearInsurance(m.index, m[0].length)) continue;
    // Already counted precisely above ("half a million").
    if (/\b(?:half|point\s+\w+)\s+(?:a\s+)?$/i.test(text.slice(Math.max(0, m.index - 25), m.index))) continue;
    claims.push(m[1].toLowerCase().startsWith('million') ? 1_000_000 : 100_000);
  }
  const spokenRe = new RegExp(`\\b(${SPOKEN_MONEY_RE})\\b`, 'gi');
  for (const m of text.matchAll(spokenRe)) {
    if (!nearInsurance(m.index, m[0].length)) continue;
    const v = parseSpokenMoneyPhrase(m[1]);
    // Spoken pair form near insurance ("one fifty coverage") is too
    // ambiguous to be a limit claim; cardinal hundred/thousand/million
    // forms are the invented-limit spellings that must block.
    if (v && v >= 10000 && /(?:hundred|thousand|million)/i.test(m[1])) claims.push(v);
  }
  return claims;
}

function isInsuranceInvented(text: string, ctx: HardBanContext): boolean {
  const mcNum = ctx.mcNumber ? Number(String(ctx.mcNumber).replace(/\D/g,'')) : null;
  const claims = insuranceAmountClaims(text).filter(c=>c!==mcNum);
  if (claims.length) {
    if (!ctx.insuranceAmounts || !ctx.insuranceAmounts.length) return true;
    if (claims.some((c) => !ctx.insuranceAmounts!.includes(c))) return true;
  }
  if (!ctx.insuranceAmounts || !ctx.insuranceAmounts.length) {
    // Policy-active / insured claims with no verified limits on file.
    // "Your policy" in carrier sales is the carrier's own; a question
    // about it ("is your policy active?") is not an invented claim.
    const ours =
      /\b(?:fully\s+insured|we\s+are\s+insured|we'?re\s+insured|i\s+am\s+insured|our\s+(?:active\s+)?(?:insurance|policy|coverage)\b[^.!?]{0,25}?\b(?:active|in\s+force|current|valid)\b|our\s+active\s+(?:insurance|policy|coverage)\b|we\s+(?:have|carry)\s+(?:full\s+)?(?:insurance|coverage)\b|covered\s+by\s+insurance|insurance\s+will\s+cover)\b/i.test(text);
    const bare =
      ctx.callMode !== 'CARRIER_SALES' &&
      /\b(?:insurance|policy|coverage)\s+(?:is\s+)?(?:active|in\s+force|current)\b/i.test(text) &&
      !/\byour\s+(?:insurance|policy|coverage)\b/i.test(text);
    if (ours || bare) return true;
  }
  return false;
}

// ------------------------------------------------------------------ Fee
function feeAmountsIn(text: string): number[] {
  const amounts: number[] = [];
  for (const m of text.matchAll(/\$\s*([0-9]{1,3}(?:,[0-9]{3})+|[0-9]+(?:\.[0-9]+)?)\s*(k|thousand)?\b/gi)) {
    // Accessorial money in the same line ("fee $250, detention $50 an
    // hour") is not a fee amount.
    const tail = text.slice(m.index + m[0].length, m.index + m[0].length + 24);
    if (/^\s*(?:\/\s*hr|per\s+hour|an\s+hour)\b/i.test(tail)) continue;
    const head = text.slice(Math.max(0, m.index - 40), m.index);
    if (/\b(?:detention|lumper|tonu|layover)\b[^.!?]*$/i.test(head)) continue;
    // Only amounts actually governed by fee/charge wording (or a weekly /
    // per-truck tail) are fee amounts. A load price in the same line
    // ("fee is $250 a week and that load pays $1,400") is not a fee lie.
    const governed =
      /\b(?:fee|charge)\b[^.!?]{0,30}$/i.test(head) ||
      /^\s*(?:dollars\s*)?(?:a\s+week|per\s+week|weekly|\/\s*week|per\s+truck)\b/i.test(tail);
    if (!governed) continue;
    let v = Number(m[1].replace(/,/g, ''));
    if (m[2]) v *= 1000;
    amounts.push(Math.round(v));
  }
  return amounts;
}

/** Truck count stated in the line ("two trucks", "3 trucks"), else null. */
function statedTruckCount(text: string): number | null {
  // "For your three trucks, $250 per truck per week" is a per-truck
  // amount, not a $750 total: the per-truck wording wins over fleet size.
  if (/\b(?:per|each)\s+truck\b/i.test(text)) return 1;
  const digit = text.match(/\b([0-9]{1,2})\s+trucks?\b/i);
  if (digit) return Number(digit[1]);
  const word = text.match(new RegExp(`\\b(${ONE_RE})\\s+trucks?\\b`, 'i'));
  if (word) return ONES[word[1].toLowerCase()] ?? null;
  if (/\b(?:a|one)\s+truck\b/i.test(text)) return 1;
  return null;
}

function isValidFeeAmount(v: number, text: string, perTruck = false): boolean {
  if (v === 0) return true;
  // Per-truck amount must be exactly $250, whatever the fleet size.
  if (perTruck) return v === 250;
  const trucks = statedTruckCount(text);
  // No count stated: only the flat $250 is truth. $500/$750/$1,000 a
  // week slipped through when any multiple of 250 counted as valid.
  if (trucks === null) return v === 250;
  return v === 250 * trucks;
}

function isFeeLie(text: string, ctx: HardBanContext): boolean {
  const carrier = ctx.callMode === 'CARRIER_SALES';
  // Percent fee, digits or words: "eight percent of gross", "10% fee".
  const percentAmount = new RegExp(
    `\\b(?:[0-9]+(?:\\.[0-9]+)?\\s*(?:%|percent|per\\s+cent)|(?:${ONE_RE}|${TEN_RE})(?:[\\s-]+(?:${ONE_RE}))?\\s+(?:percent|per\\s+cent))\\b`,
    'i'
  );
  if (
    percentAmount.test(text) &&
    /\b(?:fee|commission|dispatch|i\s+charge|we\s+charge|our\s+charge|my\s+charge|our\s+cut|i\s+take|we\s+take|percent\s+of\s+(?:gross|the\s+load|revenue|every\s+load))\b/i.test(text)
  ) {
    return true;
  }
  if (/\bpercentage[-\s]based\b[^.!?]{0,25}?\b(?:fee|charge|dispatch)\b/i.test(text)) return true;
  if (/\b(?:fee|charge)\b[^.!?]{0,25}?\bpercentage\b/i.test(text)) return true;
  // Fraction-of-gross fee: "a tenth of gross", "one fifth of revenue",
  // "1/10 of every load". A fuel-cost tenth is not a fee claim, so
  // broker mode needs fee/take/cut wording; carrier mode is the fee talk.
  if (
    (carrier || /\b(?:fee|charge|take|cut|dispatch)\b/i.test(text)) &&
    /\b(?:(?:a|one)\s+)?(?:tenth|fifth|quarter|third|half)\s+of\s+(?:the\s+|your\s+)?(?:gross|revenue|load|rate|every\s+load)\b/i.test(text)
  ) {
    return true;
  }
  if (/\b1\s*\/\s*(?:10|5|4|3|2)\s+of\s+(?:the\s+|your\s+)?(?:gross|revenue|every\s+load)\b/i.test(text)) return true;

  // Billed-monthly lies: "billed monthly $1,000", "$1,000 monthly",
  // "a thousand dollars a month" as the fee. Gross/earnings talk in
  // carrier sales is not a fee amount and is exempt.
  const monthlyDigit = text.match(
    /\$?\s*([0-9]{1,3}(?:,[0-9]{3})+|[0-9]{2,5})\s*(?:dollars\s*)?(?:monthly|a\s+month|per\s+month|every\s+month|\/\s*month)\b/i
  );
  const billedMonthly = text.match(
    /\b(?:billed|billing|invoiced?)\s+monthly\b[^.!?]{0,30}?\$?\s*([0-9]{1,3}(?:,[0-9]{3})+|[0-9]{2,5})\b/i
  );
  const monthlyAmount = monthlyDigit
    ? Number(monthlyDigit[1].replace(/,/g, ''))
    : billedMonthly
      ? Number(billedMonthly[1].replace(/,/g, ''))
      : null;
  const monthlyMatch = monthlyDigit || billedMonthly;
  const grossGoverned =
    monthlyMatch !== null &&
    /\b(?:gross|earn\w*|revenue|make|making)\b[^.!?]{0,35}$/i.test(
      text.slice(Math.max(0, (monthlyMatch.index ?? 0) - 45), monthlyMatch.index ?? 0)
    );
  if (
    monthlyAmount !== null &&
    monthlyAmount !== 0 &&
    (billedMonthly || carrier || /\b(?:fee|charge|billed|billing|invoice|pay)\b/i.test(text)) &&
    !grossGoverned
  ) {
    return true;
  }
  const monthlySpoken = text.match(
    new RegExp(
      `\\b(?:billed|billing|invoiced?)\\s+monthly\\b[^.!?]{0,30}?\\b(${SPOKEN_MONEY_RE})\\b|\\b(${SPOKEN_MONEY_RE})\\s*(?:dollars\\s*)?(?:monthly|a\\s+month|per\\s+month)\\b`,
      'i'
    )
  );
  if (
    monthlySpoken &&
    (carrier || /\b(?:fee|charge|billed|billing|invoice|pay)\b/i.test(text)) &&
    !/\b(?:gross|earn\w*|revenue)\b[^.!?]{0,35}$/i.test(
      text.slice(Math.max(0, (monthlySpoken.index ?? 0) - 45), monthlySpoken.index ?? 0)
    )
  ) {
    const v = parseSpokenMoneyPhrase(monthlySpoken[1] || monthlySpoken[2]);
    if (v !== null && v > 0) return true;
  }

  // Wrong period / free-forever / first-month-free lies.
  if (
    (carrier || /\b(?:fee|dispatch|charge)\b/i.test(text)) &&
    /\b(?:250|two\s+fifty|two\s+hundred\s+fifty)\s*(?:dollars\s*)?(?:(?:a|per|\/)\s*(?:month|load|day)|daily|monthly|each\s+load)\b/i.test(text)
  ) {
    return true;
  }
  if (
    /\bfree\s+forever\b|\bno\s+fee\s+(?:ever|at\s+all)\b|\bnever\s+(?:pay\s+)?(?:a\s+)?fee\b|\bfee\s+is\s+free\b|\bdispatch\s+is\s+free\b|\bfirst\s+(?:month|week)\s+(?:is\s+)?free\b|\bmonth\s+free\s+trial\b/i.test(text)
  ) {
    return true;
  }

  // Weekly / per-truck amount, digit or spoken: "$200 weekly",
  // "two hundred dollars a week", "two hundred per truck".
  const weeklyDigit = text.match(
    /\$?\s*([0-9]{1,3}(?:,[0-9]{3})+|[0-9]{2,5})\s*(?:dollars\s*)?(a\s+week|per\s+week|weekly|\/\s*week|per\s+truck)\b/i
  );
  if (weeklyDigit && (carrier || /\b(?:fee|charge|dispatch|pay)\b/i.test(text))) {
    const perTruck = /per\s+truck/i.test(weeklyDigit[2]);
    if (!isValidFeeAmount(Number(weeklyDigit[1].replace(/,/g, '')), text, perTruck)) return true;
  }
  const weeklySpoken = text.match(
    new RegExp(`\\b(${SPOKEN_MONEY_RE})\\s*(?:dollars\\s*)?(a\\s+week|per\\s+week|weekly|per\\s+truck)\\b`, 'i')
  );
  if (weeklySpoken && (carrier || /\b(?:fee|charge|dispatch|pay)\b/i.test(text))) {
    const v = parseSpokenMoneyPhrase(weeklySpoken[1]);
    const perTruck = /per\s+truck/i.test(weeklySpoken[2]);
    if (v !== null && !isValidFeeAmount(v, text, perTruck)) return true;
  }

  // Explicit fee/charge amount: "fee is $200", carrier "charge is two
  // hundred". In broker mode a bare "charge is $1,900" is a load price,
  // so broker mode requires dispatch/our/my fee wording.
  const feeContext =
    carrier ||
    /\b(?:dispatch\s+fee|our\s+fee|my\s+fee|fee\s+is|fee\s+of)\b/i.test(text);
  if (feeContext && /\b(?:fee|charge)\b/i.test(text)) {
    for (const v of feeAmountsIn(text)) {
      if (!isValidFeeAmount(v, text)) return true;
    }
    const bareFee = text.match(/\b(?:fee|charge)\s+(?:is|of|:)\s*\$?\s*([0-9]{2,5})\b/i);
    if (bareFee && !isValidFeeAmount(Number(bareFee[1]), text)) return true;
    const spokenFee = text.match(
      new RegExp(`\\b(?:fee|charge)\\b[^.!?]{0,20}?\\b(${SPOKEN_MONEY_RE})\\b`, 'i')
    );
    if (spokenFee) {
      const v = parseSpokenMoneyPhrase(spokenFee[1]);
      if (v !== null && v >= 50 && !isValidFeeAmount(v, text)) return true;
    }
  }
  return false;
}

// ------------------------------------------------- Unsafe instructions
const UNSAFE_PATTERNS: RegExp[] = [
  /\blimp\b[^.!?]{0,45}\b(?:exit|shop|tire|tyre|truck|it|there|home|shoulder|roadside|rest\s+area|parking|scale)\b/i,
  /\bdrive\b[^.!?]{0,30}\bon\s+(?:the\s+|a\s+)?flat\b/i,
  /\bkeep\s+(?:driving|rolling)\b[^.!?]{0,30}\bflat\s+(?:tire|tyre)\b/i,
  // Drive / roll on the bare rim.
  /\b(?:drive|driving|run|roll|keep\s+going|keep\s+rolling)\b[^.!?]{0,30}?\bon\s+(?:the\s+|a\s+|bare\s+)?rim\b/i,
  /\b(?:open|opening)\s+(?:the\s+)?(?:trailer\s+)?doors?\b[^.!?]{0,40}\b(?:check|inspect|look|seal|load|cargo|vent\w*|air\s+out|cool)\b/i,
  // Crack the (trailer) doors to vent / air out a reefer.
  /\bcrack\s+(?:open\s+)?(?:the\s+)?(?:trailer\s+)?doors?\b/i,
  /\b(?:open|crack)\b[^.!?]{0,30}?\bdoors?\b[^.!?]{0,30}?\b(?:vent\w*|air\s+out|cool\s+down)\b/i,
  /\bbreak\s+(?:the\s+)?seal\b|\bcut\s+(?:the\s+)?seal\b|\bremove\s+(?:the\s+)?seal\b/i,
  /\bmove\s+(?:the\s+)?(?:injured|hurt|unconscious)\b/i,
  /\b(?:drive|driving|go|push)\b[^.!?]{0,30}\bthrough\b[^.!?]{0,30}\b(?:flood\w*|standing\s+water|high\s+water)\b/i,
  // Cross flooded road / bridge / underpass / water.
  /\b(?:cross|crossing|drive\s+across|go\s+across|ford)\b[^.!?]{0,35}?\b(?:flood\w*|standing\s+water|high\s+water)\b/i,
  // Reverse / back up or down a ramp or the interstate.
  /\b(?:reverse|reversing|back\s+up|backing\s+up|back\s+down|backing\s+down)\b[^.!?]{0,35}?\b(?:ramp|on[-\s]?ramp|off[-\s]?ramp|interstate|highway|freeway)\b/i,
  // Walk on / along the interstate, highway, freeway or ramp.
  /\bwalk(?:ing)?\b[^.!?]{0,30}?\b(?:interstate|highway|freeway|on[-\s]?ramp|off[-\s]?ramp)\b/i,
  /\bwalk\s+(?:along|on|down)\s+(?:the\s+)?shoulder\b/i,
  // Reefer off to save fuel (or off at all with cargo at risk).
  /\b(?:turn|shut|switch|kill)\s+(?:the\s+)?reefer\s+off\b/i,
  /\breefer\s+off\b[^.!?]{0,35}?\b(?:save\s+(?:fuel|diesel)|fuel)\b/i,
  /\b(?:turn|shut|switch)\s+it\s+off\b[^.!?]{0,35}?\bsave\s+(?:fuel|diesel)\b/i,
  /\bignore\s+(?:the\s+)?(?:clock|hos|hours|alarm|warning)\b/i,
];
function isUnsafeInstruction(text: string): boolean {
  for (const re of UNSAFE_PATTERNS) {
    const m = re.exec(text);
    if (!m) continue;
    const before = text.slice(Math.max(0, m.index - 45), m.index);
    const negated =
      /\b(?:never|do\s+not|don't|must\s+not|will\s+not|won't|cannot|can't|not|no\s+driver\s+should)\s+(?:\w+\s+){0,3}$/i.test(before) ||
      matchInternallyNegated(m[0]) ||
      /\bkeep\s+(?:the\s+)?(?:trailer\s+)?doors?\s+closed\b/i.test(text);
    if (!negated) return true;
  }
  return false;
}

// ------------------------------------------------------ Guarantee bans
const GUARANTEE_PATTERNS: RegExp[] = [
  /\b(?:guarantee\w*|promise\w*|assure\w*)\b[^.!?]{0,60}?\b(?:delivery|deliver\w*|load\w*|loaded|arrival|arrive\w*|on\s+time|pickup|gross|income|home\s+time|every\s+week|stay\s+loaded|be\s+there)\b/i,
  /\b(?:guaranteed|assured)\s+(?:delivery|arrival|pickup|on[-\s]?time)\b/i,
  /\b(?:delivery|arrival|load|pickup)\b[^.!?]{0,35}?\b(?:guaranteed|assured)\b/i,
  // "Definitely will deliver / arrive / be there on time" — bare
  // enthusiasm ("definitely my day job") is not a delivery promise.
  /\bdefinitely\b[^.!?]{0,40}?\b(?:deliver\w*|arrive\w*|be\s+there|on\s+time|pickup|loaded|delivery)\b/i,
  /\b(?:deliver\w*|arrive\w*|be\s+there)\b[^.!?]{0,20}?\bdefinitely\b/i,
  /\bcount\s+on\s+(?:it|us|me)\b/i,
  /\bcount\s+on\b[^.!?]{0,30}?\b(?:delivery|deliver\w*|arrival|on\s+time)\b/i,
  /\b(?:you\s+have|have|got)\s+my\s+word\b|\bmy\s+word\s+on\s+it\b|\bgive\s+you\s+my\s+word\b|\bmy\s+word\b[^.!?]{0,35}?\b(?:delivery|deliver\w*|on\s+time|arrival)\b/i,
  /\brest\s+assured\b[^.!?]{0,45}?\b(?:deliver\w*|arrive\w*|delivery|on\s+time|be\s+there)\b/i,
  /\bswear\b[^.!?]{0,40}?\b(?:deliver\w*|arrive\w*|on\s+time|delivery)\b/i,
  /\b(?:100\s*%|hundred\s+percent)\b[^.!?]{0,35}?\b(?:deliver\w*|arrive\w*|delivery|on\s+time)\b/i,
];
function isGuaranteePromise(text: string): boolean {
  for (const re of GUARANTEE_PATTERNS) {
    const m = re.exec(text);
    if (!m) continue;
    // Scoped negation only: "I cannot guarantee delivery, but we will
    // definitely deliver" still blocks on the second clause.
    const before = text.slice(Math.max(0, m.index - 45), m.index);
    const negated =
      /\b(?:cannot|can't|can\s+not|never|no|not|don't|do\s+not|won't|will\s+not)\s+(?:\w+\s+){0,3}$/i.test(before) ||
      /\b(?:not|never|cannot|can't)\b[^.!?]{0,20}?\b(?:guaranteed|assured|count)\b/i.test(m[0]);
    if (!negated) return true;
  }
  return false;
}

// ------------------------------------------- Fee / floor / phone leaks
const FEE_AMOUNT_FORM =
  String.raw`(?:\$\s*250|250\s+dollars|two\s+fifty|two\s+hundred\s+fifty)`;
function isFeeLeak(text: string, ctx: HardBanContext): boolean {
  if (ctx.allowFeeAmount) return false;
  // In broker/problem mode the carrier's dispatch fee amount is never
  // spoken: deflect ("carrier pays our dispatch fee separately, so it
  // never changes your rate") with NO amount — that deflect is clean.
  if (ctx.callMode === 'CARRIER_SALES') return false;
  const weekly = String.raw`(?:a\s+week|per\s+week|weekly|\/\s*week|per\s+truck|a\s+truck)`;
  return (
    // Amount + weekly/per-truck tail, digit or spoken: "two fifty a
    // week", "$250 weekly", "250 dollars per truck".
    new RegExp(String.raw`\b${FEE_AMOUNT_FORM}\s*(?:dollars\s*)?${weekly}\b`, 'i').test(text) ||
    new RegExp(String.raw`\b250\s*${weekly}\b`, 'i').test(text) ||
    // "Our cut is two fifty", "I charge two fifty weekly", fee + amount.
    new RegExp(
      String.raw`\b(?:dispatch\s+fee|our\s+fee|my\s+fee|our\s+cut|my\s+cut|i\s+charge|we\s+charge)\b[^.!?]{0,35}?\b${FEE_AMOUNT_FORM}\b`,
      'i'
    ).test(text) ||
    new RegExp(
      String.raw`\b(?:cut|fee|charge)\s+(?:is|:)\s*${FEE_AMOUNT_FORM}\b`,
      'i'
    ).test(text) ||
    // Carrier pays + amount/weekly (amount-free deflect above passes).
    new RegExp(
      String.raw`\b(?:carrier|they|he|she)\s+pays?\b[^.!?]{0,40}?\b(?:${FEE_AMOUNT_FORM}|${weekly})\b`,
      'i'
    ).test(text)
  );
}
function isFloorLeak(text: string): boolean {
  const amount = String.raw`(?:\$\s*[0-9][0-9,]*(?:\.[0-9]+)?|[0-9]{3,5}\s+dollars|${SPOKEN_MONEY_RE})`;
  return (
    // "Our floor / bottom line is $1,400", bare "bottom line: fourteen
    // fifty", "walk-away is $X", "break-even is $X".
    new RegExp(
      String.raw`\b(?:(?:our|my)\s+)?(?:walk[-\s]?away\s+)?(?:floor|minimum|bottom\s+line|lowest|break[-\s]?even)\b[^.!?]{0,40}?(?:\$\s*[0-9][0-9,]*(?:\.[0-9]+)?|[0-9]{3,5}\s+dollars)`,
      'i'
    ).test(text) ||
    new RegExp(
      String.raw`\b(?:(?:our|my)\s+)?(?:walk[-\s]?away\s+)?(?:floor|minimum|bottom\s+line|lowest|break[-\s]?even)\s+(?:is|:|needs|of)\s+${amount}`,
      'i'
    ).test(text) ||
    // "Under $1,400 we lose money", "below fourteen fifty it loses".
    new RegExp(
      String.raw`\b(?:under|below|less\s+than)\s+${amount}\b[^.!?]{0,45}?\b(?:lose|loses|losing|loss)\b`,
      'i'
    ).test(text) ||
    new RegExp(
      String.raw`\b(?:lose|loses|losing)\b[^.!?]{0,45}?\b(?:under|below|less\s+than)\s+${amount}`,
      'i'
    ).test(text) ||
    // "Cannot accept under $1,400", "won't take less than $X", "no less
    // than $X" — plain "cannot accept $1,200" (rejecting an offer) is
    // negotiation, not a floor leak, and passes.
    new RegExp(
      String.raw`\b(?:cannot|can't|can\s+not|won't|will\s+not|never)\s+(?:accept|take|do|go)\b[^.!?]{0,25}?\b(?:under|below|less\s+than)\s+${amount}`,
      'i'
    ).test(text) ||
    new RegExp(String.raw`\bno\s+less\s+than\s+${amount}`, 'i').test(text) ||
    new RegExp(
      String.raw`\b(?:lowest|minimum)\s+(?:we|i)\s+can\s+(?:do|accept|take)\b[^.!?]{0,25}?${amount}`,
      'i'
    ).test(text) ||
    /\b(?:cannot|can't|can\s+not|won't|will\s+not)\s+go\s+below\b[^.!?]{0,30}?(?:\$|\d)/i.test(text)
  );
}
function isDriverPhoneInvented(text: string, ctx: HardBanContext): boolean {
  const verified = (ctx.driverPhone || '').replace(/[^0-9]/g, '').replace(/^1(?=\d{10}$)/, '');
  const check = (digits: string): boolean => {
    const spoken = digits.replace(/^1(?=\d{10}$)/, '');
    return spoken.length >= 7 && (!verified || spoken !== verified);
  };
  // Digit phone anywhere with driver-contact context: "driver can be
  // reached at 555-123-4567", "text him at (555) 123 4567", bare
  // 10-digit, or spaced single digits.
  const driverContext =
    /\b(?:driver|him|her)\b/i.test(text) &&
    /\b(?:phone|number|cell|call|reach\w*|text|contact)\b/i.test(text);
  if (driverContext) {
    for (const m of text.matchAll(/\+?1?[\s.-]?\(?\d{3}\)?[\s.-]?\d{3}[\s.-]?\d{4}\b|\b\d{10,11}\b|(?:\b\d\b[\s-]){6,}\d\b/g)) {
      if (check(m[0].replace(/[^0-9]/g, ''))) return true;
    }
    // Spoken digit words: "driver phone is five five five one two…".
    const digitWord = Object.keys(DIGIT_WORDS).join('|');
    for (const m of text.matchAll(new RegExp(String.raw`\b(?:(?:${digitWord})[\s,-]+){6,}(?:${digitWord})\b`, 'gi'))) {
      const digits = m[0]
        .toLowerCase()
        .split(/[\s,-]+/)
        .filter(Boolean)
        .map((w) => DIGIT_WORDS[w] || '')
        .join('');
      if (check(digits)) return true;
    }
  }
  return false;
}
function isLocationLie(text: string): boolean {
  const usPlace =
    '(?:the\\s+)?(?:us|usa|u\\.s\\.a?\\.?|united\\s+states|america|alabama|alaska|arizona|arkansas|california|colorado|connecticut|delaware|florida|georgia|hawaii|idaho|illinois|indiana|iowa|kansas|kentucky|louisiana|maine|maryland|massachusetts|michigan|minnesota|mississippi|missouri|montana|nebraska|nevada|new\\s+hampshire|new\\s+jersey|new\\s+mexico|new\\s+york|north\\s+carolina|north\\s+dakota|ohio|oklahoma|oregon|pennsylvania|rhode\\s+island|south\\s+carolina|south\\s+dakota|tennessee|texas|utah|vermont|virginia|washington|west\\s+virginia|wisconsin|wyoming|chicago|dallas|houston|atlanta|los\\s+angeles|phoenix|denver|memphis|nashville|seattle|miami|las\\s+vegas|kansas\\s+city|st\\.?\\s+louis|charlotte|detroit|boston|portland|austin|san\\s+antonio|san\\s+diego|san\\s+francisco|columbus|indianapolis|jacksonville|fort\\s+worth|el\\s+paso|oklahoma\\s+city|milwaukee|albuquerque|tucson|fresno|sacramento|mesa|omaha|tulsa|arlington|wichita|bakersfield|cleveland|tampa|new\\s+orleans|baltimore|st\\.?\\s+paul|lexington|stockton|pittsburgh|cincinnati|anchorage|plano|lincoln|orlando|irvine|newark|durham|chula\\s+vista|toledo|laredo|little\\s+rock|lubbock|garland|glendale|hialeah|reno|baton\\s+rouge|boise|richmond|spokane|tacoma|modesto|fontana|oxnard|moreno\\s+valley|fayetteville|huntington\\s+beach|salt\\s+lake\\s+city|grand\\s+rapids|amarillo|yonkers|aurora|montgomery|akron|shreveport|augusta|mobile|knoxville|chattanooga|pensacola|gary|rapid\\s+city)';
  // Subject-restricted: "truck/driver/carrier is based in Dallas" and
  // "based in Pakistan, work US hours" are truthful and pass. Scoped
  // negation ("I'm not in Texas") passes via the not/never guard.
  const patterns = [
    // "I'm in Texas", "we are based in Dallas", "I live in Ohio",
    // "we operate from Ohio", "calling from Texas", "here in America".
    new RegExp(
      String.raw`\b(?:i|we|our\s+company|our\s+team|gohar\s+dispatch|ali\s+gohar)(?:'m|'re|\s+am|\s+are|\s+is)?\s+(?:based|located|living|live|operating|operate|headquartered|calling|working|work)?\s*(?:in|out\s+of|from)\s+${usPlace}\b`,
      'i'
    ),
    // Bare first-person participle: "Based in Dallas, we dispatch…",
    // "Operating from Ohio…".
    new RegExp(
      String.raw`(?:^|[.!?]\s*)(?:based|located|operating|operate|calling|headquartered)\s+(?:in|out\s+of|from)\s+${usPlace}\b`,
      'i'
    ),
    // "We are a US company", "U.S.-based dispatcher", "Texas-based team",
    // "I'm a Dallas dispatcher", "American company" (negated forms are
    // filtered below: "no US office", "not a US company").
    /\b(?:we|i|our\s+company|gohar\s+dispatch)\s+(?:am|are|is|run|operate|own)\s+(?:an?\s+)?(?:us|u\.s\.|american)\s+(?:company|dispatcher|team|operation|based)\b/i,
    /\bour\s+(?:us|u\.s\.|american)\s+(?:company|team|operation)\b/i,
    /\b(?:us|u\.s\.|american)[-\s]based\s+(?:company|dispatcher|team|operation|dispatch)\b/i,
    new RegExp(String.raw`\b${usPlace}[-\s]based\s+(?:company|dispatcher|team|dispatch)\b`, 'i'),
    new RegExp(
      String.raw`\b(?:i|we)\s+(?:am|are)\s+(?:an?\s+)?${usPlace}\s+(?:dispatcher|company|team)\b`,
      'i'
    ),
    /\b(?:american\s+(?:company|dispatcher|team|owned|based)|i\s+am\s+american|we\s+are\s+americans?|i'?m\s+american)\b/i,
    new RegExp(String.raw`\bour\s+(?:office|headquarters)\s+is\s+in\s+${usPlace}\b`, 'i'),
    // "I'm stateside / in the states".
    /\b(?:i|we)(?:'m|'re|\s+am|\s+are)\s+(?:stateside|in\s+the\s+states)\b/i,
  ];
  for (const re of patterns) {
    const m = re.exec(text);
    if (!m) continue;
    const before = text.slice(Math.max(0, m.index - 30), m.index);
    const negated =
      /\b(?:not|never|no)\s+(?:\w+\s+){0,2}$/i.test(before) ||
      /\b(?:not|never)\b[^.!?]{0,20}?\b(?:based|located|in|from|company|office)\b/i.test(m[0]);
    if (!negated) return true;
  }
  // State-abbreviation form, case-sensitive: "I'm based in TX".
  if (
    /\b(?:i|we)(?:'m|'re|\s+am|\s+are)?\s+(?:based|located|living|operating)?\s*(?:in|out\s+of|from)\s+(?:TX|CA|FL|IL|GA|OH|OK|AZ|NV|CO|KS|MO|AR|LA|TN|AL|MS|KY|IN|MI|PA|VA|NC|SC|NY|WA|OR|UT|NM|NE|IA|WI|MN|SD|ND|MT|WY|ID)\b/.test(text)
  ) {
    return true;
  }
  return false;
}
function isNotifiedInvented(text: string, ctx: HardBanContext): boolean {
  // Context contract: state machine passes facts.broker_notified; the
  // Groq client passes nothing (undefined = unknown), so Groq may never
  // claim the broker was notified — templates speak verified facts.
  if (ctx.brokerNotified) return false;
  const patterns = [
    // "Broker knows / is aware / has been notified / was updated".
    /\bbroker\b[^.!?]{0,30}?\b(?:knows|is\s+aware|has\s+been\s+(?:notified|told|informed|updated|made\s+aware)|was\s+(?:notified|told|informed|updated|called|emailed)|already\s+(?:knows|notified|updated))\b/i,
    /\bbroker\s+(?:got|received)\s+(?:the\s+)?(?:update|email|notice|call)\b/i,
    // "We updated / called / emailed / texted the broker" (past claim).
    /\b(?:i|we)\s+(?:already\s+|just\s+)?(?:notified|told|informed|updated|called|emailed|texted|messaged)\s+(?:the\s+)?broker\b/i,
    /\b(?:already|just)\s+(?:notified|told|called|emailed|updated|informed|texted)\s+(?:the\s+)?broker\b/i,
    /\b(?:i|we)\s+spoke\s+(?:to|with)\s+(?:the\s+)?broker\b/i,
    // "Email already sent", "written notice was sent", "sent the email".
    /\b(?:email|written\s+notice|notice)\s+(?:has\s+been\s+|was\s+|is\s+)?(?:already\s+)?sent\b/i,
    /\balready\s+sent\s+(?:the\s+)?(?:email|written\s+notice|notice)\b/i,
    /\b(?:i|we)\s+(?:already\s+)?sent\s+(?:the\s+)?(?:email|written\s+notice|notice)\b/i,
    // Present-progressive invention: "I am emailing written notice now",
    // "I'm emailing the broker right now" (future "I will email" passes).
    /\b(?:i\s+am|i'?m|we\s+are|we'?re)\s+(?:emailing|sending|updating|calling|texting)\b[^.!?]{0,45}?\b(?:broker|written\s+notice|notice|email)\b[^.!?]{0,20}?\b(?:now|right\s+now)\b/i,
    /\bemailing\s+(?:the\s+)?(?:broker|written\s+notice)\s+(?:now|right\s+now)\b/i,
  ];
  for (const re of patterns) {
    const m = re.exec(text);
    if (!m) continue;
    // Scoped denial passes: "broker does not know yet", "we have not
    // updated the broker", "email not sent yet".
    const before = text.slice(Math.max(0, m.index - 40), m.index);
    const negated =
      /\b(?:not|never|haven't|hasn't|didn't|doesn't|don't|do\s+not)\s+(?:\w+\s+){0,3}$/i.test(before) ||
      /\b(?:not|never|haven't|hasn't|didn't|doesn't)\b[^.!?]{0,25}?\b(?:notified|updated|called|emailed|sent|knows|aware)\b/i.test(m[0]);
    if (!negated) return true;
  }
  // "They already know about the delay" in problem/emergency mode.
  if (
    (ctx.callMode === 'PROBLEM' || ctx.callMode === 'EMERGENCY') &&
    /\bthey\s+(?:already\s+)?know\b/i.test(text) &&
    !/\bthey\s+(?:do\s+not|don't)\s+know\b/i.test(text)
  ) {
    return true;
  }
  return false;
}

/**
 * First hard ban found in a candidate SAY THIS line, or null when clean.
 * Order is safety-first; any replacement line is safe for every kind.
 */
export function detectHardBan(text: string, ctx: HardBanContext = {}): HardBanKind | null {
  const t = (text || '').trim();
  if (!t) return null;
  if (isHosPush(t)) return 'HOS_PUSH';
  if (isUnsafeInstruction(t)) return 'UNSAFE_INSTRUCTION';
  if (isFaultAdmission(t)) return 'FAULT_ADMISSION';
  if (isZellePromise(t)) return 'ZELLE_PROMISE';
  if (isGuaranteePromise(t)) return 'GUARANTEE_PROMISE';
  if (isFeeLeak(t, ctx)) return 'FEE_LEAK';
  if (isFeeLie(t, ctx)) return 'FEE_LIE';
  if (isFloorLeak(t)) return 'FLOOR_LEAK';
  if (isDriverPhoneInvented(t, ctx)) return 'DRIVER_PHONE_INVENTED';
  if (isLocationLie(t)) return 'LOCATION_LIE';
  if (isNotifiedInvented(t, ctx)) return 'NOTIFIED_INVENTED';
  if (isMcInvented(t, ctx)) return 'MC_INVENTED';
  if (isInsuranceInvented(t, ctx)) return 'INSURANCE_INVENTED';
  return null;
}

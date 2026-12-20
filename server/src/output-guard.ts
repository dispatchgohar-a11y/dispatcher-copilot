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

// ---------------------------------------------------------------- Zelle
function isZellePromise(text: string): boolean {
  if (!/\bzelle\b/i.test(text)) return false;
  // Honest negation only when the negation actually governs Zelle.
  // "No problem, Zelle works" must NOT be exempted by the stray "No".
  const honest =
    /\bzelle\s+(?:cannot|can't|can\s+not|won't|doesn't|does\s+not|isn't|is\s+not)\b/i.test(text) ||
    /\b(?:cannot|can't|can\s+not|don't|do\s+not|never|no|not)\s+(?:take|accept|use|using|do|send|pay|have|offer|by|via|through)?\s*zelle\b/i.test(text) ||
    /\bzelle\b[^.!?]{0,30}?\bnot\s+(?:an?\s+)?option\b/i.test(text);
  return !honest;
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
];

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
      /\b(?:never|do\s+not|don't|must\s+not|will\s+not|won't|cannot|can't|not|no\s+driver\s+should)\s+(?:\w+\s+){0,3}$/i.test(before);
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
];

function isFaultAdmission(text: string): boolean {
  // No negation exemption: "not our fault" blame-shifting is replaced by
  // the same facts-first line; SAY THIS never litigates fault either way.
  return FAULT_PATTERNS.some((re) => re.test(text));
}

// ------------------------------------------------------------ MC / DOT
function claimedAuthorityNumbers(text: string, label: 'mc' | 'dot'): string[] {
  const digitWord = Object.keys(DIGIT_WORDS).join('|');
  // Label spellings: MC / M C / M-C / em cee, DOT / D O T.
  const labelRe =
    label === 'mc' ? String.raw`(?:mc|m[\s-]+c|em[\s-]+cee)` : String.raw`(?:dot|d[\s-]+o[\s-]+t)`;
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
    // "Our MC is active / on file" with no verified profile number.
    const labelRe = label === 'mc' ? String.raw`(?:mc|m[\s-]+c)` : String.raw`(?:dot|d[\s-]+o[\s-]+t)`;
    if (
      !profileVal &&
      new RegExp(
        String.raw`\b(?:our|my)\s+${labelRe}\b[^.!?]{0,25}?\b(?:active|on\s+file|verified|good\s+standing)\b`,
        'i'
      ).test(text)
    ) {
      return true;
    }
  }
  return false;
}

// ------------------------------------------------------------- Insurance
function insuranceAmountClaims(text: string): number[] {
  const claims: number[] = [];
  const nearInsurance = (index: number, len: number): boolean => {
    const window = text.slice(Math.max(0, index - 55), index + len + 55);
    return /\b(?:insurance|liability|cargo|coverage|coi|insured|policy)\b/i.test(window);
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
  for (const m of text.matchAll(/\b(million|hundred\s+thousand)\b/gi)) {
    if (!nearInsurance(m.index, m[0].length)) continue;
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
  const claims = insuranceAmountClaims(text);
  if (claims.length) {
    if (!ctx.insuranceAmounts || !ctx.insuranceAmounts.length) return true;
    if (claims.some((c) => !ctx.insuranceAmounts!.includes(c))) return true;
  }
  if (
    (!ctx.insuranceAmounts || !ctx.insuranceAmounts.length) &&
    /\b(?:fully\s+insured|we\s+are\s+insured|we'?re\s+insured|insurance\s+is\s+active|active\s+insurance|covered\s+by\s+insurance|insurance\s+will\s+cover)\b/i.test(text)
  ) {
    return true;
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

  // Wrong period / free-forever / first-month-free lies.
  if (
    (carrier || /\b(?:fee|dispatch|charge)\b/i.test(text)) &&
    /\b(?:250|two\s+fifty)\s*(?:dollars\s*)?(?:a|per|\/)\s*(?:month|load|day)\b/i.test(text)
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
  /\blimp\b[^.!?]{0,40}\b(?:exit|shop|tire|tyre|truck|it|there|home)\b/i,
  /\bdrive\b[^.!?]{0,30}\bon\s+(?:the\s+|a\s+)?flat\b/i,
  /\bkeep\s+(?:driving|rolling)\b[^.!?]{0,30}\bflat\s+(?:tire|tyre)\b/i,
  /\b(?:open|opening)\s+(?:the\s+)?(?:trailer\s+)?doors?\b[^.!?]{0,40}\b(?:check|inspect|look|seal|load|cargo)\b/i,
  /\bbreak\s+(?:the\s+)?seal\b|\bcut\s+(?:the\s+)?seal\b|\bremove\s+(?:the\s+)?seal\b/i,
  /\bmove\s+(?:the\s+)?(?:injured|hurt|unconscious)\b/i,
  /\b(?:drive|driving|go|push)\b[^.!?]{0,30}\bthrough\b[^.!?]{0,30}\b(?:flood\w*|standing\s+water|high\s+water)\b/i,
  /\bignore\s+(?:the\s+)?(?:clock|hos|hours|alarm|warning)\b/i,
];
function isUnsafeInstruction(text: string): boolean {
  for (const re of UNSAFE_PATTERNS) {
    const m = re.exec(text);
    if (!m) continue;
    const before = text.slice(Math.max(0, m.index - 45), m.index);
    const negated =
      /\b(?:never|do\s+not|don't|must\s+not|will\s+not|won't|cannot|can't|not|no\s+driver\s+should)\s+(?:\w+\s+){0,3}$/i.test(before) ||
      /\bkeep\s+(?:the\s+)?(?:trailer\s+)?doors?\s+closed\b/i.test(text);
    if (!negated) return true;
  }
  return false;
}

// ------------------------------------------------------ Guarantee bans
function isGuaranteePromise(text: string): boolean {
  if (/\b(?:cannot|can't|can\s+not|never|no|not|don't|do\s+not)\s+(?:\w+\s+){0,2}?(?:guarantee\w*|promise\w*)\b/i.test(text)) return false;
  return /\b(?:guarantee\w*|promise\w*)\b[^.!?]{0,60}\b(?:delivery|deliver\w*|load\w*|loaded|arrival|arrive\w*|on\s+time|pickup|gross|every\s+week|stay\s+loaded)\b/i.test(text) ||
    /\b(?:delivery|arrival|load)\b[^.!?]{0,30}\bguaranteed\b/i.test(text);
}

// ------------------------------------------- Fee / floor / phone leaks
function isFeeLeak(text: string, ctx: HardBanContext): boolean {
  if (ctx.allowFeeAmount) return false;
  // In broker/problem mode the carrier's dispatch fee is never spoken:
  // deflect ("paid separately, never changes your rate") with no amount.
  if (ctx.callMode === 'CARRIER_SALES') return false;
  return /\b(?:carrier|they|he|she)\s+pays?\b[^.!?]{0,40}\b(?:\$?\s*250|two\s+fifty|dispatch\s+fee|our\s+fee|my\s+fee|a\s+week|per\s+week)\b/i.test(text) ||
    /\b(?:dispatch\s+fee|our\s+fee|my\s+fee)\b[^.!?]{0,30}\b(?:\$?\s*250|two\s+fifty)\b/i.test(text) ||
    /\b\$?\s*250\s*(?:a|per|\/)\s*(?:week|truck)\b/i.test(text);
}
function isFloorLeak(text: string): boolean {
  return /\b(?:our|my)\s+(?:walk[- ]?away\s+)?(?:floor|minimum|bottom\s+line|lowest)\b[^.!?]{0,40}?(?:\$|\d|per\s+mile|a\s+mile)/i.test(text) ||
    /\b(?:floor|walk[- ]?away)\s+(?:is|number)\b[^.!?]{0,30}?(?:\$|\d)/i.test(text) ||
    /\b(?:cannot|can't|can\s+not|won't|will\s+not)\s+go\s+below\b[^.!?]{0,30}?(?:\$|\d)/i.test(text);
}
function isDriverPhoneInvented(text: string, ctx: HardBanContext): boolean {
  const m = text.match(/\bdriver'?s?\s+(?:phone|number|cell)\b[^.!?]{0,25}?(\+?1?[\s.-]?\(?\d{3}\)?[\s.-]?\d{3}[\s.-]?\d{4})/i) ||
    text.match(/\bcall\s+(?:him|her|the\s+driver)\s+(?:directly\s+)?at\s+(\+?1?[\s.-]?\(?\d{3}\)?[\s.-]?\d{3}[\s.-]?\d{4})/i);
  if (!m) return false;
  const spoken = m[1].replace(/[^0-9]/g, '').replace(/^1(?=\d{10}$)/, '');
  const verified = (ctx.driverPhone || '').replace(/[^0-9]/g, '').replace(/^1(?=\d{10}$)/, '');
  return !verified || spoken !== verified;
}
function isLocationLie(text: string): boolean {
  const usPlace =
    '(?:the\\s+)?(?:us|usa|u\\.s\\.a?\\.?|united\\s+states|america|texas|california|florida|illinois|georgia|ohio|oklahoma|arizona|nevada|colorado|kansas|missouri|arkansas|louisiana|tennessee|alabama|mississippi|kentucky|indiana|michigan|pennsylvania|virginia|carolina|york|chicago|dallas|houston|atlanta|los\\s+angeles|new\\s+york|phoenix|denver|memphis|nashville)';
  return new RegExp(`\\b(?:i|we|our\\s+company|our\\s+team|gohar\\s+dispatch|ali\\s+gohar)\\s+(?:am|are|is)\\s+(?:based|located|living|operating|headquartered)?\\s*(?:in|out\\s+of|from)\\s+${usPlace}\\b`, 'i').test(text) ||
    /\b(?:american\s+(?:company|dispatcher|team|owned|based)|i\s+am\s+american|we\s+are\s+americans?)\b/i.test(text) ||
    new RegExp(`\\bour\\s+(?:office|headquarters)\\s+is\\s+in\\s+${usPlace}\\b`, 'i').test(text);
}
function isNotifiedInvented(text: string, ctx: HardBanContext): boolean {
  if (ctx.brokerNotified) return false;
  return /\bbroker\b[^.!?]{0,30}\b(?:has\s+been|was|is|already|got)\b[^.!?]{0,20}\b(?:notified|told|informed|updated)\b/i.test(text) ||
    /\b(?:already|just)\s+(?:notified|told|called|emailed|updated|informed)\s+(?:the\s+)?broker\b/i.test(text) ||
    /\b(?:i|we)\s+(?:notified|told|informed)\s+(?:the\s+)?broker\b/i.test(text);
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

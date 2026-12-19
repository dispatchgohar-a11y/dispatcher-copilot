const ONES = [
  '',
  'one',
  'two',
  'three',
  'four',
  'five',
  'six',
  'seven',
  'eight',
  'nine',
  'ten',
  'eleven',
  'twelve',
  'thirteen',
  'fourteen',
  'fifteen',
  'sixteen',
  'seventeen',
  'eighteen',
  'nineteen',
];

const TENS = [
  '',
  '',
  'twenty',
  'thirty',
  'forty',
  'fifty',
  'sixty',
  'seventy',
  'eighty',
  'ninety',
];

function intUnder100ToWords(n: number): string {
  if (n <= 0) return '';
  if (n < 20) return ONES[n];
  const t = Math.floor(n / 10);
  const o = n % 10;
  return o > 0 ? `${TENS[t]}-${ONES[o]}` : TENS[t];
}

function intUnder1000ToWords(n: number): string {
  if (n <= 0) return 'zero';
  const h = Math.floor(n / 100);
  const rem = n % 100;
  const parts: string[] = [];
  if (h > 0) parts.push(`${ONES[h]} hundred`);
  if (rem > 0) parts.push(intUnder100ToWords(rem));
  return parts.join(' ');
}

function freightDollarAmountToWords(rawDigits: string, cents?: string): string {
  const amount = Number(rawDigits.replace(/,/g, ''));
  if (!Number.isFinite(amount) || amount <= 0) return rawDigits;

  if (cents && Number(cents) > 0) {
    const cNum = Number(cents);
    const wholeWords = amount < 1000 ? intUnder1000ToWords(amount) : String(amount);
    const centWords = intUnder100ToWords(cNum);
    return `${wholeWords} ${amount === 1 ? 'dollar' : 'dollars'} and ${centWords} cents`;
  }

  // Natural US freight phrasing: 1100..9900 as "eleven hundred dollars", "twenty-one fifty dollars"
  if (amount >= 1100 && amount <= 9999) {
    const hundreds = Math.floor(amount / 100);
    const rem = amount % 100;
    if (hundreds % 10 !== 0) {
      const hundredsWord = intUnder100ToWords(hundreds);
      if (rem === 0) return `${hundredsWord} hundred dollars`;
      return `${hundredsWord} ${intUnder100ToWords(rem)} dollars`;
    }
    // Exact thousands (e.g. 2000, 3000) or 2050
    const th = Math.floor(amount / 1000);
    if (rem === 0) return `${ONES[th]} thousand dollars`;
    return `${ONES[th]} thousand ${intUnder100ToWords(rem)} dollars`;
  }

  if (amount === 1000) return 'one thousand dollars';
  if (amount < 1000) return `${intUnder1000ToWords(amount)} dollars`;
  return `${amount} dollars`;
}

const WEEKDAY_MAP: Record<string, string> = {
  mon: 'Monday',
  tue: 'Tuesday',
  wed: 'Wednesday',
  thu: 'Thursday',
  fri: 'Friday',
  sat: 'Saturday',
  sun: 'Sunday',
};

const MONTH_MAP: Record<string, string> = {
  jan: 'January',
  feb: 'February',
  mar: 'March',
  apr: 'April',
  jun: 'June',
  jul: 'July',
  aug: 'August',
  sep: 'September',
  oct: 'October',
  nov: 'November',
  dec: 'December',
};

/**
 * Formats a display SAY THIS line into natural American spoken phrasing for browser TTS,
 * without touching anything rendered on screen.
 */
export function formatForSpokenTts(displayText: string): string {
  let out = (displayText || '').trim();
  if (!out) return '';

  // Dollar ranges like "$50-$75/hr" -> "fifty to seventy-five dollars per hour"
  out = out.replace(/\$(\d+)\s*[-–]\s*\$?(\d+)\s*\/\s*hr/gi, (_m, a, b) => {
    return `${intUnder1000ToWords(Number(a))} to ${intUnder1000ToWords(Number(b))} dollars an hour`;
  });

  // Rate per mile / hour suffixes
  out = out.replace(/\/mi\b/gi, ' per mile').replace(/\/hr\b/gi, ' an hour');

  // Dollar amounts with commas/decimals (e.g. $1,400, $1,500, $2.40, $650)
  out = out.replace(/\$\s*(\d{1,3}(?:,\d{3})*|\d+)(?:\.(\d{2}))?/g, (_m, whole, dec) => {
    return freightDollarAmountToWords(whole, dec);
  });

  // Short weekdays & months
  out = out.replace(/\b(Mon|Tue|Wed|Thu|Fri|Sat|Sun)\b,?/gi, (m) => {
    const full = WEEKDAY_MAP[m.replace(',', '').toLowerCase()];
    return full || m;
  });
  out = out.replace(/\b(Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\b/gi, (m) => {
    const full = MONTH_MAP[m.toLowerCase()];
    return full || m;
  });

  // Clean clocks ("6:00 AM" -> "6 AM", "10:00 AM" -> "10 AM")
  out = out.replace(/\b(\d{1,2}):00\s*(AM|PM)\b/gi, '$1 $2');

  // Avoid doubling "Central time" / "Eastern time"
  out = out.replace(/\bCT(?:\s+time)?\b/g, 'Central');
  out = out.replace(/\bET(?:\s+time)?\b/g, 'Eastern');
  out = out.replace(/\bMT(?:\s+time)?\b/g, 'Mountain');
  out = out.replace(/\bPT(?:\s+time)?\b/g, 'Pacific');

  // Pronounce Gohar Dispatch email cleanly without slurring words together
  out = out.replace(/\bdispatchgohar@gmail\.com\b/gi, 'dispatch gohar at gmail dot com');
  out = out.replace(/([a-z0-9._-]+)@([a-z0-9.-]+)\.([a-z]{2,})/gi, (_m, u, d, t) => `${u} at ${d} dot ${t}`);

  // Acronyms / abbreviations that sound unnatural or clipped
  out = out.replace(/\bMC#?/g, 'M C');
  out = out.replace(/\bDOT#?/g, 'D O T');
  out = out.replace(/\bTONU\b/g, 'T O N U');
  out = out.replace(/\bhrs\b/gi, 'hours');
  out = out.replace(/\bmi\b/g, 'miles');

  // Replace parenthetical city-labels / dashes for natural cadence
  out = out
    .replace(/CHUP RAHO[^\n.!?]*/gi, '')
    .replace(/\s*—\s*/g, ', ')
    .replace(/\s*·\s*/g, ', ')
    .replace(/\s{2,}/g, ' ')
    .trim();

  return out;
}

export interface TtsSpeakerCallbacks {
  onSpeakingChange?: (speaking: boolean) => void;
}

export class CopilotTtsSpeaker {
  private preferredVoice: SpeechSynthesisVoice | null = null;
  private utteranceToken = 0;
  private delayedSpeakTimer: number | null = null;
  private watchdogTimer: number | null = null;
  private speaking = false;
  private voicesBound = false;
  private voicesHandler: (() => void) | null = null;

  constructor(private readonly callbacks: TtsSpeakerCallbacks = {}) {
    this.refreshVoices();
  }

  private getSynth(): SpeechSynthesis | null {
    if (typeof window === 'undefined' || !('speechSynthesis' in window)) return null;
    return window.speechSynthesis;
  }

  refreshVoices(): void {
    const synth = this.getSynth();
    if (!synth) return;

    const pick = () => {
      const voices = synth.getVoices();
      if (!voices || voices.length === 0) return;
      const priority = [
        (v: SpeechSynthesisVoice) => /google us english/i.test(v.name),
        (v: SpeechSynthesisVoice) => /microsoft zira|microsoft david|microsoft mark|samantha|aria|guy|jenny/i.test(v.name) && /en[-_]us/i.test(v.lang),
        (v: SpeechSynthesisVoice) => /^en[-_]us$/i.test(v.lang),
        (v: SpeechSynthesisVoice) => /^en/i.test(v.lang),
      ];
      for (const pred of priority) {
        const hit = voices.find(pred);
        if (hit) {
          this.preferredVoice = hit;
          break;
        }
      }
    };

    pick();
    if (!this.voicesBound && typeof synth.addEventListener === 'function') {
      this.voicesBound = true;
      this.voicesHandler = pick;
      synth.addEventListener('voiceschanged', pick);
    }
  }

  isSpeaking(): boolean {
    return this.speaking;
  }

  private setSpeaking(val: boolean): void {
    if (this.speaking !== val) {
      this.speaking = val;
      this.callbacks.onSpeakingChange?.(val);
    }
  }

  private clearWatchdog(): void {
    if (this.watchdogTimer !== null) {
      window.clearInterval(this.watchdogTimer);
      this.watchdogTimer = null;
    }
  }

  /**
   * Chrome speechSynthesis can drop an utterance without ever firing
   * onend/onerror, leaving speaking=true forever — which also sticks
   * capture TTS-suppression on (mic mode sends silence). Watchdog: if the
   * synth is idle shortly after start (dropped) or the utterance runs far
   * past its estimated duration (hung), cancel and clear speaking.
   */
  private armWatchdog(token: number, spokenText: string): void {
    this.clearWatchdog();
    const startedAt = Date.now();
    let sawStart = false;
    // ~13 chars/sec at rate 0.9, plus generous grace; clamp 4s..30s.
    const maxMs = Math.min(30000, Math.max(4000, (spokenText.length / 13) * 1000 + 4000));
    this.watchdogTimer = window.setInterval(() => {
      if (token !== this.utteranceToken) {
        this.clearWatchdog();
        return;
      }
      const synth = this.getSynth();
      const elapsed = Date.now() - startedAt;
      if (synth && (synth.speaking || synth.pending)) sawStart = true;
      const dropped = !sawStart && elapsed > 2000 && synth && !synth.speaking && !synth.pending;
      const hung = elapsed > maxMs;
      // Chrome long-utterance pause bug: nudge resume while speaking.
      if (!dropped && !hung && synth?.paused) {
        try {
          synth.resume();
        } catch {
          // ignore
        }
        return;
      }
      if (dropped || hung) {
        this.clearWatchdog();
        try {
          synth?.cancel();
        } catch {
          // ignore
        }
        if (token === this.utteranceToken) this.setSpeaking(false);
      }
    }, 500);
  }

  speak(displayText: string): void {
    // Screen-only alerts / CHUP RAHO / RED warnings must NEVER be spoken aloud
    if (/^\s*(?:CHUP RAHO|CARRIER DECISION NEEDED|DEAD AREA WARNING|RATE JUMP)/i.test(displayText)) {
      return;
    }
    const spokenText = formatForSpokenTts(displayText);
    if (!spokenText) return;

    const synth = this.getSynth();
    if (!synth) return;

    this.refreshVoices();
    const myToken = ++this.utteranceToken;
    this.clearWatchdog();
    if (this.delayedSpeakTimer !== null) {
      window.clearTimeout(this.delayedSpeakTimer);
      this.delayedSpeakTimer = null;
    }

    const wasBusy = Boolean(synth.speaking || synth.pending || this.speaking);
    try {
      synth.cancel();
    } catch {
      // ignore
    }

    const runSpeak = () => {
      if (myToken !== this.utteranceToken) return;
      if (typeof SpeechSynthesisUtterance === 'undefined') return;

      const u = new SpeechSynthesisUtterance(spokenText);
      u.lang = 'en-US';
      u.rate = 0.9;
      u.pitch = 1.0;
      u.volume = 1.0;
      if (this.preferredVoice) {
        u.voice = this.preferredVoice;
      }

      u.onstart = () => {
        if (myToken === this.utteranceToken) {
          this.setSpeaking(true);
        }
      };
      u.onend = () => {
        if (myToken === this.utteranceToken) {
          this.clearWatchdog();
          this.setSpeaking(false);
        }
      };
      u.onerror = () => {
        if (myToken === this.utteranceToken) {
          this.clearWatchdog();
          this.setSpeaking(false);
        }
      };

      this.setSpeaking(true);
      this.armWatchdog(myToken, spokenText);
      try {
        if (synth.paused) synth.resume();
        synth.speak(u);
      } catch {
        this.clearWatchdog();
        this.setSpeaking(false);
      }
    };

    if (wasBusy) {
      // Micro-delay defeats Windows Chrome's synchronous cancel()+speak() race
      this.delayedSpeakTimer = window.setTimeout(() => {
        this.delayedSpeakTimer = null;
        runSpeak();
      }, 25);
    } else {
      runSpeak();
    }
  }

  stop(): void {
    this.utteranceToken += 1;
    this.clearWatchdog();
    if (this.delayedSpeakTimer !== null) {
      window.clearTimeout(this.delayedSpeakTimer);
      this.delayedSpeakTimer = null;
    }
    const synth = this.getSynth();
    if (synth && (this.speaking || synth.speaking || synth.pending || synth.paused)) {
      try {
        synth.cancel();
      } catch {
        // ignore
      }
    }
    this.setSpeaking(false);
  }
  dispose(): void {
    this.stop();
    const synth = this.getSynth();
    if (synth && this.voicesHandler && typeof synth.removeEventListener === 'function') {
      try {
        synth.removeEventListener('voiceschanged', this.voicesHandler);
      } catch {
        // ignore
      }
    }
    this.voicesHandler = null;
    this.voicesBound = false;
  }
}

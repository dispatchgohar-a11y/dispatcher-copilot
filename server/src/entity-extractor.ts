import type {
  BrokerProblemKind,
  BrokerTone,
  CallMode,
  CarrierObjectionTopic,
  CarrierSalesTopic,
  EmergencyKind,
  EquipmentKey,
  MarketEntry,
  OperationalQuestionKind,
  PaperworkTopic,
  ProblemKind,
  VettingTopic,
} from './types.js';
import type { LocationEngine } from './location-engine.js';

/**
 * Hard opt-out language, negation-aware. "Never contact me", "lose my
 * number", "put me on your do-not-call list", "no more calls" and "stop
 * texting me" are opt-outs; "don't take me off your list", "I never said
 * never contact me" and "I'm not telling you to stop calling" are not.
 * A channel-limited instruction ("don't call me back, just email me" /
 * "no calls, email only") is a contact preference, not a full opt-out.
 */
const OPT_OUT_PATTERNS: RegExp[] = [
  /\bstop\s+(?:calling|texting|contacting|emailing|messaging)(?:\s+(?:me|us))?\b/i,
  /\b(?:take|remove|get)\s+(?:me|us|my number|our number)\s+off\s+(?:your|the|that)?\s*(?:call\s+)?list\b/i,
  /\b(?:remove|delete|erase|lose|forget)\s+(?:my|our|this)\s+(?:number|phone(?:\s+number)?)\b/i,
  /\bdo[-\s]?not[-\s]?call\s+list\b/i,
  /\b(?:put|add|place)\s+(?:me|us|my number|our number)\s+(?:on|to)\s+(?:your|the|that)?\s*(?:do[-\s]?not[-\s]?call\s+)?list\b/i,
  /\bno\s+(?:more|further)\s+(?:calls?|texts?|contact|emails?|messages?)\b/i,
  /\bnever\s+(?:contact|call|text|email|message|reach\s+out\s+to)\s+(?:me|us)\b/i,
  /\b(?:do\s+not|don'?t|never)\s+(?:contact|call|text|email|message)\s+(?:me|us)\s+(?:again|anymore|any\s+more)\b/i,
  // Bare "don't email/text/call me" is a channel preference, not a full
  // opt-out; only "do not contact me" is hard on its own.
  /\b(?:do\s+not|don'?t)\s+contact\s+(?:me|us)\b/i,
  /\bremove\s+(?:me|us)\b/i,
  /\bunsubscribe\b/i,
  /\bopt(?:ed)?\s+out\b/i,
  /\bleave\s+(?:me|us)\s+alone\b/i,
  /\b(?:do\s+not|don'?t|never)\s+call\s+(?:me\s+|us\s+)?back\b/i,
  /\b(?:i'?m\s+|we'?re\s+|i\s+am\s+)?not\s+interested\b[^.!?]{0,40}\b(?:don'?t\s+call|do\s+not\s+call|goodbye|bye|stop\s+calling|take\s+me\s+off)\b/i,
  /\b(?:don'?t\s+call|do\s+not\s+call|goodbye)\b[^.!?]{0,40}\bnot\s+interested\b/i,
];

function optOutMatchIsNegated(text: string, matchIndex: number): boolean {
  const before = text.slice(Math.max(0, matchIndex - 64), matchIndex);
  // Negation in the same clause immediately before the opt-out phrase:
  // "don't take me off", "do not remove my number", "never said never
  // contact me", "not telling you to stop calling", "never mind the
  // never contact me thing".
  if (/\b(?:don'?t|do\s+not|never|not|no)\b[^.!?;]{0,48}$/i.test(before) &&
      /\b(?:don'?t|do\s+not|never\s+mind|never\s+said|not\s+(?:telling|saying|asking)|ignore|scratch)\b[^.!?;]{0,48}$/i.test(before)) {
    return true;
  }
  if (/\b(?:never\s+mind|ignore\s+(?:that|the)|scratch\s+that|forget\s+(?:that|i\s+said)|take\s+that\s+back)\b[^.!?;]{0,48}$/i.test(before)) {
    return true;
  }
  return false;
}

export function isOptOutText(text: string): boolean {
  const t = text || '';
  // Channel-limited preference with an email alternative is not a full
  // opt-out unless a hard phrase (never/no more/stop/list) is also present.
  const emailOnlyPreference =
    /\b(?:don'?t|do\s+not|no|stop)\s+(?:calls?|calling)\b[^.!?]{0,60}\bemail\b|\bemail\s+only\b|\bonly\s+(?:by\s+)?email\b|\bbut\s+(?:you\s+can\s+)?email\s+me\b/i.test(t);
  for (const re of OPT_OUT_PATTERNS) {
    const global = new RegExp(re.source, 'gi');
    for (const m of t.matchAll(global)) {
      if (optOutMatchIsNegated(t, m.index ?? 0)) continue;
      if (emailOnlyPreference && /\b(?:do\s+not|don'?t|stop)\s+(?:contact|calling|call\s+(?:me\s+)?back)\b/i.test(m[0])) continue;
      return true;
    }
  }
  return false;
}

/** Explicit reversal of an earlier opt-out (bare send-info does not count). */
export function isOptOutRevokeText(text: string): boolean {
  const t = text || '';
  // Broader reversal: hesitation + a reason to re-engage (dispatcher quit,
  // free-load/trial curiosity, send-agreement-to-try) revokes an opt-out.
  // A bare send-info with none of these still does not.
  if (/\b(?:hold\s+on|wait|actually|hang\s+on)\b[^.!?]{0,80}\b(?:dispatcher\s+(?:just\s+)?quit|free\s+(?:first\s+)?load|try\s+(?:it|the|one)|send\s+(?:me\s+)?(?:the\s+)?agreement|tell\s+me|what\s+was\s+that)\b/i.test(t)) return true;
  // Reversal by question: "Wait, actually how much do you charge again?"
  if (/\b(?:hold\s+on|wait|actually|hang\s+on|sorry)\b[^.!?]{0,60}\b(?:how\s+much\s+do\s+you\s+charge|what\s+do\s+you\s+charge|your\s+fee|how\s+does\s+(?:it|this)\s+work|tell\s+me\s+more)\b/i.test(t)) return true;
  if (/\b(?:my\s+)?dispatcher\s+(?:just\s+)?quit\b/i.test(t)) return true;
  if (/\b(?:send\s+(?:me\s+)?(?:the\s+)?agreement|send\s+it)\b[^.!?]{0,60}\b(?:try|free|start|trial)\b|\b(?:want|wanna|like)\s+to\s+try\b[^.!?]{0,40}\b(?:free|load|trial|it)\b|\btry\s+the\s+free\s+(?:first\s+)?load\b/i.test(t)) return true;
  if (/\b(?:what\s+was\s+that|tell\s+me\s+about|explain)\b[^.!?]{0,40}\bfree\s+(?:first\s+)?load\b/i.test(t)) return true;
  return /\b(?:changed\s+my\s+mind|you\s+can\s+(?:call|contact|text)\s+me|keep\s+(?:calling|my\s+number)|call\s+me\s+(?:after\s+all|anytime|any\s+time)|send\s+(?:me\s+)?(?:the\s+)?(?:info|details)(?:\s+by\s+email)?\s+after\s+all|no[.!?,]?\s+wait|wait[.!?,]?\s+sorry|actually[.!?,]?\s+wait|sorry[.!?,]?\s+that\s+(?:was\s+rude|came\s+out\s+wrong)|that\s+came\s+out\s+wrong|explain[^.!?]{0,40}one\s+more\s+time|how\s+does\s+(?:the\s+)?free\s+first\s+load\s+work|call\s+me\s+(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday|tomorrow)|never\s+mind|scratch\s+that|ignore\s+that|take\s+that\s+back|forget\s+(?:that|i\s+said\s+that)|don'?t\s+(?:take\s+me\s+off|remove\s+(?:me|my\s+number)|stop\s+calling)|do\s+not\s+(?:take\s+me\s+off|remove\s+(?:me|my\s+number)|stop\s+calling)|not\s+telling\s+you\s+to\s+stop|keep\s+me\s+on\s+(?:your|the)\s+list|stay\s+on\s+(?:your|the)\s+list|it'?s\s+(?:okay|ok|fine)\s+to\s+(?:call|contact)\s+me)\b/i.test(t);
}

export type OffTopicKind =
  | 'WEATHER'
  | 'POLITICS_RELIGION'
  | 'WEEKEND_SPORTS'
  | 'ANOTHER_TRUCK'
  | 'GENERIC_OFFTOPIC';

export interface ExtractedEntities {
  broker_name?: string;
  broker_company?: string;
  origin?: MarketEntry;
  destination?: MarketEntry;
  equipment?: EquipmentKey;
  equipment_list?: Array<{ equipment: string; count?: number }>;
  total_rate?: number;
  split_rate_completed?: boolean;
  /** Broker quoted a RANGE ("$700 to $800", "between seven hundred and
   *  eight hundred"), not a firm rate. total_rate keeps the low end as
   *  the working figure; the SAY must ask for the exact firm number. */
  rate_range?: { lo: number; hi: number };
  rate_per_mile_hint?: number;
  loaded_miles?: number;
  deadhead_miles?: number;
  weight_lbs?: number;
  posted_hours_ago?: number;
  truck_in_dead_zone?: boolean;
  appointment_type?: string;
  pickup_time_raw?: string;
  pickup_tz_explicit?: { iana: string; label: string };
  delivery_tz_explicit?: { iana: string; label: string };
  delivery_time_raw?: string;
  is_correction: boolean;
  is_broker_accept: boolean;
  is_broker_pushback: boolean;
  is_broker_reject: boolean;
  is_broker_goodbye?: boolean;
  is_backchannel?: boolean;
  broker_tone?: BrokerTone;
  profile_request?: VettingTopic;
  profile_requests: VettingTopic[];
  operational_question?: OperationalQuestionKind;
  is_general_question?: boolean;
  carrier_objection?: CarrierObjectionTopic;
  call_mode_hint?: CallMode;
  carrier_sms_permission?: boolean;
  accessorial_mentions: string[];
  needs_tracking: boolean;
  out_of_scope_question: boolean;
  is_location_question: boolean;
  is_fee_question: boolean;
  carrier_trucks_count?: number;
  carrier_trucks_explicit?: boolean;
  carrier_home_base?: string;
  carrier_topics: CarrierSalesTopic[];
  carrier_objections_found: string[];
  carrier_preferences_found: string[];
  problem_kind?: ProblemKind;
  emergency_kind?: EmergencyKind;
  broker_problem_kind?: BrokerProblemKind;
  paperwork_topic?: PaperworkTopic;
  load_number?: string;
  /** True only when the speaker says the broker was already notified/told;
   *  false only when they say the broker does not know / not notified yet.
   *  A promise or plan to notify ("I will call the broker") sets neither. */
  broker_notified_statement?: boolean;
  /** Reefer temperature climbing / frozen load warming: spoilage risk that
   *  outranks HOS/delay in the final report, whatever is mentioned later. */
  reefer_spoilage_risk?: boolean;
  extra_stops?: number;
  needs_tarp?: boolean;
  /** Load-spec notes for the report: temp set point, stops, scale. */
  load_notes?: string[];
  /** Explicit responders only: 911/police/ambulance called or on scene.
   *  "Nobody hurt" / "driver okay" alone never sets this. */
  safety_confirmed?: boolean;
  /** Driver reported safe/unhurt ("nobody hurt", "driver is okay").
   *  Does NOT imply 911 was called or responders are on scene. */
  driver_safe_confirmed?: boolean;
  location_mention?: string;
  carrier_opted_out?: boolean;
  off_topic_kind?: OffTopicKind;
  callback_request?: string;
  /** Explicit company correction ("company is X, not Y"): replaces any
   *  company captured earlier in the call, never just fills a blank. */
  broker_company_correction?: boolean;
  /** Spelling correction ("D-E-L-G-A-D-O, Delgado, not Delgato"): the
   *  wrong token is replaced in the stored name/company by the caller. */
  spelling_correction?: { correct: string; wrong?: string };
  carrier_email?: string;
  carrier_mc?: string;
  rate_con_sent_claim?: boolean;
  multi_load?: boolean;
  no_emergency?: boolean;
  normal_update?: boolean;
}

const ONES: Record<string, number> = {
  zero: 0, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9,
  ten: 10, eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16,
  seventeen: 17, eighteen: 18, nineteen: 19,
};
const TENS: Record<string, number> = {
  twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90,
};

const NON_NAME_WORDS = new Set([
  'calling', 'looking', 'offering', 'paying', 'going', 'picking', 'here', 'there', 'again',
  'over', 'overhere', 'up', 'down', 'out', 'back', 'right', 'just',
  'yet', 'yes', 'yeah', 'yep', 'no', 'ok', 'okay', 'alright', 'well', 'sure', 'wait',
  'fine', 'got', 'please', 'sorry', 'good', 'great', 'perfect', 'awesome', 'anyway', 'actually',
  'hi', 'hey', 'hello', 'morning', 'afternoon', 'evening', 'team', 'folks', 'guys',
  'chicago', 'dallas', 'atlanta', 'miami', 'philadelphia', 'knoxville', 'memphis', 'indianapolis',
  'columbus', 'houston', 'louisville', 'savannah', 'jacksonville', 'charlotte', 'nashville',
  'phoenix', 'denver', 'detroit', 'seattle', 'orlando', 'tampa', 'des moines', 'omaha',
  'texas', 'florida', 'georgia', 'ohio', 'indiana', 'illinois', 'tennessee', 'pennsylvania',
  'kentucky', 'arkansas', 'missouri', 'california', 'michigan', 'wisconsin', 'carolina',
  'reefer', 'flatbed', 'dry', 'van', 'referral', 'frozen', 'broker', 'dispatch', 'dispatcher',
  'carrier', 'driver', 'the', 'a', 'an', 'and',
  'load', 'truck', 'urgent', 'very', 'pretty', 'good', 'great', 'okay', 'alright', 'right',
  'yeah', 'yes', 'well', 'sure', 'sorry', 'please', 'thanks', 'thank', 'rate', 'today', 'tomorrow',
  'from', 'based', 'pakistan',
  'zelle', 'zale', 'wise', 'transfer', 'venmo', 'cashapp', 'cash', 'paypal', 'ach', 'wire', 'stripe', 'chime',
  'bank', 'direct', 'deposit', 'check', 'cheque', 'nope',
]);

const US_STATE_NAMES = new Set([
  'alabama', 'alaska', 'arizona', 'arkansas', 'california', 'colorado', 'connecticut', 'delaware',
  'florida', 'georgia', 'hawaii', 'idaho', 'illinois', 'indiana', 'iowa', 'kansas', 'kentucky',
  'louisiana', 'maine', 'maryland', 'massachusetts', 'michigan', 'minnesota', 'mississippi',
  'missouri', 'montana', 'nebraska', 'nevada', 'new hampshire', 'new jersey', 'new mexico',
  'new york', 'north carolina', 'north dakota', 'ohio', 'oklahoma', 'oregon', 'pennsylvania',
  'rhode island', 'south carolina', 'south dakota', 'tennessee', 'texas', 'utah', 'vermont',
  'virginia', 'washington', 'west virginia', 'wisconsin', 'wyoming',
]);

const US_STATE_CODES = new Set([
  'AL', 'AK', 'AZ', 'AR', 'CA', 'CO', 'CT', 'DE', 'FL', 'GA', 'HI', 'ID', 'IL', 'IN', 'IA',
  'KS', 'KY', 'LA', 'ME', 'MD', 'MA', 'MI', 'MN', 'MS', 'MO', 'MT', 'NE', 'NV', 'NH', 'NJ',
  'NM', 'NY', 'NC', 'ND', 'OH', 'OK', 'OR', 'PA', 'RI', 'SC', 'SD', 'TN', 'TX', 'UT', 'VT',
  'VA', 'WA', 'WV', 'WI', 'WY', 'DC',
]);

// Speech fragments that must never be read as a city ("late, do", "month, my", ...)
const NON_CITY_FRAGMENTS = new Set([
  'late', 'month', 'week', 'year', 'today', 'tomorrow', 'yesterday', 'morning', 'afternoon',
  'evening', 'night', 'time', 'right', 'back', 'over', 'here', 'there', 'again', 'well',
  'good', 'great', 'sorry', 'please', 'thanks', 'thank', 'sure', 'okay', 'yeah', 'yes',
  'load', 'truck', 'driver', 'rate', 'miles', 'hours', 'hour', 'minute', 'minutes',
  'pickup', 'delivery', 'detention', 'lumper', 'layover', 'reefer', 'flatbed',
]);

const COMPANY_STOPWORDS = new Set([
  'the', 'a', 'an', 'and', 'or', 'but', 'if', 'so', 'to', 'from', 'in', 'on', 'at', 'by', 'for',
  'with', 'of', 'this', 'that', 'these', 'those', 'it', 'its', 'my', 'your', 'our', 'his', 'her',
  'today', 'tomorrow', 'yesterday', 'morning', 'afternoon', 'evening', 'am', 'pm', 'weight',
  'pounds', 'lbs', 'miles', 'rate', 'load', 'pay', 'paying', 'whatever', 'done', 'good',
  'referral', 'reefer', 'flatbed', 'dry van', 'frozen', 'picking', 'delivering',
  'zelle', 'zale', 'wise', 'transfer', 'bank', 'venmo', 'cashapp', 'cash', 'paypal', 'ach', 'wire', 'stripe', 'chime',
  'me', 'us', 'you', 'him', 'her', 'them', 'i', 'we', 'he', 'she', 'they', 'directly', 'only', 'details','tonight','tomorrow','call','send','think','actually','wait',
]);

// Equipment / commodity words that can end a suffix-less carrier name:
// "Pruitt Hotshot and Flatbed", "Brenner Grain and Reefer" (Test 32),
// "Miller Cattle and Flatbed", "Brenner Grain and Hopper".
const CO_EQUIP_TAIL =
  '(?:hotshot|flatbed|reefer|step\\s+deck|dry\\s+van|conestoga|hopper(?:\\s+bottom)?|tanker)';
const CO_DESCRIPTOR =
  '(?:grain|cattle|livestock|produce|farm|ranch|dairy|poultry|lumber|aggregate|sand|gravel|steel|oilfield|harvest|seed|feed|hay)';
const CO_NAME_TAIL = `(?:${CO_DESCRIPTOR}\\s+and\\s+${CO_EQUIP_TAIL}|${CO_EQUIP_TAIL}\\s+and\\s+${CO_DESCRIPTOR}|${CO_DESCRIPTOR}\\s+${CO_EQUIP_TAIL}|${CO_EQUIP_TAIL}(?:\\s+and\\s+${CO_EQUIP_TAIL})?)`;
// Case-flexible twin for spans where the surname's capital letter is the
// signal (a global /i would also match lowercase loads phrases).
const CO_EQUIP_TAIL_CI =
  '(?:[Hh]otshot|[Ff]latbed|[Rr]eefer|[Ss]tep\\s+[Dd]eck|[Dd]ry\\s+[Vv]an|[Cc]onestoga|[Hh]opper(?:\\s+[Bb]ottom)?|[Tt]anker)';
const CO_DESCRIPTOR_CI =
  '(?:[Gg]rain|[Cc]attle|[Ll]ivestock|[Pp]roduce|[Ff]arm|[Rr]anch|[Dd]airy|[Pp]oultry|[Ll]umber|[Aa]ggregate|[Ss]and|[Gg]ravel|[Ss]teel|[Oo]ilfield|[Hh]arvest|[Ss]eed|[Ff]eed|[Hh]ay)';
const CO_NAME_TAIL_CI = `(?:${CO_DESCRIPTOR_CI}\\s+and\\s+${CO_EQUIP_TAIL_CI}|${CO_EQUIP_TAIL_CI}\\s+and\\s+${CO_DESCRIPTOR_CI}|${CO_DESCRIPTOR_CI}\\s+${CO_EQUIP_TAIL_CI}|${CO_EQUIP_TAIL_CI}(?:\\s+and\\s+${CO_EQUIP_TAIL_CI})?)`;

function isValidCompany(raw: string): boolean {
  const clean = raw.toLowerCase().replace(/[^a-z0-9\s&.-]/g, '').trim();
  if (clean.length < 2) return false;
  if (/^\d+\s*(am|pm)?$/i.test(clean)) return false;
  if (/^(10am|8am|9am|today|tomorrow)/i.test(clean)) return false;
  if (US_STATE_NAMES.has(clean)) return false;
  const words = clean.split(/\s+/).filter(Boolean);
  if (words.length === 0) return false;
  if (words.every((w) => COMPANY_STOPWORDS.has(w))) return false;
  if (words.some((w) => /^(?:zelle|zale|wise|venmo|cashapp|paypal|chime)$/i.test(w))) return false;
  // Speech fragments / problem phrases are never a company ("back to
  // normal", "false alarm", "mechanic checked it").
  if (/\b(?:normal|alarm|mechanic|checked|rolling|climbing|temperature|back to|false)\b/i.test(clean)) return false;
  // Equipment words inside a real company name are fine ("Ortiz Reefer
  // Transport", "Dry Van Express"); without a company suffix they are an
  // equipment mention, not a company.
  const hasCoSuffix = /\b(?:cold\s+chain|logistics|freight|transport(?:ation)?|trucking|hauling|haul|brokerage|solutions|express|carriers?|lines|shipping|group|partners|supply|services)\b/i.test(clean);
  // Equipment/commodity-named carrier with no suffix: "Pruitt Hotshot
  // and Flatbed" (Test 31), "Brenner Grain and Reefer" (Test 32) are
  // companies; a counted fleet phrase ("three flatbeds") or a loads
  // phrase ("run grain and reefer", "grain and reefer") never is.
  const equipNamedCo = new RegExp(
    `^(?!(?:one|two|three|four|five|six|seven|eight|nine|ten|a|an|the|my|our|we|i|run|running|haul|hauling|have|has|got|own|operate|need|want|book|find|only|both|all|loads?|trucks?|${CO_DESCRIPTOR}|${CO_EQUIP_TAIL})\\b)(?:[a-z][a-z'-]+\\s+){1,2}${CO_NAME_TAIL}$`
  ).test(clean);
  if (!hasCoSuffix && !equipNamedCo && /\b(?:load|reefer|referral|flatbed|dry van|step deck|hotshot|conestoga|hopper|tanker|miles|pounds|picking up)\b/i.test(clean)) return false;
  if (/\b(?:load|referral|miles|pounds|picking up)\b/i.test(clean)) return false;
  // Temperature instructions are never a company ("minus ten degrees").
  if (/\b(?:minus|plus|degrees?|fahrenheit|celsius|temperature)\b/i.test(clean)) return false;
  if (/\b(?:minutes?|mins?|hours?|hrs?|eta)\b/i.test(clean)) return false;
  if (words.every((w) => /^(?:one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousand|and|half)$/.test(w))) return false;
  return true;
}

function parseSpokenEnglishNumber(phrase: string): number | null {
  // "half a grand" / "a half thousand" = 500, never a full grand.
  if (/\b(?:half\s+(?:a\s+)?|a\s+half\s+)(?:grand|thousand)\b/i.test(phrase)) return 500;
  if (/\bhalf\s+(?:a\s+)?hundred\b/i.test(phrase)) return 50;
  // Spoken decimal thousands: "one point two five k" = 1250,
  // "two point seven grand" = 2700.
  const pointK = phrase.toLowerCase().match(
    /\b(zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)\s+point\s+(zero|oh|one|two|three|four|five|six|seven|eight|nine)(?:\s+(zero|oh|one|two|three|four|five|six|seven|eight|nine))?\s*(?:k|grand|thousand)\b/
  );
  if (pointK) {
    const digit = (w?: string) => (w === 'oh' ? 0 : ONES[w || ''] ?? 0);
    return Math.round(((ONES[pointK[1]] ?? 0) + digit(pointK[2]) / 10 + digit(pointK[3]) / 100) * 1000);
  }
  const halfMatch = phrase
    .toLowerCase()
    .match(/\b(one|two|three|four|five|six|seven|eight|nine)\s+and\s+a\s+half\s+(?:thousand|grand)\b/);
  if (halfMatch && halfMatch[1] in ONES) {
    return ONES[halfMatch[1]] * 1000 + 500;
  }
  // "three and a quarter" = 3.25, "three and a half" = 3.5 (per-mile rates)
  const fracMatch = phrase
    .toLowerCase()
    .match(/\b(one|two|three|four|five|six|seven|eight|nine)\s+and\s+(?:a\s+)?(quarter|half)\b/);
  if (fracMatch && fracMatch[1] in ONES) {
    return ONES[fracMatch[1]] + (fracMatch[2] === 'quarter' ? 0.25 : 0.5);
  }
  const threeQMatch = phrase
    .toLowerCase()
    .match(/\b(one|two|three|four|five|six|seven|eight|nine)\s+and\s+three\s+quarters\b/);
  if (threeQMatch && threeQMatch[1] in ONES) {
    return ONES[threeQMatch[1]] + 0.75;
  }

  const clean = phrase.toLowerCase().replace(/-/g, ' ').replace(/\band\b/g, ' ').trim();
  const tokens = clean.split(/\s+/).filter(Boolean);
  if (!tokens.length) return null;

  let total = 0;
  let current = 0;
  let matchedAny = false;

  for (let i = 0; i < tokens.length; i++) {
    const w = tokens[i];
    if (w === 'a' && (tokens[i + 1] === 'thousand' || tokens[i + 1] === 'grand')) {
      current = 1;
      matchedAny = true;
      continue;
    }
    if (w in ONES) {
      current += ONES[w];
      matchedAny = true;
    } else if (w in TENS) {
      current += TENS[w];
      matchedAny = true;
    } else if (w === 'hundred') {
      current = (current || 1) * 100;
      matchedAny = true;
    } else if (w === 'thousand' || w === 'grand') {
      total += (current || 1) * 1000;
      current = 0;
      matchedAny = true;
    } else if (matchedAny) {
      break;
    }
  }

  if (!matchedAny) return null;
  let val = total + current;

  // Thousand/grand tail shorthand: "two grand two fifty" = 2250,
  // "two thousand two fifty" = 2250 (tail ones = hundreds, not units).
  const grandIdx = Math.max(tokens.lastIndexOf('thousand'), tokens.lastIndexOf('grand'));
  if (grandIdx >= 0) {
    const tail = tokens.slice(grandIdx + 1);
    if (
      tail.length >= 2 &&
      tail[0] in ONES &&
      ONES[tail[0]] >= 1 &&
      ONES[tail[0]] <= 9 &&
      tail[1] in TENS
    ) {
      const unitTail = tail.length >= 3 && tail[2] in ONES && ONES[tail[2]] <= 9 ? ONES[tail[2]] : 0;
      val = total + ONES[tail[0]] * 100 + TENS[tail[1]] + unitTail;
      return val > 0 ? val : null;
    }
  }

  if (!tokens.includes('hundred') && !tokens.includes('thousand') && !tokens.includes('grand')) {
    if (tokens.length >= 2 && tokens[0] in ONES && ONES[tokens[0]] >= 10 && tokens[1] in TENS) {
      // "seventeen twenty-five" -> 1725, "twelve twenty-five" -> 1225, "fifteen seventy-five" -> 1575
      const unitTail = tokens.length >= 3 && tokens[2] in ONES && ONES[tokens[2]] <= 9 ? ONES[tokens[2]] : 0;
      val = ONES[tokens[0]] * 100 + TENS[tokens[1]] + unitTail;
    } else if (tokens.length >= 2 && tokens[0] in TENS && tokens[1] in TENS) {
      // "twenty thirty-five" -> 2035
      const unitTail = tokens.length >= 3 && tokens[2] in ONES && ONES[tokens[2]] <= 9 ? ONES[tokens[2]] : 0;
      val = TENS[tokens[0]] * 100 + TENS[tokens[1]] + unitTail;
    } else if (tokens.length >= 2 && tokens[0] in ONES && ONES[tokens[0]] >= 1 && ONES[tokens[0]] <= 9 && tokens[1] in TENS) {
      // "four twenty" -> 420, "four twenty-five" -> 425
      const unitTail = tokens.length >= 3 && tokens[2] in ONES && ONES[tokens[2]] <= 9 ? ONES[tokens[2]] : 0;
      val = ONES[tokens[0]] * 100 + TENS[tokens[1]] + unitTail;
    } else if (
      tokens.length >= 3 &&
      tokens[0] in TENS &&
      tokens[1] in ONES &&
      tokens[1] !== 'zero' &&
      ONES[tokens[1]] <= 9 &&
      tokens[2] in TENS
    ) {
      // "twenty two fifty" -> 2250, "twenty five seventy five" -> 2575
      const unitTail = tokens.length >= 4 && tokens[3] in ONES && ONES[tokens[3]] <= 9 ? ONES[tokens[3]] : 0;
      val = (TENS[tokens[0]] + ONES[tokens[1]]) * 100 + TENS[tokens[2]] + unitTail;
    } else if (
      tokens.length >= 3 &&
      tokens[0] in TENS &&
      tokens[1] in ONES &&
      tokens[1] !== 'zero' &&
      ONES[tokens[1]] <= 9 &&
      tokens[2] in ONES &&
      ONES[tokens[2]] >= 10
    ) {
      // "ninety nine ten" -> 9910, "twenty five eleven" -> 2511
      val = (TENS[tokens[0]] + ONES[tokens[1]]) * 100 + ONES[tokens[2]];
    }
  }
  return val > 0 ? val : null;
}

export function extractSpokenNumberNear(
  text: string,
  minVal: number = 1,
  maxVal: number = Infinity,
  excludeValues: number[] = []
): number | null {
  const numWord = '(?:a|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousand|grand|and|half|\\s|-)+';
  const re = new RegExp(`\\b(${numWord})(?!\\s*(?:pounds?|lbs?|miles?|mi|am|pm)\\b)\\b`, 'gi');
  const matches = [...text.matchAll(re)];
  for (let i = matches.length - 1; i >= 0; i--) {
    const candidate = matches[i][1];
    if (/(hundred|thousand|grand|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|nineteen|eighteen|seventeen|sixteen|fifteen|fourteen|thirteen|twelve|eleven|ten)/i.test(candidate)) {
      const idx = matches[i].index ?? 0;
      const beforeText = text.slice(Math.max(0, idx - 40), idx);
      if (/\b(?:lumper|lumber|detention|attention|tonu|layover)\s*(?:is|of|at|fee)?\s*$/i.test(beforeText)) continue;
      // Negated amount is never the value: "not eighteen hundred",
      // "cannot do eighteen hundred", "two thousand, not eighteen hundred".
      // ("not over eighty miles" is a limit, not a negated amount.)
      if (
        /\bnot\s*(?:at\s+|for\s+)?\$?\s*$/i.test(beforeText) ||
        /\b(?:can'?t|cannot|won'?t|will\s+not|don'?t|do\s+not|never)\s+(?:do\s+)?\$?\s*$/i.test(beforeText)
      ) {
        continue;
      }
      const afterText = text.slice(idx + matches[i][0].length, idx + matches[i][0].length + 24);
      if (/^\s*(?:pounds?|lbs?|in weight|miles?|mi|am|pm)\b/i.test(afterText)) continue;
      // Per-mile amount is not a total: "four fifty a mile" is $4.50/mi.
      if (/^\s*(?:dollars?\s+)?(?:a\s+mile|per\s+mile|\/\s*mi)\b/i.test(afterText)) continue;
      if (/^\s*(?:won'?t|will\s+not|doesn'?t|does\s+not)\s+(?:work|fly|cut\s+it)\b/i.test(afterText)) continue;
      const parsed = parseSpokenEnglishNumber(candidate);
      if (
        parsed !== null &&
        parsed >= minVal &&
        parsed <= maxVal &&
        !excludeValues.includes(parsed)
      ) {
        return parsed;
      }
    }
  }
  return null;
}

const RPM_DOLLAR_WORD = '(?:one|two|three|four|five|six|seven|eight|nine)';
const RPM_CENTS_WORD =
  '(?:(?:twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety)(?:[-\\s](?:one|two|three|four|five|six|seven|eight|nine))?|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|oh[-\\s](?:one|two|three|four|five|six|seven|eight|nine))';
const RPM_AMOUNT =
  `(?:\\$?\\s*\\d+(?:\\.\\d{1,2})?|${RPM_DOLLAR_WORD}\\s+and\\s+three\\s+quarters|${RPM_DOLLAR_WORD}\\s+and\\s+(?:a\\s+)?(?:quarter|half)|${RPM_DOLLAR_WORD}\\s+point\\s+(?:\\d|zero|oh|one|two|three|four|five|six|seven|eight|nine)(?:\\s+(?:\\d|zero|oh|one|two|three|four|five|six|seven|eight|nine))?|${RPM_DOLLAR_WORD}(?:\\s+dollars?)?\\s*(?:,|and)?\\s+(?:${RPM_CENTS_WORD}|\\d{1,2})(?:\\s+cents?)?|${RPM_DOLLAR_WORD}\\s+dollars?|${RPM_DOLLAR_WORD})`;

function parseRpmAmount(raw: string): number | null {
  const t = raw.toLowerCase().replace(/[$,]/g, '').replace(/-/g, ' ').trim();
  if (/^\d/.test(t)) {
    const v = Number(t);
    return Number.isFinite(v) ? v : null;
  }
  let words = t.split(/\s+/).filter((w) => w !== 'dollars' && w !== 'dollar' && w !== 'cents' && w !== 'cent');
  // "three dollars and ten cents": the "and" is not a fraction marker.
  if (!words.includes('quarter') && !words.includes('quarters') && !words.includes('half')) {
    words = words.filter((w) => w !== 'and');
  }
  const dollars = ONES[words[0]];
  if (dollars === undefined) return null;
  if (words.length === 1) return dollars;
  if (words[1] === 'and') {
    if (words[2] === 'three' && words[3] === 'quarters') return dollars + 0.75;
    const frac = words[words.length - 1];
    if (frac === 'quarter') return dollars + 0.25;
    if (frac === 'half') return dollars + 0.5;
    return null;
  }
  if (words[1] === 'point') {
    const digit = (w: string) => (/^\d$/.test(w) ? Number(w) : w === 'oh' ? 0 : ONES[w]);
    const d1 = digit(words[2] || '');
    const d2 = words[3] ? digit(words[3]) : 0;
    if (d1 === undefined || d2 === undefined) return null;
    return dollars + d1 / 10 + d2 / 100;
  }
  let cents: number | undefined;
  if (/^\d{1,2}$/.test(words[1] || '')) cents = Number(words[1]);
  else if (words[1] === 'oh') cents = ONES[words[2] || ''];
  else if (words[1] in TENS) cents = TENS[words[1]] + (words[2] ? ONES[words[2]] ?? 0 : 0);
  else cents = ONES[words[1]];
  if (cents === undefined || cents > 99) return null;
  return dollars + cents / 100;
}

/** Every spoken/digit per-mile amount with its span: "two seventy five
 *  a mile" = 2.75, "three and a quarter a mile" = 3.25, "2.75 a mile".
 *  Negated amounts are flagged, not dropped, so callers that police
 *  quoted rates can tell a refusal from a quote. */
export function parseSpokenPerMileMentions(
  text: string
): Array<{ val: number; index: number; raw: string; negated: boolean }> {
  const re = new RegExp(
    `\\b(${RPM_AMOUNT})\\s*(?:dollars?\\s*)?(?:a|per)\\s+mile\\b|\\b(${RPM_AMOUNT})\\s*\\/\\s*mi(?:le)?\\b`,
    'gi'
  );
  const out: Array<{ val: number; index: number; raw: string; negated: boolean }> = [];
  for (const m of text.matchAll(re)) {
    const idx = m.index ?? 0;
    const before = text.slice(Math.max(0, idx - 32), idx);
    const val = parseRpmAmount(m[1] || m[2] || '');
    if (val !== null && val >= 0.3 && val <= 20) {
      out.push({
        val,
        index: idx,
        raw: m[0],
        negated: /\bnot\s+(?:at\s+|for\s+)?\$?\s*$/i.test(before),
      });
    }
  }
  return out;
}

/** Last non-negated spoken/digit per-mile amount: "one eighty five a mile"
 *  = 1.85, "three and a quarter a mile" = 3.25. */
export function parseSpokenPerMile(text: string): number | null {
  let found: number | null = null;
  for (const m of parseSpokenPerMileMentions(text)) {
    if (!m.negated) found = m.val;
  }
  return found;
}

// STT mis-hears: lumper -> "lumber", detention -> "attention". Both words
// have innocent meanings (lumber commodity, pay attention), so they only
// count as accessorials with fee/amount/terms context in the same clause.
const ACCESSORIAL_CLAUSE_STOP =
  '(?=,?\\s*\\b(?:detention|attention|tension|lumper|lumber|tonu|tow new|truck order not used|layover)\\b|[.!?;](?![0-9])|\\n|$)';

function accessorialClauseAfter(text: string, termEnd: number): string {
  const rest = text.slice(termEnd);
  const stop = rest.search(new RegExp(ACCESSORIAL_CLAUSE_STOP, 'i'));
  return stop >= 0 ? rest.slice(0, stop) : rest;
}

export function isGuardedLumberAccessorial(text: string, index: number): boolean {
  const before = text.slice(Math.max(0, index - 32), index);
  if (/\b(?:load|loads|trailer|truck|shipment|commodity|hauling|carrying|delivering)\s+(?:of\s+)?$/i.test(before)) {
    return false;
  }
  const clause = accessorialClauseAfter(text, index + 'lumber'.length);
  if (/^\s+(?:load|commodity|is\s+the\s+commodity|pounds?|lbs?)\b/i.test(clause)) return false;
  return (
    /^\s*(?:fee|charge|is|was|at|of|:|=)\b[^.!?\n]{0,32}(?:\$\s*\d|\d+\s*(?:dollars?|bucks)|\b(?:one|two|three|four|five|six|seven|eight|nine|ten|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred)\b)/i.test(clause) ||
    /\$\s*\d/.test(clause.slice(0, 32)) ||
    /\b(?:reimburs\w*|receipt|covered|paid\s+by\s+(?:the\s+)?broker|broker\s+pays)\b/i.test(clause.slice(0, 48))
  );
}

export function isGuardedAttentionAccessorial(text: string, index: number): boolean {
  const before = text.slice(Math.max(0, index - 24), index);
  if (/\b(?:pay|paying|paid|needs?|need|give|giving|get|getting|full|close)\s+$/i.test(before)) return false;
  const clause = accessorialClauseAfter(text, index + 'attention'.length);
  if (/^\s+to\b/i.test(clause)) return false;
  return (
    /(?:\$\s*\d+|\b(?:twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|one|two)\b[^.!?\n]{0,24})\s*(?:an\s+hour|per\s+hour|\/\s*hr|dollars?\s+(?:an|per)\s+hour)/i.test(clause) ||
    /^\s*(?:is|was|at|:|=)\s*\$?\s*\d/i.test(clause) ||
    (/\bafter\s+(?:\d+|one|two|three|four|ninety|sixty|thirty)\s*(?:hours?|hrs?|min(?:ute)?s?)\b/i.test(clause) &&
      /(?:\$\s*\d|\b(?:twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred)\b)/i.test(clause))
  );
}

export function hasAccessorialTerm(text: string, kind: 'detention' | 'lumper'): boolean {
  if (kind === 'detention') {
    if (/\bdetention\b/i.test(text)) return true;
    if (/\btension\b/i.test(text) && /\bdetention\b/i.test(normalizeSttMishears(text))) return true;
    for (const m of text.matchAll(/\battention\b/gi)) {
      if (isGuardedAttentionAccessorial(text, m.index ?? 0)) return true;
    }
    return false;
  }
  if (/\blumper\b/i.test(text)) return true;
  if (/\bbumper\s+(?:fee|charge)\b/i.test(text)) return true;
  for (const m of text.matchAll(/\blumber\b/gi)) {
    if (isGuardedLumberAccessorial(text, m.index ?? 0)) return true;
  }
  return false;
}

/**
 * Guarded STT mis-hear normalization, applied before extraction so every
 * downstream regex sees the real term:
 *  - "refers" -> reefers only as an equipment noun ("two refers", "run
 *    refers", "a refer load"); the verb ("he refers drivers to us") stays.
 *  - "drive van(s)" -> dry van(s) (equipment context only).
 *  - "tension" -> detention only with rate/hour/free-time terms after it
 *    ("tension sixty an hour after two hours"); strap tension stays.
 *  - "tow new" -> TONU only with an amount / cancellation context
 *    ("tow new is one fifty if shipper cancels"); "tow new truck" stays.
 *  - "dead head" -> deadhead.
 */
export function normalizeSttMishears(text: string): string {
  let out = text;
  out = out.replace(/\bdead\s+head\b/gi, 'deadhead');
  // Power-only STT garbles (Test 44: "do you have a power / leak tractor"
  // = power-only tractor). Only before tractor/unit/carrier/coverage.
  out = out.replace(
    /\bpower\s+(?:leak|lead|only)\s+(tractor|unit|carrier|coverage)\b/gi,
    'power only $1'
  );
  // Hundred garble in a miles figure (Test 44: "Miles are six under
  // twelve, not five ninety" = six hundred twelve). Guarded to a miles
  // context so a real limit ("six under twelve dollars") stays.
  out = out.replace(
    /\b(one|two|three|four|five|six|seven|eight|nine)\s+under\s+(eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety)\b/gi,
    (m, ones: string, tail: string, offset: number, whole: string) => {
      const before = whole.slice(Math.max(0, offset - 40), offset);
      const after = whole.slice(offset + m.length, offset + m.length + 32);
      return /\b(?:miles?|about|around|roughly)\b[^.!?\n]{0,24}$/i.test(before) ||
        /^\s*(?:miles?|,?\s*not\b)/i.test(after)
        ? `${ones} hundred ${tail}`
        : m;
    }
  );
  // "stepped deck" -> step deck, "dry band(s)" -> dry van(s),
  // "bumper fee" -> lumper fee (accessorial mis-hears).
  out = out.replace(/\bstepped[-\s]+decks?\b/gi, (m) => (/s$/i.test(m) ? 'step decks' : 'step deck'));
  out = out.replace(/\bdry\s+bands?\b/gi, (m) => (/s$/i.test(m) ? 'dry vans' : 'dry van'));
  out = out.replace(/\bbumper\s+(fee|charge)\b/gi, 'lumper $1');
  // "tone you" -> TONU only with amount/fee/cancellation terms after it
  // ("tone you is one fifty if shipper cancels"); ordinary speech
  // ("the tone you used") stays untouched.
  out = out.replace(/\btone\s+you\b/gi, (m, offset: number, whole: string) => {
    const clause = accessorialClauseAfter(whole, offset + m.length);
    if (/^\s+(?:used|use|took|have|had|are|were|spoke|speak|talked|talk)\b/i.test(clause)) return m;
    const beforeTone = whole.slice(Math.max(0, offset - 48), offset);
    const termsAfter =
      /\b(?:detention|lumper|layover|accessorials?)\b[^.!?\n]{0,32}$/i.test(beforeTone) ||
      /^[\s,]*(?:is|was|at|:|=|fee|charge)?\s*\$?\s*(?:\d{2,4}|one\s+fifty|two\s+fifty|one\s+hundred|two\s+hundred|hundred|fifty|seventy[- ]five)\b/i.test(clause) ||
      /^\s+(?:fee|charge)\b/i.test(clause) ||
      /\b(?:shipper|load)\s+(?:cancels?|cancelled|canceled)\b|\bcancell?ation\b/i.test(clause) ||
      /\$\s*\d/.test(clause.slice(0, 32));
    return termsAfter ? 'TONU' : m;
  });
  out = out.replace(/\bt\s+o\s+n\s+u\b/gi, 'TONU');
  out = out.replace(/\btart\s+(pay|fee|money)\b/gi, 'tarp $1');
  // STT homophones in rate position only: "for thousand dollars" = four
  // thousand, "ate hundred" = eight hundred. Plain "for" elsewhere stays.
  out = out.replace(/\bfor\s+(thousand|hundred)\b(?=\s*(?:dollars?|bucks|all[- ]in|final|flat)?\b)/gi, 'four $1');
  out = out.replace(/\bate\s+(hundred|thousand)\b/gi, 'eight $1');
  out = out.replace(
    /\bdrive\s+vans?\b/gi,
    (m) => (/vans$/i.test(m) ? 'dry vans' : 'dry van')
  );
  out = out.replace(/\brefers?\b/gi, (m, offset: number, whole: string) => {
    const before = whole.slice(Math.max(0, offset - 48), offset);
    const after = whole.slice(offset + m.length, offset + m.length + 32);
    const nounContext =
      /\b(?:a|an|the|my|our|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|couple|dozen|\d+)\s+(?:of\s+)?$/i.test(before) ||
      /\b(?:run|running|have|has|got|own|operate|need|want|book|find|only|both|all)\s+(?:\w+\s+)?$/i.test(before) ||
      /^\s+(?:load|loads|trailer|trailers|unit|units|truck|trucks|equipment|freight|and|only)\b/i.test(after) ||
      /^\s*(?:[,.!?]|$)/.test(after) && /\b(?:run|have|got|own|trucks?|fleet)\b/i.test(before);
    if (!nounContext) return m;
    // Verb shape "refers <person/pronoun> to" is never equipment.
    if (/^\s+(?:me|us|him|her|them|drivers?|carriers?|customers?|people|you)\b/i.test(after)) return m;
    return /s$/i.test(m) ? 'reefers' : 'reefer';
  });
  out = out.replace(/\btension\b/gi, (m, offset: number, whole: string) => {
    const clause = accessorialClauseAfter(whole, offset + m.length);
    const termsAfter =
      /(?:\$\s*\d+|\b(?:twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|one|two)\b[^.!?\n]{0,24})\s*(?:an\s+hour|per\s+hour|\/\s*hr|dollars?\s+(?:an|per)\s+hour)/i.test(clause) ||
      /^\s*(?:is|was|at|:|=)\s*\$?\s*\d/i.test(clause) ||
      (/\bafter\s+(?:\d+(?:\.\d+)?|one|two|three|four|ninety|sixty|thirty)\s*(?:hours?|hrs?|min(?:ute)?s?)\b/i.test(clause) &&
        /(?:\$\s*\d|\b(?:twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred)\b)/i.test(clause)) ||
      /\bfree\b/i.test(clause.slice(0, 48)) && /(?:\$\s*\d|\b(?:sixty|fifty|seventy|forty|eighty|ninety|hundred)\b)/i.test(clause);
    return termsAfter ? 'detention' : m;
  });
  out = out.replace(/\btow\s+new\b/gi, (m, offset: number, whole: string) => {
    const clause = accessorialClauseAfter(whole, offset + m.length);
    if (/^\s+(?:truck|trailer|unit|driver|car)\b/i.test(clause)) return m;
    const termsAfter =
      /^\s*(?:is|was|at|:|=|fee|charge)?\s*\$?\s*(?:\d{2,4}|one\s+fifty|two\s+fifty|one\s+hundred|two\s+hundred|hundred|fifty)\b/i.test(clause) ||
      /\b(?:shipper|load)\s+(?:cancels?|cancelled|canceled)\b|\bcancell?ation\b/i.test(clause) ||
      /\$\s*\d/.test(clause.slice(0, 32));
    return termsAfter ? 'TONU' : m;
  });
  return out;
}

// STT mis-hear: reefer -> "reverse". Only a noun/equipment context counts,
// never the driving verb ("reverse into the dock", "in reverse", lights).
export function isReverseReeferAt(text: string, index: number, matchLength: number): boolean {
  const after = text.slice(index + matchLength, index + matchLength + 48);
  if (/^\s+(?:lights?|gear|into|back|out|up|down|slowly|carefully)\b/i.test(after)) return false;
  const before = text.slice(Math.max(0, index - 40), index);
  if (/\b(?:in|into|put(?:\s+it)?\s+in|back\s+in)\s+$/i.test(before)) return false;
  if (/^\s+(?:load|trailer|unit|truck|equipment|freight)\b/i.test(after)) return true;
  if (
    /\b(?:a|an|the|my|our|one|two|three|four|five|six|seven|eight|nine|ten|\d+)\s+$/i.test(before) &&
    !/^\s+(?:is|was|are|were)\b/i.test(after)
  ) {
    return true;
  }
  if (/\b(?:need|want|have|has|run|running|got|book|find|send|looking\s+for)\b[^.!?\n]{0,24}$/i.test(before)) {
    return true;
  }
  const sentence = text.slice(
    Math.max(text.lastIndexOf('.', index - 1), text.lastIndexOf('!', index - 1), text.lastIndexOf('?', index - 1)) + 1,
    index + matchLength + 64
  );
  return /\b(?:frozen|produce|temperature|temp\s+control|degrees)\b/i.test(sentence);
}

export function hasReverseReefer(text: string): boolean {
  for (const m of text.matchAll(/\breverses?\b/gi)) {
    if (isReverseReeferAt(text, m.index ?? 0, m[0].length)) return true;
  }
  return false;
}

// No-go places, incl. STT "know" for "no" ("know Chicago, know Miami").
// Positive "know" is guarded out: a subject ("we know Chicago well"),
// a positive complement ("know Chicago lanes/well/traffic"), or an earlier
// positive know in the same sentence never becomes a no-go preference.
export const NO_GO_PLACES: Array<[string, string]> = [
  ['pacific\\s+north\\s*west', 'Pacific Northwest'],
  ['east\\s+coast', 'East Coast'], ['west\\s+coast', 'West Coast'],
  ['north\\s*east', 'Northeast'], ['north\\s*west', 'Northwest'],
  ['south\\s*east', 'Southeast'], ['south\\s*west', 'Southwest'],
  ['mid\\s*west', 'Midwest'], ['new\\s+england', 'New England'],
  ['new\\s+york(?:\\s+city)?', 'New York'], ['los\\s+angeles', 'Los Angeles'],
  ['las\\s+vegas', 'Las Vegas'], ['san\\s+francisco', 'San Francisco'],
  ['chicago', 'Chicago'], ['miami', 'Miami'], ['boston', 'Boston'],
  ['seattle', 'Seattle'], ['denver', 'Denver'], ['atlanta', 'Atlanta'],
  ['dallas', 'Dallas'], ['houston', 'Houston'], ['phoenix', 'Phoenix'],
  ['detroit', 'Detroit'], ['memphis', 'Memphis'], ['nashville', 'Nashville'],
  ['california', 'California'], ['florida', 'Florida'], ['texas', 'Texas'],
  ['georgia', 'Georgia'], ['arizona', 'Arizona'], ['nevada', 'Nevada'],
  ['colorado', 'Colorado'], ['ohio', 'Ohio'], ['pennsylvania', 'Pennsylvania'],
  ['new\\s+jersey', 'New Jersey'], ['illinois', 'Illinois'],
  ['washington', 'Washington'], ['oregon', 'Oregon'],
  ['north\\s+carolina', 'North Carolina'], ['south\\s+carolina', 'South Carolina'],
  ['north\\s+dakota', 'North Dakota'], ['south\\s+dakota', 'South Dakota'],
  ['west\\s+virginia', 'West Virginia'], ['new\\s+hampshire', 'New Hampshire'],
  ['new\\s+mexico', 'New Mexico'], ['rhode\\s+island', 'Rhode Island'],
  ['alabama', 'Alabama'], ['alaska', 'Alaska'], ['arkansas', 'Arkansas'],
  ['connecticut', 'Connecticut'], ['delaware', 'Delaware'], ['hawaii', 'Hawaii'],
  ['idaho', 'Idaho'], ['indiana', 'Indiana'], ['iowa', 'Iowa'],
  ['kansas', 'Kansas'], ['kentucky', 'Kentucky'], ['louisiana', 'Louisiana'],
  ['maine', 'Maine'], ['maryland', 'Maryland'], ['massachusetts', 'Massachusetts'],
  ['michigan', 'Michigan'], ['minnesota', 'Minnesota'], ['mississippi', 'Mississippi'],
  ['missouri', 'Missouri'], ['montana', 'Montana'], ['nebraska', 'Nebraska'],
  ['oklahoma', 'Oklahoma'], ['tennessee', 'Tennessee'], ['utah', 'Utah'],
  ['vermont', 'Vermont'], ['virginia', 'Virginia'], ['wisconsin', 'Wisconsin'],
  ['wyoming', 'Wyoming'], ['district\\s+of\\s+columbia', 'District of Columbia'],
  ['canada', 'Canada'], ['mexico', 'Mexico'],
];

export interface NoGoHit {
  label: string;
  index: number;
  length: number;
}

export function findNoGoPlaces(text: string): NoGoHit[] {
  const hits: NoGoHit[] = [];
  const seen = new Set<string>();
  const push = (label: string, index: number, length: number) => {
    if (seen.has(label)) return;
    seen.add(label);
    hits.push({ label, index, length });
  };
  const NEG =
    "(?:no|never|avoid|stay\\s+out\\s+of|keep\\s+(?:me|us|my\\s+trucks?)\\s+out\\s+of|don't\\s+(?:send|run|book)(?:\\s+(?:me|us))?(?:\\s+(?:to|into|in))?|won't\\s+(?:run|go)(?:\\s+(?:to|into|in))?|not\\s+(?:going\\s+)?(?:to|into))";
  // Positive places: "no problem with Chicago, I love Chicago and Miami",
  // "don't mind Miami", "fine with Florida" are never no-go, and a chained
  // "and Miami" after a positive verb stays positive. An explicit direct
  // "no Miami" elsewhere still wins for that place.
  const positiveLabels = new Set<string>();
  const placeAltAll = NO_GO_PLACES.map(([pat]) => pat).join('|');
  const labelFor = (raw: string): string | undefined =>
    NO_GO_PLACES.find(([pat]) => new RegExp(`^(?:${pat})$`, 'i').test(raw.trim()))?.[1];
  for (const m of text.matchAll(
    new RegExp(
      `\\b(?:love|like|enjoy|no\\s+(?:problem|issue|trouble)(?:\\s+(?:with|going\\s+to|running\\s+to|in))?|don'?t\\s+mind|do\\s+not\\s+mind|fine\\s+with|okay\\s+with|ok\\s+with|happy\\s+to\\s+(?:run|go)(?:\\s+to)?|run\\s+(?:to\\s+)?)\\s+(?:the\\s+)?(${placeAltAll})\\b(?:\\s*(?:,|and|or)\\s+(?:the\\s+)?(${placeAltAll})\\b)?`,
      'gi'
    )
  )) {
    // "run to X" alone is a lane, not a preference; only the explicit
    // positive verbs above count, so require one of them in the match.
    if (!/\b(?:love|like|enjoy|no\s+(?:problem|issue|trouble)|mind|fine\s+with|okay\s+with|ok\s+with|happy)\b/i.test(m[0])) continue;
    const l1 = labelFor(m[1]);
    if (l1) positiveLabels.add(l1);
    if (m[2]) {
      const l2 = labelFor(m[2]);
      if (l2) positiveLabels.add(l2);
    }
  }
  // Preference reversal later in the utterance wins over an earlier
  // negation: "used to avoid California but now California is fine",
  // "no California, scratch that, California is fine now". A positive
  // statement BEFORE a later direct negation does not cancel it
  // ("California is fine, but no California this week" stays no-go).
  const reversalIndex = new Map<string, number>();
  const noteReversal = (label: string | undefined, idx: number) => {
    if (!label) return;
    if (!reversalIndex.has(label) || idx > (reversalIndex.get(label) ?? -1)) {
      reversalIndex.set(label, idx);
    }
  };
  for (const m of text.matchAll(
    new RegExp(`\\b(${placeAltAll})\\s+(?:is\\s+)?(?:fine|okay|ok|good)(?:\\s+now)?\\b`, 'gi')
  )) {
    noteReversal(labelFor(m[1]), m.index ?? 0);
  }
  for (const m of text.matchAll(
    new RegExp(
      `\\b(?:now|scratch\\s+that|actually)\\b[^.!?]{0,40}?\\b(?:fine|okay|ok)\\s+with\\s+(?:the\\s+)?(${placeAltAll})\\b`,
      'gi'
    )
  )) {
    noteReversal(labelFor(m[1]), m.index ?? 0);
  }
  for (const m of text.matchAll(
    new RegExp(
      `\\bused\\s+to\\s+(?:avoid|stay\\s+out\\s+of|not\\s+(?:run|go)(?:\\s+to)?)\\s+(?:the\\s+)?(${placeAltAll})\\b[^.!?]{0,60}?\\b(?:but\\s+now|not\\s+anymore|no\\s+longer|now\\b)`,
      'gi'
    )
  )) {
    noteReversal(labelFor(m[1]), (m.index ?? 0) + m[0].length);
  }
  const isReversed = (label: string, negIndex: number): boolean => {
    const r = reversalIndex.get(label);
    return r !== undefined && r > negIndex;
  };
  const placeAlt = placeAltAll;
  for (const [place, label] of NO_GO_PLACES) {
    const directMatches = [
      ...text.matchAll(
        new RegExp(`\\b(${NEG})\\s+(?:the\\s+)?(?:loads?\\s+(?:to|into)\\s+)?(${place})\\b`, 'gi')
      ),
    ];
    // "no problem with Chicago" matches NEG=no only if "problem" were a
    // place; it is not, so direct is safe. Positive places need a direct
    // explicit negation to become no-go. A negation later reversed
    // ("...but now California is fine") or past-only ("used to avoid
    // California") is not a current no-go; a separate later restatement
    // ("still no California") is its own match and still counts.
    const direct = directMatches.find((d) => {
      const idx = d.index ?? 0;
      if (/\bno\s+(?:problem|issue|trouble)\b/i.test(d[0])) return false;
      if (isReversed(label, idx)) return false;
      if (/\bused\s+to\s*$/i.test(text.slice(Math.max(0, idx - 12), idx))) return false;
      return true;
    });
    if (direct) {
      push(label, direct.index ?? 0, direct[0].length);
      continue;
    }
    if (positiveLabels.has(label)) continue;
    // Chained list only: NEG + place + and/or + this place
    // ("no Chicago and Miami", "don't send me to Miami or Florida").
    // A loose NEG ... and <place> window invented "No Miami" from
    // "no problem with Chicago, I love Chicago and Miami".
    const chained = new RegExp(
      `\\b${NEG}\\s+(?:the\\s+)?(?:${placeAlt})\\b\\s*(?:,|and|or)\\s+(?:the\\s+)?(${place})\\b`,
      'i'
    ).exec(text);
    if (chained && !isReversed(label, chained.index)) {
      const placeIdx = chained.index + chained[0].toLowerCase().lastIndexOf(chained[1].toLowerCase());
      push(label, placeIdx, chained[1].length);
    }
  }
  // Guarded know = no. Sentence-scoped positive-know guard.
  for (const [place, label] of NO_GO_PLACES) {
    if (seen.has(label) || positiveLabels.has(label)) continue;
    const re = new RegExp(`\\bknow\\s+(?:the\\s+)?(${place})\\b`, 'gi');
    for (const m of text.matchAll(re)) {
      const idx = m.index ?? 0;
      const sentStart =
        Math.max(
          text.lastIndexOf('.', idx - 1),
          text.lastIndexOf('!', idx - 1),
          text.lastIndexOf('?', idx - 1),
          text.lastIndexOf('\n', idx - 1)
        ) + 1;
      const beforeInSentence = text.slice(sentStart, idx);
      // Subject + know is positive knowledge, wherever it sits.
      if (/\b(?:i|we|you|they|he|she|drivers?|guys|team|dispatcher)\s+(?:really\s+|pretty\s+|well\s+)?$/i.test(beforeInSentence)) continue;
      if (/\bdo\s+you\s+$/i.test(beforeInSentence)) continue;
      // Earlier positive know in this sentence: list continues positive.
      if (/\b(?:i|we|you|they|he|she)\s+(?:really\s+)?know\b/i.test(beforeInSentence)) continue;
      const afterPlace = text.slice(idx + m[0].length, idx + m[0].length + 32);
      if (/^\s+(?:well|lanes?|market|area|pretty|really|very|traffic|like\s+the|is\s+(?:fine|good|great|okay|ok)|weekly|loads?\s+(?:are|is)\s+(?:fine|good))\b/i.test(afterPlace)) continue;
      // Clause-initial (start / after , ; and or but) or after a
      // preference cue ("Texas only know Chicago", "home weekends know Miami").
      const clauseInitial =
        beforeInSentence.trim() === '' ||
        /[,;]\s*$/.test(beforeInSentence) ||
        /\b(?:and|or|but|only|weekends?|home)\s*$/i.test(beforeInSentence);
      // Paired know+place in one sentence is a no-go list even without a
      // comma before the first ("...New Mexico know New York, know
      // California"); subject/positive-complement guards above already
      // excluded positive knowledge.
      const sentenceRest = text.slice(idx + m[0].length).split(/[.!?\n]/)[0];
      const placeAlt = NO_GO_PLACES.map(([pat]) => pat).join('|');
      const pairedKnow = new RegExp(`\\bknow\\s+(?:the\\s+)?(?:${placeAlt})\\b`, 'i').test(sentenceRest);
      if (!clauseInitial && !pairedKnow) continue;
      if (isReversed(label, idx)) continue;
      push(label, idx, m[0].length);
      // "know Chicago and Miami": chained place shares the negation.
      const chainTail = text.slice(idx + m[0].length, idx + m[0].length + 48);
      const chain = chainTail.match(/^\s*(?:,|and|or)\s+(?:the\s+)?([a-z][a-z\s]{2,24}?)(?=[,.!?;]|$|\s+(?:home|weekends?|please)\b)/i);
      if (chain) {
        for (const [p2, l2] of NO_GO_PLACES) {
          if (new RegExp(`^(?:${p2})$`, 'i').test(chain[1].trim())) {
            push(l2, idx + m[0].length + chain[0].toLowerCase().indexOf(chain[1].toLowerCase()), chain[1].length);
          }
        }
      }
      break;
    }
  }
  return hits;
}

/** Places the carrier explicitly likes / has no problem with. */
export function findPositivePlaces(text: string): string[] {
  const labels: string[] = [];
  // Preference reversal: "scratch that, California is fine now" /
  // "California is fine now, still no Northeast" — place-first form.
  {
    const placeAlt0 = NO_GO_PLACES.map(([pat]) => pat).join('|');
    for (const m of (text || '').matchAll(new RegExp(`\\b(${placeAlt0})\\s+(?:is\\s+)?(?:fine|okay|ok|good)(?:\\s+now)?\\b`, 'gi'))) {
      const lab = NO_GO_PLACES.find(([pat]) => new RegExp(`^(?:${pat})$`, 'i').test(m[1].trim()))?.[1];
      if (lab && !labels.includes(lab)) labels.push(lab);
    }
  }
  const placeAlt = NO_GO_PLACES.map(([pat]) => pat).join('|');
  const labelFor = (raw: string): string | undefined =>
    NO_GO_PLACES.find(([pat]) => new RegExp(`^(?:${pat})$`, 'i').test(raw.trim()))?.[1];
  for (const m of (text || '').matchAll(
    new RegExp(
      `\\b(?:love|like|enjoy|no\\s+(?:problem|issue|trouble)(?:\\s+(?:with|going\\s+to|running\\s+to|in))?|don'?t\\s+mind|do\\s+not\\s+mind|fine\\s+with|okay\\s+with|ok\\s+with|happy\\s+to\\s+(?:run|go)(?:\\s+to)?)\\s+(?:the\\s+)?(${placeAlt})\\b(?:\\s*(?:,|and|or)\\s+(?:the\\s+)?(${placeAlt})\\b)?`,
      'gi'
    )
  )) {
    for (const raw of [m[1], m[2]]) {
      if (!raw) continue;
      const label = labelFor(raw);
      if (label && !labels.includes(label)) labels.push(label);
    }
  }
  return labels;
}

export interface ResolvedDateTimeInfo {
  us: string;
  pkt: string;
  epochMs: number;
  y: number;
  mo: number;
  d: number;
}

function getZoneCalendarParts(date: Date, tz: string): { y: number; mo: number; d: number; weekdayIdx: number } {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    weekday: 'long',
  }).formatToParts(date);
  const y = Number(parts.find((p) => p.type === 'year')?.value || date.getUTCFullYear());
  const mo = Number(parts.find((p) => p.type === 'month')?.value || date.getUTCMonth() + 1);
  const d = Number(parts.find((p) => p.type === 'day')?.value || date.getUTCDate());
  const wdStr = (parts.find((p) => p.type === 'weekday')?.value || 'monday').toLowerCase();
  const weekdayIdx = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'].indexOf(wdStr);
  return { y, mo, d, weekdayIdx: weekdayIdx >= 0 ? weekdayIdx : 0 };
}

function resolveZonedInstant(y: number, mo: number, d: number, hour: number, min: number, ianaTz: string): Date {
  const probeUtc = Date.UTC(y, mo - 1, d, hour, min, 0);
  const tzString = new Date(probeUtc).toLocaleString('en-US', { timeZone: ianaTz, hour12: false });
  const utcString = new Date(probeUtc).toLocaleString('en-US', { timeZone: 'UTC', hour12: false });
  const offsetMs = new Date(tzString).getTime() - new Date(utcString).getTime();
  return new Date(probeUtc - offsetMs);
}

/**
 * Resolve spoken/relative date+time anchored strictly to dispatcher's Asia/Karachi calendar date
 * (or optional referencePickupEpochMs for "same day" / "next morning" / "following day"),
 * guaranteeing delivery > pickup whenever referencePickupEpochMs is supplied.
 */
export function resolveDateTimeDetails(
  timeStr: string,
  ianaTz: string,
  tzLabel: string,
  now: Date = new Date(),
  anchorTz: string = 'Asia/Karachi',
  referencePickupEpochMs?: number
): ResolvedDateTimeInfo | null {
  let normTime = normalizeSpokenTimes(timeStr);
  // Explicit calendar date: "December 22", "Dec 22nd", "12/22",
  // "January 5", or bare ordinal "on the 22nd" (next occurrence).
  // Strip it before clock parsing so the day number is never the hour.
  let explicitDate: { mo: number; d: number } | null = null;
  {
    const MONTHS: Record<string, number> = { january: 1, jan: 1, february: 2, feb: 2, march: 3, mar: 3, april: 4, apr: 4, may: 5, june: 6, jun: 6, july: 7, jul: 7, august: 8, aug: 8, september: 9, sep: 9, sept: 9, october: 10, oct: 10, november: 11, nov: 11, december: 12, dec: 12 };
    const md = normTime.match(/\b(january|jan|february|feb|march|mar|april|apr|may|june|jun|july|jul|august|aug|september|sept|sep|october|oct|november|nov|december|dec)\.?\s+(\d{1,2})(?:st|nd|rd|th)?\b/i);
    const slash = normTime.match(/\b(1[0-2]|0?[1-9])\s*\/\s*([12]\d|3[01]|0?[1-9])(?:\s*\/\s*\d{2,4})?\b/);
    const ordinal = normTime.match(/\b(?:on\s+)?(?:the\s+)?(\d{1,2})(?:st|nd|rd|th)\b/i);
    if (md) {
      explicitDate = { mo: MONTHS[md[1].toLowerCase()], d: Number(md[2]) };
      normTime = normTime.replace(md[0], ' ');
    } else if (slash) {
      explicitDate = { mo: Number(slash[1]), d: Number(slash[2]) };
      normTime = normTime.replace(slash[0], ' ');
    } else if (ordinal) {
      explicitDate = { mo: 0, d: Number(ordinal[1]) };
      normTime = normTime.replace(ordinal[0], ' ');
    }
  }
  if (!/\d{1,2}(?::\d{2})?\s*(?:am|pm)/i.test(normTime)) {
    if (/\b(?:morning)\b/i.test(normTime)) normTime += /\bthis morning\b/i.test(normTime) ? ' 9 AM' : ' 8 AM';
    else if (/\bafternoon\b/i.test(normTime)) normTime += ' 2 PM';
    else if (/\bevening\b/i.test(normTime)) normTime += ' 6 PM';
    else if (/\btonight|night\b/i.test(normTime)) normTime += ' 8 PM';
    else if (/\b(?:tomorrow|tmrw|day after|today|next day|following day|same day|in\s+(?:\d+|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|a)\s+(?:days?|week)|(?:\d+|one|two|three|four|five|six|seven)\s+days?\s+from\s+now|sunday|monday|tuesday|wednesday|thursday|friday|saturday)\b/i.test(normTime)) {
      normTime += ' 8 AM';
    }
  }
  const m = normTime.match(/\b(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\b/i);
  if (!m) {
    return null;
  }

  let hour = Number(m[1]);
  const min = Number(m[2] || '0');
  const ampm = (m[3] || '').toLowerCase();
  if (ampm === 'pm' && hour < 12) hour += 12;
  if (ampm === 'am' && hour === 12) hour = 0;

  // Relative dates ("tomorrow", "Friday") are spoken by the US broker, so
  // they anchor to the US zone calendar, NOT PKT. PKT is 9-13h ahead:
  // anchoring to PKT pushed "tomorrow" a full day late every PKT morning.
  void anchorTz;
  const anchorCal = getZoneCalendarParts(now, ianaTz);
  let baseYear = anchorCal.y;
  let baseMonth = anchorCal.mo;
  let baseDay = anchorCal.d;
  let dayOffset = 0;

  const isNextFromPickup = /\b(?:the\s+)?(?:next|following)\s+(?:morning|day)\b|\bday\s+after\s+pickup\b/i.test(normTime);
  const isSameDayFromPickup = /\b(?:that\s+)?same\s+day\b|\bthat\s+day\b/i.test(normTime);

  if (referencePickupEpochMs !== undefined && (isNextFromPickup || isSameDayFromPickup)) {
    const pickCal = getZoneCalendarParts(new Date(referencePickupEpochMs), ianaTz);
    baseYear = pickCal.y;
    baseMonth = pickCal.mo;
    baseDay = pickCal.d;
    dayOffset = isNextFromPickup ? 1 : 0;
  } else if (
    /\bin\s+(?:\d+|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|a)\s+(?:days?|week)\b/i.test(normTime) ||
    /\b(?:\d+|one|two|three|four|five|six|seven)\s+days?\s+from\s+now\b/i.test(normTime)
  ) {
    // "in two days at 8:05 AM" / "two days from now" / "in a week"
    const inMatch =
      normTime.match(/\bin\s+(\d+|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|a)\s+(days?|week)\b/i) ||
      normTime.match(/\b(\d+|one|two|three|four|five|six|seven)\s+(days?)\s+from\s+now\b/i);
    if (inMatch) {
      const n = /^\d+$/.test(inMatch[1])
        ? Number(inMatch[1])
        : inMatch[1].toLowerCase() === 'a'
          ? 1
          : ONES[inMatch[1].toLowerCase()] ?? 0;
      dayOffset = /week/i.test(inMatch[2]) ? n * 7 : n;
    }
  } else if (/\bday after(?:\s+tomorrow)?\b/i.test(normTime)) {
    dayOffset = 2;
  } else if (/\btomorrow|tmrw\b/i.test(normTime) || isNextFromPickup) {
    dayOffset = 1;
  } else if (/\b(today|tonight|this morning|this afternoon|this evening)\b/i.test(normTime)) {
    dayOffset = 0;
  } else {
    const wdMatch = normTime.match(/\b(?:(next|this)\s+)?(sunday|monday|tuesday|wednesday|thursday|friday|saturday)\b/i);
    if (wdMatch) {
      const prefix = (wdMatch[1] || '').toLowerCase();
      const targetIdx = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'].indexOf(
        wdMatch[2].toLowerCase()
      );
      if (targetIdx >= 0) {
        let diff = (targetIdx - anchorCal.weekdayIdx + 7) % 7;
        if (diff === 0) diff = 7;
        else if (prefix === 'next' && diff <= 2) diff += 7;
        dayOffset = diff;
      }
    }
  }

  // Handle "tonight at midnight" / "deliver tomorrow at midnight" as end-of-day (00:00 of following day)
  if (/\bmidnight\b/i.test(timeStr) && hour === 0 && min === 0) {
    dayOffset += 1;
  }
  // "tonight 12 AM" (midnight already normalized away) is tonight's
  // END: never a past midnight at the start of today.
  if (/\btonight\b/i.test(timeStr) && hour === 0 && min === 0 && dayOffset === 0) {
    dayOffset = 1;
  }
  if (explicitDate) {
    // Next occurrence of the explicit date from the US-zone today.
    let y = baseYear;
    let mo = explicitDate.mo || baseMonth;
    const d = explicitDate.d;
    const candidate = Date.UTC(y, mo - 1, d);
    const today = Date.UTC(baseYear, baseMonth - 1, baseDay);
    if (explicitDate.mo === 0) {
      if (d < baseDay) { mo += 1; if (mo > 12) { mo = 1; y += 1; } }
    } else if (candidate < today) {
      y += 1;
    }
    baseYear = y;
    baseMonth = mo;
    baseDay = d;
    dayOffset = /\bmidnight\b/i.test(timeStr) && hour === 0 ? 1 : 0;
  }

  let targetCal = new Date(Date.UTC(baseYear, baseMonth - 1, baseDay + dayOffset, 12, 0, 0));
  let y = targetCal.getUTCFullYear();
  let mo = targetCal.getUTCMonth() + 1;
  let d = targetCal.getUTCDate();
  let actualDate = resolveZonedInstant(y, mo, d, hour, min, ianaTz);

  // HARD INVARIANT: Delivery must NEVER be on or before Pickup!
  if (referencePickupEpochMs !== undefined) {
    let safetyDays = 0;
    while (actualDate.getTime() <= referencePickupEpochMs && safetyDays < 14) {
      safetyDays += 1;
      targetCal = new Date(Date.UTC(y, mo - 1, d + 1, 12, 0, 0));
      y = targetCal.getUTCFullYear();
      mo = targetCal.getUTCMonth() + 1;
      d = targetCal.getUTCDate();
      actualDate = resolveZonedInstant(y, mo, d, hour, min, ianaTz);
    }
  }

  const usFormatted = new Intl.DateTimeFormat('en-US', {
    timeZone: ianaTz,
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
  }).format(actualDate);

  const pktFormatted = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Karachi',
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
  }).format(actualDate);

  return {
    us: `${usFormatted} ${tzLabel}`,
    pkt: `${pktFormatted} PKT`,
    epochMs: actualDate.getTime(),
    y,
    mo,
    d,
  };
}

/** Vague time ("sometime tomorrow", "tomorrow morning sometime",
 *  "whenever Friday", bare "tomorrow"/"Friday" with no clock or part of
 *  day): the day is real, the clock is not — never invent 8 AM for it. */
export function isVagueTimeRaw(timeStr: string): boolean {
  const t = (timeStr || '').trim();
  if (!t) return false;
  if (/\b(?:sometime|whenever|no exact|exact time (?:is )?not|flexible|early|late)\b/i.test(t)) {
    return !/\d{1,2}(?::\d{2})?\s*(?:am|pm)\b/i.test(t);
  }
  // Bare day with no clock and no part-of-day window.
  return /^(?:today|tonight|tomorrow|tmrw|day after(?: tomorrow)?|monday|tuesday|wednesday|thursday|friday|saturday|sunday|next (?:monday|tuesday|wednesday|thursday|friday|saturday|sunday))$/i.test(t);
}

export function formatUsAndPktTimes(
  timeStr: string,
  ianaTz: string,
  tzLabel: string,
  now: Date = new Date(),
  anchorTz: string = 'Asia/Karachi',
  referencePickupEpochMs?: number
): { us: string; pkt: string; epochMs?: number } {
  if (isVagueTimeRaw(timeStr)) {
    return {
      us: `${timeStr.trim()} ${tzLabel} (exact time not specified)`,
      pkt: 'Exact time not specified',
    };
  }
  const res = resolveDateTimeDetails(timeStr, ianaTz, tzLabel, now, anchorTz, referencePickupEpochMs);
  if (!res) {
    return { us: `${timeStr} (${tzLabel})`, pkt: 'Check time' };
  }
  return { us: res.us, pkt: res.pkt, epochMs: res.epochMs };
}

const SPOKEN_HOURS: Record<string, number> = {
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8,
  nine: 9, ten: 10, eleven: 11, twelve: 12,
};

/**
 * Deepgram Flux has no smart_format, so spoken times ("ten AM", "eight thirty AM",
 * "six AM") arrive as words. Normalize them cleanly before time/date parsing.
 */
export function normalizeSpokenTimes(text: string): string {
  const hrWords = Object.keys(SPOKEN_HOURS).join('|');
  // Spoken minutes: "oh five" = :05, "fifteen" = :15, "twenty five" = :25,
  // "forty five" = :45. The whole hour+minute phrase must be consumed so
  // "eight oh five AM" never collapses to the trailing "five AM".
  const minWord =
    '(?:(?:oh|o|zero)[-\\s](?:one|two|three|four|five|six|seven|eight|nine)|fifteen|thirty|forty[-\\s]five|(?:twenty|thirty|forty|fifty)(?:[-\\s](?:one|two|three|four|five|six|seven|eight|nine))?|ten)';
  const minPart = `(?:[:\\s]+(?:(\\d{2})|(${minWord})))?`;
  const parseMin = (d?: string, w?: string) => {
    if (d) return `:${d}`;
    if (!w) return '';
    const mw = w.toLowerCase().replace(/-/g, ' ').trim();
    const parts = mw.split(/\s+/);
    let mins: number | undefined;
    if (parts[0] === 'oh' || parts[0] === 'o' || parts[0] === 'zero') {
      mins = ONES[parts[1] || ''];
    } else if (parts[0] in TENS) {
      mins = TENS[parts[0]] + (parts[1] ? ONES[parts[1]] ?? 0 : 0);
    } else {
      mins = ONES[parts[0]];
    }
    if (mins === undefined || mins > 59) return '';
    return `:${String(mins).padStart(2, '0')}`;
  };
  const hourWordToNum = (raw: string) =>
    /^\d{1,2}$/.test(raw) ? Number(raw) : SPOKEN_HOURS[raw.toLowerCase()];

  const amPmRe = new RegExp(
    `(?<![0-9:])\\b(${hrWords}|\\d{1,2})(?!\\s*:\\d)(?:\\s+(${minWord}))?\\s*(am|pm|a\\.m\\.|p\\.m\\.)\\b`,
    'gi'
  );
  const partOfDayRe = new RegExp(
    `(?<![0-9:])\\b(${hrWords}|\\d{1,2})${minPart}(?:\\s+o'?clock)?\\s+(?:in\\s+the\\s+(morning|afternoon|evening)|at\\s+(night))\\b`,
    'gi'
  );
  const prefixMorningRe = new RegExp(
    `\\b(morning|tomorrow\\s+morning|next\\s+morning|following\\s+morning|this\\s+morning)\\s+(?:by|at|around|before)\\s+(${hrWords}|\\d{1,2})${minPart}(?!\\s*(?:am|pm|a\\.m\\.|p\\.m\\.))\\b`,
    'gi'
  );
  const prefixEveningRe = new RegExp(
    `\\b(afternoon|evening|tonight|this\\s+afternoon|this\\s+evening|tomorrow\\s+afternoon|tomorrow\\s+evening|night)\\s+(?:by|at|around|before)\\s+(${hrWords}|\\d{1,2})${minPart}(?!\\s*(?:am|pm|a\\.m\\.|p\\.m\\.))\\b`,
    'gi'
  );
  const oclockRe = new RegExp(`(?<![0-9:])\\b(${hrWords}|\\d{1,2})\\s+o'?clock\\b`, 'gi');

  // Half/quarter, military and oh-prefixed times:
  // "half past seven AM" 7:30, "quarter past seven" 7:15, "quarter to
  // eight" 7:45, "oh seven thirty" / "zero seven thirty" 7:30 AM,
  // "fourteen hundred" 2:00 PM, "fourteen thirty" 2:30 PM, digit
  // military "0730 central" / "at 1430" / "07:30 central".
  const MIL_HOURS: Record<string, number> = {
    ...SPOKEN_HOURS,
    thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17,
    eighteen: 18, nineteen: 19, twenty: 20, 'twenty one': 21, 'twenty two': 22, 'twenty three': 23,
  };
  const to12 = (h24: number, min: number): string => {
    const ap = h24 >= 12 ? 'PM' : 'AM';
    const h = h24 % 12 === 0 ? 12 : h24 % 12;
    return `${h}:${String(min).padStart(2, '0')} ${ap}`;
  };
  const minVal = (w?: string): number => {
    if (!w) return 0;
    const s = parseMin(undefined, w);
    return s ? Number(s.slice(1)) : 0;
  };
  let pre = text;
  // quarter/half past|to <hour> [am/pm|in the morning...]
  pre = pre.replace(
    new RegExp(
      `\\b(half|quarter)\\s+(past|after|to|of|till|until)\\s+(${hrWords}|\\d{1,2})(?:\\s*(am|pm|a\\.m\\.|p\\.m\\.))?(?:\\s+in\\s+the\\s+(morning|afternoon|evening))?\\b`,
      'gi'
    ),
    (m, frac, dir, hr, ampm, pod) => {
      let h = hourWordToNum(String(hr));
      if (!h) return m;
      let min = String(frac).toLowerCase() === 'half' ? 30 : 15;
      if (/^(?:to|of|till|until)$/i.test(String(dir))) {
        min = 60 - min;
        h = h === 1 ? 12 : h - 1;
      }
      const ap = ampm
        ? String(ampm).replace(/\./g, '').toUpperCase()
        : pod
          ? String(pod).toLowerCase() === 'morning'
            ? 'AM'
            : 'PM'
          : '';
      return `${h}:${String(min).padStart(2, '0')}${ap ? ` ${ap}` : ''}`;
    }
  );
  // oh/zero <hour> <minutes|hundred> : military morning time.
  pre = pre.replace(
    new RegExp(
      `\\b(?:oh|zero)\\s+(${hrWords})(?:\\s+(${minWord}|hundred))?(?:\\s*(?:hours?|am|pm))?\\b`,
      'gi'
    ),
    (m, hr, minW, offset: number, whole: string) => {
      const h = SPOKEN_HOURS[String(hr).toLowerCase()];
      if (!h || h > 12) return m;
      // Load-code digit sequence, not a time: a load/pro/ref/order cue,
      // a spelled letter, or another digit word right before "zero one"
      // ("load C B one zero one", "K zero zero seven").
      const beforeZero = whole.slice(Math.max(0, offset - 56), offset);
      if (
        /\b(?:load|pro|ref(?:erence)?|order|bol)\b[^.!?\n]{0,40}$/i.test(beforeZero) ||
        /(?:^|\s)[A-Za-z]\s+$/.test(beforeZero) ||
        /\b(?:zero|oh|one|two|three|four|five|six|seven|eight|nine)\s+$/i.test(beforeZero)
      ) {
        return m;
      }
      const min = minW && String(minW).toLowerCase() !== 'hundred' ? minVal(String(minW)) : 0;
      return to12(h === 12 ? 0 : h, min);
    }
  );
  // Spoken military: thirteen..twenty-three + hundred/minutes, only with
  // a time cue nearby so weights/rates ("fourteen hundred dollars") stay.
  pre = pre.replace(
    /\b(thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty(?:[-\s](?:one|two|three))?)\s+(hundred|oh[-\s](?:one|two|three|four|five|six|seven|eight|nine)|fifteen|thirty|forty[-\s]five|(?:twenty|thirty|forty|fifty)(?:[-\s](?:one|two|three|four|five|six|seven|eight|nine))?|ten)(?:\s+hours?)?\b/gi,
    (m, hr, minW, offset: number, whole: string) => {
      const before = whole.slice(Math.max(0, offset - 48), offset);
      const after = whole.slice(offset + m.length, offset + m.length + 32);
      const timeCue =
        /\b(?:at|around|by|before|after|pickup|picking|delivery|deliver|appointment|ready|central|eastern|pacific|mountain|tomorrow|today|tonight|monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b[^.!?\n]{0,32}$/i.test(before) ||
        /^\s*(?:hours?|central|eastern|pacific|mountain|ct|et|pt|mt|pickup|delivery)\b/i.test(after);
      if (!timeCue) return m;
      if (/^\s*(?:dollars?|bucks|pounds?|lbs?|miles?)\b/i.test(after)) return m;
      // Money context wins over bare "at": "booked at twenty three
      // fifty" is $2,350, never 11:50 PM (audit after Test 45).
      if (/\b(?:booked|deal|agreed|confirmed|rate|offer)\s+(?:at\s+)?$/i.test(before) || /\b(?:paying|pays|all[- ]in|total)\s+$/i.test(before) ||
          /^\s*(?:all[- ]in|total|flat|dollars?|bucks)\b/i.test(after)) return m;
      const h = MIL_HOURS[String(hr).toLowerCase().replace(/-/g, ' ')];
      if (!h) return m;
      const min = String(minW).toLowerCase() === 'hundred' ? 0 : minVal(String(minW));
      return to12(h, min);
    }
  );
  // Digit military HHMM / leading-zero HH:MM with a time cue.
  pre = pre.replace(
    /\b([01]\d|2[0-3])([0-5]\d)(?:\s*hours?)?\b/gi,
    (m, hh, mm, offset: number, whole: string) => {
      const before = whole.slice(Math.max(0, offset - 48), offset);
      const after = whole.slice(offset + m.length, offset + m.length + 32);
      const timeCue =
        /\b(?:at|around|by|before|after|pickup|picking|delivery|deliver|appointment|ready|tomorrow|today|tonight)\b[^.!?\n]{0,32}$/i.test(before) ||
        /^\s*(?:hours?|central|eastern|pacific|mountain|ct|et|pt|mt|pickup|delivery)\b/i.test(after);
      if (!timeCue) return m;
      return to12(Number(hh), Number(mm));
    }
  );
  pre = pre.replace(
    /\b(0\d|1\d|2[0-3]):([0-5]\d)\b(?=\s*(?:central|eastern|pacific|mountain|ct|et|pt|mt|hours?|pickup|delivery)\b)/gi,
    (_m, hh, mm) => to12(Number(hh), Number(mm))
  );

  return pre
    .replace(/\bnoon\b/gi, '12 PM')
    .replace(/\bmidnight\b/gi, '12 AM')
    .replace(prefixMorningRe, (_m, lead, hr, minDigit, minWord) => {
      const h = hourWordToNum(String(hr));
      if (!h) return _m;
      return `${lead} by ${h}${parseMin(minDigit, minWord)} AM`;
    })
    .replace(prefixEveningRe, (_m, lead, hr, minDigit, minWord) => {
      const h = hourWordToNum(String(hr));
      if (!h) return _m;
      return `${lead} by ${h}${parseMin(minDigit, minWord)} PM`;
    })
    .replace(partOfDayRe, (_m, hr, minDigit, minWord, pod1, pod2) => {
      const h = hourWordToNum(String(hr));
      if (!h) return _m;
      const pod = String(pod1 || pod2 || '').toLowerCase();
      const ap = pod === 'morning' ? 'AM' : 'PM';
      return `${h}${parseMin(minDigit, minWord)} ${ap}`;
    })
    .replace(amPmRe, (_m, hr, minWord, ampm) => {
      const h = hourWordToNum(String(hr));
      if (!h) return _m;
      const ap = String(ampm).replace(/\./g, '').toUpperCase();
      if (!minWord) return `${h} ${ap}`;
      return `${h}${parseMin(undefined, String(minWord))} ${ap}`;
    })
    .replace(oclockRe, (m, hr) => {
      const h = hourWordToNum(String(hr));
      return h ? `${h}:00` : m;
    });
}

/**
 * Clean structured Terms/Notes extractor (never dumps full raw transcript sentences).
 */
export function extractStructuredAccessorialNotes(rawText: string): string[] {
  const notes: string[] = [];
  // Guarded STT terms ("tension sixty an hour", "tow new one fifty")
  // become detention/TONU before clause parsing.
  const norm = normalizeSttMishears(rawText).replace(/\s+/g, ' ').trim();

  // Last amount in the clause wins, so an in-clause correction
  // ("detention $50/hr, sorry, $75/hr") lands on the corrected figure.
  const parseRateAmt = (seg: string, min = 20, max = 500): number | null => {
    let digitVal: number | null = null;
    for (const d of seg.matchAll(/\$?\s*(\d{2,4})/g)) {
      const n = Number(d[1]);
      const beforeAmt = seg.slice(Math.max(0,(d.index??0)-16), d.index??0);
      if (/\b(?:not|never|no longer)\s*\$?\s*$/i.test(beforeAmt)) continue;
      if (n >= min && n <= max) digitVal = n;
    }
    if (digitVal !== null) return digitVal;
    return extractSpokenNumberNear(seg, min, max);
  };

  // Every clause for a term; the LAST clause carrying actual terms wins
  // ("Detention fifty an hour after two hours. Correction, detention
  // seventy five an hour after ninety minutes." -> $75 after 90 min).
  // A later bare mention never erases terms already spoken.
  const clausesFor = (
    termRe: RegExp,
    guard?: (text: string, index: number, term: string) => boolean
  ): Array<{ before: string; clause: string }> => {
    const clauses: Array<{ before: string; clause: string }> = [];
    for (const m of norm.matchAll(termRe)) {
      const idx = m.index ?? 0;
      if (guard && !guard(norm, idx, m[0])) continue;
      clauses.push({
        // Words just before the term carry negation ("no detention",
        // "correction, no TONU either") that the after-clause misses.
        before: norm.slice(Math.max(0, idx - 40), idx),
        clause: accessorialClauseAfter(norm, idx + m[0].length),
      });
    }
    return clauses;
  };
  // Explicit "none paid" for a term: negated before it ("no detention")
  // or after it ("detention is not paid"). A bare "no written approval
  // needed" is NOT a negation of the term itself.
  const isNonePaid = (before: string, clause: string): boolean =>
    /\b(?:no|never|not any)\s*$/i.test(before.trim()) ||
    /^\s*(?:is\s+|was\s+)?(?:not|never|no longer)\s+(?:paid|payable|covered|reimbursed)\b/i.test(clause) ||
    /\b(?:not|never|no longer)\s+(?:paid|payable)\b[^.!?]{0,30}\b(?:this load|at all|either)\b/i.test(clause);

  // Detention (incl. guarded STT "attention"): "detention $60/hr after
  // 90 min", "attention sixty an hour after two hours".
  {
    let best: string | null = null;
    const detClauses = clausesFor(/\b(?:detention|attention)\b/gi, (t, i, term) =>
      /^attention$/i.test(term) ? isGuardedAttentionAccessorial(t, i) : true
    );
    for (const { before, clause } of detClauses) {
      if (isNonePaid(before, clause)) {
        best = 'Detention: None paid';
        continue;
      }
      // Cap is a ceiling, never the hourly rate: "$60 an hour after
      // two hours, capped at $120 total" = $60/hr capped at $120.
      // Flat is a one-time total: "$60 flat total not per hour".
      let capAmt: number | null = null;
      let clauseNoCap = clause;
      const capM =
        clause.match(/\b(?:capped\s+at|cap\s+(?:of|is))\s*\$?\s*(\d{2,4})\b/i) ||
        clause.match(/\b(?:maximum|max)\s+(?:of\s+|is\s+)?\$?\s*(\d{2,4})\s+(?:total|per\s+(?:load|day|occurrence))\b/i) ||
        clause.match(/\b(?:capped\s+at|cap\s+(?:of|is))\s+\$?\s*((?:one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred)(?:[-\s]+(?:one|two|three|four|five|six|seven|eight|nine|ten|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred)){0,3})\b/i);
      if (capM) {
        capAmt = /^\d+$/.test(capM[1]) ? Number(capM[1]) : parseSpokenEnglishNumber(capM[1]);
        if (capAmt !== null && (capAmt < 10 || capAmt > 2000)) capAmt = null;
        if (capAmt !== null) clauseNoCap = clause.replace(capM[0], ' ');
      }
      const flatExplicit = /\bflat\s+total\b|\bnot\s+per\s+hour\b|\bone[-\s]?time\b/i.test(clause);
      const hourlyExplicit =
        /(?:\/\s*hr\b|\bper\s+hour\b|\ban\s+hour\b)/i.test(clause) &&
        !/\bnot\s+per\s+hour\b/i.test(clause);
      const isFlat = flatExplicit || (/\bflat\b/i.test(clause) && !hourlyExplicit);
      const rateSeg = clauseNoCap
        .replace(
          /\bafter\s+(?:\d+(?:\.\d+)?|ninety|sixty|thirty|forty[- ]five|one|two|three|four)\s*(?:min(?:ute)?s?|hours?|hrs?)\b/gi,
          ' '
        )
        .replace(/\b(?:first\s+)?(?:\d+(?:\.\d+)?\s*(?:hours?|hrs?)|hour\s+and\s+a\s+half|an?\s+hour\s+and\s+a\s+half|ninety\s+min(?:ute)?s?)\s+free\b/gi, ' ');
      const rate = parseRateAmt(rateSeg, 10, 200);
      // Last free-time window in the clause wins on correction.
      let afterStr = '';
      let afterIdx = -1;
      for (const minM of clause.matchAll(/\bafter\s+(?:\$?\s*)?(\d{1,3}|ninety|sixty|thirty|forty[- ]five)\s*(min(?:ute)?s?)\b/gi)) {
        if ((minM.index ?? 0) < afterIdx) continue;
        afterIdx = minM.index ?? 0;
        const mins = /^\d+$/.test(minM[1])
          ? Number(minM[1])
          : parseSpokenEnglishNumber(minM[1]) || 90;
        afterStr = ` after ${mins} min`;
      }
      for (const hrM of clause.matchAll(/\bafter\s+(\d+(?:\.\d+)?|one|two|three|four)\s*(?:free\s+)?(hours?|hrs?)\b/gi)) {
        if ((hrM.index ?? 0) < afterIdx) continue;
        afterIdx = hrM.index ?? 0;
        const hrs = /^\d/.test(hrM[1])
          ? Number(hrM[1])
          : ONES[hrM[1].toLowerCase()] || 2;
        afterStr = ` after ${hrs} ${hrs === 1 ? 'hr' : 'hrs'}`;
      }
      // Free-time window spoken without "after": "1.5 hours free",
      // "first hour and a half free", "ninety minutes free".
      for (const freeM of clause.matchAll(
        /\b(?:first\s+)?(\d+(?:\.\d+)?)\s*(hours?|hrs?)\s+free\b|\b(?:first\s+)?(?:an?\s+)?hour\s+and\s+a\s+half\s+free\b|\b(?:first\s+)?(ninety|sixty|thirty)\s+min(?:ute)?s?\s+free\b/gi
      )) {
        if ((freeM.index ?? 0) < afterIdx) continue;
        afterIdx = freeM.index ?? 0;
        if (freeM[1]) {
          const hrs = Number(freeM[1]);
          afterStr = ` after ${hrs} ${hrs === 1 ? 'hr' : 'hrs'}`;
        } else if (freeM[3]) {
          afterStr = ` after ${parseSpokenEnglishNumber(freeM[3]) || 90} min`;
        } else {
          afterStr = ' after 1.5 hrs';
        }
      }
      // "after an hour and a half" / "after one and a half hours".
      if (/\bafter\s+(?:an?\s+hour\s+and\s+a\s+half|one\s+and\s+a\s+half\s+hours?)\b/i.test(clause)) {
        afterStr = ' after 1.5 hrs';
      }
      // Only record terms actually spoken: never invent a Standard rate
      // or a default free-time window on a bare mention.
      const candidate = rate && isFlat
        ? `Detention: $${rate} flat total${afterStr}${capAmt && capAmt !== rate ? `, capped at $${capAmt} total` : ''}`
        : rate
        ? `Detention: $${rate}/hr${afterStr}${capAmt ? `, capped at $${capAmt} total` : ''}`
        : afterStr ? `Detention:${afterStr}${capAmt ? `, capped at $${capAmt} total` : ''}`
        : capAmt ? `Detention: capped at $${capAmt} total` : null;
      // A later shorthand repeat ("detention seventy five after one")
      // must not erase fuller terms spoken earlier ("after one hour free").
      if (candidate && !(best && best.includes('after') && !candidate.includes('after') && best.split('/')[0] === candidate.split('/')[0])) {
        best = candidate;
      }
    }
    if (best) notes.push(best);
  }

  // Lumper (incl. guarded STT "lumber fee is forty dollars").
  {
    let best: string | null = null;
    const lumpClauses = clausesFor(/\b(?:lumper|lumber)\b/gi, (t, i, term) =>
      /^lumber$/i.test(term) ? isGuardedLumberAccessorial(t, i) : true
    );
    for (const { before, clause } of lumpClauses) {
      // Inversion guard: "lumper is on the driver / we do not reimburse"
      // is a downgrade, never "broker reimbursed".
      // "included in the rate / out of the $700" = on the driver, and
      // the rate figure in that phrase is NOT the lumper amount.
      const includedInRate =
        /\b(?:included\s+in\s+(?:the\s+)?(?:rate|pay)|out\s+of\s+(?:the\s+)?(?:rate|\$?\s*\d)|comes?\s+out\s+of\s+(?:the\s+)?rate|already\s+in\s+(?:the\s+)?rate)\b/i.test(clause);
      const reimbursePositive =
        /\b(?:we|broker|customer|shipper|they)\s+(?:will\s+)?reimburse\b|\breimburse\w*\s+(?:it\s+)?(?:with|on|against)\s+(?:the\s+)?receipt\b|\breimbursed\s+with\s+(?:the\s+)?receipt\b/i.test(clause);
      const onDriver =
        !reimbursePositive &&
        (isNonePaid(before, clause) ||
          includedInRate ||
          /\b(?:on (?:the )?driver|driver pays|driver'?s (?:cost|expense)|(?:do not|don'?t|does not|doesn'?t|never|not)\s+(?:reimburse|cover|pay)|no reimbursement|not reimbursed)\b/i.test(clause) ||
          /\b(?:do not|don'?t|never)\s+reimburse\b/i.test(`${before} lumper ${clause}`));
      const amtClause = includedInRate
        ? clause.replace(/\b(?:out\s+of|included\s+in)\b[^.!?]*$/i, ' ')
        : clause;
      const amt = parseRateAmt(amtClause, 20, 800);
      if (isNonePaid(before, clause) && !amt) {
        best = 'Lumper: None — no lumper fee';
      } else if (onDriver) {
        best = includedInRate
          ? 'Lumper: Included in rate — on driver, not reimbursed'
          : amt ? `Lumper: $${amt} on driver — not reimbursed` : 'Lumper: On driver — not reimbursed';
      } else if (amt && reimbursePositive) {
        best = `Lumper: $${amt} broker reimbursed with receipt`;
      } else if (amt) {
        best = `Lumper: $${amt}`;
      } else if (/\b(?:reimburs\w*|receipt|covered|paid by (?:the )?broker|broker pays)\b/i.test(clause)) {
        best = 'Lumper: Broker reimbursed with receipt';
      }
      // Bare mention with no amount/terms: record nothing, invent nothing.
    }
    if (best) notes.push(best);
  }

  // TONU / Layover: last clause wins, including an explicit none-paid
  // correction and below-standard amounts (downgrade capture, never
  // silently dropped because the figure is under the standard floor).
  {
    let best: string | null = null;
    for (const { before, clause } of clausesFor(/\b(?:tonu|truck order not used)\b/gi)) {
      if (isNonePaid(before, clause)) {
        best = 'TONU: None paid';
        continue;
      }
      // Percent-of-rate TONU is a percent, never a $50 flat amount.
      const pct = clause.match(/\b(\d{1,3})\s*(?:percent|%|per\s+cent)\b/i) ||
        clause.match(/\b(fifty|forty|twenty[- ]five|seventy[- ]five|one\s+hundred|hundred)\s+(?:percent|per\s+cent)\b/i);
      if (pct && !/\bquick\s*pay\b/i.test(clause)) {
        const words: Record<string, number> = { fifty: 50, forty: 40, 'twenty five': 25, 'twenty-five': 25, 'seventy five': 75, 'seventy-five': 75, 'one hundred': 100, hundred: 100 };
        const v = /^\d+$/.test(pct[1]) ? Number(pct[1]) : words[pct[1].toLowerCase()];
        if (v) { best = `TONU: ${v}% of rate`; continue; }
      }
      const amt = parseRateAmt(clause, 25, 600);
      if (amt) best = `TONU: $${amt}`;
    }
    if (best) notes.push(best);
  }
  {
    let best: string | null = null;
    for (const { before, clause } of clausesFor(/\blayover\b/gi)) {
      if (isNonePaid(before, clause)) {
        best = 'Layover: None paid';
        continue;
      }
      const amt = parseRateAmt(clause, 25, 1000);
      if (amt) best = `Layover: $${amt}/day`;
    }
    if (best) notes.push(best);
  }

  return notes;
}

export function isPureBackchannel(text: string): boolean {
  const clean = text.toLowerCase().replace(/[^a-z0-9'\s-]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!clean) return true;
  if (/\d|\$/.test(clean)) return false;
  const words = clean.split(' ').filter(Boolean);
  if (words.length > 3) return false;
  return /^(?:ok|okay|k|alright|all right|right|yeah|yep|yup|uh huh|uh-huh|uhuh|mm hmm|mm-hmm|mhm|mm|hmm|uh|gotcha|i see|sounds okay|sure thing)\.?$/i.test(
    clean
  );
}

/** Spelled/spoken email: "omar at haddad freight dot com",
 *  "O M A R at haddadfreight dot com", or a plain address. */
export function extractSpokenEmail(text: string): string | undefined {
  const plain = (text || '').match(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/);
  if (plain) return plain[0].toLowerCase();
  const t = text || '';
  // Spelled local part wins: single letters separated by spaces/hyphens.
  const spelled = t.match(/(?<![A-Za-z'])([A-Za-z](?:[\s-][A-Za-z]){1,30})\s+at\s+([A-Za-z0-9]+(?:\s+[A-Za-z0-9]+){0,3}?)\s+dot\s+(com|net|org|io|co|biz|info)\b/i);
  if (spelled) {
    const local = spelled[1].replace(/[\s-]/g, '').toLowerCase();
    const domain = spelled[2].replace(/\s+/g, '').toLowerCase();
    if (local.length >= 2 && domain.length >= 2) return `${local}@${domain}.${spelled[3].toLowerCase()}`;
  }
  // Dotted local part: "ray dot thornton at ridge mail dot com"
  // -> ray.thornton@ridgemail.com (local dots stay, domain words join).
  const dotted = t.match(
    /\b([A-Za-z0-9]+(?:\s+(?:dot|underscore|dash|hyphen)\s+[A-Za-z0-9]+)+)\s+at\s+([A-Za-z0-9]+(?:\s+[A-Za-z0-9]+){0,3}?)\s+dot\s+(com|net|org|io|co|biz|info)\b/i
  );
  if (dotted && !/^(?:look|looking|least|once|all|the|a|an|send|email|address|to)$/i.test(dotted[1].split(/\s+/)[0])) {
    let local = dotted[1]
      .replace(/\s+dot\s+/gi, '.')
      .replace(/\s+underscore\s+/gi, '_')
      .replace(/\s+(?:dash|hyphen)\s+/gi, '-')
      .toLowerCase();
    // Spelled prefix before the dot: "r a y dot thornton at ..." — the
    // dotted match starts at the last spelled letter ("y.thornton").
    const beforeDotted = t.slice(0, dotted.index ?? 0);
    const spelledPrefix = beforeDotted.match(/([A-Za-z](?:[\s-][A-Za-z]){1,30})\s+$/);
    if (spelledPrefix && local.split('.')[0].length === 1) {
      local = spelledPrefix[1].replace(/[\s-]/g, '').toLowerCase() + local;
    }
    const domain = dotted[2].replace(/\s+/g, '').toLowerCase();
    if (local.length >= 3 && domain.length >= 2) {
      return `${local}@${domain}.${dotted[3].toLowerCase()}`;
    }
  }
  const spoken = t.match(/\b(?:send(?:\s+it)?\s+to|email(?:\s+is)?|address\s+is|to)\s+([A-Za-z0-9._%+-]+)\s+at\s+([A-Za-z0-9]+(?:\s+[A-Za-z0-9]+){0,3}?)\s+dot\s+(com|net|org|io|co|biz|info)\b/i)
    || t.match(/\b([A-Za-z0-9._%+-]{2,})\s+at\s+([A-Za-z0-9]+(?:\s+[A-Za-z0-9]+){0,3}?)\s+dot\s+(com|net|org|io|co|biz|info)\b/i);
  if (spoken && !/^(?:look|looking|least|once|all|the|a|an)$/i.test(spoken[1])) {
    const domain = spoken[2].replace(/\s+/g, '').toLowerCase();
    return `${spoken[1].toLowerCase()}@${domain}.${spoken[3].toLowerCase()}`;
  }
  return undefined;
}

/** Spoken MC: "my MC is one two three four five six seven" / "MC 1234567". */
export function extractSpokenMc(text: string): string | undefined {
  const t = text || '';
  const digit = t.match(/\bMC\s*(?:#|number|is|:)?\s*(\d{5,8})\b/i);
  if (digit) return digit[1];
  const words: Record<string,string> = {zero:'0',oh:'0',o:'0',one:'1',two:'2',three:'3',four:'4',five:'5',six:'6',seven:'7',eight:'8',nine:'9'};
  const m = t.match(/\bMC\s*(?:#|number|is|:)?\s*((?:(?:zero|oh|one|two|three|four|five|six|seven|eight|nine)[\s,-]*){5,8})/i);
  if (m) {
    const digits = m[1].toLowerCase().split(/[\s,-]+/).filter(Boolean).map((w)=>words[w]).join('');
    if (digits.length>=5 && digits.length<=8) return digits;
  }
  return undefined;
}

export class EntityExtractor {
  constructor(private readonly locationEngine: LocationEngine) {}

  private formatHomeBaseLabel(market: MarketEntry, rawText: string): string {
    const candidates = [market.city, ...(market.aliases || [])];
    for (const al of candidates) {
      const cleanAlias = al.replace(/\s+[a-z]{2}$/i, '');
      if (cleanAlias.length >= 4 && new RegExp(`\\b${cleanAlias.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(rawText)) {
        const title = cleanAlias
          .split(/\s+/)
          .map((w) => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase())
          .join(' ');
        return `${title}, ${market.state}`;
      }
    }
    return `${market.city}, ${market.state}`;
  }

  extract(rawText: string): ExtractedEntities {
    // Pickup/delivery window: keep the START of the window with its day
    // ("tomorrow between 8 AM and noon" = tomorrow 8 AM window, never
    // today noon; "Monday between 6 and 10 AM" = Monday 6 AM window).
    const windowNorm = (rawText || '').replace(
      /\bbetween\s+(\d{1,2}(?::\d{2})?)\s*(am|pm)?\s+and\s+(?:\d{1,2}(?::\d{2})?\s*(am|pm)?|noon|midnight)\b/gi,
      (_m, start, startAp, endAp) => `${start} ${startAp || endAp || 'AM'} window`
    );
    const text = normalizeSpokenTimes(normalizeSttMishears(windowNorm));
    const lower = text.toLowerCase();
    const out: ExtractedEntities = {
      is_correction: /\b(no,|no wait|no weight|actually|sorry|correction|my bad|make it|make that|i mean|not\s+\$?\d+|it'?s\s+actually)\b/i.test(text) || /\b(?:wait|hold on),?\s*(?:a\s+|an\s+)?(?:reefer|dry van|flatbed|step deck)\b/i.test(text) || /\bnot\s+(?:a\s+|an\s+)?(?:reefer|dry van|flatbed|step deck)\b/i.test(text) || /^\s*(?:wait,?\s*)?not\s+[A-Z][a-z]+(?:\s+[A-Z][a-z]+)?\s*,\s*[A-Z][a-z]+/i.test(text),
      is_broker_accept:
        /\b(deal|book it|let'?s book|let'?s go with|let'?s do it|let'?s do \$?\d|we can do \$?\d|send (me )?your (info|mc|details|setup packet|packet|paperwork)|sending it over|sending (?:the )?rate ?con|what'?s your email|give me your email|i'?ll send (you )?(the )?rate ?con|i will send you the rate confirmation|please complete (the )?rate ?con|rate confirmation|we(?:'re| are) (?:all set|booked)|booked at|confirm (?:it )?back|good to go|that works|you got it|approved|lock it in|sounds good)\b/i.test(
          text
        ) && !/\b(?:doesn'?t|does not|not)\s+sound good\b/i.test(text),
      is_broker_pushback: /\b(best i can|customer max|firm at|can'?t go|cannot go|tight|max rate|all i have|no more room|too high|lower)\b/i.test(text),
      is_broker_reject: /\b(already covered|load is gone|covered it|no thanks|pass on that|too far apart)\b/i.test(text),
      is_broker_goodbye:
        /\b(talk to you soon|talk to you later|talk soon|talk later|catch you (?:later|on the next one)|thanks for your help|thank you for your help|thanks for calling|thank you for your time|thanks for your time|appreciate your help|pleasure doing business|stay dry|drive safe|rate ?con(?:firmation)? is on its way|have a (?:great|nice|wonderful|good) (?:day|afternoon|evening|night)|have a good (?:one|rest of your day)|good ?bye|bye(?:[- ]bye)?|see you|take care|gotta go|got to go|that'?s all(?: for now)?)\b/i.test(
          text
        ),
      is_backchannel: isPureBackchannel(rawText),
      profile_requests: [],
      accessorial_mentions: [],
      needs_tracking: /\b(tracking|macropoint|trucker tools|fourkites|project44)\b/i.test(text),
      out_of_scope_question: /\b(twic|hazmat|tanker|bonded|team driver|2 ?million cargo|drop trailer|pallet jack|liftgate|canada|mexico|tsa)\b/i.test(text),
      is_location_question:
        /\b(where\s+(?:are|r)\s+you(?:\s+(?:located|based|from|calling\s+from))?|are\s+you(?:\s+\w+){0,4}\s+(?:in\s+the\s+(?:us|usa|states)|american|stateside|based\s+(?:here|there|in)|overseas|here\s+in\s+the\s+(?:us|states))|based\s+(?:here\s+)?in\s+the\s+(?:us|usa|states)|which\s+(?:country|state|city)\s+are\s+you|where\s+is\s+your\s+(?:office|dispatch)|pakistan|(?:hot|cold|late)\s+over\s+there|(?:what(?:'s| is)|where(?:'s| is))\s+(?:that|your)\s+accent(?:\s+from)?|why\s+do\s+you\s+sound)\b/i.test(
          text
        ),
      is_fee_question: /\b((?:your|dispatch)\s*(?:fee|charge|commission|percentage)|dispatch\s+price|how much do you charge|weekly fee|(?:pay\s+)?(?:two hundred fifty|\$?250)(?:\s*dollars)?\s*a\s*week|(?:if\s+(?:my|the)\s+)?truck\s+sits?\s+idle|sits?\s+idle|zero loads|monday in advance|first load\s+(?:is\s+)?free|first\s+(?:two|2|three|3)\s+loads?\s+(?:are\s+)?free|second\s+load\s+(?:is\s+)?free|first\s+week\s+(?:is\s+)?free|free\s+(?:first\s+)?week|(?:\$?250|two\s+fifty)\s+(?:total|per\s+load)|total\s+for\s+(?:all|both|every)|per\s+load|pay\s+(?:on\s+)?friday|half\s+(?:the\s+)?fee|gap\s+days?|discount[^.!?]{0,30}(?:fee|gap|sat|sits?)|knock\s+(?:something\s+)?off\s+(?:the\s+)?fee)\b/i.test(text),
      carrier_topics: [],
      carrier_objections_found: [],
      carrier_preferences_found: [],
    };

    // 0A. Broker Tone Classifier
    const wordCount = text.trim().split(/\s+/).filter(Boolean).length;
    if (/\b(haha|hehe|lol|just kidding|kidding|funny|joke|laugh|don'?t quit your day job|buying me lunch|rough crowd|virtual high five|yard sale|mother[- ]in[- ]law|coffee budget|sleeping in the warehouse)\b/i.test(text)) {
      out.broker_tone = 'FUNNY';
    } else if (/\b(waste my time|wasting my time|you people|ridiculous|crazy|out of your mind|are you serious|screaming at me|don'?t start with me|happy now|take it or leave it|are you kidding me|stupid|hell|damn|screw|hang up|double broker|scam)\b/i.test(text)) {
      out.broker_tone = 'RUDE';
    } else if (/\b(make it quick|hurry|in a rush|got another call|quick question|real quick|super busy|what'?s your number|give me a number)\b/i.test(text)) {
      out.broker_tone = 'RUSHED';
    } else if (/^(?:um+|uh+|hmm+|well|not sure|maybe)\b/i.test(text) && wordCount <= 8 && !/\d/.test(text)) {
      out.broker_tone = 'QUIET';
    } else if (/\b(how'?s your day|how are you|how you doing|busy morning|hope you'?re having|nice talking)\b/i.test(text)) {
      out.broker_tone = 'CHATTY';
    }

    // 0B. Posted age / escape dead-zone / appointment type
    const postedMatch = text.match(/\b(?:posted|sitting|on the board)\s+(?:for\s+)?(\d{1,2})\s*(?:hours?|hrs?)\b/i);
    if (postedMatch) {
      out.posted_hours_ago = Number(postedMatch[1]);
    } else if (/\b(?:posted|sitting)\s+since\s+yesterday\b/i.test(text)) {
      out.posted_hours_ago = 18;
    }
    if (/\b(?:stuck in|already empty in|sitting empty in)\s+(?:miami|florida|south florida|denver|vegas|phoenix)\b/i.test(text)) {
      out.truck_in_dead_zone = true;
    }
    if (/\b(fcfs|first come first serve)\b/i.test(text)) {
      out.appointment_type = 'FCFS';
    } else if (/\b(strict appointment|hard appointment|set appointment|appointment required|appt required)\b/i.test(text)) {
      out.appointment_type = 'Strict Appointment';
    }

    // 1. Equipment. Every mention is classified in its clause: negated
    // ("no reefers, only dry vans"), past ("used to run reefers", "sold
    // our flatbeds") and future-acquisition ("buying two reefers next
    // month, right now one dry van") mentions are NOT current fleet/load
    // equipment. Equipment words inside a company name ("Ortiz Reefer
    // Transport", "Dry Van Express") never pollute the fleet either.
    // Types beyond the 3-value rate enum (box/straight/sprinter/car
    // hauler/hopper/curtain/RGN/lowboy/hot shot) keep their own label in
    // equipment_list; a sprinter van is never reported as a dry van.
    {
      const COUNT_WORD =
        '(?:\\d{1,2}|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|a\\s+couple(?:\\s+of)?|couple(?:\\s+of)?|half\\s+a\\s+dozen|a\\s+dozen|dozen|a|an|both)';
      const LENGTH_WORD =
        '(?:(?:53|fifty[-\\s]?three|48|forty[-\\s]?eight|40|forty|26|twenty[-\\s]?six)[-\\s]?(?:foot|feet|ft|\')\\s+)?';
      const equipRe = new RegExp(
        `(?:\\b(${COUNT_WORD})\\s+)?${LENGTH_WORD}\\b(temperature[-\\s]controlled|temp[-\\s]controlled|temp\\s+control|refrigerated|reefers?(?:\\s+vans?)?|reverses?|stretch\\s+flatbeds?|flatbeds?|flat\\s*beds?|double[-\\s]drops?(?:\\s+trailers?)?|step\\s*decks?|stepdacks?|stepdex|conestogas?|curtainsides?(?:\\s+(?:vans?|trailers?))?|curtain[-\\s]sides?(?:\\s+vans?)?|hot\\s*shots?|rgns?|lowboys?|car\\s+haulers?|hopper(?:\\s+bottoms?)?|pneumatic(?:\\s+tankers?)?|tankers?|dump(?:\\s+trucks?|\\s+trailers?)?|power\\s+only(?:\\s+units?)?|sprinter(?:\\s+vans?|\\s+trucks?)?|box\\s+trucks?|straight\\s+trucks?|dry\\s*vans?|vans?)\\b(?:\\s+(?:trailers?|trucks?|units?))?`,
        'gi'
      );
      const keyOf = (noun: string): string =>
        /stretch/.test(noun)
          ? 'stretch_flatbed'
          : /double/.test(noun)
            ? 'double_drop'
            : /pneumatic/.test(noun)
              ? 'pneumatic_tanker'
              : /^dump/.test(noun)
                ? 'dump_truck'
                : /temperature|temp|refrigerated|reefer|reverse/.test(noun)
                  ? 'reefer'
          : /sprinter/.test(noun)
            ? 'sprinter_van'
            : /box\s+truck/.test(noun)
              ? 'box_truck'
              : /straight\s+truck/.test(noun)
                ? 'straight_truck'
                : /car\s+hauler/.test(noun)
                  ? 'car_hauler'
                  : /hopper/.test(noun)
                    ? 'hopper_bottom'
                    : /curtain/.test(noun)
                      ? 'curtain_side'
                      : /rgn/.test(noun)
                        ? 'rgn'
                        : /lowboy/.test(noun)
                          ? 'lowboy'
                          : /hot\s*shot/.test(noun)
                            ? 'hotshot'
                            : /step\s*deck|stepdack|stepdex/.test(noun)
                              ? 'step_deck'
                              : /conestoga/.test(noun)
                                ? 'conestoga'
                                : /tanker/.test(noun)
                                  ? 'tanker'
                                  : /power\s+only/.test(noun)
                                    ? 'power_only'
                                    : /van/.test(noun)
                                      ? 'dry_van'
                                      : 'flatbed';
      const countOf = (tok?: string): number | undefined => {
        if (!tok) return undefined;
        const t = tok.toLowerCase().replace(/\s+/g, ' ').trim();
        if (/^\d+$/.test(t)) {
          const n = Number(t);
          return n >= 1 && n <= 500 ? n : undefined;
        }
        if (t === 'a' || t === 'an') return 1;
        if (t === 'both') return 2;
        if (/couple/.test(t)) return 2;
        if (t === 'half a dozen') return 6;
        if (/dozen/.test(t)) return 12;
        const n = ONES[t] ?? TENS[t];
        return n !== undefined && n >= 1 ? n : undefined;
      };
      // Company-name spans: equipment inside one is a name, not a fleet.
      const companySpans: Array<[number, number]> = [];
      for (const cm of text.matchAll(
        /\b(?:[A-Z][A-Za-z0-9&'-]+\s+){0,3}(?:[Ll]ogistics|[Ff]reight|[Tt]ransport(?:ation)?|[Tt]rucking|[Hh]auling|[Hh]eavy\s+[Hh]aul|[Hh]aul|[Bb]rokerage|[Ss]olutions|[Ee]xpress|[Cc]arriers?|[Ll]ines|[Ss]hipping|[Gg]roup|[Pp]artners|[Ss]upply|[Ss]ervices|(?:[Hh]otshot|[Ff]latbed|[Rr]eefer|[Ss]tep\s+[Dd]eck|[Dd]ry\s+[Vv]an|[Cc]onestoga|[Hh]opper|[Tt]anker)(?:\s+and\s+(?:[Hh]otshot|[Ff]latbed|[Rr]eefer|[Ss]tep\s+[Dd]eck|[Dd]ry\s+[Vv]an|[Cc]onestoga|[Hh]opper|[Tt]anker))?(?=\s+(?:out\s+of|based\s+in)\b))\b/g
      )) {
        companySpans.push([cm.index ?? 0, (cm.index ?? 0) + cm[0].length]);
      }
      // Commodity+equipment company name ("Brenner grain and reefer out
      // of Salina", "Brenner Grain and Reefer, Salina Kansas"): the
      // equipment word is part of the name, never fleet equipment. The
      // surname must be capitalized and not a verb/pronoun, so a loads
      // phrase ("we run grain and reefer loads") is never a span.
      for (const cm of text.matchAll(
        new RegExp(
          `\\b(?!(?:[Ww]e|[Ii]|[Rr]un|[Rr]unning|[Hh]aul(?:ing)?|[Hh]ave|[Gg]ot|[Oo]wn|[Oo]perate)\\b)[A-Z][A-Za-z0-9&'-]+\\s+(?:[A-Z][A-Za-z0-9&'-]+\\s+)?${CO_NAME_TAIL_CI}(?=\\s+(?:out\\s+of|based\\s+in)\\b|\\s*,\\s*[A-Z][a-z]+(?:\\s+(?:[A-Z][a-z]+|[A-Z]{2}))?\\s*(?:[.!?]|$)|\\s*[.!?](?:\\s|$))`,
          'g'
        )
      )) {
        companySpans.push([cm.index ?? 0, (cm.index ?? 0) + cm[0].length]);
      }
      const clauseBefore = (idx: number): string => {
        const start =
          Math.max(
            text.lastIndexOf('.', idx - 1),
            text.lastIndexOf('!', idx - 1),
            text.lastIndexOf('?', idx - 1),
            text.lastIndexOf(';', idx - 1),
            text.lastIndexOf('\n', idx - 1)
          ) + 1;
        return text.slice(start, idx);
      };
      // The segment of the clause that governs THIS mention: text after
      // the last reset word (only/just/now/but/right now) or comma that
      // starts a fresh equipment phrase.
      const governingBefore = (idx: number): string => {
        let before = clauseBefore(idx);
        const reset = before.match(
          /^.*\b(?:only|just|right\s+now|now|but|currently|today)\b[^.!?\n]*$/i
        );
        if (reset && /\b(?:only|just|right\s+now|currently)\b/i.test(before)) {
          const cut = Math.max(
            before.toLowerCase().lastIndexOf('only'),
            before.toLowerCase().lastIndexOf('just'),
            before.toLowerCase().lastIndexOf('right now'),
            before.toLowerCase().lastIndexOf('currently')
          );
          if (cut >= 0) before = before.slice(cut);
        }
        return before;
      };
      const list: Array<{ equipment: string; count?: number }> = [];
      let firstEnum: EquipmentKey | undefined;
      for (const m of text.matchAll(equipRe)) {
        const noun = m[2].toLowerCase();
        const matchIdx = m.index ?? 0;
        const nounIdx = matchIdx + m[0].toLowerCase().lastIndexOf(noun);
        if (/^reverses?$/.test(noun) && !isReverseReeferAt(text, nounIdx, noun.length)) continue;
        // Bare "van" needs equipment context (not "vanilla", not a name).
        const before = governingBefore(matchIdx);
        const after = text.slice(matchIdx + m[0].length, matchIdx + m[0].length + 48);
        // Company pollution: inside a company span with no count of its own.
        if (
          !m[1] &&
          companySpans.some(([s, e]) => nounIdx >= s && nounIdx < e) &&
          !/\b(?:run|running|have|has|got|own|operate|need|want|book|find|only|both|all)\s+(?:\w+\s+)?$/i.test(before)
        ) {
          continue;
        }
        // Negated mention: "no reefers", "don't run flatbeds", "not a
        // reefer", "never dry vans", "no longer reefers".
        if (
          /\b(?:no|not|never|none|don'?t|do\s+not|doesn'?t|won'?t|will\s+not|no\s+longer|without)\b[^.!?\n,;]{0,40}$/i.test(before) &&
          !/\b(?:only|just)\b[^.!?\n,;]{0,24}$/i.test(before)
        ) {
          continue;
        }
        if (/^\s*(?:\?|no\b|nope\b)/i.test(after) && /\b(?:do\s+you|have\s+you|any)\b/i.test(before)) continue;
        // Sold-change: mentions before "sold" in the same sentence are the
        // OLD fleet ("had four reefers but sold two, now two reefers...").
        {
          const sentEnd = text.slice(matchIdx).search(/[.!?\n]/);
          const sentRest = sentEnd >= 0 ? text.slice(matchIdx, matchIdx + sentEnd) : text.slice(matchIdx);
          if (/\bsold\b/i.test(sentRest) && /\bnow\b/i.test(sentRest)) continue;
          if (/\bhad\b[^.!?\n,;]{0,24}$/i.test(before) && /\b(?:sold|now)\b/i.test(sentRest)) continue;
        }
        // Past fleet: "used to run reefers", "sold our flatbeds last
        // year", "previously reefers", "had reefers before".
        if (
          (/\b(?:used\s+to|previously|formerly|in\s+the\s+past|sold|got\s+rid\s+of|gave\s+up|no\s+longer\s+(?:run|have|own)|last\s+(?:year|month)\s+(?:we\s+)?(?:had|ran|owned))\b[^.!?\n]{0,48}$/i.test(before) ||
          /\b(?:sold|got\s+rid\s+of)\b[^.!?\n]{0,24}$/i.test(before)) &&
          !/\bnow\b[^.!?\n,;]{0,24}$/i.test(before)
        ) {
          continue;
        }
        // Future acquisition: "buying/adding/getting two reefers next
        // month", "will have reefers soon", "planning to buy a flatbed".
        if (
          /\b(?:buying|adding|getting|ordering|purchasing|planning\s+to\s+(?:buy|add|get)|going\s+to\s+(?:buy|add|get)|will\s+(?:have|run|add|buy|get)|next\s+(?:month|year|spring|summer|fall|winter)\b[^.!?\n]{0,24}|soon\s+(?:we|i)|in\s+the\s+future)\b[^.!?\n]{0,48}$/i.test(before) &&
          !/\b(?:right\s+now|currently|today|only|just)\b[^.!?\n,;]{0,24}$/i.test(before)
        ) {
          continue;
        }
        // Asking us to FIND loads of a type is not owning that type.
        if (/\b(?:find|book|get)\s+(?:me|us)\b[^.!?\n]{0,24}$/i.test(before)) continue;
        const key = keyOf(noun);
        let count = countOf(m[1]);
        // "both trucks are dry vans" / "both are reefers": count rides
        // before the noun phrase, not directly before the noun.
        if (count === undefined && /\bboth\b[^.!?\n,;]{0,32}$/i.test(before)) count = 2;
        if (count === undefined && /\b(?:a\s+couple|couple)\b[^.!?\n,;]{0,24}$/i.test(before)) count = 2;
        if (count === undefined && /\bhalf\s+a\s+dozen\b[^.!?\n,;]{0,24}$/i.test(before)) count = 6;
        else if (count === undefined && /\b(?:a\s+)?dozen\b[^.!?\n,;]{0,24}$/i.test(before)) count = 12;
        const existing = list.find((e) => e.equipment === key);
        if (!existing) {
          list.push(count !== undefined ? { equipment: key, count } : { equipment: key });
        } else if (count !== undefined) {
          existing.count = existing.count !== undefined ? Math.max(existing.count, count) : count;
        }
        if (!firstEnum) {
          if (key === 'reefer') firstEnum = 'reefer';
          else if (key === 'dry_van') firstEnum = 'dry_van';
          else if (['flatbed', 'step_deck', 'conestoga', 'hotshot', 'curtain_side', 'rgn', 'lowboy', 'car_hauler', 'stretch_flatbed', 'double_drop'].includes(key)) firstEnum = 'flatbed';
        }
      }
      // "power only, two tractors, plus one box truck": tractor count is
      // the power-only count, so trucks total 2 + 1, never just the box.
      {
        const po = list.find((e) => e.equipment === 'power_only');
        if (po && po.count === undefined) {
          const tr = text.match(/\b(\d{1,2}|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|twenty)\s+(?:tractors?|power\s+units?)\b/i);
          if (tr) po.count = countOf(tr[1].toLowerCase());
        }
      }
      if (list.length > 0) {
        out.equipment_list = list;
        if (firstEnum) out.equipment = firstEnum;
      } else if (
        /\b(?:frozen|produce)\b/i.test(text) &&
        !/\b(?:no|not|never|used\s+to|sold)\b[^.!?\n]{0,32}\b(?:frozen|produce)\b/i.test(text)
      ) {
        // Cargo-only inference, never from a negated/past mention.
        out.equipment = 'reefer';
        out.equipment_list = [{ equipment: 'reefer' }];
      } else if (/\b(?:need|needs|required|must|with)\b[^.!?\n]{0,24}\btarps?\b/i.test(text) && !/\b(?:no|not|never|without)\s+(?:a\s+)?tarps?\b/i.test(text)) {
        out.equipment = 'flatbed';
        out.equipment_list = [{ equipment: 'flatbed' }];
      }
    }

    // 2. Broker Name & Company (handles full intros, "Jake here with X", "Karen, Apex Transport.", and keyword companies)
    const CO_SUFFIX_PATTERN =
      '(?:cold\s+chain|logistics|freight|transport(?:ation)?|trucking|hauling|heavy\s+haul|haul|brokerage|solutions|express|carriers?|lines|shipping|group|partners|supply|services|tql|coyote|robinson|ch robinson|landstar|echo|schneider|jb hunt|xpo|rxo|uber freight|nolan|ntg|arrive)';
    const CO_WORD = "(?:Co\\.|Inc\\.|Ltd\\.|[A-Za-z0-9&'-]+)";
    // Full-name capture + merge: "Carla Mendez with ..." must keep BOTH names.
    // A later surname-only capture ("Mendez with <company>") upgrades/merges
    // into the full name instead of replacing or losing the first name.
    const NAME_REJECT = new Set([
      ...NON_NAME_WORDS,
      'um','uh','er','ah','yeah','yes','okay','ok','right','well','so','hey','hi','hello','with', 'from', 'at', 'speaking', 'calling', 'over', 'here', 'one', 'two', 'three',
      'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'truck', 'trucks', 'load',
      'loads', 'freight', 'logistics', 'transport', 'transportation', 'trucking', 'hauling',
      'brokerage', 'solutions', 'express', 'carrier', 'carriers', 'lines', 'shipping',
      'group', 'partners', 'supply', 'services', 'reefers', 'flatbeds', 'vans',
      'is', 'am', 'are', 'was', 'this', 'that', 'the', 'hi', 'hey', 'hello', 'name',
      // Imperative/pronoun fragments are never a name ("Keep it at minus ten degrees").
      'correction','not','it', "it's", 'its', 'keep', 'keeping', 'set', 'setting', 'run', 'running', 'hold', 'holding',
      'make', 'making', 'put', 'leave', 'leaving', 'minus', 'plus', 'degree', 'degrees',
      'send','sending','call','calling','think','thinking','details','detail','tonight','tomorrow','actually','wait','sorry','plain','simple','hear','listen',
      // Imperative adjective phrases are never a name: "Be honest with me" (Test 31).
      'eta','be','honest','straight','careful','serious','patient','quiet','calm','me','us','him','her','them','you','my','your','deal','booked','agreed','confirmed','final','fifteen','hundred','thousand','dollars',
    ]);
    const titleName = (raw: string): string | null => {
      const words = raw.trim().replace(/,/g, ' ').split(/\s+/).filter(Boolean);
      // "It's Carla" / "This is Carla" fragments: the pronoun is never
      // part of the name (problem-mode "It's Carla with Blue Mesa
      // Freight" stored the name as "It's Carla").
      while (words.length > 1 && /^(?:it'?s|this|that)$/i.test(words[0])) words.shift();
      while (words.length > 1 && /^(?:here|over|calling|speaking)$/i.test(words[words.length - 1])) {
        words.pop();
      }
      // Generational suffix rides along: "Dallas Reed Jr." / "Reed, Jr."
      let suffix = '';
      if (words.length >= 3 && /^(?:jr|sr|ii|iii|iv)\.?$/i.test(words[words.length - 1])) {
        const suf = words.pop()!.replace(/\.$/, '');
        suffix = /^(?:jr|sr)$/i.test(suf) ? ` ${suf[0].toUpperCase()}${suf[1].toLowerCase()}.` : ` ${suf.toUpperCase()}`;
      }
      if (words.length === 0 || words.length > 2) return null;
      const badWord = (w: string, i: number): boolean => {
        const lw = w.toLowerCase();
        if (US_STATE_NAMES.has(lw)) return true;
        if (!NAME_REJECT.has(lw)) return false;
        // City first names are real names in an intro: "Dallas Reed",
        // "Austin Cole", "Denver Ruiz" — allowed only as the first of
        // two name words whose surname is not a place/state.
        const cityFirst = new Set(['dallas','austin','denver','phoenix','houston','memphis','nashville','charlotte','savannah','orlando','tampa','seattle','detroit','columbus','indianapolis','louisville','jacksonville','knoxville','atlanta','miami','chicago','philadelphia','omaha']);
        return !(i === 0 && words.length === 2 && cityFirst.has(lw) && !US_STATE_NAMES.has(words[1].toLowerCase()));
      };
      if (words.some((w, i) => badWord(w, i))) return null;
      const titleWord = (w: string): string =>
        w.split('-').map((part) =>
          part.split("'").map((seg, si) =>
            seg ? seg.charAt(0).toUpperCase() + seg.slice(1).toLowerCase() : seg
          ).join("'")
        ).join('-');
      return words.map(titleWord).join(' ') + suffix;
    };
    const mergeName = (raw: string): void => {
      const cand = titleName(raw);
      if (!cand) return;
      const existing = out.broker_name;
      if (!existing) {
        out.broker_name = cand;
      } else if (!existing.includes(' ') && cand.includes(' ') && cand.split(' ').includes(existing)) {
        out.broker_name = cand; // single name upgraded to full name
      }
      // Existing full name is never downgraded by a later single-word capture.
    };
    // Intro lock: once a name is captured, a later fragment may only supply
    // the company if its name candidate is that same person (or a fuller /
    // shorter form of it). A different or invalid candidate supplies nothing,
    // so later sentences can never overwrite or pair with the locked intro.
    const nameCompatible = (raw: string): boolean => {
      const cand = titleName(raw);
      if (!cand) return false;
      const existing = out.broker_name;
      if (!existing || cand === existing) return true;
      return cand.split(' ').includes(existing) || existing.split(' ').includes(cand);
    };
    // Spelling correction: "spelling is D-E-L-G-A-D-O, Delgado, not
    // Delgato" / "that's S-M-I-T-H, Smith, not Smyth". The caller
    // replaces the wrong token in the stored name/company.
    {
      const spell = text.match(
        /(?<![A-Za-z'])([A-Za-z](?:-[A-Za-z]){2,14}|[A-Za-z](?: [A-Za-z]){2,14})(?![A-Za-z])(?:\s*,?\s*(?:that'?s\s+|is\s+)?([A-Z][a-z]{1,20}))?(?:\s*,?\s*not\s+([A-Z][a-z]{1,20}))?/i
      );
      if (spell && /\b(?:spelling|spelled|spell|that'?s|correction)\b/i.test(text.slice(Math.max(0, (spell.index ?? 0) - 40), (spell.index ?? 0) + spell[0].length + 8))) {
        const letters = spell[1].replace(/[-\s]/g, '');
        const correct = letters.charAt(0).toUpperCase() + letters.slice(1).toLowerCase();
        out.spelling_correction = { correct, wrong: spell[3] || undefined };
        out.is_correction = true;
      }
    }
    // Company correction wins over every intro pattern: "company is
    // Ortiz Freight Lines, not Ortiz Transport" / "not Reed Freight,
    // it's Reed Logistics Group" (never parsed as a person name).
    {
      const coTitle = (raw: string): string =>
        raw.trim().replace(/\s+/g, ' ').split(' ').map((w) =>
          /^(?:jr|sr)\.?$/i.test(w) ? w : w.charAt(0).toUpperCase() + w.slice(1).toLowerCase()
        ).join(' ');
      const coCorr =
        text.match(/\bcompany(?:\s+name)?\s+is\s+([A-Za-z0-9&'-]+(?:\s+[A-Za-z0-9&'-]+){0,3}?)(?=\s*,?\s+not\b|[,.!?]|$)/i) ||
        text.match(/\bnot\s+([A-Za-z0-9&'-]+(?:\s+[A-Za-z0-9&'-]+){0,3}?\s+(?:logistics|freight|transport(?:ation)?|trucking|hauling|haul|brokerage|solutions|express|carriers?|lines|shipping|group|partners|supply|services))\s*,\s*(?:it'?s|it is|we'?re|we are)\s+([A-Za-z0-9&'-]+(?:\s+[A-Za-z0-9&'-]+){0,3}?)(?=[,.!?]|$)/i);
      if (coCorr) {
        const corrected = coCorr[2] && /\bnot\b/i.test(coCorr[0].slice(0, 4)) ? coCorr[2] : coCorr[1];
        if (corrected && isValidCompany(corrected)) {
          out.broker_company = coTitle(corrected);
          out.broker_company_correction = true;
          out.is_correction = true;
        }
      }
    }
    // Explicit name forms the 2-word patterns truncate: 3-4 word names
    // ("Jose Luis Hernandez Garcia"), name-comma-company ("Olga Petrova,
    // Petrova Freight"), and a city-word single name ("Dallas here,
    // Dallas Freight Lines").
    {
      const multi = text.match(/\b(?:this is|my name is|i'?m|i am)\s+([A-Z][a-z]+(?:\s+[A-Z][a-z]+){2,3})\s*(?:,|\s+with\b|\s+from\b)/);
      if (multi && !/\b(?:logistics|freight|transport|trucking|lines|carriers?)\b/i.test(multi[1])) {
        out.broker_name = multi[1].trim();
      } else {
        const commaCo = text.match(/(?:^|[.!?]\s+|\b(?:hi|hey|hello|yeah|yes|hola)[,.!]?\s+|\b(?:this is|i am|i'm|my name is)\s+)([A-Z][a-z]+\s+[A-Z][a-z]+)\s*,\s*([A-Z][A-Za-z0-9&]*(?:\s+[A-Za-z0-9&]+){0,3}?\s+(?:logistics|freight|transport(?:ation)?|trucking|hauling|lines|carriers?|express|group)(?:\s+(?:lines|group))?)\b/i);
        if (commaCo && titleName(commaCo[1]) && isValidCompany(commaCo[2])) {
          out.broker_name = titleName(commaCo[1])!;
          if (!out.broker_company) out.broker_company = commaCo[2].trim();
        } else {
          const hereSingle = text.match(/(?:^|[.!?]\s+|\b(?:hi|hey|hello|yeah|yes)[,.!]?\s+)([A-Z][a-z]+)\s+here\s*,\s*([A-Z][A-Za-z0-9&]*(?:\s+[A-Za-z0-9&]+){0,3}?\s+(?:logistics|freight|transport(?:ation)?|trucking|hauling|lines|carriers?|express|group)(?:\s+(?:lines|group))?)\b/i);
          if (hereSingle && isValidCompany(hereSingle[2]) && !/^(?:this|that|the|we|i|it|deal|okay|yes|yeah)$/i.test(hereSingle[1])) {
            out.broker_name = hereSingle[1].charAt(0).toUpperCase() + hereSingle[1].slice(1).toLowerCase();
            if (!out.broker_company) out.broker_company = hereSingle[2].trim();
          }
        }
      }
    }
    const fullNameIntro =
      text.match(
        /\b(?:this is|my name is|my name'?s|name'?s|name is|i'?m|i am)\s+([A-Z][a-z]{1,15}(?:[-'][A-Z]?[a-z]{1,15})?)\s+([A-Z][a-z]{1,15}(?:[-'][A-Z]?[a-z]{1,15})?)(\s*,?\s*(?:jr|sr|ii|iii|iv)\.?)?(?=\s+(?:with|from|at|here|calling|speaking|over)\b|\s*[,.;!?]|$)/i
      ) ||
      text.match(
        /(?:^|[.!?]\s+|\b(?:hi|hey|hello|yeah|yes|hola)[,.!]?\s+)([A-Z][a-z]{1,15}(?:[-'][A-Z]?[a-z]{1,15})?)\s+([A-Z][a-z]{1,15}(?:[-'][A-Z]?[a-z]{1,15})?)\s+(?:(?:over\s+here|here|over|calling|speaking)\s+)?(?:with|from|at)\s+\S+/i
      );
    if (fullNameIntro) {
      mergeName(`${fullNameIntro[1]} ${fullNameIntro[2]}${fullNameIntro[3] || ''}`);
    }
    const selfIntro = text.match(
      /\b(?:this is|my name is|my name'?s|name'?s|name is|i'?m|i am)\s+([A-Z][a-z]{1,15}(?:[-'][A-Z]?[a-z]{1,15})?(?:\s+[A-Z][a-z]{1,15}(?:[-'][A-Z]?[a-z]{1,15})?)?)(?:\s+(?:(?:over\s+here|here|over|calling|speaking)\s+)?(?:with|from|at)\s+([A-Za-z0-9&'\s-]{2,48}?))?(?=\s+(?:out\s+of|based\s+in|i\s+run|i\s+own|over|here|again|calling|speaking)\b|[,.!?]|$)/i
    );
    if (selfIntro) {
      const selfCompatible = nameCompatible(selfIntro[1].trim());
      mergeName(selfIntro[1].trim());
      if (selfCompatible && !out.broker_company && selfIntro[2] && isValidCompany(selfIntro[2])) {
        out.broker_company = selfIntro[2].trim().replace(/[,.]$/, '');
      }
    }
    if (!out.broker_name || !out.broker_company) {
      const hereComma = text.match(/(?:^|[.!?]\s+|\b(?:[Hh]i|[Hh]ey|[Hh]ello)[,.!]?\s+)([A-Z][a-z]{1,15}(?:[-'][A-Z]?[a-z]{1,15})?\s+[A-Z][a-z]{1,15}(?:[-'][A-Z]?[a-z]{1,15})?)\s+here\s*,\s*([A-Z][A-Za-z0-9&]*(?:\s+[A-Za-z0-9&]+){0,3})/);
      if (hereComma && nameCompatible(hereComma[1])) {
        mergeName(hereComma[1]);
        if (!out.broker_company && isValidCompany(hereComma[2])) out.broker_company = hereComma[2].trim().replace(/[,.]$/,'');
      }
    }
    // "Marcus Webb here. Webb Line Transport out of Amarillo." — name-here
    // sentence followed by company sentence (STT may lowercase suffixes).
    if (!out.broker_name || !out.broker_company) {
      const hereSentence = text.match(/(?:^|[.!?]\s+|\b(?:yeah|yes|hi|hey|hello)[,.!]?\s+)([A-Z][a-z]{1,15}(?:[-'][A-Z]?[a-z]{1,15})?\s+[A-Z][a-z]{1,15}(?:[-'][A-Z]?[a-z]{1,15})?)\s+here\s*[.!?]+\s+([A-Za-z0-9&]+(?:\s+[A-Za-z0-9&]+){0,3}?\s+(?:logistics|freight|transport(?:ation)?|trucking|hauling|heavy\s+haul|haul|brokerage|solutions|express|carriers?|lines|shipping|group|partners|supply|services))\b/i);
      if (hereSentence && nameCompatible(hereSentence[1])) {
        mergeName(hereSentence[1]);
        if (!out.broker_company && isValidCompany(hereSentence[2])) {
          out.broker_company = hereSentence[2].trim().replace(/\b\w/g, (c) => c.toUpperCase()).replace(/\bLine\b/, 'Line');
        }
      } else if (!out.broker_name) {
        const hereOnly = text.match(/(?:^|[.!?]\s+|\b(?:yeah|yes|hi|hey|hello)[,.!]?\s+)([A-Z][a-z]{1,15}(?:[-'][A-Z]?[a-z]{1,15})?\s+[A-Z][a-z]{1,15}(?:[-'][A-Z]?[a-z]{1,15})?)\s+here\s*[.!?]/);
        if (hereOnly) mergeName(hereOnly[1]);
      }
    }
    if (!out.broker_name) {
      const bareSelfIntro = text.match(/\b(?:this is|my name is|my name'?s|name'?s|name is|i'?m|i am)\s+([A-Z][a-z]{1,15}(?:[-'][A-Z]?[a-z]{1,15})?)\b/);
      if (bareSelfIntro) mergeName(bareSelfIntro[1]);
    }

    // Pattern C FIRST: Short comma/dash intro ("Karen, Apex Transport." / "Sara, Summit Logistics." / "Victor - Titan Express").
    // It must lock before Pattern B scans later sentences, where a fragment
    // like "Keep it at minus ten degrees." otherwise parses as name+at+company
    // and blocks the real intro. Rejected candidates are skipped, not fatal.
    if (!out.broker_name || !out.broker_company) {
      const commaIntroRe = new RegExp(
        `(?:^|[.!?]\\s+|\\b(?:hi|hey|hello|yeah|yes|hola)[,.!]?\\s+)([A-Z][a-z]{1,15}(?:[-'][A-Z]?[a-z]{1,15})?(?:\\s+[A-Z][a-z]{1,15}(?:[-'][A-Z]?[a-z]{1,15})?)?)\\s*[,\\u2013\\u2014-]\\s*([A-Z][A-Za-z0-9&]*(?:\\s+${CO_WORD}){0,3})\\s*(?:[.,!?\\n]|$)`,
        'gi'
      );
      for (const commaIntro of text.matchAll(commaIntroRe)) {
        const candName = commaIntro[1].trim();
        const candCo = commaIntro[2].trim().replace(/[,.]$/, '');
        const looksLikeCity = Boolean(this.locationEngine.findMarketInText(`${candName}, ${candCo}`));
        const looksLikeSentence = /\b(?:this is|my name|i am|i'm|we are|send|give|what|where|when|how|let|take|have|own|need)\b/i.test(candCo);
        if (
          !looksLikeCity &&
          !looksLikeSentence &&
          nameCompatible(candName) &&
          isValidCompany(candCo) &&
          (new RegExp(`\\b${CO_SUFFIX_PATTERN}\\b`, 'i').test(candCo) || !US_STATE_NAMES.has(candCo.toLowerCase()))
        ) {
          mergeName(candName);
          if (!out.broker_company) {
            out.broker_company = candCo;
          }
          break; // intro locked; later fragments never overwrite it
        }
      }
    }

    // Pattern B: "<Name> over at / over here at / here with/from/at <Company>" or "<Name> calling/speaking with/from/at <Company>"
    // Scan every candidate: an invalid/incompatible fragment (e.g. "Keep it
    // at minus ten degrees") is skipped and supplies neither name nor company.
    if (!out.broker_name || !out.broker_company) {
      const nameHereWithRe = new RegExp(
        `(?:^|[.!?]\\s+|\\b(?:hi|hey|hello|yeah|yes|hola)[,.!]?\\s+)([A-Z][a-z]{1,15}(?:[-'][A-Z]?[a-z]{1,15})?(?:\\s+[A-Z][a-z]{1,15}(?:[-'][A-Z]?[a-z]{1,15})?)?)\\s+(?:(?:over\\s+here|here|over|calling|speaking)\\s+)?(?:with|from|at)\\s+([A-Z][A-Za-z0-9&]*(?:\\s+${CO_WORD}){0,3})(?=\\s+(?:out\\s+of|based\\s+in|and\\s+(?:we|i)\\s+(?:run|have|operate|own)|i\\s+have|i\\s+got|we\\s+have|got\\s+a|looking|calling|referral|reefer|dry|flatbed)\\b|[.,!?\\n]|$)`,
        'gi'
      );
      for (const nameHereWith of text.matchAll(nameHereWithRe)) {
        if (!nameCompatible(nameHereWith[1])) continue;
        // "Be honest with me" is an imperative, not an intro: when the
        // company side is invalid (pronoun/fragment), the name side is
        // not a person either — skip the whole candidate (Test 31).
        if (!isValidCompany(nameHereWith[2])) continue;
        mergeName(nameHereWith[1]);
        if (!out.broker_company) {
          out.broker_company = nameHereWith[2].trim().replace(/[,.]$/, '');
        }
        break; // intro locked; later fragments never overwrite it
      }
    }

    if (!out.broker_name || !out.broker_name.includes(' ')) {
      const nameFromKnownCo = text.match(
        new RegExp(
          `\\b(?:([A-Za-z][A-Za-z'-]{1,15})\\s+)?([A-Za-z][A-Za-z'-]{1,15})\\s+(?:(?:over\\s+here|here|over|calling|speaking)\\s+)?(?:with|from|at)\\s+((?:${CO_WORD}\\s+){0,3}${CO_SUFFIX_PATTERN})\\b`,
          'i'
        )
      );
      if (nameFromKnownCo) {
        // Two captured words = full name; one word merges without downgrading.
        // Intro lock: a fragment naming someone else supplies neither name
        // nor company once an intro name is already captured.
        const candName =
          nameFromKnownCo[1] && titleName(`${nameFromKnownCo[1]} ${nameFromKnownCo[2]}`)
            ? `${nameFromKnownCo[1]} ${nameFromKnownCo[2]}`
            : nameFromKnownCo[2];
        if (nameCompatible(candName)) {
          mergeName(candName);
          if (!out.broker_company && isValidCompany(nameFromKnownCo[3])) {
            out.broker_company = nameFromKnownCo[3].trim().replace(/[,.]$/, '');
          }
        }
      }
    }

    // "<Name> here. <Company> heavy haul out of <City>." — company as its
    // own sentence after the intro, suffix may be lowercase STT. Also
    // suffix-less commodity/equipment names: "This is Walter Brenner.
    // Brenner grain and reefer out of Salina, Kansas." (Test 32).
    if (!out.broker_company && out.broker_name) {
      const coSentence = text.match(
        new RegExp(
          `(?:^|[.!?]\\s+)([A-Za-z0-9&]+(?:\\s+[A-Za-z0-9&]+){0,3}?\\s+(?:heavy\\s+haul|haul|hauling|logistics|freight|transport(?:ation)?|trucking|brokerage|solutions|express|carriers?|lines|shipping|group|partners|supply|services|${CO_NAME_TAIL}))\\s+(?:out\\s+of|based\\s+in)\\b`,
          'i'
        )
      );
      if (coSentence && !/\b(?:with|from|at|this is)\b/i.test(coSentence[1]) && isValidCompany(coSentence[1])) {
        out.broker_company = coSentence[1].trim().split(' ').map((w, i) => (i > 0 && /^and$/i.test(w) ? 'and' : w.charAt(0).toUpperCase() + w.slice(1).toLowerCase())).join(' ');
      }
    }
    if (!out.broker_company) {
      // Suffix company ("with Blue Mesa Freight") or suffix-less
      // commodity/equipment company ("with Brenner Grain and Reefer
      // out of Salina", Test 32 — Pattern B cannot anchor after
      // "This is <full name> with ...").
      const compMatch =
        text.match(
          new RegExp(`\\b(?:with|from|at)\\s+((?:${CO_WORD}\\s+){0,3}${CO_SUFFIX_PATTERN})\\b`, 'i')
        ) ||
        text.match(
          new RegExp(`\\b(?:with|from|at)\\s+((?:${CO_WORD}\\s+){1,3}${CO_NAME_TAIL})(?=\\s+(?:out\\s+of|based\\s+in)\\b|[.,!?\\n]|$)`, 'i')
        );
      if (compMatch && isValidCompany(compMatch[1])) {
        // Intro lock: "John with Summit Express" later in the turn must not
        // pair John's company with an already-locked different intro name.
        const before = text.slice(0, compMatch.index ?? 0);
        const namedBefore = before.match(
          /(?:^|[.!?]\s+|\s)([A-Z][a-z]{1,15}(?:[-'][A-Z]?[a-z]{1,15})?(?:\s+[A-Z][a-z]{1,15}(?:[-'][A-Z]?[a-z]{1,15})?)?)\s+(?:(?:over\s+here|here|over|calling|speaking)\s+)?$/
        );
        const namedOtherPerson =
          namedBefore !== null &&
          titleName(namedBefore[1]) !== null &&
          !nameCompatible(namedBefore[1]);
        if (!namedOtherPerson) {
          // Title-case only STT-lowercase words ("brenner grain and
          // reefer"); verbatim casing otherwise ("TQL", "JB Hunt").
          out.broker_company = compMatch[1]
            .trim()
            .split(' ')
            .map((w, i) =>
              i > 0 && /^and$/i.test(w)
                ? 'and'
                : w === w.toLowerCase()
                  ? w.charAt(0).toUpperCase() + w.slice(1)
                  : w
            )
            .join(' ');
        }
      }
    }

    // Bare company phrase: "Delgado Transport, El Paso." / "..., Mitchell
    // Transport." — a capitalized suffix phrase standing on its own is
    // the company even without with/from/at.
    if (!out.broker_company) {
      for (const bareCo of text.matchAll(
        new RegExp(
          `(?:^|[.!?]\\s+|,\\s*)(?![Ww]ith\\b|[Ff]rom\\b)([A-Z][A-Za-z0-9&'-]+(?:\\s+(?![Ww]ith\\b|[Ff]rom\\b|[Aa]t\\b)[A-Za-z0-9&'-]+){0,3}?\\s+(?:heavy\\s+haul|haul|hauling|logistics|freight|transport(?:ation)?|trucking|brokerage|solutions|express|carriers?|lines|shipping|group|partners|supply|services|${CO_NAME_TAIL}))(?=\\s*(?:[.,!?]|$|\\bout\\s+of\\b|\\bbased\\b|\\bhere\\b|\\bspeaking\\b|\\bcalling\\b))`,
          'gi'
        )
      )) {
        const cand = bareCo[1].trim();
        if (!isValidCompany(cand)) continue;
        if (/^(?:this|that|the|we|i|my|our|and|one|two|three|four|five|six)\b/i.test(cand)) continue;
        out.broker_company = cand
          .split(' ')
          .map((w, i) => (i > 0 && /^and$/i.test(w) ? 'and' : w.charAt(0).toUpperCase() + w.slice(1).toLowerCase()))
          .join(' ');
        break;
      }
    }

    // Company-first intros (problem mode especially): "Blue Mesa
    // Freight, Carla Mendez speaking." / "Phoenix Freight Lines, Ray
    // Sandoval here." / "Phoenix Freight Lines here, this is Ray
    // Sandoval." — company AND name, neither field left blank/garbage.
    // Also "the driver for Santos Transport" / "driver with X here".
    {
      const coFirst = text.match(
        new RegExp(
          `(?:^|[.!?]\\s+)([A-Z][A-Za-z0-9&'-]+(?:\\s+[A-Za-z0-9&'-]+){0,3}?\\s+(?:logistics|freight|transport(?:ation)?|trucking|hauling|lines|carriers?|express|group)(?:\\s+(?:lines|group))?)\\s*(?:,|\\s+here\\b)\\s*(?:this is\\s+)?([A-Z][a-z]{1,15}(?:\\s+[A-Z][a-z]{1,15})?)\\s+(?:speaking|here|calling)\\b`,
          'i'
        )
      );
      if (coFirst && isValidCompany(coFirst[1])) {
        if (!out.broker_company) out.broker_company = coFirst[1].trim();
        if (!out.broker_name) mergeName(coFirst[2].trim());
      }
      if (!out.broker_company) {
        const driverFor = text.match(
          new RegExp(
            `\\bdriver\\s+(?:for|with|from)\\s+((?:${CO_WORD}\\s+){0,3}${CO_SUFFIX_PATTERN})\\b`,
            'i'
          )
        );
        if (driverFor && isValidCompany(driverFor[1])) {
          out.broker_company = driverFor[1].trim();
        }
      }
      if (!out.broker_name) {
        const nameSpeaking = text.match(
          /(?:^|[.!?]\s+|,\s*)([A-Z][a-z]{1,15}\s+[A-Z][a-z]{1,15})\s+(?:speaking|here)\b/
        );
        if (nameSpeaking) mergeName(nameSpeaking[1]);
      }
    }

    // Company/name words must never match city aliases: "Blue Mesa Freight"
    // is a company, not Mesa->Phoenix. Strip the extracted company and name,
    // any "<Capitalized words> <company suffix>" phrase, and any
    // "with <Capitalized Company Words>" span before every city scan below.
    const stripCompanySpans = (scan: string): string => {
      let cleaned = scan;
      for (const span of [out.broker_company, out.broker_name]) {
        if (span) {
          const esc = span.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          cleaned = cleaned.replace(new RegExp(`\\b${esc}\\b`, 'gi'), ' ');
        }
      }
      cleaned = cleaned.replace(
        /\b(?:[A-Z][A-Za-z&]+\s+){1,3}(?:[Ll]ogistics|[Ff]reight|[Tt]ransport(?:ation)?|[Tt]rucking|[Hh]auling|[Hh]eavy\s+[Hh]aul|[Hh]aul|[Bb]rokerage|[Ss]olutions|[Ee]xpress|[Cc]arriers?|[Ll]ines|[Ss]hipping|[Gg]roup|[Pp]artners|[Ss]upply|[Ss]ervices)\b/g,
        ' '
      );
      cleaned = cleaned.replace(/\bwith\s+(?:[A-Z][A-Za-z&]+\s+){1,3}[A-Z][A-Za-z&]+\b/g, ' ');
      return cleaned;
    };

    // 3a. Negated / no-go cities are blanked (same length, positions kept)
    // before every lane scan, so they can never become origin/destination
    // and the replacement city wins: bare "not Nashville, Memphis",
    // "not Chicago, Dallas to Memphis", "pickup not Chicago, Dallas",
    // "know Chicago, know Miami", "Nashville is wrong, it is Memphis".
    const negatedCityHits: Array<{ index: number; end: number; marketId: string }> = [];
    const laneText = (() => {
      const chars = text.split('');
      const blank = (from: number, to: number) => {
        for (let i = Math.max(0, from); i < Math.min(chars.length, to); i++) chars[i] = ' ';
      };
      const cityPhraseMarket = (words: string[]) => {
        if (words.length === 0) return null;
        const phrase = words.join(' ');
        const found = this.locationEngine.findAllMarketsInText(stripCompanySpans(phrase));
        if (found.length === 0 || found[0].index > 1) return null;
        const market = found[0].market;
        const allowed = new Set<string>([
          ...market.city.toLowerCase().split(/[^a-z]+/).filter(Boolean),
          market.state.toLowerCase(),
          ...(market.aliases || []).flatMap((a) => a.toLowerCase().split(/[^a-z]+/).filter(Boolean)),
          ...[...US_STATE_NAMES].flatMap((n) => n.split(/\s+/)),
        ]);
        return words.every((w) => allowed.has(w.toLowerCase())) ? market : null;
      };
      // "not <City...>" (also not from/in/to/going to <City>)
      for (const m of text.matchAll(
        /\bnot\s+(?:going\s+to\s+|based\s+(?:in\s+|out\s+of\s+)?|located\s+(?:in\s+)?|from\s+|in\s+|to\s+|the\s+)?([A-Za-z][A-Za-z]*(?:\s+[A-Za-z][A-Za-z]*){0,3}(?:\s*,\s*[A-Za-z][A-Za-z]*)?)/gi
      )) {
        const candStart = (m.index ?? 0) + m[0].indexOf(m[1]);
        const tokens = [...m[1].matchAll(/[A-Za-z]+/g)].map((t) => ({
          word: t[0],
          end: candStart + (t.index ?? 0) + t[0].length,
        }));
        for (let k = tokens.length; k >= 1; k--) {
          const negMarket = cityPhraseMarket(tokens.slice(0, k).map((t) => t.word));
          if (negMarket) {
            blank(m.index ?? 0, tokens[k - 1].end);
            negatedCityHits.push({ index: m.index ?? 0, end: tokens[k - 1].end, marketId: negMarket.id });
            break;
          }
        }
      }
      // "<City> is wrong" restatement of the negated city
      for (const m of text.matchAll(/\b([A-Za-z]+(?:\s+[A-Za-z]+){0,2}(?:\s*,\s*[A-Za-z]+)?)\s+is\s+wrong\b/gi)) {
        const candStart = m.index ?? 0;
        const tokens = [...m[1].matchAll(/[A-Za-z]+/g)].map((t) => ({
          word: t[0],
          start: candStart + (t.index ?? 0),
          end: candStart + (t.index ?? 0) + t[0].length,
        }));
        for (let k = tokens.length; k >= 1; k--) {
          const slice = tokens.slice(tokens.length - k);
          if (cityPhraseMarket(slice.map((t) => t.word))) {
            blank(slice[0].start, slice[slice.length - 1].end);
            break;
          }
        }
      }
      // No-go preferences (no/avoid/know-guarded places) are not a lane.
      for (const hit of findNoGoPlaces(text)) {
        blank(hit.index, hit.index + hit.length);
      }
      for (const m of text.matchAll(/\b(?:no|avoid|stay\s+out\s+of)\s+(?:ca|ny|nyc)\b/gi)) {
        blank(m.index ?? 0, (m.index ?? 0) + m[0].length);
      }
      // Stop cities are NEVER origin/destination: "Chicago to
      // Indianapolis, stop in Lafayette" corrupted the lane to
      // Lafayette -> Chicago, and "Memphis, stops in Little Rock and
      // Texarkana, final Dallas" made the first stop the destination.
      // Blank every city named as a stop (first/second/extra stop X,
      // stop(s) in/at X [and Y]) before the lane scan; the stop count
      // note is extracted from the raw text elsewhere.
      const blankStopCities = (spanStart: number, spanText: string) => {
        for (const f of this.locationEngine.findAllMarketsInText(stripCompanySpans(spanText))) {
          // Blank from the city mention to the end of its clause piece
          // (city + state words), bounded so a following final-delivery
          // city in the same span is never eaten.
          const tail = spanText.slice(f.index);
          const piece = tail.match(/^[A-Za-z][A-Za-z]*(?:\s*,\s*|\s+)[A-Za-z][A-Za-z]*(?:\s+[A-Za-z][A-Za-z]*)?/);
          const len = piece ? Math.min(piece[0].length, tail.length) : 0;
          if (len > 0) blank(spanStart + f.index, spanStart + f.index + len);
        }
      };
      for (const m of text.matchAll(
        /\b(?:(?:first|second|third|extra|additional|one|two|three|four|\d+)\s+)?stops?\s+(?:is\s+|are\s+)?(?:in|at)\s+([^.!?\n]{0,90})/gi
      )) {
        // "final/last stop in Miami" IS the destination — never blank it.
        if (/\b(?:final|last)\s+$/i.test(text.slice(Math.max(0, (m.index ?? 0) - 12), m.index ?? 0))) continue;
        // Only the stop list itself: cut at final-delivery / on-the-way
        // markers so "stops in X and Y on the way to Dallas" keeps Dallas.
        const span = m[1].split(/\b(?:final(?:\s+delivery)?|deliver(?:ing|y)?|on\s+the\s+way|then\s+(?:to|deliver)|before)\b/i)[0];
        const spanStart = (m.index ?? 0) + m[0].indexOf(m[1]);
        blankStopCities(spanStart, span);
      }
      for (const m of text.matchAll(
        /\b(?:first|second|third|extra|additional)\s+stop\s*,?\s*(?:is\s+)?([A-Z][A-Za-z]+(?:\s+[A-Z][A-Za-z]+){0,2})/g
      )) {
        const spanStart = (m.index ?? 0) + m[0].indexOf(m[1]);
        blankStopCities(spanStart, m[1]);
      }
      // Reference cities are NOT lane endpoints: "Weatherford, Texas,
      // west of Fort Worth" (Test 43), "just south of Amarillo",
      // "near Dallas", "across the river from Cincinnati". Blank the
      // reference city phrase so it can never become origin/destination.
      for (const m of text.matchAll(
        /\b(?:west|east|north|south|northeast|northwest|southeast|southwest|near|just\s+outside|outside(?:\s+of)?|across\s+the\s+river\s+from|just\s+across\s+the\s+river\s+from|minutes?\s+(?:from|outside)|miles?\s+(?:from|outside))\s+(?:of\s+|from\s+)?([A-Z][A-Za-z]+(?:\s+[A-Z][A-Za-z]+){0,2}(?:\s*,\s*[A-Z][A-Za-z]+(?:\s+[A-Z][A-Za-z]+)?)?)/g
      )) {
        const cityStart = (m.index ?? 0) + m[0].indexOf(m[1]);
        blank(cityStart, cityStart + m[1].length);
      }
      return chars.join('');
    })();

    // 3. Origin & Destination (stop pickSection BEFORE deliver/drop clause; honor "sorry, X" self-correction!)
    const pickSection = laneText.match(
      /\b(?:pick(?:s|ing)?\s*up|pickup|out\s+of|loading\s+in|origin(?:\s+is)?)\b(?:(?!\b(?:deliver(?:ing|ed|s|y)?|drop(?:ping)?|going\s+(?:over|down)?\s*to|heading\s+to|destination|(?:final\s+|last\s+|extra\s+)?stops?\s+(?:in|at))\b)[^.!?\n]|\.{2,}|\s+(?:sorry|no wait|actually|i mean)[^.!?\n]*)*/i
    );
    const hasCorrectionMarker = /\b(sorry|no wait|no weight|actually|i mean|correction|make that|not)\b/i;
    if (pickSection) {
      const origList = this.locationEngine.findAllMarketsInText(stripCompanySpans(pickSection[0]));
      if (origList.length > 0) {
        const useLast = origList.length >= 2 && hasCorrectionMarker.test(pickSection[0]);
        out.origin = (useLast ? origList[origList.length - 1] : origList[0]).market;
      }
    }
    const delSection = laneText.match(
      /\b(?:deliver(?:ed|s|y|ing)?|drop(?:ping)?|going\s+(?:over|down)?\s*to|destination(?:\s+is)?)\b(?:(?!\b(?:pick(?:s|ing)?\s*up|pickup|origin)\b)[^.!?\n]|\.{2,}|\s+(?:sorry|no wait|actually|i mean)[^.!?\n]*)*/i
    );
    if (delSection) {
      const destList = this.locationEngine.findAllMarketsInText(stripCompanySpans(delSection[0]));
      if (destList.length > 0) {
        const useLast = destList.length >= 2 && hasCorrectionMarker.test(delSection[0]);
        out.destination = (useLast ? destList[destList.length - 1] : destList[0]).market;
      }
    }

    if (!out.origin || !out.destination) {
      const toMatch = laneText.match(
        /(?:from|pick(?:ing)? up(?: in)?|out of)\s+([a-z\s,]+?)\s+(?:to|going (?:over |down )?to|deliver(?:ed|ing)?(?: in| to)?|head(?:ing)? to|drop(?:ping)?(?: in| at)?)\s+([a-z\s,.]+)/i
      );
      if (toMatch) {
        const origList = this.locationEngine.findAllMarketsInText(stripCompanySpans(toMatch[1]));
        const destList = this.locationEngine.findAllMarketsInText(stripCompanySpans(toMatch[2]));
        const orig = origList.length ? (origList.length >= 2 && hasCorrectionMarker.test(toMatch[1]) ? origList[origList.length - 1] : origList[0]).market : null;
        const dest = destList.length ? (destList.length >= 2 && hasCorrectionMarker.test(toMatch[2]) ? destList[destList.length - 1] : destList[0]).market : null;
        if (orig && !out.origin) out.origin = orig;
        if (dest && !out.destination) out.destination = dest;
      }
    }

    if (!out.origin || !out.destination) {
      const cityScanText = stripCompanySpans(laneText);
      const found = this.locationEngine.findAllMarketsInText(cityScanText);
      const remaining = found.filter(
        (f) => f.market.id !== out.origin?.id && f.market.id !== out.destination?.id
      );
      // Carrier-preference turns ("we know Chicago well, home weekends")
      // mention cities without offering a lane; never invent one there.
      const prefOnlyContext =
        !out.origin &&
        !out.destination &&
        /\b(?:home|weekends?|minimum|deadhead|no[-\s]?touch|we\s+run|we\s+have|my\s+guys|drivers?|fleet|trucks?|weekly|know|based|dry\s+vans?|reefers?|flatbeds?)\b/i.test(laneText) &&
        !/\$|\b(?:pays?|paying|rate|dollars|bucks|miles|load|pickup|picking|deliver\w*|drop|empty\s+in|available)\b/i.test(laneText);
      if (!prefOnlyContext) {
        if (!out.origin && !out.destination) {
          if (found.length >= 2) {
            out.origin = found[0].market;
            out.destination = found[1].market;
          } else if (found.length === 1) {
            const laneLower = laneText.toLowerCase();
            if (/\b(deliver|delivered|going to|to|drop|destination|into|unload)\b/i.test(laneLower)) {
              out.destination = found[0].market;
            } else if (/\b(pick|picking up|origin|from|empty in|loading)\b/i.test(laneLower)) {
              out.origin = found[0].market;
            } else {
              out.destination = found[0].market;
            }
          }
        } else if (!out.destination && out.origin && remaining.length >= 1) {
          out.destination = remaining[0].market;
        } else if (!out.origin && out.destination && remaining.length >= 1) {
          out.origin = remaining[0].market;
        }
      }
    }

    // Negated-city correction override: "Chicago to Nashville. Wait, not
    // Nashville, Memphis." — the replacement replaces the earlier endpoint
    // even though the first (wrong) lane was stated positively.
    for (const hit of negatedCityHits) {
      const after = laneText.slice(hit.end, hit.end + 72);
      const sentenceAfter = after.split(/[.!?\n]/)[0];
      const replacements = this.locationEngine
        .findAllMarketsInText(stripCompanySpans(sentenceAfter))
        .filter((f) => f.market.id !== hit.marketId && f.index <= 40);
      if (replacements.length === 0) continue;
      const replacement = replacements[0].market;
      const sentStart =
        Math.max(
          text.lastIndexOf('.', hit.index - 1),
          text.lastIndexOf('!', hit.index - 1),
          text.lastIndexOf('?', hit.index - 1),
          text.lastIndexOf('\n', hit.index - 1)
        ) + 1;
      const beforeInSentence = text.slice(sentStart, hit.index);
      const afterReplacement = sentenceAfter.slice(replacements[0].index);
      let endpoint: 'origin' | 'destination' = 'destination';
      if (/\b(?:pick(?:s|ing)?\s*up|pickup|origin|out\s+of|loading\s+in|from)\b[^.!?]*$/i.test(beforeInSentence)) {
        endpoint = 'origin';
      } else if (/\b(?:deliver\w*|destination|going\s+to|drop\w*|to)\b[^.!?]*$/i.test(beforeInSentence)) {
        endpoint = 'destination';
      } else if (/^[A-Za-z,\s]{2,32}\bto\b/i.test(afterReplacement)) {
        // "not Chicago, Dallas to Memphis": replacement is the origin.
        endpoint = 'origin';
      }
      if (endpoint === 'origin') out.origin = replacement;
      else out.destination = replacement;
    }

    // 4. Miles & Weight
    // Deadhead first, digit AND spoken, negation-aware: "no deadhead over
    // eighty miles" is a deadhead limit of 80, never loaded_miles.
    const NUM_WORD =
      '(?:zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred)';
    const parseMilesToken = (tok: string): number | null => {
      const n = /^\d[\d,]*$/.test(tok.trim())
        ? Number(tok.replace(/,/g, ''))
        : parseSpokenEnglishNumber(tok);
      return n !== null && n >= 1 && n <= 4500 ? n : null;
    };
    const dhPatterns = [
      new RegExp(
        `\\b(?:deadhead|empty)\\b(?:\\s+(?:is|are|of|about|around|roughly|over|more|than|above|under|below|up|to|max|maximum|no|not|never|at|within|miles?|mi|:|=|-)){0,6}?\\s*(\\d{1,4}|${NUM_WORD}(?:[-\\s](?:${NUM_WORD}|and)){0,3})\\s*(?:mi|miles)\\b`,
        'i'
      ),
      new RegExp(
        `\\b(\\d{1,4}|${NUM_WORD}(?:[-\\s](?:${NUM_WORD}|and)){0,3})\\s*(?:mi|miles)\\s+(?:of\\s+)?(?:deadhead|empty)\\b`,
        'i'
      ),
    ];
    for (const dhRe of dhPatterns) {
      const dhMatches=[...text.matchAll(new RegExp(dhRe.source,'gi'))];
      const dhMatch = dhMatches[dhMatches.length-1];
      if (dhMatch) {
        const dhVal = parseMilesToken(dhMatch[1]);
        if (dhVal !== null && dhVal <= 1500) {
          out.deadhead_miles = dhVal; // last correction wins
        }
      }
    }
    // A miles figure in deadhead/empty or negated-limit context is not loaded.
    const isDeadheadContext = (index: number): boolean => {
      const before = text.slice(Math.max(0, index - 60), index);
      const after = text.slice(index, index + 30);
      const dhBefore = before.match(/\b(?:deadhead|empty)\b([^.!?\n]*)$/i);
      if (
        dhBefore &&
        dhBefore[1].length <= 50 &&
        !/\b(?:loaded|load is|pickup|picking|deliver\w*)\b/i.test(dhBefore[1])
      ) {
        return true;
      }
      return /^[^.!?\n,]{0,25}\b(?:deadhead|empty)\b/i.test(after);
    };
    const isNegatedLimitContext = (before: string): boolean =>
      /\b(?:no|not|never|don'?t|do not|won'?t|will not)\b[^.!?\n]{0,40}\b(?:over|more than|above|beyond)\b[^.!?\n]*$/i.test(
        before
      );
    let loadedFromDigits = false;
    for (const m of text.matchAll(
      /(?:about|around|roughly|approx(?:imately)?)?\s*(\d{1,3}(?:,\d{3})+|\d{2,4})\s*(?:loaded\s+)?(?:mi|miles)\b/gi
    )) {
      const val = Number(m[1].replace(/,/g, ''));
      if (val < 30 || val > 4500) continue;
      if (isDeadheadContext(m.index ?? 0)) {
        if (out.deadhead_miles === undefined && val <= 1500) out.deadhead_miles = val;
        continue;
      }
      if (isNegatedLimitContext(text.slice(Math.max(0, (m.index ?? 0) - 60), m.index ?? 0))) continue;
      out.loaded_miles = val; // last correction wins
      loadedFromDigits = true;
    }
    if (!loadedFromDigits) {
      const milesDigitAfter = text.match(/\bmiles\s+(?:are|is)?\s*(?:about|around|roughly|approximately)?\s*(\d{1,3}(?:,\d{3})+|\d{2,4})\b/i);
      if (milesDigitAfter && !isDeadheadContext(milesDigitAfter.index ?? 0)) {
        const val = Number(milesDigitAfter[1].replace(/,/g, ''));
        if (val >= 30 && val <= 4500) {
          out.loaded_miles = val;
          loadedFromDigits = true;
        }
      }
    }
    if (!loadedFromDigits && /\bmiles\b/i.test(text)) {
      // Spoken miles: classify by context; deadhead/negated figures never
      // fall through to loaded_miles.
      for (const m of text.matchAll(/\bmiles\b/gi)) {
        const idx = m.index ?? 0;
        const beforeSlice = text.slice(Math.max(0, idx - 60), idx);
        const afterSlice = text.slice(idx + 5, idx + 55);
        const afterPref =
          afterSlice.match(/^\s*(?:(?:are|is|will be|runs?|of|at|:|=)\s*(?:about|around|roughly|approx(?:imately)?)?|(?:about|around|roughly|approx(?:imately)?)\s+)?([^,;.!?\n$]+?)(?=\s+(?:pay|paying|pays|for|dollars|bucks|same\s+money)\b|[.;!?\n,]|$)/i)?.[1] || '';
        const spokenBefore = extractSpokenNumberNear(beforeSlice, 5, 4500);
        const shorthand = afterPref.match(/^\s*(one|two|three|four|five|six|seven|eight|nine)\s+(ten|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety)(?:\s+(five))?\b/i);
        const spokenAfter = shorthand
          ? (ONES[shorthand[1].toLowerCase()]||0)*100 + (parseSpokenEnglishNumber(shorthand[2])||0) + (shorthand[3]?5:0)
          : afterPref && !/\b(?:dollars|bucks)\b|\$/i.test(afterPref)
            ? extractSpokenNumberNear(afterPref, 50, 4500)
            : null;
        if (isDeadheadContext(idx)) {
          const dhVal = spokenBefore ?? spokenAfter;
          if (dhVal !== null && dhVal <= 1500 && out.deadhead_miles === undefined) {
            out.deadhead_miles = dhVal;
          }
          continue;
        }
        if (isNegatedLimitContext(beforeSlice)) continue;
        const loadedVal =
          spokenBefore !== null && spokenBefore >= 50 ? spokenBefore : spokenAfter;
        if (loadedVal) {
          out.loaded_miles = loadedVal;
          break;
        }
      }
    }

    {
      // Last weight mention wins on correction. Spoken shorthand:
      // "forty four five pounds" = 44,500; "forty four thousand five
      // pounds" = 44,500; "44.5 thousand pounds" = 44,500.
      let weightVal: number | null = null;
      for (const m of text.matchAll(/(\d{1,2},\d{3}|\d{4,5})\s*(?:lbs?|pounds?)\b/gi)) {
        weightVal = Number(m[1].replace(/,/g, ''));
      }
      if (weightVal === null) {
        for (const m of text.matchAll(/(\d+(?:\.\d+)?)\s*(?:k|thousand)\s*(?:lbs?|pounds?)\b/gi)) {
          weightVal = Math.round(Number(m[1]) * 1000);
        }
      }
      // Word boundaries both sides: "impounded" contains "pound" and
      // must never enter here (it crashed on an undefined lastPound).
      if (weightVal === null && /\b(?:pounds?|lbs?)\b/i.test(text)) {
        const poundMatches = [...text.matchAll(/\b(?:pounds?|lbs?)\b/gi)];
        const lastPound = poundMatches[poundMatches.length - 1];
        const before = lastPound
          ? text.slice(Math.max(0, (lastPound.index ?? 0) - 56), lastPound.index ?? 0)
          : '';
        const numWords = new Set([
          ...Object.keys(ONES), ...Object.keys(TENS), 'hundred', 'thousand', 'grand', 'and', 'half',
        ]);
        const tail: string[] = [];
        for (const tok of before.toLowerCase().replace(/-/g, ' ').split(/[^a-z]+/).filter(Boolean).reverse()) {
          if (!numWords.has(tok)) break;
          tail.unshift(tok);
        }
        const cleanTail = tail.filter((t) => t !== 'and');
        if (
          cleanTail.length >= 3 &&
          cleanTail[0] in TENS &&
          cleanTail[1] in ONES &&
          ONES[cleanTail[1]] >= 1 &&
          ONES[cleanTail[1]] <= 9 &&
          cleanTail[2] in ONES &&
          ONES[cleanTail[2]] >= 1 &&
          ONES[cleanTail[2]] <= 9 &&
          (cleanTail.length === 3 || (cleanTail.length === 4 && cleanTail[3] === 'hundred'))
        ) {
          weightVal = (TENS[cleanTail[0]] + ONES[cleanTail[1]]) * 1000 + ONES[cleanTail[2]] * 100;
        } else if (
          cleanTail.length >= 2 &&
          (cleanTail[cleanTail.length - 2] === 'thousand' || cleanTail[cleanTail.length - 2] === 'grand') &&
          cleanTail[cleanTail.length - 1] in ONES &&
          ONES[cleanTail[cleanTail.length - 1]] >= 1 &&
          ONES[cleanTail[cleanTail.length - 1]] <= 9
        ) {
          const base = parseSpokenEnglishNumber(cleanTail.slice(0, -1).join(' '));
          if (base && base >= 10000) weightVal = base + ONES[cleanTail[cleanTail.length - 1]] * 100;
        }
        if (weightVal === null && tail.length > 0) {
          weightVal = parseSpokenEnglishNumber(tail.join(' '));
        }
      }
      // Weight stated without a unit: "weight is forty three thousand
      // five hundred, two stops" / "weight 43,500".
      if (weightVal === null) {
        const cue = text.match(/\bweight\s*(?:is|of|:|=)?\s*/i);
        if (cue && cue.index !== undefined) {
          const after = text.slice(cue.index + cue[0].length, cue.index + cue[0].length + 64);
          const digit = after.match(/^(\d{1,2},\d{3}|\d{4,5})\b/);
          if (digit) {
            const unitAfter = after.slice(digit[0].length, digit[0].length + 16);
            weightVal = /^\s*(?:kg|kgs|kilograms?|kilos?)\b/i.test(unitAfter)
              ? Math.round(Number(digit[1].replace(/,/g, '')) * 2.20462)
              : Number(digit[1].replace(/,/g, ''));
          }
          else {
            const spoken = extractSpokenNumberNear(after.split(/[,;.!?]/)[0], 1000, 80000);
            if (spoken) weightVal = spoken;
          }
        }
      }
      // Tons / kilograms convert to lbs (24 tons = 48,000; 22,000 kg
      // = 48,502) so overweight hard-refuse sees the real payload.
      if (weightVal === null) {
        const tonM = text.match(/\b(\d+(?:\.\d+)?)\s*(?:tons?|tonnes?)\b/i);
        const kgM = text.match(/\b(\d{1,3}(?:,\d{3})+|\d{3,6})\s*(?:kg|kgs|kilograms?|kilos?)\b/i);
        if (kgM) weightVal = Math.round(Number(kgM[1].replace(/,/g, '')) * 2.20462);
        else if (tonM && /\b(?:weight|weighs?|load|freight|cargo|tons?\s+of)\b/i.test(text)) {
          weightVal = Math.round(Number(tonM[1]) * 2000);
        }
      }
      if (weightVal !== null && weightVal >= 1000 && weightVal <= 90000) {
        out.weight_lbs = weightVal;
      }
    }

    // Load-spec notes (temp set point / stops / scale) for the report.
    {
      const notes: string[] = [];
      const tempWord: Record<string, number> = { ...ONES, ...TENS };
      const tempM = text.match(
        /\b(?:temp(?:erature)?|set\s*point|set\s+(?:it\s+)?at|keep\s+(?:it\s+)?at|run\s+(?:it\s+)?at)\b[^.!?\n]{0,24}?\b(minus|negative)?\s*(\d{1,3}|zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety)(?:\s+(one|two|three|four|five|six|seven|eight|nine))?\s*(?:degrees?)?\b\s*(continuous|cycle(?:\s*sentry)?)?/i
      );
      const tempTail = tempM ? text.slice((tempM.index ?? 0) + tempM[0].length, (tempM.index ?? 0) + tempM[0].length + 16) : '';
      if (tempM && !/^\s*(?:hours?|minutes?|mins?)\b/i.test(tempTail) && !/\bchecks?\s+every\b/i.test(tempM[0])) {
        let v = /^\d+$/.test(tempM[2]) ? Number(tempM[2]) : tempWord[tempM[2].toLowerCase()] ?? NaN;
        if (tempM[3] && TENS[tempM[2].toLowerCase()]) v += ONES[tempM[3].toLowerCase()] || 0;
        if (Number.isFinite(v) && v <= 120) {
          notes.push(`Temp: ${tempM[1] ? '-' : ''}${v}${tempM[4] ? ` ${tempM[4].toLowerCase()}` : ''}`);
        }
      }
      // Named stops with or without a count: "two stops, second stop
      // Greenville, South Carolina" AND "there is a second stop in
      // Searcy, Arkansas before Conway" (Test 42 — no count spoken).
      {
        const stateAlt = [...US_STATE_NAMES].sort((a, b) => b.length - a.length).join('|');
        const namedStops: string[] = [];
        const stopRe = new RegExp(
          `\\b(first|second|third|fourth|extra|additional|final)\\s+stop\\s*,?\\s*(?:is\\s+|in\\s+|at\\s+)?([A-Z][a-z]+(?:\\s+[A-Z][a-z]+)?)\\s*,?\\s+(${stateAlt})\\b`,
          'gi'
        );
        for (const m of text.matchAll(stopRe)) {
          const city = m[2].trim();
          const state = m[3].toLowerCase().split(/\s+/).map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');
          const label = `${m[1].toLowerCase()} stop ${city}, ${state}`;
          if (!namedStops.includes(label)) namedStops.push(label);
        }
        const stopsM = text.match(/\b(\d+|one|two|three|four|five)\s+(?:total\s+)?stops?\b/i);
        const cnt = stopsM
          ? (/^\d+$/.test(stopsM[1]) ? Number(stopsM[1]) : ONES[stopsM[1].toLowerCase()])
          : null;
        if (cnt && cnt >= 2 && cnt <= 10) {
          notes.push(
            namedStops.length
              ? `Stops: ${cnt} total, ${namedStops.join(', ')}`
              : `Stops: ${cnt} total`
          );
        } else if (namedStops.length) {
          notes.push(`Stops: ${namedStops.join(', ')}`);
        } else if (/\bsecond\s+stop\b|\bextra\s+stop\b|\badditional\s+stop\b/i.test(text)) {
          notes.push('Stops: extra stop (location not stated)');
        }
        // An uncounted second/extra stop still prices as one extra stop.
        if (!out.extra_stops && /\b(?:second|extra|additional)\s+stop\b/i.test(text)) {
          out.extra_stops = 1;
        }
        if (/\bthird\s+stop\b/i.test(text)) out.extra_stops = Math.max(out.extra_stops || 0, 2);
      }
      if (/\b(?:must|needs?\s+to|has\s+to|have\s+to)\s+scale\b|\bscale\s+before\s+leaving\b/i.test(text)) {
        notes.push('Scale: driver must scale before leaving');
      }
      // Power-only / sealed-trailer requirements (Test 44: every one of
      // these was dropped). Requirement cue binds the item; a plain
      // statement of fact ("trailer is sealed") is itself the note.
      if (/\btrailer\s+is\s+sealed\b|\bsealed\s+(?:dry\s+van\s+)?trailer\b|\bloaded\s+sealed\b/i.test(text)) {
        notes.push('Trailer: sealed load');
      }
      if (/\bkingpin\s+lock\b/i.test(text) && !/\bno\s+kingpin\s+lock\b/i.test(text)) {
        notes.push('Power only: kingpin lock required');
      }
      if (/\bglad\s*hand\s+seal\b/i.test(text)) {
        notes.push('Power only: glad hand seal required');
      }
      if (/\bscale\s+ticket\b/i.test(text)) {
        notes.push('Scale ticket: required before leaving');
      }
      if (/\bno\s+trailer\s+interchange\s+fee\b|\btrailer\s+interchange\s+fee\s+(?:is\s+)?(?:waived|free|included)\b/i.test(text)) {
        notes.push('Trailer interchange: no fee');
      } else {
        const tif = text.match(/\btrailer\s+interchange\s+fee\b[^.!?\n]{0,24}?\$\s*(\d{2,4})\b/i);
        if (tif) notes.push(`Trailer interchange fee: $${Number(tif[1]).toLocaleString()}`);
        else if (/\btrailer\s+interchange\b/i.test(text)) notes.push('Trailer interchange: required');
      }
      {
        const ret = text.match(
          /\bempty\s+trailer\s+(?:comes?|goes?|returns?|brought)\s+back\s+to\s+([A-Z][a-z]+(?:\s+[A-Z][a-z]+){0,2})\b/
        );
        if (ret) notes.push(`Empty trailer return: back to ${ret[1]}`);
        else if (/\breturn\s+(?:the\s+)?empty\s+trailer\b|\bempty\s+return\b/i.test(text)) {
          notes.push('Empty trailer return: required');
        }
      }
      if (/\bphoto\s+of\s+the\s+seal\b|\bseal\s+photo\b/i.test(text)) {
        notes.push('Photo: seal photo before leaving yard');
      }
      // Securement / PPE / site requirements. A requirement cue must
      // bind the item ("needs chains and a full tarp", "hard hat
      // required", "must wear steel toe boots") so damage talk in a
      // problem call ("one strap is cut", "tarp torn") and negations
      // ("no tarp needed") never become requirements. Test 42 missed
      // every one of these because only "tarp required" matched.
      {
        const cueBefore =
          '(?:needs?|needed|requires?|required|must\\s+(?:have|bring|wear|use|arrive\\s+with)|bring|has\\s+to\\s+(?:have|wear|bring)|have\\s+to\\s+(?:have|wear|bring)|driver\\s+(?:needs?|must\\s+wear)|with)\\b[^.!?\\n]{0,48}?';
        const cueAfter = '\\s+(?:is\\s+|are\\s+)?(?:required|needed|mandatory)\\b';
        const req = (item: string): boolean =>
          new RegExp(`\\b${cueBefore}(?:${item})\\b`, 'i').test(text) ||
          new RegExp(`\\b(?:${item})${cueAfter}`, 'i').test(text);
        const negated = (item: string): boolean =>
          new RegExp(`\\b(?:no|not|never|without)\\s+(?:a\\s+|the\\s+)?(?:${item})\\b`, 'i').test(text) ||
          new RegExp(`\\b(?:${item})\\s+(?:is\\s+)?not\\s+(?:required|needed)\\b`, 'i').test(text) ||
          new RegExp(`\\b(?:don'?t|do not|doesn'?t|no)\\s+need\\s+(?:for\\s+)?(?:${item})\\b`, 'i').test(text) ||
          new RegExp(`\\bcold\\s+(?:${item})\\b`, 'i').test(text);
        const addReq = (item: string, note: string) => {
          if (!negated(item) && req(item) && !notes.includes(note)) notes.push(note);
        };
        if (!negated('full\\s+tarp') && (req('full\\s+tarp') || /\bfull\s+tarp\b/i.test(text))) {
          notes.push('Tarp: full tarp required');
        } else {
          addReq('tarps?', 'Tarp: required');
        }
        // Plural only: "Bennett Cold Chain" is a company, never securement.
        addReq('chains', 'Securement: chains required');
        addReq('binders?', 'Securement: binders required');
        addReq('straps?', 'Securement: straps required');
        addReq('edge\\s+protectors?', 'Securement: edge protectors required');
        addReq('coil\\s+racks?', 'Securement: coil racks required');
        addReq('cradles?', 'Securement: cradles required');
        addReq('dunnage', 'Securement: dunnage required');
        addReq('load\\s+(?:locks?|bars?)', 'Securement: load locks required');
        addReq('e-?track', 'Securement: e-track required');
        addReq('hard\\s*hat', 'PPE: hard hat required');
        addReq('steel[- ]toe(?:\\s+(?:boots?|shoes?))?', 'PPE: steel toe boots required');
        addReq('(?:safety|hi[- ]?vis|reflective)\\s+vest', 'PPE: safety vest required');
        addReq('safety\\s+(?:glasses|goggles)', 'PPE: safety glasses required');
        addReq('gloves?', 'PPE: gloves required');
        if (/\bno\s+side\s+kit\b|\bside\s+kit\s+(?:is\s+)?not\s+allowed\b/i.test(text)) {
          notes.push('Side kit: not allowed (no side kit)');
        } else {
          addReq('side\\s+kit', 'Side kit: required');
        }
        if (
          /\b(?:cannot|can'?t|must\s+not|do\s+not|don'?t|never)\s+arrive\s+with\s+a\s+wet\s+deck\b|\bno\s+wet\s+deck\b|\bdeck\s+must\s+be\s+dry\b|\bdry\s+deck\s+(?:is\s+)?required\b/i.test(text)
        ) {
          notes.push('Deck: must be dry — no wet deck');
        }
        if (/\btrailer\s+must\s+be\s+(?:clean|dry|swept)\b|\bclean,?\s+dry\s+trailer\b|\bswept\s+(?:out\s+)?trailer\b/i.test(text)) {
          notes.push('Trailer: must be clean/dry');
        }
        if (/\bwashout\s+(?:is\s+)?required\b|\brequires?\s+(?:a\s+)?washout\b|\bwashout\s+receipt\b/i.test(text)) {
          notes.push('Trailer: washout required');
        }
        if (/\bpre-?cool(?:ed|ing)?\b/i.test(text) && !negated('pre-?cool')) {
          notes.push('Reefer: must be precooled');
        }
        if (/\bpulp\s+(?:thermometer|temp(?:erature)?)\b/i.test(text)) {
          notes.push('Reefer: pulp thermometer reading at pickup');
        }
        const tempCheckM = text.match(/\btemp(?:erature)?\s+checks?\s+every\s+(\d+|one|two|three|four|six|eight|twelve)\s+hours?\b/i);
        if (tempCheckM) notes.push(`Reefer: temperature checks every ${tempCheckM[1].toLowerCase()} hours`);
        if (/\blive\s+load\b/i.test(text)) notes.push('Loading: live load');
        if (/\blive\s+unload\b/i.test(text)) notes.push('Loading: live unload');
        if (/\bstrict\s+appointment\b|\bhard\s+appointment\b|\bappointment\s+required\b/i.test(text)) {
          notes.push('Appointment: strict appointment required');
        } else if (/\bfcfs\b|\bfirst\s+come,?\s+first\s+served\b/i.test(text)) {
          notes.push('Appointment: FCFS (first come, first served)');
        }
        const callBeforeM = text.match(
          /\bcall\s+(?:the\s+)?(receiver|broker|shipper|consignee)\s+(one|two|thirty|sixty|\d+)\s+(hours?|minutes?)\s+before\s+arrival\b/i
        );
        if (callBeforeM && !/shipper/i.test(callBeforeM[1])) {
          notes.push(`Call ${callBeforeM[1].toLowerCase()} ${callBeforeM[2].toLowerCase()} ${callBeforeM[3].toLowerCase()} before arrival`);
        }
      }
      addReqNote: {
        const req2 = (item: string): boolean =>
          new RegExp(`\\b(?:needs?|needed|requires?|required|must\\s+(?:have|bring|use)|bring|has\\s+to\\s+have)\\b[^.!?\\n]{0,48}?(?:${item})\\b`, 'i').test(text) ||
          new RegExp(`\\b(?:${item})\\s+(?:is\\s+|are\\s+)?(?:required|needed|mandatory)\\b`, 'i').test(text);
        if (req2('ramps?') && !notes.includes('Ramps: required')) notes.push('Ramps: required');
        if (/\bramp\s+pay\s+is\s+included\b|\bramps?\s+included\b/i.test(text)) notes.push('Ramp pay: included, not extra');
        if (/\bno\s+tarp\b|\btarp\s+(?:is\s+)?not\s+(?:required|needed)\b/i.test(text)) notes.push('Tarp: not required (no tarp)');
        if (/\bdeck\s+(?:has\s+to|must|needs?\s+to)\s+be\s+clean\s+and\s+dry\b|\bclean\s+and\s+dry\s+deck\b/i.test(text)) notes.push('Deck: must be clean and dry');
        if (/\bloaded\s+photo\b|\bphoto\s+(?:of\s+the\s+)?(?:loaded|load)\b/i.test(text)) notes.push('Photo: loaded photo before leaving yard');
        const h2 = text.match(/\b(\d{1,2}|eight|nine|ten|eleven|twelve|thirteen|fourteen)\s*(?:feet|foot|ft)\s+(\d{1,2}|one|two|three|four|five|six|seven|eight|nine|ten|eleven)\s*(?:inches|inch|in)\s+tall\b/i);
        if (h2) {
          const fv = /^\d+$/.test(h2[1]) ? Number(h2[1]) : ONES[h2[1].toLowerCase()];
          const iv = /^\d+$/.test(h2[2]) ? Number(h2[2]) : ONES[h2[2].toLowerCase()];
          if (fv && iv !== undefined) notes.push(`Height: ${fv} feet ${iv} inches tall`);
        }
      }
      const tarpPayM = text.match(/\btarp\s+(?:pay|fee|money)\b[^.!?\n]{0,24}?\b(\d{2,4}|one\s+hundred|hundred|fifty|seventy[- ]five|one\s+fifty|two\s+fifty)\b/i);
      if (tarpPayM) { const v = /^\d+$/.test(tarpPayM[1]) ? Number(tarpPayM[1]) : parseSpokenEnglishNumber(tarpPayM[1]); if (v) notes.push(`Tarp pay: $${v} flat`); }
      const heightM = text.match(/\b(?:machine|load|cargo|freight|it)\s+is\s+(\d{1,2}|eight|nine|ten|eleven|twelve|thirteen|fourteen)\s*(?:feet|foot|ft)\s+tall\b/i);
      if (heightM) { const v = /^\d+$/.test(heightM[1]) ? Number(heightM[1]) : ONES[heightM[1].toLowerCase()]; if (v) notes.push(`Height: ${v} feet tall`); }
      const callShipM = text.match(/\bcall\s+(?:the\s+)?shipper\s+(one|two|thirty|sixty|\d+)\s+(hours?|minutes?)\s+before\s+arrival\b/i);
      if (callShipM) notes.push(`Call shipper ${callShipM[1].toLowerCase()} ${callShipM[2].toLowerCase()} before arrival`);
      if (notes.length) out.load_notes = notes;
    }

    // 5. Total Rate or RPM (ignore accessorial amounts like "lumper $150" or "$200 TONU")
    // Spoken RPM: "one eighty five a mile" = 1.85, "three and a quarter
    // a mile" = 3.25; digit RPM kept. Negated RPM never wins.
    {
      const rpm = parseSpokenPerMile(text);
      if (rpm !== null) {
        out.rate_per_mile_hint = rpm;
      } else if (/\bpoint\s+five\s+zero\b[^.!?\n]{0,16}\b(?:per\s*mile|a\s*mile|\/mi)\b/i.test(text)) {
        out.rate_per_mile_hint = 0.5;
      }
    }

    // Multi-load pitch ("first Chicago-Milwaukee 900, second Chicago-
    // Indianapolis 850"): rate/miles/lane belong to the FIRST load until
    // the broker picks the other; never mix the second rate onto it.
    const multiSecondIdx = (() => {
      if (!/\b(?:two|2|three|3)\s+loads?\b|\bfirst\b[^.!?]{0,120}\bsecond\b/i.test(text)) return -1;
      // "first stop Salina, second stop Hays" is ONE load with stops,
      // never a two-load pitch.
      if (/\bfirst\s+stops?\b[^.!?]{0,120}\bsecond\s+stops?\b/i.test(text) &&
          !/\b(?:two|2|three|3)\s+loads?\b/i.test(text)) return -1;
      const m = text.match(/\bsecond\b(?!\s+stops?\b)/i);
      return m ? (m.index ?? -1) : -1;
    })();
    if (multiSecondIdx > 0) out.multi_load = true;
    const rateText = multiSecondIdx > 0 ? text.slice(0, multiSecondIdx) : text;
    const textWithoutAccessorialAmounts = rateText
      .replace(/\b(?:cargo(?:\s+value|\s+insurance|\s+coverage)?|insurance|auto\s+liability|liability|coverage|insured\s+for|value\s+is)\b[^.!?\n]{0,40}?\$\s*[\d,]+/gi, ' ')
      .replace(/\$\s*[\d,]+\s*(?:cargo|insurance|auto\s+liability|liability|coverage)\b/gi, ' ')
      .replace(/\b(?:lumper|lumber|detention|attention|tonu|layover)(?:\s+\w+){0,3}\s*(?:is|of|at)?\s*\$?(?:\d{2,4}|one\s+fifty|two\s+fifty|forty|fifty|sixty|seventy|seventy[- ]five|eighty|ninety|hundred|one\s+hundred|two\s+hundred)\b/gi, '')
      // Detention cap ceiling ("capped at $120 total") is not the rate.
      .replace(/\b(?:capped\s+at|cap\s+of)\s*\$?\s*\d[\d,]*\s*(?:total)?\b/gi, ' ')
      // Per-mile amounts are not totals ("four fifty a mile" != $450 total)
      .replace(new RegExp(`\\b(?:${RPM_AMOUNT})\\s*(?:dollars?\\s*)?(?:a|per)\\s+mile\\b`, 'gi'), ' ')
      .replace(/\b\d{1,2}(?::\d{2})?\s*(?:am|pm)\b/gi, '')
      // Whole spoken/digit quantity before a unit is never a rate:
      // "four hundred and twenty miles" must not leave "four hundred"
      // behind as a $400 offer.
      .replace(
        /\b(?:(?:one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousand|and|half|\d[\d,]*(?:\.\d+)?)[-\s]+){0,7}(?:lbs?|pounds?|miles?|degrees?)\b/gi,
        ' '
      );

    const rateRegexes = [
      /\$\s*(\d{1,2},\d{3}|\d{3,5})(?!\s*(?:mi|miles|lbs?|pounds)\b)\b/g,
      /\b(?:pays?|paying|pay(?:\s+\w+){0,4}\s+is|rate(?:\s+\w+){0,3}\s+is|rate|offer(?:ing)?|best(?:\s+\w+){0,4}\s+is|all\s+i\s+(?:have|got|can\s+do)\s+is|can\s+only\s+do|capped\s+at|max(?:\s+is)?|firm\s+at|meet(?:\s+you)?\s+at|make\s+it|go\s+with|lower,?|no\s+(?:wait|weight),?|wait,?|do)\s+\$?(\d{1,2},\d{3}|\d{3,5})(?!\s*(?:mi|miles|lbs?|pounds)\b)\b/gi,
      /\b(\d{1,2},\d{3}|\d{3,5})\s*(?:is\s+(?:all|my\s+(?:best|max))|max|dollars|bucks|all[- ]in|flat|linehaul)\b/gi,
      /(?:^|[.!?]\s*)(\d{1,2},\d{3}|\d{3,4})\s*(?=[.,!?]|$|\s+(?:let'?s|deal|works|is\s+fine|total))/gi,
    ];
    let latestRateMatch: { index: number; val: number } | null = null;
    for (const re of rateRegexes) {
      for (const m of textWithoutAccessorialAmounts.matchAll(re)) {
        const num = Number(m[1].replace(/,/g, ''));
        const idx = m.index ?? 0;
        // Negated digit rate never wins: "not $1,800", "$2,000, not 1800".
        const amountIdx = idx + m[0].indexOf(m[1]);
        const beforeAmount = textWithoutAccessorialAmounts.slice(Math.max(0, amountIdx - 40), amountIdx);
        if (
          /\bnot\s+(?:at\s+|for\s+)?\$?\s*$/i.test(beforeAmount) ||
          /\b(?:can'?t|cannot|won'?t|will\s+not|don'?t|do\s+not|never)\s+(?:do\s+)?\$?\s*$/i.test(beforeAmount)
        ) {
          continue;
        }
        const afterAmount = textWithoutAccessorialAmounts.slice(amountIdx + m[1].length, amountIdx + m[1].length + 24);
        if (/^\s*(?:won'?t|will\s+not|doesn'?t|does\s+not)\s+(?:work|fly|cut\s+it)\b/i.test(afterAmount)) continue;
        if (/^\s*(?:a|per|\/)?\s*(?:week|truck)\b/i.test(afterAmount) || /\b(?:fee|charge)\b[^.!?]{0,24}$/i.test(beforeAmount)) continue;
        if (num >= 100 && num <= 25000 && num !== out.loaded_miles && num !== out.weight_lbs) {
          if (!latestRateMatch || idx >= latestRateMatch.index) {
            latestRateMatch = { index: idx, val: num };
          }
        }
      }
    }
    // K-form totals: "pays 2.7k", "$2.7k all-in", "deal at 2.7K", split
    // fragment "2.7k, pickup tomorrow". Weight/miles k-forms ("44k
    // pounds", "2k miles") and negated amounts never count.
    for (const m of textWithoutAccessorialAmounts.matchAll(
      /(\$)?\s*(\d+(?:\.\d+)?)\s*k\b/gi
    )) {
      const idx = m.index ?? 0;
      const val = Math.round(Number(m[2]) * 1000);
      if (val < 350 || val > 25000) continue;
      const beforeAmount = textWithoutAccessorialAmounts.slice(Math.max(0, idx - 48), idx);
      const afterAmount = textWithoutAccessorialAmounts.slice(idx + m[0].length, idx + m[0].length + 32);
      if (/^\s*(?:lbs?|pounds?|mi|miles?|per\s+mile|a\s+mile|\/\s*mi)\b/i.test(afterAmount)) continue;
      if (
        /\bnot\s+(?:at\s+|for\s+)?\$?\s*$/i.test(beforeAmount) ||
        /\b(?:can'?t|cannot|won'?t|will\s+not|don'?t|do\s+not|never)\s+(?:do\s+)?\$?\s*$/i.test(beforeAmount)
      ) {
        continue;
      }
      const rateContext =
        Boolean(m[1]) ||
        /\b(?:pays?|paying|pay|rate|offer\w*|best|deal|book\w*|all[- ]in|firm|meet|make\s+it|go\s+with|do|confirm\w*|agreed|total|flat|linehaul)\b[^.!?\n]{0,24}$/i.test(beforeAmount) ||
        /^\s*(?:all[- ]in|total|flat|linehaul|dollars?|bucks|deal|works|is\s+fine)\b/i.test(afterAmount) ||
        /(?:^|[.!?]\s*)$/.test(beforeAmount.trimEnd().slice(-2)) ||
        beforeAmount.trim() === '';
      if (!rateContext) continue;
      if (!latestRateMatch || idx >= latestRateMatch.index) {
        latestRateMatch = { index: idx, val };
      }
    }
    // Spoken decimal k/grand total: "one point two five k" = $1,250,
    // "two point seven grand" = $2,700 (weight/miles k-forms excluded).
    for (const m of textWithoutAccessorialAmounts.matchAll(
      /\b(?:zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)\s+point\s+(?:zero|oh|one|two|three|four|five|six|seven|eight|nine)(?:\s+(?:zero|oh|one|two|three|four|five|six|seven|eight|nine))?\s*(?:k|grand|thousand)\b/gi
    )) {
      const idx = m.index ?? 0;
      const val = parseSpokenEnglishNumber(m[0]);
      if (!val || val < 350 || val > 25000) continue;
      const beforeAmount = textWithoutAccessorialAmounts.slice(Math.max(0, idx - 40), idx);
      const afterAmount = textWithoutAccessorialAmounts.slice(idx + m[0].length, idx + m[0].length + 32);
      if (/^\s*(?:lbs?|pounds?|mi|miles?|per\s+mile|a\s+mile|\/\s*mi)\b/i.test(afterAmount)) continue;
      if (
        /\bnot\s+(?:at\s+|for\s+)?\$?\s*$/i.test(beforeAmount) ||
        /\b(?:can'?t|cannot|won'?t|will\s+not|don'?t|do\s+not|never)\s+(?:do\s+)?\$?\s*$/i.test(beforeAmount)
      ) {
        continue;
      }
      if (!latestRateMatch || idx >= latestRateMatch.index) {
        latestRateMatch = { index: idx, val };
      }
    }
    // Linehaul + fuel surcharge = all-in total ("$600 linehaul plus
    // $100 fuel surcharge" is $700, never the $600 linehaul alone).
    {
      const lh = text.match(/\$\s*(\d{1,2},\d{3}|\d{3,5})\s*(?:linehaul|line\s+haul)\b[^.!?]{0,48}?\b(?:plus|\+|and)\s*\$\s*(\d{1,3}(?:,\d{3})?|\d{2,4})\s*(?:fuel(?:\s+surcharge)?|fsc)\b/i) ||
        text.match(/\$\s*(\d{1,3}(?:,\d{3})?|\d{2,4})\s*(?:fuel(?:\s+surcharge)?|fsc)\b[^.!?]{0,48}?\b(?:plus|\+|and)\s*\$\s*(\d{1,2},\d{3}|\d{3,5})\s*(?:linehaul|line\s+haul)\b/i);
      if (lh) {
        const total = Number(lh[1].replace(/,/g, '')) + Number(lh[2].replace(/,/g, ''));
        if (total >= 350 && total <= 25000) {
          latestRateMatch = { index: lh.index ?? 0, val: total };
          out.load_notes = Array.from(new Set([...(out.load_notes || []), `Rate: linehaul + fuel surcharge = $${total.toLocaleString()} all-in`]));
        }
      }
      // "a grand and a half" = $1,500; "two grand and a half" = $2,500.
      const grandHalf = text.match(/\b(a|an|one|two|three|four|five|six|seven|eight|nine|ten|\d+)\s+grand\s+and\s+a\s+half\b/i);
      if (grandHalf) {
        const n = /^\d+$/.test(grandHalf[1]) ? Number(grandHalf[1]) : grandHalf[1].toLowerCase() === 'a' || grandHalf[1].toLowerCase() === 'an' ? 1 : ONES[grandHalf[1].toLowerCase()] || 1;
        latestRateMatch = { index: grandHalf.index ?? 0, val: n * 1000 + 500 };
      }
      // Range / up-to is NOT a firm offer: keep the low end as the
      // working figure and note it, never book/counter off the top.
      // All spoken shapes count: "$700 to $800", "$700-$800",
      // "between $700 and $800", "700-800 dollars", "between seven
      // hundred and eight hundred". Accessorial ranges (detention
      // $50-$75/hr, TONU $150 to $250) are terms, never the rate.
      const accRangeContext = (idx: number): boolean =>
        /\b(?:detention|tonu|lumper|layover|per\s+hour|an\s+hour|\/\s*hr)\b/i.test(
          text.slice(Math.max(0, idx - 48), idx + 64)
        );
      const setRange = (a: number, b: number, idx: number): boolean => {
        const lo = Math.min(a, b);
        const hi = Math.max(a, b);
        if (lo < 300 || hi > 25000 || lo === hi || accRangeContext(idx)) return false;
        latestRateMatch = { index: idx, val: lo };
        out.rate_range = { lo, hi };
        out.load_notes = Array.from(new Set([...(out.load_notes || []), `Rate range: $${lo.toLocaleString()}-$${hi.toLocaleString()} — not firm, confirm exact rate`]));
        return true;
      };
      const rangeM =
        text.match(/\$\s*(\d{1,2},\d{3}|\d{3,5})\s*(?:to|-|–|through)\s*\$?\s*(\d{1,2},\d{3}|\d{3,5})\b/i) ||
        text.match(/\bbetween\s+\$?\s*(\d{1,2},\d{3}|\d{3,5})\s+and\s+\$?\s*(\d{1,2},\d{3}|\d{3,5})\b/i) ||
        text.match(/\b(\d{1,2},\d{3}|\d{3,5})\s*(?:-|–)\s*(\d{1,2},\d{3}|\d{3,5})\s*(?:dollars|bucks|all[- ]in)\b/i);
      const upToM = text.match(/\bup\s+to\s+\$\s*(\d{1,2},\d{3}|\d{3,5})\b/i);
      let rangeSet = false;
      if (rangeM) {
        rangeSet = setRange(
          Number(rangeM[1].replace(/,/g, '')),
          Number(rangeM[2].replace(/,/g, '')),
          rangeM.index ?? 0
        );
      }
      if (!rangeSet) {
        // Spoken range: "between seven hundred and eight hundred",
        // "seven hundred to eight hundred fifty", "two thousand to
        // twenty two hundred". Both ends must parse as real money.
        const spokenRangeM = text.match(
          /\b(?:between\s+)?((?:one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety)(?:\s+(?:hundred|thousand|and|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety)){0,5}?)\s+(?:and|to|through)\s+((?:one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety)(?:\s+(?:hundred|thousand|and|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety)){0,5})\b/i
        );
        if (spokenRangeM && /\b(?:between|pays?|paying|rate|offer|dollars|bucks|range)\b/i.test(text.slice(Math.max(0, (spokenRangeM.index ?? 0) - 40), (spokenRangeM.index ?? 0) + spokenRangeM[0].length + 24))) {
          const a = parseSpokenEnglishNumber(spokenRangeM[1]);
          const b = parseSpokenEnglishNumber(spokenRangeM[2]);
          if (a !== null && b !== null) rangeSet = setRange(a, b, spokenRangeM.index ?? 0);
        }
      }
      if (rangeSet) {
        // range recorded above
      } else if (upToM) {
        const hi = Number(upToM[1].replace(/,/g, ''));
        out.load_notes = Array.from(new Set([...(out.load_notes || []), `Rate: up to $${hi.toLocaleString()} — not firm, confirm exact rate`]));
      }
    }
    if (latestRateMatch) {
      out.total_rate = latestRateMatch.val;
    }

    const hasRateContext =
      /\$|\b(?:pays?|paying|pay|rate|offer(?:ing)?|best|firm|meet|make\s+it|make\s+that|now\s+it(?:'s|\s+is)|it'?s\s+(?:at|actually)?|go\s+with|go\s+(?:up\s+)?to|stretch(?:\s+to)?|come\s+up(?:\s+to)?|bump(?:\s+it)?(?:\s+to)?|how\s+about|what\s+about|dollars|bucks|grand|linehaul|all[- ]in|hundred|thousand|deal|booked|agreed|confirmed|do it|you got it|works|fine|alright|ok|okay|sounds good|book(?: it)?|lock(?: it)?|approved|take it)\b/i.test(
        textWithoutAccessorialAmounts
      ) ||
      /^(?:[a-z]+\s+){1,3}(?:twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety)(?:\s+five)?\??$/i.test(
        textWithoutAccessorialAmounts.trim()
      );
    if (!out.total_rate && hasRateContext) {
      const spokenRate = extractSpokenNumberNear(
        textWithoutAccessorialAmounts,
        350,
        25000,
        [out.loaded_miles ?? -1, out.weight_lbs ?? -1]
      );
      if (spokenRate) {
        out.total_rate = spokenRate;
      }
    }

    // 6. Pickup / Delivery Time + Timezone
    // A timezone spoken inside a delivery clause ("delivery tomorrow 8 AM
    // eastern") belongs to the DELIVERY, never to pickup/problem time, and
    // vice versa. Only an unscoped timezone ("8 AM central" on its own, a
    // callback time) falls back to the generic confirmed pickup timezone.
    {
      const tzTok = '(arizona\\s+time|central|ct|cst|cdt|eastern|et|est|edt|pacific|pt|pst|pdt|mountain|mt|mst|mdt)';
      const tzOf = (token: string): { iana: string; label: string } => {
        const t = token.toLowerCase();
        if (/^arizona/.test(t)) return { iana: 'America/Phoenix', label: 'MT' };
        if (/^(central|ct|cst|cdt)$/.test(t)) return { iana: 'America/Chicago', label: 'CT' };
        if (/^(eastern|et|est|edt)$/.test(t)) return { iana: 'America/New_York', label: 'ET' };
        if (/^(pacific|pt|pst|pdt)$/.test(t)) return { iana: 'America/Los_Angeles', label: 'PT' };
        return { iana: 'America/Denver', label: 'MT' };
      };
      // Assign each timezone token to the nearest preceding pickup/delivery
      // cue in its sentence ("pickup 7 PM central, delivery Monday" keeps CT
      // on pickup); a token just before its cue ("8 AM ET delivery") binds
      // forward. Unscoped tokens stay generic confirmed timezone.
      const cueRe = /\b(deliver(?:ed|s|y|ing)?|drop(?:ping)?|receiver\s+appointment|pick(?:s|ing)?\s*up|pickup|pick-up|loading|load\s+ready)\b/gi;
      const cues = [...text.matchAll(cueRe)].map((m) => ({
        index: m.index ?? 0,
        kind: /^(?:deliver|drop|receiver)/i.test(m[1]) ? ('delivery' as const) : ('pickup' as const),
      }));
      for (const m of text.matchAll(new RegExp(`\\b${tzTok}\\b`, 'gi'))) {
        const idx = m.index ?? 0;
        const sentStart = Math.max(
          text.lastIndexOf('.', idx - 1),
          text.lastIndexOf('!', idx - 1),
          text.lastIndexOf('?', idx - 1),
          text.lastIndexOf('\n', idx - 1)
        );
        const inSentence = cues.filter((c) => c.index > sentStart);
        const preceding = inSentence.filter((c) => c.index < idx).pop();
        const following = inSentence.find((c) => c.index > idx && c.index - idx <= 40);
        const kind = preceding?.kind || following?.kind;
        if (kind === 'delivery') out.delivery_tz_explicit = tzOf(m[1]);
        else if (kind === 'pickup') out.pickup_tz_explicit = tzOf(m[1]);
        else if (!out.pickup_tz_explicit) out.pickup_tz_explicit = tzOf(m[1]);
      }
    }

    const dayTok =
      '(?:(?:january|jan|february|feb|march|mar|april|apr|may|june|jun|july|jul|august|aug|september|sept|sep|october|oct|november|nov|december|dec)\\.?\\s+\\d{1,2}(?:st|nd|rd|th)?|(?:1[0-2]|0?[1-9])\\s*\\/\\s*(?:[12]\\d|3[01]|0?[1-9])(?:\\s*\\/\\s*\\d{2,4})?|(?:the\\s+)?\\d{1,2}(?:st|nd|rd|th)|today|tonight|this\\s+(?:morning|afternoon|evening)|in\\s+(?:\\d+|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|a)\\s+(?:days?|week)|(?:\\d+|one|two|three|four|five|six|seven)\\s+days?\\s+from\\s+now|day after(?:\\s+tomorrow)?|tomorrow|tmrw|(?:the\\s+)?(?:next|following)\\s+(?:morning|day)|day\\s+after\\s+pickup|that\\s+same\\s+day|same\\s+day|that\\s+day|(?:(?:this|next)\\s+)?(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday)|fcfs)';
    const partOfDayTok = '(?:\\s+(?:morning|afternoon|evening|night))?';
    const timeTok = '(?:\\d{1,2}(?::\\d{2})?\\s*(?:am|pm)|fcfs(?:\\s+\\d+\\s*to\\s*\\d+)?|morning|afternoon|evening|tonight)';
    const normalizeTimeStr = (s: string) =>
      s.replace(/,/g, ' ').replace(/\b(?:at|the|on|around|by|that)\b/gi, ' ').replace(/\s+/g, ' ').trim();

    const relDateTimeRe = new RegExp(
      `\\b((?:(?:the\\s+)?${dayTok}${partOfDayTok}(?:[,\\s]+(?:at|around|by)?\\s*)?${timeTok})|(?:${timeTok}[,\\s]+(?:the\\s+)?${dayTok}${partOfDayTok})|(?:(?:the\\s+)?${dayTok}\\s+(?:morning|afternoon|evening))|(?:tonight|this\\s+(?:morning|afternoon|evening)|(?:the\\s+)?(?:next|following)\\s+(?:morning|day)|day after(?:\\s+tomorrow)?|in\\s+(?:\\d+|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|a)\\s+(?:days?|week)|(?:\\d+|one|two|three|four|five|six|seven)\\s+days?\\s+from\\s+now))\\b`,
      'i'
    );
    const bareClockRe = /\b(\d{1,2}(?::\d{2})?\s*(?:am|pm)|\d{1,2}:\d{2})\b/i;

    // Pick last time when self-corrected ("tomorrow at 2 PM... sorry, 4 PM eastern")
    const resolveScopedDateTime = (scope: string): string | undefined => {
      if (!scope) return undefined;
      // Negated times are the OLD value in a correction ("pickup tomorrow
      // 8 PM, not 8 AM" / "moved to today 6 PM, not tomorrow 8 AM"):
      // never let the negated match win as the latest time.
      const isNegatedAt = (idx: number): boolean =>
        /\b(?:not|never|instead of)\s+(?:at\s+)?$/i.test(scope.slice(Math.max(0, idx - 16), idx));
      const allRel = [...scope.matchAll(new RegExp(relDateTimeRe.source, 'gi'))]
        .filter((m) => !isNegatedAt(m.index ?? 0))
        .map((m) => ({
          text: normalizeTimeStr(m[1]),
          index: m.index ?? 0,
        }));
      const allClocks = [...scope.matchAll(new RegExp(bareClockRe.source, 'gi'))]
        .filter((m) => !isNegatedAt(m.index ?? 0))
        .map((m) => ({
          text: normalizeTimeStr(m[1]),
          index: m.index ?? 0,
        }));
      if (allRel.length === 0 && allClocks.length === 0) return undefined;

      const latestRel = allRel.length ? allRel[allRel.length - 1] : null;
      const latestClock = allClocks.length ? allClocks[allClocks.length - 1] : null;
      if (latestClock && (!latestRel || latestClock.index > latestRel.index + latestRel.text.length)) {
        // A later bare clock appeared (e.g. "tomorrow 2 PM... sorry, 4 PM") -> keep earlier date prefix + new clock
        if (latestRel) {
          const dayOnly = latestRel.text.match(
            new RegExp(`\\b(${dayTok})\\b`, 'i')
          )?.[1];
          if (dayOnly) return `${normalizeTimeStr(dayOnly)} ${latestClock.text}`.trim();
        }
        return latestClock.text;
      }
      return latestRel?.text || latestClock?.text;
    };

    const pickupResched = text.match(
      /\b((?:(?:today|tomorrow|tmrw|monday|tuesday|wednesday|thursday|friday|saturday|sunday)\s+(?:morning|afternoon|evening)?\s*(?:at\s+)?)?\d{1,2}(?::\d{2})?\s*(?:am|pm))\s+(?:pickup|pick-up)\b/i
    );
    const stopDelRe = '(?!\\bdeliver(?:ed|s|y|ing)?\\b)[^.!?\\n]';
    const stopPickRe = '(?!\\b(?:pick(?:s|ing)?\\s*up|pickup|pick-up)\\b)[^.!?\\n]';
    // Pickup time ONLY inside a pickup-context scope (pick up / pickup /
    // loading / load ready). No whole-text fallback: a bare relative time
    // such as a callback "tomorrow afternoon" is never a pickup time.
    // Callback / think-on-it / send-info clauses are stripped from the scope
    // so their times cannot be picked up either.
    const stripCallbackClause = (scope: string): string =>
      scope.replace(
        /\b(?:call\s+(?:me\s+|you\s+)?back|think\s+(?:about|on)\s+it|send\s+(?:me\s+)?(?:the\s+)?info)\b[^.!?\n]*/gi,
        ' '
      );
    const pickScopeRe = new RegExp(
      `\\b(?:pick(?:s|ing)?\\s*up|pickup|pick-up|loading|load\\s+ready|ready\\s+to\\s+load)\\b(?:${stopDelRe}|\\.{2,}|\\s+(?:sorry|no wait|actually|i mean)\\b(?:${stopDelRe})*)*(?:\\.\\s*(?:sorry|no wait|actually|i mean)\\b(?:${stopDelRe})*(?:[.,]+\\s*(?!\\s*\\b(?:deliver(?:ed|s|y|ing)?|pick(?:s|ing)?\\s*up|pickup)\\b)(?:${stopDelRe})*)?)?`,
      'gi'
    );
    const pickScopes = [...text.matchAll(pickScopeRe)].map((m) => stripCallbackClause(m[0]));
    const pickupCandidates = pickScopes
      .map((sc) => resolveScopedDateTime(sc))
      .filter((x): x is string => Boolean(x));
    const resolvedPickup = pickupCandidates.length
      ? pickupCandidates[pickupCandidates.length - 1]
      : undefined;
    // Vague window: "pickup sometime tomorrow" / "tomorrow morning
    // sometime" / bare "pickup tomorrow" — keep the day, invent no clock.
    const vagueScoped = (scopes: string[]): string | undefined => {
      for (const sc of scopes) {
        if (/\d{1,2}(?::\d{2})?\s*(?:am|pm)\b/i.test(sc)) continue;
        const m =
          sc.match(/\b(?:sometime|whenever)\s+(?:on\s+)?((?:tomorrow|today|tonight|monday|tuesday|wednesday|thursday|friday|saturday|sunday)(?:\s+(?:morning|afternoon|evening|night))?)\b/i) ||
          sc.match(/\b((?:tomorrow|today|tonight|monday|tuesday|wednesday|thursday|friday|saturday|sunday)(?:\s+(?:morning|afternoon|evening|night))?)\s+(?:sometime|whenever)\b/i) ||
          sc.match(/\b(?:pick(?:s|ing)?\s*up|pickup|pick-up|loading|deliver(?:ed|s|y|ing)?|drop(?:ping)?)\s+(?:on\s+)?(tomorrow|today|tonight|monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b(?!\s+(?:morning|afternoon|evening|night|at)\b)/i);
        if (m) return `${normalizeTimeStr(m[1])} sometime`;
      }
      return undefined;
    };
    // Weekday-only correction: "pickup is Tuesday, not Monday" (same time
    // implied) — the new weekday is the pickup day, never the negated one.
    const weekdayCorr = text.match(/\bpickup\s+(?:is\s+)?(?:on\s+)?(monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b[^.!?]{0,30}\bnot\s+(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b/i)
      || text.match(/\bcorrection\b[^.!?]{0,40}\bpickup\s+(?:is\s+)?(?:on\s+)?(monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b/i);
    if (weekdayCorr && !/\d{1,2}(?::\d{2})?\s*(?:am|pm)/i.test(text.slice(weekdayCorr.index ?? 0, (weekdayCorr.index ?? 0) + weekdayCorr[0].length + 24))) {
      out.pickup_time_raw = weekdayCorr[1].toLowerCase();
    } else if (pickupResched) {
      out.pickup_time_raw = normalizeTimeStr(pickupResched[1]);
    } else if (resolvedPickup && !/\bsometime|whenever\b/i.test(pickScopes.join(' '))) {
      out.pickup_time_raw = resolvedPickup;
    } else {
      out.pickup_time_raw = vagueScoped(pickScopes) || resolvedPickup;
    }

    const delScopeRe = new RegExp(
      `\\b(?:deliver(?:ed|s|y|ing)?|drop(?:ping)?)\\b(?:${stopPickRe}|\\.{2,}|\\s+(?:sorry|no wait|actually|i mean)\\b(?:${stopPickRe})*)*(?:\\.\\s*(?:sorry|no wait|actually|i mean)\\b(?:${stopPickRe})*(?:[.,]+\\s*(?!\\s*\\b(?:deliver(?:ed|s|y|ing)?|pick(?:s|ing)?\\s*up)\\b)(?:${stopPickRe})*)?)?`,
      'gi'
    );
    const delScopes = [...text.matchAll(delScopeRe)].map((m) => stripCallbackClause(m[0]));
    const delCandidates = delScopes
      .map((sc) => resolveScopedDateTime(sc))
      .filter((x): x is string => Boolean(x));
    const resolvedDel = delCandidates.length ? delCandidates[delCandidates.length - 1] : undefined;
    if (resolvedDel && !/\bsometime|whenever\b/i.test(delScopes.join(' '))) {
      out.delivery_time_raw = resolvedDel;
    } else if (vagueScoped(delScopes)) {
      out.delivery_time_raw = vagueScoped(delScopes);
    } else if (resolvedDel) {
      out.delivery_time_raw = resolvedDel;
    } else if (delScopes.some((sc) => /\bday after(?:\s+tomorrow)?\b/i.test(sc))) {
      out.delivery_time_raw = 'day after tomorrow';
    } else {
      const inDaysDel = delScopes
        .map((sc) => sc.match(/\bin\s+(?:\d+|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|a)\s+(?:days?|week)\b/i)?.[0])
        .filter(Boolean)
        .pop();
      if (inDaysDel) out.delivery_time_raw = inDaysDel;
    }

    // 7. Carrier Profile & 64-Question Vetting Router (collect ALL requests in one turn!)
    const addProfileReq = (req: VettingTopic) => {
      if (!out.profile_requests.includes(req)) {
        out.profile_requests.push(req);
      }
    };
    if (
      /\b(?:what(?:'s| is)?\s+your\s+name|who\s+am\s+i\s+(?:speaking|talking)\s+(?:to|with)|who\s+is\s+(?:this|calling)|may\s+i\s+(?:have|get)\s+your\s+name|your\s+full\s+name)\b/i.test(
        text
      )
    ) {
      addProfileReq('DISPATCHER_NAME');
    }
    if (
      /\b(?:how\s+long\s+(?:have\s+you\s+been\s+(?:dispatching|in\s+business)|has\s+your\s+company|(?:have\s+)?you\s+guys\s+been)|how\s+many\s+years\s+(?:experience|dispatching)|your\s+experience\s+dispatching)\b/i.test(
        text
      )
    ) {
      addProfileReq('DISPATCH_EXPERIENCE');
    }
    if (
      /\b(?:what(?:'s| is)?\s+(?:the\s+)?(?:name\s+of\s+)?your\s+(?:dispatch(?:ing)?\s+)?company|what\s+company\s+are\s+you\s+(?:with|from|calling\s+from)|which\s+company\s+(?:are\s+you|is\s+this)|what(?:'s| is)\s+your\s+(?:company|business|dispatch)\s*name|who\s+(?:are\s+you\s+with|do\s+you\s+work\s+for))\b/i.test(
        text
      )
    ) {
      addProfileReq('DISPATCHER_COMPANY');
    }
    if (/\b(eld\s*(?:login|password|pass|credentials)|samsara\s*login|motive\s*login|give me your eld login)\b/i.test(text)) {
      addProfileReq('ELD_PASSWORD');
    }
    if (/\b(cdl\s*(?:copy|photo|picture|pic|front and back)|send.*license|email.*cdl|driver'?s license copy)\b/i.test(text)) {
      addProfileReq('CDL_COPY');
    }
    if (/\b(quick ?pay|fuel advance|efs|comchek|change payment)\b/i.test(text)) {
      addProfileReq('QUICK_PAY');
    }
    if (/\b(insurance|coi|certificate of insurance|auto liability|cargo coverage|cargo insurance)\b/i.test(text)) {
      addProfileReq('INSURANCE');
    }
    if (/\b(factor|factoring|notice of assignment|noa|noi)\b/i.test(text)) {
      addProfileReq('FACTORING');
    }
    if (/\b(safety rating|csa score|conditional rating|unsatisfactory)\b/i.test(text)) {
      addProfileReq('SAFETY_RATING');
    }
    const isAuthorityAgeAsk = /\b(how old.*mc|how long.*authority|new authority|90 days|180 days|6 months|carrier411|freightguard)\b/i.test(text);
    if (isAuthorityAgeAsk) {
      addProfileReq('AUTHORITY_AGE');
    }
    if (/\b(fmcsa|safer|phone match|verify.*number)\b/i.test(text)) {
      addProfileReq('FMCSA_VERIFY');
    }
    if (/\b(manual updates? instead|no tracking|(?:do|can|will)\s+you\s+(?:have|do|use|run|share)\s+(?:live\s+)?tracking|(?:run|have|use|share|provide)\s+(?:live\s+)?(?:[a-z.]+\s+){0,2}tracking|what\s+tracking|eld\s*tracking|macropoint|trucker tools|fourkites|project44)\b/i.test(text)) {
      addProfileReq('TRACKING');
    }
    if (/\b(mc\s*#?|mc\s*number)\b/i.test(text) || (!isAuthorityAgeAsk && /\bauthority\b/i.test(text))) {
      addProfileReq('MC');
    }
    if (/\b(dot\s*#?|dot\s*number)\b/i.test(text)) {
      addProfileReq('DOT');
    }
    if (/\b(driver'?s?\s*name|driver\s*(?:phone|number|cell)|who(?:'s| is)\s*(?:driving|the driver))\b/i.test(text)) {
      addProfileReq('DRIVER');
    }
    if (/\b(truck\s*(?:number|#)|trailer\s*(?:number|#)|unit\s*number)\b/i.test(text)) {
      addProfileReq('TRUCK');
    }
    const isEmailAlreadySentStatement =
      /\b(?:on the way to|sent(?:\s+it)?\s+to|sending(?:\s+it)?\s+to|emailed(?:\s+it)?\s+to|in)\s+your\s+email\b/i.test(
        text
      ) && !/\b(?:what(?:'s| is)|give me|send me|confirm)\s+(?:your|the)\s+email\b/i.test(text);
    // "Send me the info by email" asks us to send, not for our address.
    const isSendInfoByEmail =
      /\bsend\s+(?:me\s+)?(?:the\s+)?(?:info|details|agreement|packet|overview)\b[^.!?]{0,30}\b(?:by|via|over)\s+email\b/i.test(text) &&
      !/\b(?:what(?:'s| is)?\s+(?:your\s+|the\s+)?email|give me\s+(?:your|the)\s+email|confirm\s+(?:your|the)\s+email)\b/i.test(text);
    if (
      !isEmailAlreadySentStatement &&
      !isSendInfoByEmail &&
      /\b(?:(?:your|the|best|dispatch)\s*email|email\s*(?:address\s*)?(?:to|for)|(?:what(?:'s| is)|give\s+me|send(?:\s+me)?|need|share|drop)\b[^?.\n]{0,45}\bemail\b|\band\s+email\b|where\s*(?:do|should|can)\s*i\s*send)\b/i.test(
        text
      )
    ) {
      addProfileReq('EMAIL');
    }
    if (out.profile_requests.length > 0) {
      out.profile_request = out.profile_requests[0];
    }

    // 7C. Operational & General Mid-Call Broker Questions (so NO question turn ever stalls)
    if (/\b(did you get|have you received|did you receive|got\s+the\s+rate\s*con|rate\s*con(?:firmation)?\s+(?:is\s+)?(?:in\s+your\s+inbox|just\s+went\s+out|on\s+the\s+way))\b/i.test(text)) {
      out.operational_question = 'RATE_CON_SENT';
    } else if (/\b(dispatch(?:ing)?\s*service|dispatch\s*service\s+or\s+(?:the\s+)?carrier|who\s+(?:goes|is)\s+on\s+the\s+rate\s*con|double\s*broker|are you\s+(?:a\s+)?broker)\b/i.test(text)) {
      out.operational_question = 'DISPATCH_IDENTITY';
    } else if (/\b(where\s+(?:is|are)\s+(?:your|the)\s+(?:truck|driver)|how\s+far\s+(?:out|away|is\s+(?:your\s+)?deadhead)|when\s+(?:is|will|does)\s+(?:your|the)\s+truck\s+(?:empty|get\s+empty|clear|ready))\b/i.test(text)) {
      out.operational_question = 'TRUCK_LOCATION';
    } else if (
      /\b(swing\s+doors?|roll\s+up|air\s*ride|e-?track|load\s*locks?|straps?|chains?|binders?|tarps?|pallets?|chute|pre-?cool|continuous|wood\s+floor|minus\s*\d+|degrees?\s*(?:temp|fahrenheit|zero)?|hold\s+(?:zero|minus|temp)|what\s+(?:kind|type|size)\s+(?:of\s+)?(?:trailer|equipment))\b/i.test(text) &&
      // A stated requirement ("set at minus ten continuous", "needs
      // chains and a full tarp") is a load note, not a question to us.
      // Only an actual ask gets the equipment-check stall (Test 45:
      // final deal restate was answered with an equipment stall).
      (/\?/.test(text) ||
        /\b(?:do you have|does (?:your|the) (?:trailer|truck)|can you|is (?:your|the) trailer|what (?:kind|type|size))\b/i.test(text))
    ) {
      out.operational_question = 'EQUIPMENT_SPECS';
    } else if (/\b(hours\s+of\s+service|\bhos\b|driver\s+clock|can\s+(?:your|the)\s+driver\s+(?:make|hit|do)|how\s+soon\s+can\s+(?:he|she|they)\s+(?:deliver|pick|get\s+there))\b/i.test(text)) {
      out.operational_question = 'APPOINTMENT_HOS';
    }
    out.is_general_question =
      /\?/.test(text) ||
      /^(?:can you|do you|will you|could you|would you|are you|is your|how |what |when |where |who |why )\b/i.test(
        text.trim()
      );

    // 7B. Carrier Sales Signals, Fleet Count, Home Base, Topics, Preferences & Objections
    // Explicit fleet size only from trucks/units nouns: "we have two
    // flatbeds and three dry vans" is 5 trucks via equipment sum below,
    // never 2. Equipment-noun counts belong to equipment_list.
    const fleetDigitMatch = text.match(/\b(?:i\s+own|own|i\s+(?:run|have|got)|running|we\s+(?:own|run|ran|operate|have)(?:\s+got)?|we'?ve\s+got|got)\s+(\d{1,3}|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|a\s+couple(?:\s+of)?|couple(?:\s+of)?|half\s+a\s+dozen|a\s+dozen|dozen|both)\s+(?:trucks?|units?|power\s+units?)\b/i) ||
      text.match(/\b(both)\s+(?:trucks?|units?)\s+(?:are|is)\b/i);
    const fleetAllMatch = !fleetDigitMatch && text.match(/\b(\d{1,3}|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)\s+trucks?\s+all\s+(?:flatbeds?|reefers?|dry\s+vans?|step\s+decks?|conestogas?|hotshots?)\b/i);
    if (fleetAllMatch) {
      const tok = fleetAllMatch[1].toLowerCase();
      const count = /^\d+$/.test(tok) ? Number(tok) : ONES[tok];
      if (count) { out.carrier_trucks_count = count; out.carrier_trucks_explicit = true; out.call_mode_hint = 'CARRIER_SALES'; }
    }
    if (fleetDigitMatch) {
      const tok = fleetDigitMatch[1].toLowerCase().replace(/\s+/g, ' ');
      const count = /^\d+$/.test(tok) ? Number(tok)
        : tok === 'both' || /couple/.test(tok) ? 2
        : tok === 'half a dozen' ? 6
        : /dozen/.test(tok) ? 12
        : ONES[tok] ?? undefined;
      if (count && count >= 1 && count <= 500) {
        out.carrier_trucks_count = count;
        out.carrier_trucks_explicit = true;
        out.call_mode_hint = 'CARRIER_SALES';
      }
    }
    if (!out.carrier_trucks_count && out.equipment_list && out.equipment_list.length > 0 && !out.total_rate && !out.loaded_miles && !(out.origin && out.destination) && /\b(?:we|i)\s+(?:have|run|ran|operate|own|got)\b|\brunning\b|\bmy\s+(?:trucks?|fleet)\b|\bboth\b|\btrucks?\s+are\b|\ba\s+couple\b|\bdozen\b/i.test(text)) {
      const totalEq = out.equipment_list.reduce((a, e) => a + (e.count || 0), 0);
      if (totalEq > 0) out.carrier_trucks_count = totalEq;
    }
    // Explicit "<City> <State>" / "<City>, <State>" after a company or a
    // based/in/out-of cue is the home base verbatim — never collapsed to
    // the state market ("Buffalo New York" is not "New York, NY",
    // "Memphis Tennessee" / "Columbus Ohio" are not blank).
    if (!out.total_rate && !out.loaded_miles) {
      const STATE_ABBR: Record<string,string> = {alabama:'AL',alaska:'AK',arizona:'AZ',arkansas:'AR',california:'CA',colorado:'CO',connecticut:'CT',delaware:'DE',florida:'FL',georgia:'GA',hawaii:'HI',idaho:'ID',illinois:'IL',indiana:'IN',iowa:'IA',kansas:'KS',kentucky:'KY',louisiana:'LA',maine:'ME',maryland:'MD',massachusetts:'MA',michigan:'MI',minnesota:'MN',mississippi:'MS',missouri:'MO',montana:'MT',nebraska:'NE',nevada:'NV','new hampshire':'NH','new jersey':'NJ','new mexico':'NM','new york':'NY','north carolina':'NC','north dakota':'ND',ohio:'OH',oklahoma:'OK',oregon:'OR',pennsylvania:'PA','rhode island':'RI','south carolina':'SC','south dakota':'SD',tennessee:'TN',texas:'TX',utah:'UT',vermont:'VT',virginia:'VA',washington:'WA','west virginia':'WV',wisconsin:'WI',wyoming:'WY'};
      const stateAlt = Object.keys(STATE_ABBR).sort((a,b)=>b.length-a.length).join('|');
      const hbRe = new RegExp(`\\b(?:logistics|freight|transport(?:ation)?|trucking|hauling|lines|carriers?|express|group|based|out\\s+of|moved\\s+to|relocated\\s+to|in)\\s*,?\\s+([A-Z][a-z]+(?:\\s+[A-Z][a-z]+){0,2}?)\\s*,?\\s+(${stateAlt})\\b`, 'gi');
      for (const m of laneText.matchAll(hbRe)) {
        const city = m[1].trim().replace(/^(?:in|based\s+in|out\s+of)\s+/i, '');
        if (/^(?:the|a|an|based|out|in|no|not|only)$/i.test(city) || /\b(?:out of|home base|based in)\b/i.test(city)) continue;
        if (US_STATE_NAMES.has(city.toLowerCase())) continue;
        const before = laneText.slice(Math.max(0,(m.index??0)-24), m.index??0);
        if (/\b(?:to|deliver\w*|going|no|avoid|not)\s*$/i.test(before)) continue;
        if (!out.carrier_home_base || /\b(?:correction|actually|not\s+based|moved\s+to)\b/i.test(laneText)) {
          out.carrier_home_base = `${city}, ${STATE_ABBR[m[2].toLowerCase()]}`;
        }
      }
    }
    for (const homeBaseMatch of laneText.matchAll(/\b(?:(?:home\s+base(?:\s+is)?|domiciled(?:\s+in)?|headquartered(?:\s+in)?|moved\s+to|relocated\s+to)\s+|(?:trucks?|vans?|reefers?|flatbeds?|units?|we(?:'re| are)|i(?:'m| am)|based|trucking|transport|freight|lines)\s+(?:out\s+of|based\s+(?:in|out\s+of)|running\s+out\s+of|in)\s+)([A-Z][a-zA-Z.\s]{2,28}?)(?=[.,!?\n]|\s+(?:and|who|what|i\b|we\b)|$)/gi)) {
      const rawHb = homeBaseMatch[1].trim().replace(/[,.]$/, '');
      if (/^(?:based|not|only|rolling|shop|total|one|two|three|four|five|right|now|the|a|an|is|are|in|out)\b/i.test(rawHb)) continue;
      const mktHb = this.locationEngine.findMarketInText(rawHb);
      // Last valid home-base mention wins on correction; a negated city
      // ("not based in Chicago, based in Dallas") is blanked in laneText.
      if (mktHb && !/,\s*[A-Z]{2}$/.test(out.carrier_home_base || '')) {
        out.carrier_home_base = this.formatHomeBaseLabel(mktHb, rawHb);
      } else {
        const stateAbbr: Record<string, string> = { missouri: 'MO', texas: 'TX', oklahoma: 'OK', kansas: 'KS', arkansas: 'AR', colorado: 'CO', 'new mexico': 'NM', arizona: 'AZ', california: 'CA', ohio: 'OH', indiana: 'IN', illinois: 'IL', tennessee: 'TN', georgia: 'GA', florida: 'FL', alabama: 'AL', louisiana: 'LA', mississippi: 'MS', kentucky: 'KY', nebraska: 'NE', iowa: 'IA', minnesota: 'MN', wisconsin: 'WI', michigan: 'MI', pennsylvania: 'PA', virginia: 'VA', 'north carolina': 'NC', 'south carolina': 'SC', 'new york': 'NY' };
        const after = laneText.slice((homeBaseMatch.index || 0) + homeBaseMatch[0].length);
        const st = after.match(/^\s*,\s*(Missouri|Texas|Oklahoma|Kansas|Arkansas|Colorado|New Mexico|Arizona|California|Ohio|Indiana|Illinois|Tennessee|Georgia|Florida|Alabama|Louisiana|Mississippi|Kentucky|Nebraska|Iowa|Minnesota|Wisconsin|Michigan|Pennsylvania|Virginia|North Carolina|South Carolina|New York)\b/i);
        if (!/,\s*[A-Z]{2}$/.test(out.carrier_home_base || '')) out.carrier_home_base = st ? `${rawHb}, ${stateAbbr[st[1].toLowerCase()]}` : rawHb;
      }
    }
    if (!out.carrier_home_base && !out.total_rate && !out.loaded_miles) {
      const trail = laneText.match(/[,\s]([A-Z][a-zA-Z.]+(?:\s+[A-Z][a-zA-Z.]+)?)\s+(Texas|Oklahoma|Kansas|Arkansas|Missouri|Colorado|New Mexico|Arizona|California|Ohio|Indiana|Illinois|Tennessee|Georgia|Florida|Alabama|Louisiana|Mississippi|Kentucky|Nebraska|Iowa|Minnesota|Wisconsin|Michigan|Pennsylvania|Virginia|Carolina|York)\s*(?:[.!?]|$)/i);
      if (trail && /\b(?:transport|trucking|freight|hauling|lines|dry van|reefer|flatbed)\b/i.test(text)) {
        const mkt = this.locationEngine.findMarketInText(`${trail[1]} ${trail[2]}`);
        if (mkt) out.carrier_home_base = this.formatHomeBaseLabel(mkt, `${trail[1]} ${trail[2]}`);
      }
    }
    // Bare home base: "Sam Ortiz, Ortiz Transport. Two dry vans.
    // Lubbock." / "Delgado Transport, El Paso." A lone known-city
    // sentence (or company + comma + city) in a carrier intro with no
    // lane/rate is the home base, never a lane endpoint.
    if (!out.carrier_home_base && !out.total_rate && !out.loaded_miles && (out.equipment_list?.length || out.broker_company)) {
      for (const sent of laneText.split(/(?<=[.!?])\s+/)) {
        const bare = sent.trim().replace(/[.!?]+$/, '');
        const cityOnly = bare.match(/^([A-Z][a-z]+(?:\s+[A-Z][a-z]+){0,2})(?:\s*,?\s+([A-Z][a-z]+(?:\s+[A-Z][a-z]+)?))?$/);
        const coCity = bare.match(/^.+?(?:transport|trucking|freight|hauling|lines|express|logistics)\s*,\s*([A-Z][a-z]+(?:\s+[A-Z][a-z]+){0,2})$/i);
        const cand = coCity ? coCity[1] : cityOnly && bare.split(/\s+/).length <= 3 ? bare : null;
        if (!cand) continue;
        if (/\b(?:transport|trucking|freight|hauling|lines|express|logistics|reefer|flatbed|dry|van|trucks?)\b/i.test(cand)) continue;
        const mkt = this.locationEngine.findMarketInText(cand);
        if (mkt) {
          out.carrier_home_base = this.formatHomeBaseLabel(mkt, cand);
          break;
        }
      }
    }
    if (/\b(?:who is this and what do you do|what do you do exactly|how do you work with carriers|owner[- ]operator)\b/i.test(text) && !out.total_rate && !out.loaded_miles) {
      out.call_mode_hint = 'CARRIER_SALES';
    }

    const addTopic = (t: CarrierSalesTopic) => {
      if (!out.carrier_topics.includes(t)) out.carrier_topics.push(t);
    };
    const addObj = (o: string) => {
      if (!out.carrier_objections_found.includes(o)) out.carrier_objections_found.push(o);
    };
    const addPref = (p: string) => {
      if (!out.carrier_preferences_found.includes(p)) out.carrier_preferences_found.push(p);
    };

    const hasFreightPitch = Boolean(out.total_rate || out.loaded_miles || (out.origin && out.destination));

    if (!hasFreightPitch && /\b(?:first\s+load\s+(?:is\s+|really\s+)?free|is\s+(?:the\s+)?first\s+load\s+(?:really\s+)?free|free\s+first\s+load|try\s+(?:you|one)\s+for\s+free)\b/i.test(text)) {
      addTopic('FIRST_LOAD_FREE');
      out.call_mode_hint = 'CARRIER_SALES';
    }
    if (!hasFreightPitch && /\b(?:already\s+have\s+(?:a\s+)?dispatcher|got\s+(?:a\s+)?dispatcher|someone\s+booking|my\s+cousin\s+dispatch(?:es|ing)|cousin\s+dispatching|already\s+working\s+with\s+a\s+dispatch)\b/i.test(text)) {
      out.carrier_objection = 'HAS_DISPATCHER';
      out.call_mode_hint = 'CARRIER_SALES';
      addObj('Already Has Dispatcher');
    }
    if (!hasFreightPitch && /\b(?:last\s+dispatcher|previous\s+dispatcher|prior\s+dispatcher|tried\s+(?:a\s+)?dispatch(?:er)?(?:\s+before)?|burned\s+(?:me|us)|took\s+my\s+money|ghosted)\b/i.test(text)) {
      addTopic('PREVIOUS_DISPATCHER');
      addObj('Previous Dispatcher');
      out.call_mode_hint = 'CARRIER_SALES';
    }
    if (!hasFreightPitch && /\b(?:cheaper|less\s+money|(?:one\s+(?:hundred\s+(?:and\s+)?)?fifty|\$?150)\s*(?:a|per|\/)\s*w(?:ee)?k|(?:other\s+dispatch(?:er|es)?|they)\s+(?:charge|offer|do\s+it|want)\s+(?:one\s+(?:hundred\s+(?:and\s+)?)?fifty|\$?150)|too\s+expensive|cut\s+me\s+a\s+deal|discount)\b/i.test(text)) {
      addTopic('CHEAPER_COMPETITOR');
      addObj('Cheaper Competitor ($150/wk)');
      out.carrier_objection = out.carrier_objection || 'CHEAPER_COMPETITOR';
      out.call_mode_hint = 'CARRIER_SALES';
    }
    if (!hasFreightPitch && /\b(?:guarantee|guaranteed|truck\s+sits?|sits?\s+idle|no\s+loads?|zero\s+loads?|don'?t\s+find|do\s+i\s+still\s+pay|still\s+have\s+to\s+pay|what\s+if\s+you\s+don'?t\s+book)\b/i.test(text)) {
      addTopic('GUARANTEE_SITTING');
      addObj('Guarantee / Sitting Idle');
      out.carrier_objection = out.carrier_objection || 'GUARANTEE';
    }
    if (!hasFreightPitch && (/\b(?:flat\s+(?:fee|rate)|percentage|percent|how\s+much\s+(?:do\s+you\s+charge|is\s+the\s+fee)|(?:two\s+(?:hundred\s+)?fifty|\$?250)\s*(?:a|per|\/)\s*w(?:ee)?k|why\s+(?:flat|not\s+a?\s*percent)|dispatch\s+fee|weekly\s+fee|your\s+(?:fee|charge|price|commission))\b/i.test(text) || out.is_fee_question)) {
      addTopic('FEE_FLAT_PCT');
      addObj('Fee ($250/wk vs %)');
      out.carrier_objection = out.carrier_objection || 'FEE';
    }
    if (/\b(?:dat|truckstop|load\s*boards?|do\s+you\s+call\s+(?:the\s+)?brokers?|call\s+(?:the\s+)?brokers|find\s+(?:the\s+)?loads|book\s+my\s+loads|use\s+(?:dat|debt)\b.*\bbrokers)\b/i.test(text)) {
      addTopic('DAT_AND_BROKERS');
    }
    if (/\b(?:broker\s+doesn'?t\s+pay|doesn'?t\s+pay|non[- ]?pay|factoring|rate\s+con(?:firmation)?\s+(?:in\s+my|in\s+whose|under\s+my)\s+name|who\s+pays\s+me|who\s+gets\s+paid|touch\s+my\s+money)\b/i.test(text)) {
      addTopic('NON_PAY_FACTORING');
      addObj('Factoring / Broker Non-Pay');
      if (!out.carrier_objection) out.carrier_objection = 'FACTORING_PAY';
    }
    if (/\b(?:how\s+do\s+i\s+pay|when\s+do\s+i\s+pay|payment\s+method|zelle|zale|wise|wire|ach|bank\s+transfer|cash\s*app|venmo|paypal|credit\s+card|debit\s+card|card\s+payments?|pay\s+by\s+(?:card|check|cheque)|mail\s+(?:you\s+)?a\s+check|by\s+check|factoring[^.!?]{0,40}(?:deduct|take|withhold)|deduct[^.!?]{0,30}(?:fee|settlement)|monday\s+in\s+advance|when\s+is\s+(?:the\s+)?(?:fee|it)\s+due)\b/i.test(text)) {
      addTopic('PAY_METHOD_TIMING');
      addObj('Payment Method / Timing');
    }
    if (/\b(?:contract|locked\s+in|commitment|how\s+long|cancel|cancellation|stop\s+working|notice\s+to\s+stop)\b/i.test(text)) {
      addTopic('CONTRACT_CANCEL');
      addObj('Contract / Cancel');
      if (!out.carrier_objection) out.carrier_objection = 'CONTRACT';
    }
    if (/\b(?:what\s+do\s+you\s+need\s+(?:from\s+me\s+)?to\s+(?:start|sign\s+up|get\s+started)|what\s+documents|paperwork\s+to\s+start|mc\b.*\bw-?9|coi\b.*\bw-?9|w-?9)\b/i.test(text)) {
      addTopic('ONBOARDING_DOCS');
    }
    if (/\b(?:driver\s+(?:cell|phone|number)|my\s+(?:driver'?s?|cell)\s+(?:phone|number)|why\s+do\s+you\s+need\s+(?:my\s+|driver\s+)?cell)\b/i.test(text)) {
      addTopic('DRIVER_CELL');
    }
    if (/\b(?:weekends?\s+(?:off|home)|home\s+(?:every|on)\s+weekends?|no(?!\s+(?:problem|issue|trouble)\b)\s+(?:[^.!?]{0,24}\b)?(?:california|ca|new\s+york|ny)\b|stay\s+out\s+of\s+(?:[^.!?]{0,24}\b)?(?:ca|ny|california|new\s+york)|avoid\s+(?:[^.!?]{0,24}\b)?(?:ca|ny|california|new\s+york))\b/i.test(text)) {
      addTopic('WEEKENDS_NO_CA_NY');
      if (/\bweekends?\b/i.test(text)) {
        addPref('Weekends home');
        addObj('Weekends Home');
      }
      if (/\b(?:no(?!\s+(?:problem|issue|trouble)\b)|avoid|stay\s+out\s+of)\s+(?:[^.!?]{0,24}\b)?(?:california|ca)\b/i.test(text) && !findPositivePlaces(text).includes('California') && !/\bused\s+to\s+(?:avoid|stay\s+out\s+of)\b[^.!?]{0,30}\bcalifornia\b/i.test(text)) {
        addPref('No California');
        addObj('No CA/NY');
      }
      if (/\b(?:no(?!\s+(?:problem|issue|trouble)\b)|avoid|stay\s+out\s+of)\s+(?:[^.!?]{0,24}\b)?(?:new\s+york|ny)\b/i.test(text) && !findPositivePlaces(text).includes('New York') && !/\bused\s+to\s+(?:avoid|stay\s+out\s+of)\b[^.!?]{0,30}\bnew\s+york\b/i.test(text)) {
        addPref('No New York');
        addObj('No CA/NY');
      }
    }
    if (/\bhome\s+(?:most|every|on)\s+weekends?\b/i.test(text)) { addPref('Weekends home'); addTopic('WEEKENDS_NO_CA_NY'); }
    {
      const homeDay = text.match(/\bhome\s+(?:every|on|by)\s+(friday|monday|tuesday|wednesday|thursday|saturday|sunday)s?\b/i);
      if (homeDay) addPref(`Home every ${homeDay[1][0].toUpperCase()}${homeDay[1].slice(1).toLowerCase()}`);
      else if (/\bhome\s+(?:every\s+week|weekly)\b/i.test(text)) addPref('Home weekly');
    }
    {
      // Spoken per-mile minimums: "three twenty five a mile" = $3.25,
      // "three ten" = $3.10, "three oh five" = $3.05, "two ninety" = $2.90,
      // "three dollars twenty five cents", "three point two five", "$3.25/mi".
      // The whole spoken amount must be consumed, never just the last word
      // ("three twenty five" must not collapse to $5.00).
      // Shared spoken per-mile amount, incl. "three and a quarter" = 3.25
      // and "three and a half" = 3.50.
      const AMOUNT = RPM_AMOUNT;
      const parseAmount = parseRpmAmount;
      const PER_MILE = '(?:\\s*(?:dollars?\\s*)?(?:a|per)\\s+mile|\\s*\\/\\s*mi(?:le)?\\b|\\s+per\\s+mi\\b)';
      const minCandidates: Array<{ index: number; amount: string }> = [];
      for (const re of [
        new RegExp(`\\b(?:minimum(?:\\s+is)?|min\\s+is|at\\s+least|no\\s+less\\s+than|won'?t\\s+run\\s+(?:cheap\\s+)?(?:under|below)|don'?t\\s+run\\s+(?:under|below)|need\\s+at\\s+least|has\\s+to\\s+be\\s+at\\s+least)\\b[^.!?]{0,40}?(${AMOUNT})${PER_MILE}`, 'gi'),
        new RegExp(`\\b(${AMOUNT})${PER_MILE}[^.!?]{0,30}\\b(?:minimum|at\\s+least|all\\s+in|or\\s+(?:we\\s+)?(?:pass|don'?t\\s+run))\\b`, 'gi'),
      ]) {
        for (const m of text.matchAll(re)) {
          const amountIdx = (m.index ?? 0) + m[0].toLowerCase().indexOf(m[1].toLowerCase());
          const beforeAmount = text.slice(Math.max(0, amountIdx - 24), amountIdx);
          if (/\bnot\s*(?:at\s+|for\s+)?\$?\s*$/i.test(beforeAmount)) continue;
          minCandidates.push({ index: amountIdx, amount: m[1] });
        }
      }
      minCandidates.sort((a, b) => a.index - b.index);
      const minRate: [null, string] | null = minCandidates.length
        ? [null, minCandidates[minCandidates.length - 1].amount]
        : null;
      if (minRate) {
        const val = parseAmount(minRate[1]);
        // Every distinct minimum stated, not only the last one.
        for (const c of minCandidates) {
          const v = parseAmount(c.amount);
          if (v && v >= 0.5 && v <= 20) addPref(`Minimum $${v.toFixed(2)}/mi`);
        }
        if (!minCandidates.length) addPref('Minimum rate per mile');
        // Second equipment minimum in the same breath inherits the
        // per-mile context: "dry van needs at least two ninety a mile
        // all in, reefer three fifty" also records Reefer $3.50/mi.
        for (const m of text.matchAll(
          new RegExp(`\\b(dry\\s+van|reefer|flatbed|step\\s+deck|conestoga|hotshot|hopper(?:\\s+bottom)?|tanker)\\s+(?:needs?\\s+(?:at\\s+least\\s+)?|minimum\\s+(?:is\\s+)?|min\\s+(?:is\\s+)?|is\\s+|at\\s+least\\s+)?(${AMOUNT})\\b(?!\\s*(?:trucks?|loads?|miles?|hours?|days?))`, 'gi')
        )) {
          const v2 = parseAmount(m[2]);
          if (!v2 || v2 < 0.5 || v2 > 20) continue;
          void val;
          const label = m[1].replace(/\s+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
          addPref(`Minimum $${v2.toFixed(2)}/mi (${label})`);
        }
      } else if (/\bminimum\b[^.!?]{0,40}\b(?:a\s+mile|per\s+mile)\b|\b(?:a\s+mile|per\s+mile)\b[^.!?]{0,40}\bminimum\b/i.test(text)) {
        // Scoped match may have been consumed by a negated amount
        // ("not one eighty five a mile, two ten a mile minimum"):
        // fall back to the last non-negated per-mile figure.
        addPref(
          out.rate_per_mile_hint
            ? `Minimum $${out.rate_per_mile_hint.toFixed(2)}/mi`
            : 'Minimum rate per mile'
        );
      }
    }
    {
      const NUM = '(\\d{1,3}|(?:twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety)[-\\s](?:one|two|three|four|five|six|seven|eight|nine)|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|a hundred|one hundred)';
      const dh =
        text.match(new RegExp(`\\bno\\s+deadhead\\s+over\\s+${NUM}\\s*miles?\\b`, 'i')) ||
        text.match(new RegExp(`\\b(?:max\\s+)?deadhead\\s+(?:under|below|max(?:imum)?|over|no\\s+more\\s+than|up\\s+to|of)?\\s*${NUM}\\s*miles?\\b`, 'i')) ||
        text.match(new RegExp(`\\b${NUM}\\s*miles?\\s+(?:max\\s+)?deadhead\\b`, 'i'));
      if (dh) {
        const tok = dh[1].toLowerCase().replace(/-/g, ' ');
        const val = /^\d+$/.test(tok) ? Number(tok)
          : tok === 'a hundred' || tok === 'one hundred' ? 100
          : tok.includes(' ') && TENS[tok.split(' ')[0]] ? TENS[tok.split(' ')[0]] + (ONES[tok.split(' ')[1]] || 0)
          : ONES[tok] ?? TENS[tok];
        addPref(val ? `Deadhead limit ${val} mi` : 'Deadhead limit');
      } else if (/\bdeadhead\s+(?:limit|under|below|max|over)\b/i.test(text)) addPref('Deadhead limit');
    }
    if (/\bno[-\s]?touch\b|\bdriver\s+(?:doesn'?t|does\s+not|won'?t)\s+touch\b/i.test(text)) addPref('No-touch freight');
    if (/\b(?:no|not|never)\s+drop\s*(?:and|&|-)\s*hook\b/i.test(text)) addPref('No drop and hook');
    else if (/\bdrop\s*(?:and|&|-)\s*hook\s+only\b|\bonly\s+drop\s*(?:and|&|-)\s*hook\b/i.test(text)) addPref('Drop and hook only');
    else if (/\bdrop\s*(?:and|&|-)\s*hook\b/i.test(text)) addPref('Drop and hook');
    if (/\bno\s+live\s+(?:loads?|unloads?)\b/i.test(text)) addPref('No live loads');
    {
      const tarpAmt = text.match(/\btarp(?:\s+(?:pay|money|fee))?\b[^.!?]{0,30}?\$\s*(\d{2,4})\b/i) ||
        text.match(/\$\s*(\d{2,4})\b[^.!?]{0,20}?\btarp\b/i);
      if (/\bno\s+tarp(?:\s+loads?)?\b|\bnever\s+tarp\b|\bwon'?t\s+tarp\b/i.test(text) && !tarpAmt) addPref('No tarp loads');
      else if (tarpAmt) addPref(`Tarp pay minimum $${Number(tarpAmt[1])}`);
    }
    if (/\btarp\s+(?:pay|money|fee)\b[^.!?]{0,30}\b(?:separate|extra|always|on top)\b|\b(?:separate|extra)\s+tarp\s+(?:pay|money|fee)\b|\btarp\s+pay\s+separate\b/i.test(text)) addPref('Tarp pay separate');
    {
      const washAmt = text.match(/\bwashout\b[^.!?]{0,40}?\$\s*(\d{2,4})\b/i) ||
        text.match(/\$\s*(\d{2,4})\b[^.!?]{0,20}?\bwashout\b/i);
      if (washAmt) addPref(`Washout reimbursement minimum $${Number(washAmt[1])}`);
    }
    if (/\bwashout\s+(?:pay|money|fee)\b[^.!?]{0,30}\b(?:separate|extra|always|on top)\b|\b(?:separate|extra)\s+washout\s+(?:pay|money|fee)\b|\bwashout\s+pay\s+separate\b/i.test(text)) addPref('Washout pay separate');
    if (/\bhome\s+nightly\b|\bhome\s+every\s+night\b/i.test(text)) addPref('Home nightly');
    if (/\bno\s+weekend\s+(?:work|loads?|driving)\b|\bno\s+weekends\b|\bweekends?\s+off\b/i.test(text)) addPref('No weekend work');
    if (/\bno\s+night\s+(?:driving|loads?|work)\b|\bno\s+nights\b|\bnever\s+drive\s+at\s+night\b/i.test(text)) addPref('No night driving');
    {
      const maxW = text.match(/\bmax(?:imum)?\s+weight\s+(?:is\s+)?(\d{1,2},\d{3}|\d{4,5})\b/i);
      if (maxW) addPref(`Max weight ${Number(maxW[1].replace(/,/g, '')).toLocaleString()} lbs`);
    }
    if (/\bno\s+hazmat\b|\bnever\s+hazmat\b|\bno\s+hazardous\b/i.test(text)) addPref('No hazmat');
    if (/\bonly\s+(?:the\s+)?southeast\b|\bsoutheast\s+(?:only|lanes?\s+only)\b/i.test(text)) addPref('Only Southeast');
    {
      // Exceptions: "No Northeast except New York City" keeps the
      // no-go AND records the exception; never a plain positive.
      const exc = text.match(/\bexcept\s+([A-Z][a-z]+(?:\s+[A-Z][a-z]+){0,2})\b/);
      if (exc && /\b(?:no|never|avoid|stay\s+out\s+of)\b[^.!?]{0,50}\bexcept\b/i.test(text)) {
        addPref(`Exception: ${exc[1].trim()} OK`);
      }
    }
    {
      // Explicit preferred-lane states only ("preferred lanes are
      // Kansas, Nebraska, Iowa and Oklahoma" / "we prefer Kansas,
      // Nebraska and Iowa lanes"). A bare state list, a lane pitch, or
      // a negated preference never lands here; at least two states.
      const stateAlt = [...US_STATE_NAMES].sort((a, b) => b.length - a.length).join('|');
      const laneList = `((?:${stateAlt})(?:\\s*(?:,|and|or)\\s*(?:${stateAlt})){1,7})`;
      const prefLanes =
        text.match(new RegExp(`\\bpreferred\\s+lanes?\\s*(?:are|is|:)?\\s*${laneList}\\b`, 'i')) ||
        text.match(new RegExp(`\\b(?:we|i)\\s+prefer\\s+(?:running\\s+(?:in\\s+)?)?${laneList}\\s+lanes?\\b`, 'i'));
      if (prefLanes && !/\bprefer\s+(?:not|no)\b/i.test(text)) {
        const states = prefLanes[1]
          .split(/\s*(?:,|\band\b|\bor\b)\s*/i)
          .map((s) => s.trim().toLowerCase())
          .filter((s) => US_STATE_NAMES.has(s))
          .map((s) => s.split(' ').map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(' '));
        const unique = [...new Set(states)];
        if (unique.length >= 2) addPref(`Preferred lanes: ${unique.join(', ')}`);
      }
    }
    {
      // Specific no-go areas, never generic: "no Chicago and no East
      // Coast", "stay out of the Northeast", "don't send me to Miami or
      // Florida", guarded STT "know Chicago, know Miami" (= no). Positive
      // "we know Chicago well" never lands here (see findNoGoPlaces).
      const noGoHits = findNoGoPlaces(text);
      for (const hit of noGoHits) {
        addPref(`No ${hit.label}`);
        if (hit.label === 'California' || hit.label === 'New York') {
          addObj('No CA/NY');
          addTopic('WEEKENDS_NO_CA_NY');
        }
      }
      if (noGoHits.length > 0) addObj('No-go areas');
      else if (/\bno[-\s]?go\s+areas?\b/i.test(text)) addPref('No-go areas');
    }
    {
      // "dry van is down till Thursday" and the clipped "dry van down
      // till Thursday" (Test 32); bare "down" without till/until is
      // never enough ("dry van down the road" is a direction).
      const down =
        text.match(/\b(step\s+deck|dry\s+van|reefer|flatbed|hotshot|conestoga|hopper|van|truck)\s+is\s+(?:in\s+the\s+shop|in\s+shop|down|out\s+of\s+service|broken\s+down)\b(?:\s+(?:till|until)\s+(\w+))?/i) ||
        text.match(/\b(step\s+deck|dry\s+van|reefer|flatbed|hotshot|conestoga|hopper|van|truck)\s+(?:in\s+the\s+shop|in\s+shop|out\s+of\s+service|down)\s+(?:till|until)\s+(\w+)/i);
      if (down) {
        const eqLabel = down[1].toLowerCase().replace(/\b\w/g, (c) => c.toUpperCase());
        addPref(`${eqLabel} in shop${down[2] ? ` till ${down[2][0].toUpperCase()}${down[2].slice(1).toLowerCase()}` : ''}`);
      }
      // Counted availability only ("three rolling", "3 trucks rolling
      // right now"); "rolling again" / "keep rolling" is not a count.
      const rolling = text.match(/\b(one|two|three|four|five|six|seven|eight|nine|ten|\d{1,2})\s+(?:trucks?\s+)?rolling\b/i);
      if (rolling) {
        const n = /^\d+$/.test(rolling[1]) ? Number(rolling[1]) : ONES[rolling[1].toLowerCase()];
        if (n && n >= 1 && n <= 50) addPref(`${n} trucks rolling`);
      }
    }
    if (/\b(?:rate\s+per\s+mile|per\s+mile|rpm|what\s+rate\s+can\s+you\s+get|how\s+much\s+(?:a|per)\s+mile|promise.*\$?\d)\b/i.test(text) && !out.loaded_miles) {
      addTopic('RPM_PROMISE');
    }
    if (/\b(?:(?:start|begin|ready|roll|go)\s+(?:on\s+)?monday|(?:if\s+i\s+say\s+)?yes\b.*\bmonday|if\s+we\s+start\s+monday)\b/i.test(text)) {
      addTopic('START_MONDAY');
    }
    if (/\b(?:who\s+is\s+this|what\s+do\s+you\s+do(?:\s+exactly)?|how\s+does\s+(?:this|gohar)\s+work|what\s+do\s+i\s+get)\b/i.test(text)) {
      addTopic('WHAT_WE_DO');
    }
    if (/\b(?:accent|where(?:'s| is)\s+that\s+from|why\s+do\s+you\s+sound|sound\s+different|foreign)\b/i.test(text)) {
      addTopic('ACCENT_ORIGIN');
      addObj('Pakistan / Accent');
      if (!out.carrier_objection) out.carrier_objection = 'PAKISTAN_TRUST';
    } else if (out.is_location_question || /\b(?:pakistan|trust|overseas|steal.*money|stateside)\b/i.test(text)) {
      addTopic('PAKISTAN_BASE');
      addObj('Pakistan / Accent');
      if (!out.carrier_objection && !out.total_rate && !out.origin && !out.profile_request) {
        out.carrier_objection = 'PAKISTAN_TRUST';
      }
    }

    const noEmailInstruction = /\b(?:no\s+emails?|don'?t\s+email\s+me|do\s+not\s+email\s+me|not\s+by\s+email|no\s+email\s+please)\b/i.test(text);
    if (!noEmailInstruction && /\b(send\s+(?:me\s+)?(?:the\s+)?(?:info|details|agreement|packet|overview)|send\s+it\s+to\s+\S+\s+at\s+\S+\s+dot\s+\w+|send\s+(?:the\s+)?(?:info|something\s+in\s+writing|agreement\s+in\s+writing)|something\s+in\s+writing|in\s+writing|send\s+it\s+over|(?<!don'?t\s|do\s+not\s)email\s+me|text\s+me|send\s+packet|website|i\s+want\s+(?:the\s+)?(?:info|details))\b/i.test(text) && !out.total_rate && !out.origin && (!out.profile_request || out.profile_request === 'EMAIL')) {
      out.carrier_objection = 'SEND_INFO';
      addObj('Send Info / Agreement in Writing');
    } else if (/\b(think\s+(?:about|on)\s+it|need\s+to\s+think|talk\s+to\s+my\s+partner|(?<!don'?t\s|do\s+not\s)call\s+(?:me|you)\s+(?:back\s+)?(?:tomorrow|monday|tuesday|wednesday|thursday|friday|saturday|sunday|next\s+week)|maybe\s+later|not\s+ready\s+yet)\b/i.test(text) && !out.total_rate && (!out.profile_request || out.profile_request === 'EMAIL')) {
      out.carrier_objection = 'NEED_TO_THINK';
      addObj('Think On It');
    } else if (/\b(driving\s+right\s+now|on\s+the\s+road|sleeping|can'?t\s+talk\s+now)\b/i.test(text) && !out.total_rate && !out.profile_request) {
      out.carrier_objection = 'BAD_WINDOW';
      addObj('Bad Window / Driving');
    } else if (/\b(pakistan|trust|overseas|steal.*money|touch.*money|where.*calling\s+from|accent)\b/i.test(text) && !out.total_rate && !out.origin && !out.profile_request) {
      out.carrier_objection = out.carrier_objection || 'PAKISTAN_TRUST';
      addObj('Pakistan / Accent');
    }
    if (/\b(yes,? text me|sure,? send (?:a )?text|you can text)\b/i.test(text)) {
      out.carrier_sms_permission = true;
    }

    // 8. Accessorials
    if (hasAccessorialTerm(text, 'detention')) out.accessorial_mentions.push('detention');
    if (hasAccessorialTerm(text, 'lumper')) out.accessorial_mentions.push('lumper');
    if (/\b(tonu|truck order not used)\b/i.test(text)) out.accessorial_mentions.push('tonu');
    if (/\blayover\b/i.test(text)) out.accessorial_mentions.push('layover');

    // 9. Callback Request ("call me back ..." AND "call you back ...").
    // A phone-number question ("what number can I call you back on?") and
    // a negated instruction ("don't call me back, email me") are never a
    // callback request. A negated day ("Friday, not tomorrow") is stripped
    // so the due day is Friday only.
    const isPhoneNumberQuestion =
      /\b(?:what(?:'s| is)?\s+(?:your\s+)?(?:phone\s+)?(?:number|cell)|your\s+(?:phone\s+)?number|what\s+number\s+can\s+i|best\s+number\s+to\s+(?:call|reach)|number\s+to\s+call\s+you)\b/i.test(text);
    if (!isPhoneNumberQuestion) {
      const cbRe = /\b((?:call\s*(?:(?:me|you|him|her|them)\s*)?(?:back\s*)?|call)\s*(?:in\s*(?:\d+|one|two|three|four|five|six|seven)\s*(?:min(?:ute)?s?|hours?|days?)(?:\s+at\s*\d{1,2}(?::\d{2})?\s*(?:am|pm)?)?|(?:next\s+)?(?:tomorrow|today|tonight|monday|tuesday|wednesday|thursday|friday|saturday|sunday|next\s+week)(?:\s+(?:morning|afternoon|evening))?(?:\s+(?:at|after)\s*(?:\d{1,2}(?::\d{2})?\s*(?:am|pm)?|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)(?:\s*(?:am|pm))?)?(?:\s+(?:eastern|central|mountain|pacific|ET|CT|MT|PT))?|(?:after|at)\s*(?:\d{1,2}(?::\d{2})?\s*(?:am|pm)?|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)(?:\s*(?:am|pm))?(?:\s+(?:tonight|today|tomorrow|eastern|central|mountain|pacific|ET|CT|MT|PT))?|later|this afternoon)(?:\s+(?:morning|afternoon|evening))?(?:\s+at\s*\d{1,2}(?::\d{2})?\s*(?:am|pm)?)?(?:\s+(?:eastern|central|mountain|pacific|ET|CT|MT|PT))?|try\s*(?:me|again)\s*(?:in|at|tomorrow)[^.!?\n]*)/gi;
      for (const cbMatch of text.matchAll(cbRe)) {
        const beforeCb = text.slice(Math.max(0, (cbMatch.index ?? 0) - 16), cbMatch.index ?? 0);
        // "Don't call tomorrow. Call me next Tuesday..." — skip the negated
        // instruction, keep scanning for the real one.
        if (/\b(?:don'?t|do\s+not|never|no)\s*$/i.test(beforeCb)) continue;
        out.callback_request = cbMatch[1]
          .replace(/,?\s*\bnot\s+(?:tomorrow|monday|tuesday|wednesday|thursday|friday|saturday|sunday|today)\b/gi, '')
          .replace(/\s+/g, ' ')
          .trim();
        break;
      }
    }

    // 10. Off-Topic Classifier (Safe Small-Talk vs Politics/Religion Deflect)
    if (/\b(weather|rain(?:ing)?|pouring|snow(?:ing)?|cold outside|hot outside|hot over there|is it hot|storm|soggy|traffic|road)\b/i.test(text)) {
      out.off_topic_kind = 'WEATHER';
    } else if (/\b(another truck|extra truck|more trucks|second truck|other trucks)\b/i.test(text)) {
      out.off_topic_kind = 'ANOTHER_TRUCK';
    } else if (/\b(politics|election|president|republican|democrat|religion|church|mosque|married|how old)\b/i.test(text)) {
      out.off_topic_kind = 'POLITICS_RELIGION';
    } else if (/\b(football|nfl|nba|cricket|game last night|weekend plans|family|kids)\b/i.test(text)) {
      out.off_topic_kind = 'WEEKEND_SPORTS';
    } else if (
      /\?/.test(text) &&
      !out.total_rate &&
      !out.rate_per_mile_hint &&
      !out.loaded_miles &&
      !out.origin &&
      !out.destination &&
      !out.profile_request &&
      out.profile_requests.length === 0 &&
      !out.operational_question &&
      !out.carrier_objection &&
      !out.is_location_question &&
      !out.is_fee_question &&
      !out.out_of_scope_question &&
      !out.problem_kind &&
      !out.emergency_kind &&
      !out.broker_problem_kind &&
      !out.paperwork_topic &&
      out.accessorial_mentions.length === 0 &&
      !out.callback_request &&
      !/\b(available|open|rate|miles|pay|pick|deliver|load|mc|dot|email)\b/i.test(text)
    ) {
      out.off_topic_kind = 'GENERIC_OFFTOPIC';
    }

    const isHypotheticalOrPastScreening =
      (/\b(?:last\s+(?:month|week|year)|if\s+(?:a|my|the)\s+driver|what\s+would\s+you(?:\s+have)?|do\s+you\s+(?:call|handle|fight|talk))\b/i.test(text) && /\?/.test(text)) ||
      /\bhypothetical(?:ly)?\b|\bno\s+emergency\b|\bjust\s+asking\b[^.!?]{0,40}\b(?:future|hypothetical)\b|\bwhat\s+would\s+you\s+do\b[^.!?]{0,60}\bif\b/i.test(text);
    if (isHypotheticalOrPastScreening) out.no_emergency = true;
    // Normal update is not a problem: temp at set point, everything
    // normal, on time — no alarm/rising/shutdown language.
    const normalUpdate =
      /\b(?:everything\s+(?:is\s+)?normal|all\s+normal|temp(?:erature)?\s+is\s+(?:fine|normal|stable)|set\s*point\s+is\b[^.!?]{0,40}\beverything\s+normal|just\s+updating\s+you|on\s+time\s+for\s+delivery)\b/i.test(text) &&
      !/\b(?:alarm|rising|climbing|shut\s+down|stopped|broke|accident|late|delay)\b/i.test(text);
    if (normalUpdate) { out.normal_update = true; out.no_emergency = true; }

    // 11. Dispatcher Problems Playbook Extractors (Emergency, Carrier/Driver Problem, Broker Problem, Paperwork, Stop/Tarp/Opt-Out)
    // Reefer spoilage risk: temperature climbing (spoken or digits), a
    // was-X-now-Y rise, above setpoint, or a reefer alarm on a frozen load.
    // This outranks HOS/delay in the report however the call develops.
    const reeferSpoilage =
      /\btemp(?:erature)?\b[^.!?\n]{0,50}\b(?:rising|climbing|going\s+up|creeping\s+up|increasing|spiking|warming|spoil(?:ed|ing))\b/i.test(text) ||
      /\b(?:rising|climbing|warming\s+up)\b[^.!?\n]{0,30}\btemp(?:erature)?\b/i.test(text) ||
      /\btemp(?:erature)?\s+(?:was|started\s+at|from)\b[^.!?\n]{0,40}\b(?:now|to|up\s+to)\b/i.test(text) ||
      /\b(?:above\s+(?:the\s+)?set\s*point|degrees?\s+above|set\s*point\b[^.!?\n]{0,40}\b(?:actual|box|now)\b)/i.test(text) ||
      (/\breefer\s+alarm\b/i.test(text) && /\b(?:frozen|temp(?:erature)?|degrees?|set\s*point)\b/i.test(text)) ||
      (/\bfrozen\b/i.test(text) &&
        /\btemp(?:erature)?\b[^.!?\n]{0,30}(?:\d|thirty|forty|fifty|sixty|seventy|eighty|ninety)/i.test(text) &&
        !/\b(?:minus|negative|below\s+zero)\b/i.test(text)) ||
      /\b(reefer\s+(?:units?\s+)?(?:is\s+|was\s+)?(?:stop(?:ped)?|shut(?:ting)?\s*down|fail(?:ed|ing)|not\s+cooling|isn'?t\s+cooling|died|down)|(?:unit|compressor)\s+down)\b/i.test(text);
    if (reeferSpoilage && !isHypotheticalOrPastScreening && !normalUpdate) {
      out.reefer_spoilage_risk = true;
    }
    // A near miss with nobody hurt is not an accident emergency.
    const seriousAccident =
      /\b(?:injured|injury|ambulance|911|blocking|roll(?:ed)?\s*over|hospital)\b/i.test(text) ||
      (/\bhurt\b/i.test(text) && !/\b(?:nobody|no\s*one|not|isn'?t)\b[^.!?\n]{0,20}\bhurt\b/i.test(text));
    const nearMissOnly =
      /\b(?:near\s+miss|mirror\s+(?:got\s+)?(?:clipped|hit|knocked)|clipped\s+(?:the\s+)?mirror)\b/i.test(text) &&
      !seriousAccident;
    // A tire blowout with nobody hit and a police-report QUESTION ("do
    // we need a police report if nobody hit anything?") is a breakdown,
    // never an accident emergency. Trooper on scene alone is not either.
    const explicitCollision =
      /\b(?:accident|crash(?:ed)?|wreck|rear[- ]ended|got\s+hit|collision|roll(?:ed)?\s*over)\b/i.test(text) &&
      !/\b(?:no|not|never)\s+(?:an?\s+)?(?:accident|collision)\b/i.test(text);
    const noCollision =
      /\b(?:nobody|no\s*one|no\s+one)\s+(?:was\s+)?(?:hit|hurt|injured)\b|\bno\s+(?:accident|collision)\b|\bdidn'?t\s+hit\s+(?:anything|anyone|anybody)\b|\bnot\s+(?:an?\s+)?accident\b/i.test(text) &&
      !seriousAccident &&
      !explicitCollision;
    const policeReportQuestion =
      /\b(?:do\s+we\s+need|need|should\s+(?:we|i|he)|is\s+there)\b[^.!?\n]{0,30}\bpolice\s+report\b/i.test(text) &&
      !seriousAccident;
    // "Receiver will/might reject if..." is a risk, not a rejection that happened.
    const conditionalRejection =
      /\b(?:will|would|might|may|could|going\s+to|threaten\w*\s+to)\b[^.!?\n]{0,40}\breject\w*\b/i.test(text) &&
      !/\b(?:rejected|refused)\b/i.test(text);
    if (isHypotheticalOrPastScreening || normalUpdate) {
      // Carrier screening hypothetical / normal update ("Last month my reefer broke down — what would you have done?") must NEVER trigger active EMERGENCY/PROBLEM mode
    } else if (/\b(stolen|cargo\s+theft|seal\s+(?:was\s+|is\s+)?(?:broken|missing|cut)|cargo\s+(?:is\s+)?missing|trailer\s+(?:was\s+)?(?:stolen|opened|broken\s+into)|lock\s+cut)\b/i.test(text)) {
      out.emergency_kind = 'THEFT_SEAL';
    } else if (!nearMissOnly && !noCollision && !policeReportQuestion && /\b(accident|crash(?:ed)?|wreck|rear[- ]ended|got\s+hit|hit\s+(?:a|by|from\s+behind)|roll(?:ed)?\s*over|collision|911|ambulance)\b/i.test(text) && !/\b(?:stuck\s+in\s+traffic|traffic|shut\s+down\s+after\s+a\s+crash|road\s+(?:is\s+)?closed)\b[^.!?]{0,80}\bcrash\b|\bcrash\b[^.!?]{0,80}\b(?:traffic|shut\s+down|closed)\b/i.test(text)) {
      out.emergency_kind = 'ACCIDENT';
    } else if (/\b(stolen|cargo\s+theft|seal\s+(?:was\s+|is\s+)?(?:broken|missing|cut)|cargo\s+(?:is\s+)?missing|trailer\s+was\s+opened|trailer\s+broken\s+into|lock\s+cut)\b/i.test(text)) {
      out.emergency_kind = 'THEFT_SEAL';
    } else if (reeferSpoilage) {
      out.emergency_kind = 'REEFER_FAILURE';
    } else if (!conditionalRejection && /\b(receiver\s+(?:rejected|refused)|(?:load|freight|pallets?)\s+(?:rejected|refused)|rejected\s+(?:at|the)\s+(?:receiver|dock|whole\s+load|load)|rejected\s+the\s+whole\s+load|wet\s+boxes|soaked|roof\s+leak|cargo\s+damage|damaged\s+(?:boxes|cases|cargo)|dock\s+turned\s+(?:the\s+driver|us|him|her)\s+away|turned\s+away\s+at\s+(?:the\s+)?(?:dock|receiver|gate)|seal\s+(?:number\s+)?(?:mismatch|does\s+not\s+match|doesn'?t\s+match|is\s+wrong)|\bos&?d\b|damage\s+on\s+delivery)\b/i.test(text)) {
      out.emergency_kind = 'RECEIVER_REJECTION';
    } else if (/\b(shipper\b[^.\n]{0,20}\b(?:closed|locked)|nobody\s+(?:at|here)|gate\s+(?:is\s+)?locked|load\s+(?:is\s+)?(?:cancelled|canceled|already\s+(?:gone|covered|picked\s+up))|no\s+load\s+ready)\b/i.test(text)) {
      out.emergency_kind = 'SHIPPER_CLOSED_TONU';
    } else if (/\b(impound(?:ed)?|booted|towed\s+(?:away|to)|tow\s+yard)\b/i.test(text)) {
      out.emergency_kind = 'IMPOUNDED_TOWED';
    } else if (/\b(driver\s+(?:is\s+|was\s+)?(?:in\s+(?:the\s+)?hospital|sick|ill|injured|medical\s+emergency|passed\s+out)|heart\s+attack|paramedics)\b/i.test(text)) {
      out.emergency_kind = 'MEDICAL';
    } else if (/\b(interstate\s+closed|highway\s+closed|road\s+(?:closure|closed)|i-\d+\s+is\s+closed|blowing\s+snow|blizzard|tornado|hurricane|flood(?:ed)?\s+(?:road|highway)|chain\s+law\s+shutdown)\b/i.test(text)) {
      out.emergency_kind = 'SEVERE_WEATHER';
    } else if (/\b(hazmat\s+(?:spill|leak|emergency|incident|accident)|fuel\s+spill|chemical\s+leak|leaking\s+drums?)\b/i.test(text)) {
      out.emergency_kind = 'HAZMAT';
    } else if (/\b(driver\s+(?:abandoned|left\s+the\s+(?:truck|load|trailer))|abandoned\s+(?:load|truck|trailer))\b/i.test(text)) {
      out.emergency_kind = 'ABANDONED_LOAD';
    }

    if (isHypotheticalOrPastScreening || normalUpdate) {
      // Do not flip a Carrier Sales or Broker discovery call into PROBLEM mode for a hypothetical question
    } else if (reeferSpoilage || /\b(reefer\s+alarm|alarm\s+code|error\s+code|defrost\s+issue|temp(?:erature)?\s+fluctuat)\b/i.test(text)) {
      out.problem_kind = 'REEFER_ALARM';
    } else if (/\b(broke\s+down|(?:truck|trailer|driver|mechanical|reefer)\s+breakdown|breakdown\s+(?:near|on|at|in)\b|(?<!\b(?:rate|fee|cost|pay|accessorial|detention|lumper|tonu)\s)breakdown(?!\s+(?:coverage|of\b))|blown\s+tire|blew\s+(?:a\s+|the\s+|out\s+)?(?:steer\s+|drive\s+|trailer\s+)?tire|tire\s+blowout|blowout|steer\s+tire|flat\s+tire|engine\s+(?:light|problem|trouble|died|dead|quit|stalled)|won'?t\s+start|will\s+not\s+start|doesn'?t\s+start|no\s+start|derate\w*|bent\s+(?:a\s+)?rim|hit\s+a\s+curb|alternator|radiator|air\s+leak\w*|lost\s+air\s+pressure|air\s+pressure\s+(?:is\s+)?(?:low|lost|dropping|gone)|brakes?\s+(?:are\s+|is\s+)?locked|locked\s+(?:up\s+)?brakes?|cannot\s+(?:not\s+)?move\s+safely|can'?t\s+move\s+safely|truck\s+cannot\s+move|stuck\s+on\s+shoulder|waiting\s+on\s+roadside)\b/i.test(text) && !/\bbreakdown\s+coverage\b/i.test(text)) {
      out.problem_kind = 'BREAKDOWN';
    } else if (!/\b(?:not|never|isn'?t)\s+out\s+of\s+hours\b/i.test(text) && /\b(out\s+of\s+hours|\bhos\b|11[- ]?hour|14[- ]?hour|clock\s+(?:ran\s+out|expired|is\s+up)|no\s+hours\s+left|eld\s+(?:clock|violation)|(?:only\s+)?(?:\d+|one|two|three|four|five|six|forty|thirty|twenty|fifteen|ten)\s*(?:min(?:ute)?s?|hours?)\s+(?:left\s+)?on\s+(?:his|her|the)\s+(?:hos\s+)?clock)\b/i.test(text)) {
      out.problem_kind = 'HOS_LIMIT';
    } else if (/\b((?:running|gonna\s+be|will\s+be|we(?:'re|\s+are)\s+going\s+to\s+be)\s+(?:late|behind)|stuck\s+in\s+(?:heavy\s+)?traffic|(?:missed|will\s+miss|going\s+to\s+miss|miss)\s+(?:the\s+)?(?:delivery\s+|pickup\s+)?appointment|delay(?:ed)?\s+(?:to|at)\s+(?:pickup|delivery)|mechanic\b[^.!?\n]{0,50}\b(?:hours?|hrs?)\s+(?:out|away|late)\b)\b/i.test(text)) {
      out.problem_kind = 'LATE_DELAY';
    } else if (/\b(need(?:s)?\s+(?:to\s+get\s+)?home|home\s+time|must\s+be\s+home\s+(?:this|by)|family\s+emergency\s+home)\b/i.test(text)) {
      out.problem_kind = 'HOME_TIME';
    } else if (/\b(driver\s+(?:quit|refus(?:es|ed|ing)\s+(?:the\s+)?load)|won'?t\s+take\s+it)\b/i.test(text)) {
      out.problem_kind = 'DRIVER_QUIT_REFUSE';
    } else if (/\b((?:cannot|can'?t|could\s+not|unable\s+to)\s+reach\s+(?:the\s+)?driver|driver\s+(?:is\s+)?(?:not\s+answering|unreachable|ghosted|ghosting|is\s+ghosting)|no\s+answer\s+from\s+(?:the\s+)?driver|won'?t\s+pick\s+up|ghosting|haven'?t\s+heard\s+from\s+driver|tracking\s+stopped)\b/i.test(text) && !/\bbroker\s+is\s+not\s+answering\b/i.test(text)) {
      out.problem_kind = 'GHOSTING';
    } else if (/\b(in\s+the\s+shop|repair\s+shop|dealer\s+service|mechanic\s+until)\b/i.test(text)) {
      out.problem_kind = 'TRUCK_IN_SHOP';
    }

    if (/\b(rate\s+con(?:firmation)?\s+(?:came\s+wrong|says|shows|has|is\s+for|is\s+lower|wrong)|wrong\s+carrier\s+on\s+(?:the\s+)?rate\s+con|revised\s+rate\s+con|lower\s+rate\s+con|mismatch\s+on\s+rate\s+con)\b/i.test(text)) {
      out.broker_problem_kind = 'RATE_CON_MISMATCH';
    } else if (/\b(rate\s+is\s+(?:actually|only|lower)|weight\s+(?:changed|is\s+now)|changed\s+the\s+load|different\s+city[^.]{0,40}lower\s+rate|lower\s+rate\s+after\s+booking|bait\s+and\s+switch|posted\s+rate\s+was\s+wrong|less\s+than\s+posted)\b/i.test(text)) {
      out.broker_problem_kind = 'BAIT_AND_SWITCH';
    } else if (/\b(someone\s+else\s+(?:booked|is\s+hauling)|not\s+on\s+safer|virtual\s+office|fraud\s+alert|(?:is\s+this\s+)?double\s+brokering(?!\s*\?|[^.!?]{0,30}who\s+goes)|another\s+broker\s+(?:says|claims)|actually\s+owns\s+this\s+load|re-?brokering|different\s+mc\s+on\s+(?:the\s+)?(?:bol|rate\s*con))\b/i.test(text)) {
      out.broker_problem_kind = 'DOUBLE_BROKER_FRAUD';
    } else if (/\b((?:moved|changed|rescheduled)\s+(?:the\s+)?appointment|new\s+(?:pickup|delivery)\s+window|pushed\s+to\s+tomorrow)\b/i.test(text)) {
      out.broker_problem_kind = 'APPOINTMENT_CHANGE';
    } else if (/\b((?:waiting|waited)\s+(?:here\s+|at\s+(?:the\s+)?(?:receiver|shipper|dock|gate)\s+)?(?:for\s+)?(?:\d+|two|three|four|five|six)\s+hours?|detention\s+claim|sitting\s+at\s+(?:shipper|receiver)|checked\s+in\s+at|arrived\s+at\s+\d|detention\s+(?:claim|started|time))\b/i.test(text)) {
      out.broker_problem_kind = 'DETENTION_CLAIM';
    } else if (/\b((?:lumper|lumber)\s+(?:receipt|code|fee|needs\s+to\s+be\s+paid)|pay\s+the\s+(?:lumper|lumber))\b/i.test(text) && hasAccessorialTerm(text, 'lumper')) {
      out.broker_problem_kind = 'LUMPER_CLAIM';
    } else if (/\b(tracking\s+(?:dropped|stopped|not\s+updating|isn'?t\s+working|offline)|macropoint\s+disconnected)\b/i.test(text)) {
      out.broker_problem_kind = 'TRACKING_FAILURE';
    }

    if (/\b(notice\s+of\s+assignment|\bnoa\b|remit[- ]?to|factoring\s+(?:mismatch|approval|company\s+check))\b/i.test(text)) {
      out.paperwork_topic = 'FACTORING_NOA';
    } else if (/\b(quick\s*pay\s+(?:fee|percent|discount|vs|at)|fuel\s+advance\s+fee)\b/i.test(text)) {
      out.paperwork_topic = 'QUICK_PAY_COMPARE';
    } else if (/\b((?:\d{2,3}|forty\s+five|thirty|sixty|ninety)\s+days?\s+(?:past\s+due|unpaid|over|late)|non[- ]?payment|(?:broker|customer|they)\s+(?:still\s+)?(?:hasn'?t|have\s+not|did\s+not|didn'?t)\s+pa(?:y|id)(?:\s+(?:the\s+)?(?:invoice|us|me|carrier))?|bond\s+claim|surety\s+bond|demand\s+letter)\b/i.test(text) && !/\bwill\s+not\s+pay\s+a\s+penny\s+more\b/i.test(text)) {
      out.paperwork_topic = 'NON_PAYMENT_LADDER';
    } else if (/\b(send\s+(?:signed\s+)?pod|(?:missing|is\s+missing)\s+pod|pod\s+is\s+missing|clean\s+bol|proof\s+of\s+delivery)\b/i.test(text)) {
      out.paperwork_topic = 'POD_CHASE';
    } else if (/\b((?:lumper|lumber)\s+receipt|send\s+the\s+receipt)\b/i.test(text)) {
      out.paperwork_topic = 'LUMPER_RECEIPT';
    } else if (/\b(in\s+and\s+out\s+time|signed\s+bol\s+times|timestamp\s+proof|gps\s+ping\s+proof)\b/i.test(text)) {
      out.paperwork_topic = 'ACCESSORIAL_PROOF';
    } else if (/\b(damaged\s+freight|broken\s+(?:pallets?|pellets?)|shortage|wet\s+freight|over\s*short\s+and\s+damage)\b/i.test(text)) {
      out.paperwork_topic = 'CARGO_DAMAGE_NOTATION';
    } else if (/\b(carrier\s+packet|setup\s+packet|new\s+broker\s+setup)\b/i.test(text)) {
      out.paperwork_topic = 'SETUP_PACKET_CHECKLIST';
    } else if (/\b(wrong\s+(?:amount|invoice)|short[- ]?paid|deduction|missing\s+detention\s+on\s+invoice)\b/i.test(text)) {
      out.paperwork_topic = 'INVOICE_CORRECTION';
    } else if (/\b(overdue\s+dispatch\s+fee|unpaid\s+\$?250|has\s+not\s+paid\s+(?:our\s+)?weekly\s+fee|not\s+paid\s+(?:the\s+)?(?:weekly|dispatch)\s+fee|pause\s+(?:the\s+)?dispatch|didn'?t\s+pay\s+(?:monday|weekly)\s+fee|weekly\s+dispatch\s+invoice|invoice\s+(?:is\s+)?overdue)\b/i.test(text)) {
      out.paperwork_topic = 'FEE_COLLECTION_LADDER';
    }

    // Load number: every mention is a candidate and the LAST non-negated
    // one wins, so a spoken correction ("load B K seven four two, correction,
    // load number is B K seven four two nine") lands on BK-7429. The copula
    // in "load number is B K ..." is never part of the code (no ISBK-7429).
    {
      const digitWords: Record<string, string> = {
        zero: '0', oh: '0', one: '1', two: '2', three: '3', four: '4', five: '5',
        six: '6', seven: '7', eight: '8', nine: '9',
      };
      const candidates: Array<{ index: number; code: string }> = [];
      // Negation binds only immediately before the candidate ("not I-70,
      // it is I-75 ..." negates I-70, never the corrected I-75 after it).
      const negatedBefore = (idx: number): boolean =>
        /\b(?:not|never|isn'?t|wasn'?t)\s+(?:on\s+|at\s+|in\s+|the\s+)?$/i.test(
          text.slice(Math.max(0, idx - 36), idx)
        );
      const pushCandidate = (index: number, code: string, negated: boolean) => {
        if (negated || negatedBefore(index)) return;
        if (/\d/.test(code)) candidates.push({ index, code });
      };
      // Alphanumeric code: BK-7429 / BK 7429 / BK7429 (also after "is"),
      // plus mixed hyphen segments kept whole: H14-2, REF-2026-991
      // (never truncated to H-14 / REF-2026).
      for (const m of text.matchAll(
        /\b(?:load|pro|ref(?:erence)?|order|bol|code|confirmation)\s*(?:#|number\b|id\b|num\b)?\s*(?:is|was)?\s*(not\s+)?[:#]?\s*([A-Za-z]{1,4}\d{0,8}(?:\s*-\s*[A-Za-z0-9]{1,8})+|[A-Za-z]{1,4}\s+\d{2,8}|[A-Za-z]{1,4}\d{2,8})\b/gi
      )) {
        const raw = m[2].replace(/\s+/g, '').toUpperCase();
        const code = raw.includes('-') ? raw : raw.replace(/^([A-Z]+)(\d+)$/, '$1-$2');
        pushCandidate(m.index ?? 0, code, Boolean(m[1]));
      }
      // Bare REF code is self-identifying: REF-2026-991 kept whole.
      for (const m of text.matchAll(/\b(REF\s*-\s*\d{2,8}(?:\s*-\s*[A-Za-z0-9]{1,8})*)\b/gi)) {
        pushCandidate(m.index ?? 0, m[1].replace(/\s+/g, '').toUpperCase(), false);
      }
      // Pure-digit code only with an explicit number/# cue ("load 175 miles"
      // is a distance, never a load number).
      for (const m of text.matchAll(
        /\b(?:load|pro|ref(?:erence)?|order|bol)\s+(?:#|number\b|id\b|num\b)\s*(?:is|was)?\s*(not\s+)?[:#]?\s*(\d{3,10})\b/gi
      )) {
        pushCandidate(m.index ?? 0, m[2], Boolean(m[1]));
      }
      // Bare code: "load 8814" / "load is 8814" (never "load 175 miles").
      for (const m of text.matchAll(
        /\bload\s+(?:is\s+)?(not\s+)?(\d{3,10})\b(?!\s*(?:miles?|mi|lbs?|pounds?|dollars?)\b)/gi
      )) {
        pushCandidate(m.index ?? 0, m[2], Boolean(m[1]));
      }
      // Spoken letters + spoken digits: "load number is B K seven four two nine".
      for (const m of text.matchAll(
        /\b(?:load|pro|ref(?:erence)?|order|bol)\s+(?:number\s+|#\s*)?(?:is\s+|was\s+)?(not\s+)?([a-z](?:\s+[a-z]){0,3}|[a-z]{2,4})\s+((?:zero|oh|one|two|three|four|five|six|seven|eight|nine)(?:\s+(?:zero|oh|one|two|three|four|five|six|seven|eight|nine)){0,7})\b/gi
      )) {
        const alpha = m[2]
          .toLowerCase()
          .split(/\s+/)
          .filter((w) => !['is', 'was', 'the', 'number', 'not'].includes(w))
          .join('')
          .toUpperCase();
        if (!alpha) continue;
        const digits = m[3].toLowerCase().split(/\s+/).map((w) => digitWords[w]).join('');
        pushCandidate(m.index ?? 0, `${alpha}-${digits}`, Boolean(m[1]));
      }
      // Spoken number only: "load number forty two hundred".
      for (const m of text.matchAll(
        /\b(?:load|pro|ref(?:erence)?|order|bol)\s+(?:number\s+|#\s*)?(?:is\s+|was\s+)?(not\s+)?((?:one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousand)(?:\s+(?:one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousand)){1,5})\b(?!\s*(?:pounds?|lbs?|miles?|mi|dollars?|degrees?|hundred|thousand)\b)/gi
      )) {
        const parsed = parseSpokenEnglishNumber(m[2]);
        if (parsed && parsed >= 100 && parsed <= 99999999) {
          pushCandidate(m.index ?? 0, String(parsed), Boolean(m[1]));
        }
      }
      candidates.sort((a, b) => a.index - b.index || a.code.length - b.code.length);
      if (candidates.length > 0) {
        out.load_number = candidates[candidates.length - 1].code;
      }
    }

    // Broker notified: only an explicit statement that it already happened
    // (or explicitly has not). A plan/promise to notify is pending, not YES.
    {
      const hits: Array<{ index: number; value: boolean }> = [];
      const falseRes = [
        /\bbroker\b[^.!?\n]{0,30}\b(?:doesn'?t|does\s+not|didn'?t|hasn'?t|have\s+not|isn'?t)\b[^.!?\n]{0,20}\b(?:know|been\s+(?:notified|told|informed|updated))\b/gi,
        /\bbroker\s+(?:is\s+)?(?:not\s+(?:notified|told|informed|updated)|unaware)\b/gi,
        /\b(?:not|never|nobody|no\s*one|haven'?t|hasn'?t)\b[^.!?\n]{0,25}\b(?:notified|told|informed|updated|called|emailed)\b[^.!?\n]{0,20}\bbroker\b/gi,
        /\b(?:still\s+)?(?:need|needs|have|has)\s+to\s+(?:notify|tell|call|email|update)\s+(?:the\s+)?broker\b/gi,
        /\bbroker\s+needs\s+to\s+be\s+(?:notified|told|informed|updated)\b/gi,
        // Scope: notified about an earlier/different thing, NOT this
        // problem — the current problem is still un-notified.
        /\bnot\s+about\s+(?:this|the\s+(?:breakdown|accident|delay|problem|reefer|load))\b/gi,
        /\bbroker\b[^.!?\n]{0,40}\bnotified\b[^.!?\n]{0,60}\bbut\s+not\b/gi,
      ];
      const trueRes = [
        /\bbroker\b[^.!?\n]{0,30}\b(?:has\s+been|was|is|already|got)\b[^.!?\n]{0,20}\b(?:notified|told|informed|updated|the\s+(?:email|notice))\b/gi,
        /\bbroker\s+(?:already\s+)?(?:knows|is\s+aware)\b/gi,
        /\b(?:i|we|driver|carrier|dispatch|he|she|they)\s+(?:already\s+|just\s+)?(?:notified|told|called|emailed|texted|updated|informed)\s+(?:the\s+)?broker\b/gi,
        /\b(?:sent|emailed)\b[^.!?\n]{0,40}\b(?:notice|email|update)\b[^.!?\n]{0,20}\bto\s+(?:the\s+)?broker\b/gi,
        /\b(?:notice|email|update)\s+(?:was\s+|has\s+been\s+)?sent\s+to\s+(?:the\s+)?broker\b/gi,
      ];
      for (const re of falseRes) {
        for (const m of text.matchAll(re)) hits.push({ index: m.index ?? 0, value: false });
      }
      for (const re of trueRes) {
        for (const m of text.matchAll(re)) hits.push({ index: m.index ?? 0, value: true });
      }
      if (hits.length > 0) {
        hits.sort((a, b) => a.index - b.index);
        out.broker_notified_statement = hits[hits.length - 1].value;
      }
    }

    const stopsMatch = text.match(/\b(\d+|one|two|three|four)\s+(?:extra\s+)?(?:stops?|picks?|drops?)\b/i);
    if (stopsMatch) {
      const tok = stopsMatch[1].toLowerCase();
      const cnt = /^\d+$/.test(tok) ? Number(tok) : ONES[tok] ?? 0;
      if (cnt > 1 && /\b(?:picks?|drops?|stops?)\b/i.test(stopsMatch[0]) && !/extra/i.test(stopsMatch[0])) {
        out.extra_stops = cnt - 1;
      } else if (/extra/i.test(stopsMatch[0]) && cnt >= 1) {
        out.extra_stops = cnt;
      }
    }
    // Tarp requirement only when positively required. "no tarp" /
    // "tarp not required" (Test 43) must never set needs_tarp — that
    // false flag hard-refused a $1,400 load (NO_TARP_EQUIPPED).
    if (/\b(?:no|not|never|without)\s+(?:a\s+)?tarps?\b|\btarp\s+(?:is\s+)?not\s+(?:required|needed)\b/i.test(text)) {
      out.needs_tarp = false;
    } else if (/\b(?:needs?|required|requires?|must|full|with)\b[^.!?\n]{0,32}\btarp(?:s|ed|ing)?\b|\btarp(?:s|ed)?\s+(?:is\s+)?(?:required|needed)\b|\btarped\b/i.test(text)) {
      out.needs_tarp = true;
    }
    // Driver safe/unhurt is separate from responders confirmed:
    // "nobody hurt" / "driver okay" never implies 911 was called.
    if (
      /\b(?:driver\s+(?:is\s+|was\s+)?(?:safe|ok|okay|fine|unhurt|not\s+hurt)|nobody\s+(?:is\s+|was\s+)?(?:hurt|injured)|no\s*one\s+(?:is\s+|was\s+)?(?:hurt|injured)|no\s+injuries)\b/i.test(
        text
      )
    ) {
      out.driver_safe_confirmed = true;
    }
    // safety_confirmed = explicit responders only: 911/police/ambulance
    // called, dispatched, on the way, or on scene ("911 already
    // called", "police and ambulance are on scene", "ambulance took
    // driver"). Per-match negation checked: "no police on scene",
    // "haven't called 911" never count; a question/imperative
    // ("do we call 911?") is not a confirmation.
    {
      const responderRes = [
        /\b911\s+(?:already\s+|has\s+been\s+|was\s+|is\s+)?(?:called|dispatched|on\s+(?:the\s+)?way|responded|notified)\b/gi,
        /\b(?:called|dialed|dialled|phoned)\s+911\b/gi,
        /\b(?:police|ambulance|paramedics?|trooper|officer|ems|fire\s+(?:department|truck|crew))(?:\s+and\s+(?:the\s+)?(?:police|ambulance|paramedics?|trooper|officer|ems))?\s+(?:are\s+|is\s+|was\s+|were\s+|already\s+)?(?:on\s+(?:the\s+)?scene|here|arrived|called|dispatched|on\s+(?:the\s+)?way)\b/gi,
        /\b(?:called|dialed|dialled)\s+(?:the\s+)?(?:police|ambulance|paramedics?)\b/gi,
        /\b(?:ambulance|police|paramedics?|trooper)\s+(?:took|transported|carried)\s+(?:the\s+)?(?:driver|him|her|them)\b/gi,
      ];
      let respondersConfirmed = false;
      for (const re of responderRes) {
        if (respondersConfirmed) break;
        for (const m of text.matchAll(re)) {
          if (/\b(?:not|never)\b/i.test(m[0])) continue;
          const before = text.slice(Math.max(0, (m.index ?? 0) - 40), m.index ?? 0);
          if (/\b(?:no|not|never|haven'?t|hasn'?t|didn'?t|don'?t|do\s+not|without)\s+(?:the\s+)?$/i.test(before)) {
            continue;
          }
          respondersConfirmed = true;
          break;
        }
      }
      if (respondersConfirmed) out.safety_confirmed = true;
    }
    // Exact problem location: highway + exit/mile marker + state/city in
    // any spoken order ("I-75 exit ninety one in Ohio", "exit 42 on I-40",
    // "on I seventy near Salina Kansas"). The strongest mention wins and,
    // on a tie, the LAST one wins, so a correction replaces the wrong
    // highway while a later delivery city never overwrites the exact spot.
    {
      // Tens before ones with a word boundary, or "ninety" parses as "nine".
      const numWord =
        '(?:twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|zero|one|two|three|four|five|six|seven|eight|nine|ten)(?![a-z])';
      const numPhrase = `(?:\\d{1,4}|${numWord}(?:[-\\s]+${numWord}){0,3})`;
      const parseRoadNumber = (phrase: string): number | null => {
        const clean = phrase.trim().toLowerCase();
        if (/^\d+$/.test(clean)) return Number(clean);
        const tokens = clean.split(/[-\s]+/).filter(Boolean);
        const digitWords: Record<string, string> = {
          zero: '0', one: '1', two: '2', three: '3', four: '4', five: '5',
          six: '6', seven: '7', eight: '8', nine: '9',
        };
        // Digit-by-digit exit ("exit nine one" = 91), not a sum.
        if (tokens.length > 1 && tokens.every((t) => t in digitWords)) {
          return Number(tokens.map((t) => digitWords[t]).join(''));
        }
        // Hundreds shorthand: "mile marker one twelve" = 112,
        // "exit two fourteen" = 214, "one twenty three" = 123.
        if (
          tokens.length >= 2 &&
          tokens[0] in digitWords &&
          digitWords[tokens[0]] !== '0' &&
          !tokens.includes('hundred') &&
          !tokens.includes('thousand')
        ) {
          const rest = parseSpokenEnglishNumber(tokens.slice(1).join(' '));
          if (rest !== null && rest >= 10 && rest <= 99) {
            return Number(digitWords[tokens[0]]) * 100 + rest;
          }
        }
        const parsed = parseSpokenEnglishNumber(clean);
        return parsed && parsed >= 1 && parsed <= 999 ? parsed : null;
      };
      const stateNames = [...US_STATE_NAMES].sort((a, b) => b.length - a.length).join('|');
      const titleCase = (v: string): string =>
        v.toLowerCase().split(/\s+/).map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');
      // Highway: "I-75", "I 75", "interstate seventy five", or spoken
      // "I seventy five" only when a road cue follows (never pronoun "I").
      const highway =
        `(?:(?:interstate|highway|route)\\s*-?\\s*(${numPhrase})|i\\s*-\\s*(\\d{1,3})|i\\s+(\\d{1,3})\\b|i\\s+((?:twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety)(?:[-\\s]+(?:one|two|three|four|five|six|seven|eight|nine))?)(?=\\s+(?:exit|near|in|at|mile)\\b|[,.;]))`;
      const highwayNum = (m: RegExpMatchArray, base: number): number | null =>
        parseRoadNumber(m[base] || m[base + 1] || m[base + 2] || m[base + 3] || '');
      const stateTail = `(?:\\s*,?\\s*(?:in|near|at)?\\s*(?:([A-Za-z]{3,}(?:\\s+[A-Za-z]{3,})?)\\s*,?\\s+)?(${stateNames})\\b|\\s*,\\s*([A-Z]{2})\\b)?`;
      const candidates: Array<{ index: number; score: number; label: string }> = [];
      // Negation binds only immediately before the candidate ("not I-70,
      // it is I-75 ..." negates I-70, never the corrected I-75 after it).
      const negatedBefore = (idx: number): boolean =>
        /\b(?:not|never|isn'?t|wasn'?t)\s+(?:on\s+|at\s+|in\s+|the\s+)?$/i.test(
          text.slice(Math.max(0, idx - 36), idx)
        );
      const cityOk = (city?: string): string => {
        if (!city) return '';
        const words = city.toLowerCase().split(/\s+/).filter(
          (w) => !['near', 'in', 'at', 'on', 'the', 'exit', 'mile', 'marker'].includes(w)
        );
        if (words.length === 0) return '';
        if (words.some((w) => NON_CITY_FRAGMENTS.has(w))) return '';
        return titleCase(words.join(' '));
      };
      const pushLoc = (
        index: number,
        score: number,
        base: string,
        cityRaw?: string,
        stateName?: string,
        stateCode?: string
      ) => {
        if (negatedBefore(index)) return;
        // Negated state tail ("mile marker 112, not Iowa") never becomes
        // the location state; the city slot holding "not" drops both.
        if (cityRaw && /^(?:not|never|no)$/i.test(cityRaw.trim())) {
          cityRaw = undefined;
          stateName = undefined;
          stateCode = undefined;
        }
        const city = cityOk(cityRaw);
        const state = stateName ? titleCase(stateName) : stateCode && US_STATE_CODES.has(stateCode) ? stateCode : '';
        const tail = [city, state].filter(Boolean).join(', ');
        candidates.push({
          index,
          score: score + (state ? 5 : 0) + (city ? 3 : 0),
          label: tail ? `${base}, ${tail}` : base,
        });
      };

      // Highway first: "I-75 exit ninety one in Ohio" / "I-70 mile marker 214 Kansas"
      for (const m of text.matchAll(
        new RegExp(`${highway}[\\s,]*(?:at\\s+|near\\s+)?(exit|mile\\s*(?:marker|post))\\s+(${numPhrase})${stateTail}`, 'gi')
      )) {
        const hw = highwayNum(m, 1);
        const at = parseRoadNumber(m[6] || '');
        if (!hw || !at) continue;
        const kind = /^exit/i.test(m[5]) ? 'exit' : 'mile marker';
        pushLoc(m.index ?? 0, 40, `I-${hw} ${kind} ${at}`, m[7], m[8], m[9]);
      }
      // Exit first: "exit 42 on I-40 in Oklahoma"
      for (const m of text.matchAll(
        new RegExp(`\\b(exit|mile\\s*(?:marker|post))\\s+(${numPhrase})\\s+(?:on|off)\\s+${highway}${stateTail}`, 'gi')
      )) {
        const at = parseRoadNumber(m[2] || '');
        const hw = highwayNum(m, 3);
        if (!hw || !at) continue;
        const kind = /^exit/i.test(m[1]) ? 'exit' : 'mile marker';
        pushLoc(m.index ?? 0, 40, `I-${hw} ${kind} ${at}`, m[7], m[8], m[9]);
      }
      // Highway + state, then marker: "I eighty in Nebraska, mile
      // marker one twelve, not Iowa" = I-80 mile marker 112, Nebraska.
      for (const m of text.matchAll(
        new RegExp(`${highway}\\s+(?:in|near|at)\\s+(${stateNames})\\b[\\s,]+(?:at\\s+|near\\s+)?(exit|mile\\s*(?:marker|post))\\s+(${numPhrase})`, 'gi')
      )) {
        const hw = highwayNum(m, 1);
        const at = parseRoadNumber(m[7] || '');
        if (!hw || !at) continue;
        const kind = /^exit/i.test(m[6]) ? 'exit' : 'mile marker';
        pushLoc(m.index ?? 0, 45, `I-${hw} ${kind} ${at}`, undefined, m[5], undefined);
      }
      // Highway near a city/state: "on I seventy near Salina Kansas"
      for (const m of text.matchAll(
        new RegExp(`${highway}\\s+(?:near|in|at|outside)\\s+([A-Za-z]{3,}(?:\\s+[A-Za-z]{3,})?)\\s*,?\\s+(${stateNames})\\b`, 'gi')
      )) {
        const hw = highwayNum(m, 1);
        if (!hw) continue;
        const city = cityOk(m[5]);
        pushLoc(m.index ?? 0, 30, city ? `I-${hw} near ${city}` : `I-${hw}`, '', m[6], undefined);
      }
      // Exit / mile marker alone, with optional state.
      for (const m of text.matchAll(
        new RegExp(`\\b(exit|mile\\s*(?:marker|post))\\s+(${numPhrase})${stateTail}`, 'gi')
      )) {
        const at = parseRoadNumber(m[2] || '');
        if (!at) continue;
        const kind = /^exit/i.test(m[1]) ? 'Exit' : 'Mile marker';
        pushLoc(m.index ?? 0, 20, `${kind} ${at}`, m[3], m[4], m[5]);
      }
      // City + state name ("in Columbus Ohio") and "City, ST" with a real
      // state code; speech fragments like "late, do" are never a location.
      for (const m of text.matchAll(
        new RegExp(`\\b(?:near|in|at|outside)\\s+([A-Za-z]{3,}(?:\\s+[A-Za-z]{3,})?)\\s*,?\\s+(${stateNames})\\b`, 'gi')
      )) {
        const city = cityOk(m[1]);
        if (!city) continue;
        pushLoc(m.index ?? 0, 10, city, '', m[2], undefined);
      }
      for (const m of text.matchAll(/\b([A-Z][a-z]{2,15}(?:\s+[A-Z][a-z]{2,15})?),\s*([A-Z]{2})\b/g)) {
        if (!US_STATE_CODES.has(m[2])) continue;
        const city = cityOk(m[1]);
        if (!city) continue;
        pushLoc(m.index ?? 0, 10, city, '', undefined, m[2]);
      }

      // Route / US highway is never an Interstate: "Route 66" stays
      // Route 66, "US 54 near Tucumcari" stays US 54.
      for (const m of text.matchAll(
        new RegExp(`\\b(route|us|u\\.s\\.|highway)\\s*-?\\s*(\\d{1,3})\\b(?:\\s+(?:near|in|at|outside)\\s+([A-Za-z]{3,}(?:\\s+[A-Za-z]{3,})?)\\s*,?\\s+(${stateNames})\\b)?`, 'gi')
      )) {
        const kind = /^route$/i.test(m[1]) ? 'Route' : /^highway$/i.test(m[1]) ? 'Highway' : 'US';
        const city = cityOk(m[3]);
        pushLoc(m.index ?? 0, 35, city ? `${kind} ${m[2]} near ${city}` : `${kind} ${m[2]}`, '', m[4], undefined);
      }
      // Exit suffix letter is part of the exit: "exit 112A on I-40".
      for (const m of text.matchAll(/\bexit\s+(\d{1,4})([a-z])\b(?:\s+on\s+i\s*-?\s*(\d{1,3}))?/gi)) {
        pushLoc(m.index ?? 0, 42, m[3] ? `I-${m[3]} exit ${m[1]}${m[2].toUpperCase()}` : `Exit ${m[1]}${m[2].toUpperCase()}`);
      }
      // Negated state then real state: "near Amarillo, not in Oklahoma,
      // in Texas" = Amarillo, Texas (negated state never wins).
      for (const m of text.matchAll(
        new RegExp(`\\b(?:near|in|at|outside)\\s+([A-Za-z]{3,}(?:\\s+[A-Za-z]{3,})?)\\s*,?\\s+not\\s+in\\s+(?:${stateNames})\\b\\s*,?\\s*(?:in\\s+)?(${stateNames})\\b`, 'gi')
      )) {
        const city = cityOk(m[1]);
        if (city) pushLoc(m.index ?? 0, 15, city, '', m[2], undefined);
      }

      if (candidates.length > 0) {
        candidates.sort((a, b) => a.score - b.score || a.index - b.index);
        let label = candidates[candidates.length - 1].label;
        // Relabel a Route/US/Highway number the Interstate pattern claimed.
        const roadKind = text.match(/\b(route|us|u\.s\.|highway)\s*-?\s*(\d{1,3})\b/i);
        if (roadKind && label.startsWith(`I-${roadKind[2]}`) && !/\bi\s*-?\s*\d/i.test(text)) {
          const kind = /^route$/i.test(roadKind[1]) ? 'Route' : /^highway$/i.test(roadKind[1]) ? 'Highway' : 'US';
          label = label.replace(`I-${roadKind[2]}`, `${kind} ${roadKind[2]}`);
        }
        out.location_mention = label;
      }
    }
    out.carrier_email = extractSpokenEmail(text);
    out.carrier_mc = extractSpokenMc(text);
    if (/\b(?:i\s+(?:just\s+)?sent|sent|emailed)\b[^.!?]{0,40}\brate\s*con(?:firmation)?\b|\brate\s*con(?:firmation)?\s+(?:is\s+)?(?:sent|in\s+your\s+(?:email|inbox))\b|\bcheck\s+(?:it\s+)?and\s+sign\b/i.test(text)) {
      out.rate_con_sent_claim = true;
    }
    if (isOptOutText(text)) {
      out.carrier_opted_out = true;
    }

    return out;
  }
}

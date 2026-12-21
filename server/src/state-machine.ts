import crypto from 'node:crypto';
import { isPlausibleMcNumber, type ConfigStore } from './config-store.js';
import {
  EntityExtractor,
  extractStructuredAccessorialNotes,
  findPositivePlaces,
  formatUsAndPktTimes,
  isOptOutRevokeText,
  isOptOutText,
  isVagueTimeRaw,
  resolveDateTimeDetails,
  type ExtractedEntities,
} from './entity-extractor.js';
import type { GroqClient } from './groq-client.js';
import { LocationEngine } from './location-engine.js';
import { RateEngine } from './rate-engine.js';
import { detectHardBan, parseInsuranceAmounts } from './output-guard.js';
import { createCallReport, formatDualClock } from './report-generator.js';
import type {
  BrokerTone,
  CallbackReminder,
  CallFacts,
  CallMode,
  CallOutcome,
  CallReport,
  CallStage,
  CarrierProfile,
  CopilotDirective,
  EmergencyKind,
  MarketEntry,
  ProblemKind,
  NextMovePrediction,
  PaperworkTopic,
  RateEvaluation,
  TriggerLogEntry, TurnTimelineEntry,
  TurnTrigger,
} from './types.js';

// Report priority: the highest kind seen all call decides the final
// outcome/problem type. Reefer spoilage outranks receiver rejection,
// HOS and delay; a later delay mention can never downgrade it.
const EMERGENCY_PRIORITY: Record<EmergencyKind, number> = {
  ACCIDENT: 100,
  MEDICAL: 95,
  HAZMAT: 90,
  REEFER_FAILURE: 85,
  THEFT_SEAL: 80,
  ABANDONED_LOAD: 70,
  IMPOUNDED_TOWED: 60,
  RECEIVER_REJECTION: 50,
  SHIPPER_CLOSED_TONU: 40,
  SEVERE_WEATHER: 30,
};
const PROBLEM_PRIORITY: Record<ProblemKind, number> = {
  REEFER_ALARM: 80,
  BREAKDOWN: 70,
  GHOSTING: 60,
  DRIVER_QUIT_REFUSE: 50,
  TRUCK_IN_SHOP: 40,
  HOS_LIMIT: 30,
  LATE_DELAY: 20,
  HOME_TIME: 10,
};
/** Strength of a problem-location label; exact highway/exit beats a city. */
function problemLocationScore(loc: string): number {
  if (!loc) return 0;
  let score = 10;
  if (/\bI-\d+\b/.test(loc)) score += 20;
  if (/\b(?:exit|mile marker)\s+\d+\b/i.test(loc)) score += 20;
  if (/,/.test(loc)) score += 5;
  return score;
}

const STAGE_RANK: Record<CallStage, number> = {
  IDLE: 0,
  GREETING: 1,
  DISCOVERY: 2,
  NEGOTIATE_C1: 3,
  NEGOTIATE_C2: 4,
  MC_VERIFICATION: 5,
  TZ_CONFIRM: 5,
  NUMBER_READBACK: 6,
  CLOSING: 7,
  WALK_AWAY: 7,
  CALLBACK: 7,
};

export class CallSessionEngine {
  readonly sessionId: string;
  readonly startedAt: Date;
  private stage: CallStage = 'IDLE';
  private facts: CallFacts;
  private transcriptLines: string[] = [];
  private lastEvaluation: RateEvaluation | null = null;
  private lastInterimTriggerKey = '';
  private predictiveDraft: { key: string; promise: Promise<{ text: string; model: string } | null> } | null = null;
  private offlineMode = false;
  private offlineReason: string | null = null;
  private lastMissingProfileFlag: string | null = null;
  private lastCallbackLogged: CallbackReminder | null = null;
  private lastBrokerMemoryBanner: string | null = null;
  private recentSayHistory: string[] = [];
  private lastCounter1AtMs = 0;
  private trailingClause = '';
  private destinationInferredWithoutCue = false;
  private currentTurnIndex = 0;
  private currentSequenceId = 0;
  private lastTurnTrigger: TurnTrigger | null = null;
  private fluxTriggers: TriggerLogEntry[] = [];
  private turnTimeline: TurnTimelineEntry[] = [];
  private timelineBaseMs: number | null = null;
  private cityStateSeen = new Map<string,string>();
  private laneLabelLocked = false;
  private lastNonBackchannelDirective: CopilotDirective | null = null;
  private pendingSilenceBanner: string | null = null;
  private peakBrokerTone: BrokerTone = 'NEUTRAL';
  private spokenEquipmentLocked = false;
  private lastCarrierTopicKey = '';
  private carrierTopicRepeatCount = 0;
  private lastBonaFideStallFlag: string | null = null;
  private lastWrittenNoticeBanner: string | null = null;
  // Carrier-sales reconciliation state, tracked independently of call_mode so a
  // hypothetical screening question (or invented lane/miles) can never strand a
  // carrier call in PROBLEM/BROKER mode or change its final outcome.
  private sawCarrierSalesSignal = false;
  private carrierEnding: 'CALLBACK' | 'SEND_INFO' | null = null;
  private explicitAcceptance = false;
  private conditionalAcceptance = false;
  private loadCovered = false;
  private brokerBackupOffer = false;
  private carrierRealAccident = false;
  private brokerWrongNumber = '' ;
  // Material change / correction landed this turn (SAY stall/confirm),
  // and a split conditional fragment awaiting its condition clause.
  private materialChangeNote = '';
  private correctionConfirmNote = '';
  private conditionalFragmentPending = false;
  private acceptanceInvalidated = false;
  private acceptanceInvalidatedLine = -1;
  private paperworkTopic: PaperworkTopic | null = null;
  private paperworkUnresolved = false;
  private falseAlarmResolved = false;
  private problemResolvedExplicit = false;
  private carrierOptedOut = false;
  /** Broker said opt-out, then explicitly reversed it ("never mind,
   *  keep calling me"). The call is warm again — outcome is CALLBACK,
   *  never WALKED_AWAY — until a later hard opt-out/rejection. */
  private optOutReversed = false;
  private optOutReversedThisTurn = false;
  private carrierNoEmail = false;
  private carrierNoCall = false;
  private fleetCorrectionApplied = false;
  private nameCorrectionApplied = false;
  private spokenEquipment: CallFacts['equipment'] | null = null;
  private driverParkedConfirmed = false;
  private acceptanceSnapshot = '';
  private finalizedReport: CallReport | null = null;
  // In-flight Groq enhancements: handleFinalTurn returns null immediately
  // for these, so end_call must track/settle them explicitly or finalize
  // races the enhancement (late SAY THIS swap after the report).
  private pendingEnhancements = new Set<Promise<unknown>>();
  private enhancementGen = 0;
  private finalizedKey = '';
  private carrierEquipmentList: Array<{ equipment: string; count: number | null }> = [];
  private carrierTrucksExplicit = false;
  private carrierEmail = '';
  private carrierMc = '';
  private closingConditions: string[] = [];
  private noEmergencyFlag = false;
  private brokerLateCallback = '';
  private sayRepeatCount = 0;
  private carrierIdentityAsked = false;
  private initialCallMode: CallMode = 'BROKER';
  private hardRequirements: string[] = [];
  private midpointAgreedThisTurn = false;
  private readbackTrapNote = '';
  private carrierChannel = '';
  private carrierNotFitReason = '';
  private carrierNoAnswerReason = '';
  private lastProblemKey = '';
  private problemRepeatCount = 0;

  private readonly locationEngine: LocationEngine;
  private readonly rateEngine: RateEngine;
  private readonly extractor: EntityExtractor;

  constructor(
    private readonly store: ConfigStore,
    private readonly groq: GroqClient,
    sessionId?: string,
    callMode: CallMode = 'BROKER',
    nowOverride?: Date
  ) {
    this.sessionId = sessionId || `call-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
    this.startedAt = nowOverride || new Date();
    this.initialCallMode = callMode;
    this.locationEngine = new LocationEngine(store.getLocations());
    this.rateEngine = new RateEngine(store.getRateConfig());
    this.extractor = new EntityExtractor(this.locationEngine);

    const profile = store.getActiveProfile();
    this.facts = {
      call_mode: callMode,
      broker_tone: 'NEUTRAL',
      broker_name: '',
      broker_company: '',
      origin_text: '',
      origin_market: null,
      destination_text: '',
      destination_market: null,
      equipment: profile.equipment || 'dry_van',
      loaded_miles: null,
      deadhead_miles: null,
      weight_lbs: null,
      posted_hours_ago: null,
      truck_in_dead_zone: false,
      broker_offer_total: null,
      initial_offer_total: null,
      agreed_rate_total: null,
      target_counter_total: null,
      last_counter_sent: null,
      broker_moved_since_counter: false,
      counters_made: 0,
      chips_traded: [],
      appointment_type: null,
      pre_confirm: { detention: false, lumper: false, tonu: false, weight_commodity: false, appointment_type: null },
      mc_asked_not_given: false,
      email_requested: false,
      goodbye_heard: false,
      pickup_time_raw: '',
      pickup_time_us: '',
      pickup_time_pkt: '',
      pickup_tz_label: 'CT',
      pickup_tz_iana: 'America/Chicago',
      tz_confirmed: false,
      readback_sent: false,
      readback_confirmed: false,
      rate_jump_unconfirmed: false,
      last_rate_jump_warning: null,
      broker_accepted: false,
      delivery_time_raw: '',
      delivery_time_us: '',
      delivery_tz_iana: '',
      delivery_tz_label: '',
      accessorial_notes: [],
      callback_requested_text: '',
      carrier_trucks_count: null,
      carrier_home_base: '',
      carrier_fee_discussed: '',
      carrier_objections: [],
      carrier_preferences: [],
      carrier_send_info_requested: false,
      problem_kind: null,
      emergency_kind: null,
      report_problem_kind: null,
      report_emergency_kind: null,
      reefer_spoilage_risk: false,
      broker_problem_kind: null,
      load_number: '',
      problem_location: '',
      problem_time_us: '',
      problem_time_pkt: '',
      safety_911_checked: false,
      broker_notified: false,
      carrier_decision: '',
      next_update_time: '',
      written_notice_reminder: false,
      cargo_damage_noted: false,
      extra_stops: 0,
      needs_tarp: false,
      is_estimate: false,
      estimate_reasons: [],
      refused_reason_codes: [],
      explicit_acceptance: false,
      conditional_acceptance: false,
      load_covered: false,
      paperwork_topic: null,
      paperwork_unresolved: false,
      false_alarm_resolved: false,
      accessorial_downgrade_flag: null,
      callback_due_text: '',
    };
    this.sawCarrierSalesSignal = callMode === 'CARRIER_SALES';
  }

  /** Hypothetical / past-tense carrier screening question, never a live problem. */
  private isHypotheticalScreening(text: string): boolean {
    const t = text || '';
    if (!/\?/.test(t) && !/\b(?:suppose|hypothetical(?:ly)?)\b/i.test(t)) return false;
    return /\b(?:what would you(?: have)?(?: done)?|how would you|what happens if|what if|how do you handle|do you (?:call|handle|fight|talk|update|notify|claim)|if (?:a|my|the|your) (?:driver|shipper|receiver|broker|load|truck|reefer)|if (?:my|the|a) (?:truck|reefer|driver)\b[^?]{0,60}\b(?:breaks? down|broke down|runs? out of hours|out of hours|is late|gets? late|alarm|cancel)|last (?:month|week|year)|suppose|hypothetical(?:ly)?|when (?:a|my|the) driver (?:is|runs|gets|has))\b/i.test(t);
  }


  /** Negated deal language vetoes any accept signal in the same sentence. */
  private hasNegatedDeal(text: string): boolean {
    return /\b(?:not|never|isn'?t|aren'?t|wasn'?t|haven'?t|hasn'?t|hadn'?t)\s+(?:\w+\s+){0,3}?(?:booked|a deal|deal|agreed|confirmed|starting|signing up|booking)\b|\b(?:have|has|had)\s+not\s+(?:agreed|booked|confirmed)\b|\bno deal\b|\bdeal is off\b|\bdo(?:n'?t| not)\s+(?:have a deal|book|send|confirm|sign)\b|\b(?:cannot|can'?t|couldn'?t|won'?t|will not)\s+(?:book|agree|confirm|do)\b|\bhold off\b|\blet'?s not\b|\bstill\s+(?:shopping|thinking|deciding)\b/i.test(text);
  }

  /** Load cancelled / lost / gone after (or instead of) a deal. A
   *  hypothetical TONU term ("$200 if shipper cancels") is not this. */
  private isCancelLoadText(text: string): boolean {
    const t = text || '';
    if (/\b(?:load is open again|open again|reopened|re-opened|available again|back on the board)\b/i.test(t)) return false;
    if (/\b(?:if|what if|would|hypothetical)\b[^.!?]{0,40}\bcancel/i.test(t)) return false;
    // Cancel X only (detention/email/appointment/stops) is not cancelling the load.
    if (/\bcancel\s+(?:the|that|this)\s+(?:detention|email|appointment|extra stops?|stops?|lumper|tonu|tarp)\b/i.test(t) && !/\bcancel\s+(?:the|that|this)\s+(?:load|booking)\b/i.test(t)) return false;
    if (/\b(?:load|booking|deal)\b[^.!?]{0,30}\bstill\s+(?:booked|on)\b/i.test(t) && /\bcancel/i.test(t)) return false;
    return /\b(?:customer|shipper|broker|they|we|i)\s+(?:just\s+)?(?:cancelled|canceled)\b|\bcancelled\s+(?:the|that|this)\s+(?:load|booking)\b|\b(?:load|booking|deal)\s+(?:is\s+|was\s+)?(?:cancelled|canceled|off|gone)\b|\bcancel\s+(?:the|that|this|it|the booking|the load)\b|\bwe lost the load\b|\blost the load\b|\bno longer available\b|\b(?:load\s+is\s+gone|it'?s\s+gone|sorry,?\s+it'?s\s+gone)\b|\bthat load (?:is )?gone\b|\bfell through\b|\bcall you on the next one\b/i.test(t);
  }

  /** Question / hypothetical / other-load deal language: a proposal to
   *  answer, never an acceptance by itself. */
  private isDealQuestionText(text: string): boolean {
    const t = (text || '').trim();
    if (/\b(?:suppose|hypothetically|imagine|if i (?:said|offered|say)|what if we|would you (?:book|take|accept|cover)|could you (?:book|cover|take))\b/i.test(t)) return true;
    if (/\b(?:another carrier|different load|other load|someone else)\b/i.test(t) && /\b(?:deal|book|said|agreed)\b/i.test(t)) return true;
    if (!/\?\s*$/.test(t)) return false;
    if (/\b(?:what'?s your email|your email|what is your mc|your mc)\b[^?]*\?\s*$/i.test(t) && /\b(?:deal at|book it|booked at|agreed at|you got it|let'?s do it)\b/i.test(t)) return false;
    return /\b(?:deal|book|agree|accept|does that work|work for you|take it)\b[^?]*\?\s*$/i.test(t);
  }

  /** Textual material change after a deal sentence (finalize scan):
   *  lane/equipment/rate-cut/pickup-move/weight/stops/tarp changes.
   *  A pure agreed-rate or pickup-clock correction is not material. */
  private isMaterialChangeSentence(text: string): boolean {
    const t = text || '';
    if (/\bcorrection\b/i.test(t) && /\b(?:agreed rate|pickup is)\b/i.test(t) && !/\b(?:instead|moved|cut|dropped)\b/i.test(t)) return false;
    return /\b(?:change of plan|instead of|delivery (?:is|changed)|destination (?:is|changed)|pickup (?:moved|changed)|origin (?:is|changed)|needs? a (?:reefer|dry van|flatbed)|requires? a (?:reefer|dry van|flatbed)|not a (?:dry van|reefer|flatbed)|extra stops?|add (?:\w+ )?stops?|rate (?:cut|dropped|is now)|customer cut|weight is|now \d[\d,]* pounds|tarp (?:is )?required)\b/i.test(t);
  }

  private detectAcceptanceSentence(t: string, ex: ExtractedEntities): 'explicit' | 'conditional' | 'negated' | 'none' {
    const s = (t || '').trim();
    if (!s) return 'none';
    if (this.isCancelLoadText(s) || /\b(?:booked (?:it )?with another carrier|gave it to another|another carrier (?:took|got) it)\b/i.test(s)) return 'negated';
    if (this.hasNegatedDeal(s)) return 'negated';
    // Past / other-load deal talk is not a commitment on this load.
    if (/\b(?:yesterday|last week|last time)\b[^.!?]{0,50}\b(?:had a deal|was a deal|booked|agreed)\b|\bwe had a deal\b/i.test(s)) return 'negated';
    if (/\b(?:another carrier|different load|other load|someone else)\b/i.test(s) && /\b(?:deal|book|said|agreed)\b/i.test(s)) return 'none';
    if (this.isDealQuestionText(s)) return 'none';
    if (/\b(?:deal|booked|agreed|confirmed) at\s*$/i.test(s)) return 'none';
    if (/\b(?:i\s+(?:just\s+)?sent|sent|emailed)\b[^.!?]{0,40}\brate\s*con(?:firmation)?\b|\brate\s*con(?:firmation)?\s+(?:is\s+)?(?:sent|in\s+your\s+(?:email|inbox))\b/i.test(s)) return 'explicit';
    if (/\b(?:tentatively yours|pencil you in|holding it for you|reserved for you|it is yours if|yours at\b[^.!?]{0,30}\bif|yours if|not firm yet)\b/i.test(s)) return 'conditional';
    const dealWords = /\b(?:deal|book|booked|agreed|agree|confirmed|accept|you got it|let'?s do it|go with|rate con)\b/i.test(s);
    // Split conditional: deal last turn, condition clause this turn
    // ("Unless the shipper cancels...") — conditional, never booked.
    if ((this.explicitAcceptance || this.conditionalAcceptance) &&
        /\b(?:unless|awaiting|pending|soft book|firm it up later|po number first|not real until)\b/i.test(s)) return 'conditional';
    // Conditional commitment: any approval/check/paperwork/driver/
    // customer condition attached to the deal, before or after it,
    // including a dangling split-turn "booked at $2,700 if".
    const conditional =
      dealWords &&
      (/\b(?:subject to|pending|assuming|provided(?: that)?|depending on|as long as|maybe|probably|tentative(?:ly)?|might|let me check|need to check|check first|confirm with|approval|approves|approved by|still need|unless|soft book|awaiting|firm it up later|po number first|not real until|after (?:the )?(?:shipper|customer|boss) (?:confirms|approves|says yes)|once (?:the )?(?:shipper|customer|boss) (?:confirms|approves))\b/i.test(s) ||
        /\bif\b[^.!?]*[.!?]?\s*$/i.test(s) ||
        /\b(?:when|once)\s+(?:my|the|your|it|that|paperwork|dispatch|boss|customer|driver)\b/i.test(s) ||
        /\b(?:deal|booked|book it|agreed|confirmed)\b[^.!?]{0,40}\bif\s*$/i.test(s));
    if (conditional) return 'conditional';
    if (
      /\b(?:send (?:me )?(?:your )?(?:setup packet|packet|info)|confirm (?:it )?back)\b/i.test(s) &&
      !/\b(?:book it|booked at|we(?:'re| are) booked|deal at|deal,|agreed at|you got it|let'?s do it|rate con (?:is )?(?:coming|sent)|accept (?:your|the) counter)\b/i.test(s)
    ) return 'none';
    if (
      /\b(?:rate con(?:firmation)?\s+(?:is\s+)?(?:coming|on its way|sent|sent over)|sending (?:it|the rate con) over|let'?s do it|let'?s book|meet (?:me )?in the middle|meet halfway|split the difference|book it|book them|booked at|we(?:'re| are) booked|deal at|deal and fine|you got it|agreed at|agreed on|confirmed at|confirmed on|let'?s go with|go with\s+\$?\s*(?:\d|[a-z]+ hundred)|accept(?:ed|s)?\s+(?:your|the)\s+counter|counter works|your counter (?:works|is fine)|is fine\b[^.!?]{0,30}\b(?:send|email|mc)|(?:\$?\s*\d[\d,]*|[a-z]+ hundred(?:\s+[a-z]+)?)\s+(?:is\s+(?:fine|correct|right)|works)\b|works for (?:me|us)\b|(?:fine|okay|ok|yes)\s+at\s+\$?\s*\d)/i.test(s) ||
      /^(?:okay|ok|yes|yeah|alright)?[,.!\s]*(?:deal|booked|agreed|confirmed)[.!]?\s*$/i.test(s)
    ) {
      return 'explicit';
    }
    if (
      ex.is_broker_accept &&
      /\b(?:deal|book|agree|yes|yeah|okay|ok|fine|got it|do it|go with|correct|right)\b/i.test(s) &&
      !/\b(?:send (?:me )?(?:your )?(?:setup packet|packet|info)|confirm back|what'?s your email|your email)\b/i.test(s)
    ) {
      return 'explicit';
    }
    return 'none';
  }

  /**
   * Explicit broker commitment to a rate/deal, sentence by sentence:
   * the LAST deal-bearing sentence wins, so an explicit deal qualified
   * later in the same turn ("deal at $2,050. If paperwork clean we are
   * booked.") stays conditional, and a conditional deal followed by a
   * clear re-accept books. Email/setup-packet/confirm-back/goodbye
   * alone, negated, question-form, hypothetical, past and other-load
   * deal talk are never acceptance.
   */
  private detectAcceptance(text: string, ex: ExtractedEntities): 'explicit' | 'conditional' | 'negated' | 'none' {
    const t = (text || '').trim();
    if (!t) return 'none';
    // A deal QUESTION anywhere in the turn ("Fine. Two thousand fifty
    // all in. Detention... Deal?") is the broker ASKING, never
    // acceptance — a bare "Fine." sentence must not book it (Test 45
    // stall repeat started here). Explicit booked-at/deal-at in the
    // same turn still counts.
    if (this.isDealQuestionText(t) &&
        !/\b(?:booked at|deal at|agreed at|we(?:'re| are) booked|you got it|let'?s do it)\b/i.test(t)) {
      return 'none';
    }
    let result: 'explicit' | 'conditional' | 'negated' | 'none' = 'none';
    for (const sentence of t.split(/(?<=[.!?])\s+/)) {
      const acc = this.detectAcceptanceSentence(sentence, ex);
      if (acc !== 'none') result = acc;
    }
    return result;
  }

  private isFeeQuestionText(text: string, ex?: ExtractedEntities): boolean {
    if (ex?.is_fee_question) return true;
    return /\b(?:what|how much) do you charge\b|\byour (?:dispatch )?(?:fee|charge|price|commission)\b|\bcharge (?:per truck|for (?:all|each)|total)\b|\bper truck or\b|\bpro-?rated\b|\bpartial week\b|\bif i start\b[^.!?]{0,50}\bpay\b|\bstart(?:ing)? (?:on )?(?:monday|tuesday|wednesday|thursday|friday)\b[^.!?]{0,50}\b(?:pay|fee|full)\b|\bfirst\s+(?:two|2|three|3)\s+loads?\s+(?:are\s+)?free\b|\bsecond\s+load\s+(?:is\s+)?free\b|\bfirst\s+week\s+(?:is\s+)?free\b|\bfree\s+(?:first\s+)?week\b|\b(?:\$?250|two\s+fifty)\s+(?:total|per\s+load)\b|\btotal\s+for\s+(?:all|both|every|the\s+fleet)\b|\bper\s+load\b[^.!?]{0,30}\b(?:fee|charge|250|right)\b|\bpay\s+(?:on\s+)?friday\b|\bhalf\s+(?:the\s+)?fee\b|\bgap\s+days?\b|\bdiscount\b[^.!?]{0,40}\b(?:fee|gap|sat|sits?|week)\b|\bknock\s+(?:something\s+)?off\s+(?:the\s+)?fee\b|\btruck\s+sat\b[^.!?]{0,50}\b(?:fee|discount|off|pay)\b/i.test(text);
  }

  /**
   * Specific fee-trap correction as ONE sentence, or null. Approved terms
   * never bend: first load only free, $250 per truck per week (never
   * total/per-load/half), Monday in advance (never Friday), full worked
   * week even with gap days, $0 only on zero loads booked that week.
   */
  private feeTrapAnswer(text: string): string | null {
    const t = text || '';
    const truckCount = this.facts.carrier_trucks_count;
    if (/\bfirst\s+(?:two|2|three|3)\s+loads?\s+(?:are\s+)?free\b|\bsecond\s+load\s+(?:is\s+)?free\b|\btwo\s+free\s+loads?\b/i.test(t)) {
      return 'Not two loads — only the first load is free, then it is $250 per truck per week paid Monday in advance.';
    }
    if (/\bfirst\s+week\s+(?:is\s+)?free\b|\bfree\s+(?:first\s+)?week\b|\bfree\s+trial\s+week\b/i.test(t)) {
      return 'Not a free week — only the first load is free, then it is $250 per truck per week paid Monday in advance.';
    }
    if (/\b(?:\$?250|two\s+fifty|fee|charge)\b[^.!?]{0,24}\bper\s+load\b|\bper\s+load\b[^.!?]{0,24}\b(?:250|fee|charge|right)\b|\bcharge\s+per\s+load\b/i.test(t)) {
      return 'Not per load — it is $250 per truck per week after the free first load, paid Monday in advance.';
    }
    if (/\bpay\s+(?:on\s+)?friday\b|\bfriday\b[^.!?]{0,30}\b(?:pay|payment|fee\s+due)\b|\bpay\s+(?:at\s+)?(?:the\s+)?end\s+of\s+(?:the\s+)?week\b|\bpay\s+after\s+(?:the\s+)?week\b/i.test(t)) {
      return 'Not Friday — after the free first load, the $250 per truck weekly fee is due Monday in advance.';
    }
    if (/\bhalf\s+(?:the\s+)?fee\b|\bhalf\s+(?:a\s+)?week\b[^.!?]{0,40}\b(?:pay|fee|125)\b|\b\$?125\b[^.!?]{0,30}\b(?:fee|week|half)\b|\bpro-?rated\b|\bgap\s+days?\b[^.!?]{0,50}\b(?:discount|off|less|reduce|knock)\b|\bdiscount\b[^.!?]{0,50}\b(?:gap|sat|sits?|fee|week)\b|\bknock\s+(?:something\s+)?off\s+(?:the\s+)?fee\b|\btruck\s+sat\b[^.!?]{0,60}\b(?:discount|knock|off\s+the\s+fee|pay\s+less)\b/i.test(t)) {
      return 'No half fee or gap discount — it is a flat $250 for the full week once the truck works, even with gap days, and zero only if zero loads book that week.';
    }
    if (/\b(?:\$?250|two\s+fifty)\s+total\b|\btotal\s+for\s+(?:all|both|every|the\s+fleet|my\s+trucks?)\b|\bfor\s+all\s+(?:my\s+)?trucks?\s*,?\s*right\b|\ball\s+trucks?\s+combined\b/i.test(t)) {
      const total = truckCount && truckCount > 1 ? `, so ${truckCount} trucks would be $${(250 * truckCount).toLocaleString()} a week` : '';
      return `Not total for all trucks — it is $250 per truck per week after the free first load${total}.`;
    }
    return null;
  }

  private isOptOutRevokeText(text: string): boolean {
    // Explicit reversal only: a bare later "send me details" does NOT
    // revoke (hard opt-out stays sticky). Negated opt-out phrasing
    // ("don't take me off your list") is a reversal, never an opt-out.
    return isOptOutRevokeText(text);
  }

  private revokeOptOut(): void {
    this.carrierOptedOut = false;
    this.facts.followup_opted_out = false;
    this.store.updateCarrierLead(`lead-${this.sessionId}`, { opted_out: false, status: 'ACTIVE' });
  }

  private isOptOutText(text: string): boolean {
    if (isOptOutText(text)) return true;
    // Carrier-sales "I'm not interested" (+/- goodbye) is an opt-out, not a
    // warm callback. Broker load rejection stays a negotiation signal.
    if ((this.facts.call_mode === 'CARRIER_SALES' || this.sawCarrierSalesSignal) &&
        /\b(?:i'?m\s+|we'?re\s+|i\s+am\s+)?not\s+interested\b/i.test(text) &&
        !/\bnot\s+interested\s+in\s+(?:percentage|percent|paying|a\s+contract)\b/i.test(text) &&
        // Soft deferral ("not interested right now, busy this month") is
        // a warm callback, never a permanent opt-out.
        !/\bnot\s+interested\s+(?:right\s+now|at\s+the\s+moment|this\s+(?:month|week)|today)\b|\bbusy\s+this\s+(?:month|week)\b/i.test(text)) return true;
    return false;
  }

  private isCoveredText(text: string): boolean {
    return this.isCancelLoadText(text) ||
      /\b(?:load is covered|covered now|already covered|covered it|another carrier (?:took|got) it|gave it to another|booked (?:it )?with another carrier|customer pulled the load|shipper pulled the load|pulled the load|no longer need (?:a |the )?truck|don'?t need (?:a |the )?truck anymore|do not need (?:a |the )?truck anymore|load is off the board|took it off the board)\b/i.test(text);
  }

  private isFalseAlarmText(text: string): boolean {
    // A real problem that got fixed is PROBLEM_RESOLVED, not a false
    // alarm: "mechanic fixed it, rolling again" must not land here.
    if (this.isProblemUnresolvedText(text)) return false;
    return /\b(?:false alarm|all clear|back to normal|temperature is (?:back|stable|normal)|reefer is fine|unit is fine|no accident|nobody was hurt[^.!?]{0,40}(?:flat tire|no accident|false alarm)|mechanic (?:checked)[^.!?]{0,40}(?:fine|stable|normal)|delivery (?:is )?on time|on time after all|hours (?:left|remaining)[^.!?]{0,30}on time|no problem after all)\b/i.test(text);
  }

  /** Explicit positive resolution only; negated forms never count. */
  private isProblemResolvedText(text: string): boolean {
    if (this.isProblemUnresolvedText(text)) return false;
    return /\b(?:problem\s+(?:is\s+)?(?:resolved|fixed|sorted)|issue\s+(?:is\s+)?(?:resolved|fixed|sorted)|resolved\s+now|it'?s\s+resolved|all\s+resolved|mechanic\s+fixed\s+it|fixed\s+it|rolling\s+again|back\s+on\s+(?:the\s+)?road|load\s+recovered|driver\s+(?:is\s+)?(?:answering|found|back\s+in\s+contact)|back\s+in\s+contact|all\s+sorted|tow (?:arrived|is here)|hooked up|riding with (?:the )?tow|phone died[^.!?]{0,40}(?:fine|rolling|okay)|he'?s fine and rolling|driver just called[^.!?]{0,50}(?:fine|rolling)|defrost[^.!?]{0,30}normal|sensor fault[^.!?]{0,50}(?:good|normal|fine)|temp(?:erature)? (?:is )?(?:falling|coming) back)\b/i.test(text);
  }

  private isProblemUnresolvedText(text: string): boolean {
    return /\b(?:not\s+(?:yet\s+)?(?:resolved|fixed|sorted)|isn'?t\s+(?:resolved|fixed)|still\s+not\s+(?:resolved|fixed)|unresolved|not\s+fixed\s+yet|still\s+(?:climbing|rising|waiting|broken|down|no\s+answer|unreachable|ghosting)|mechanic\s+has\s+not\s+arrived|hasn'?t\s+(?:arrived|been\s+fixed)|no\s+answer\s+(?:still|yet)|still\s+no\s+answer)\b/i.test(text);
  }

  private isPhoneNumberQuestion(text: string): boolean {
    return /\b(?:what(?:'s| is)?\s+(?:your\s+)?(?:phone\s+)?(?:number|cell)|your\s+(?:phone\s+)?number\s*\?|what\s+number\s+can\s+i\s+(?:call|reach)|best\s+number\s+to\s+(?:call|reach)\s+you|number\s+to\s+call\s+you\s+(?:back\s+)?on|how\s+can\s+i\s+reach\s+you)\b/i.test(text);
  }

  private isPakistanTimeQuestion(text: string): boolean {
    return /\bwhat\s+time\s+is\s+it\b[^.!?]{0,40}\b(?:pakistan|there|where\s+you\s+are|your\s+time)\b|\btime\s+in\s+pakistan\b|\bpakistan\s+time\b/i.test(text);
  }

  /** Actual PKT clock at call start, e.g. "7:00 PM PKT". */
  private pktTimeNowLabel(): string {
    const label = new Intl.DateTimeFormat('en-US', {
      timeZone: 'Asia/Karachi',
      hour: 'numeric',
      minute: '2-digit',
      hour12: true,
    }).format(this.startedAt);
    return `${label} PKT`;
  }

  private detectPaperworkTopic(text: string, ex: ExtractedEntities): PaperworkTopic | null {
    if (ex.paperwork_topic) return ex.paperwork_topic;
    const t = text;
    if (/\b(?:lost (?:the )?receipt|no receipt|lumper receipt)\b/i.test(t)) return 'LUMPER_RECEIPT';
    if (/\b(?:notice of assignment|factoring noa|remit-to)\b/i.test(t)) return 'FACTORING_NOA';
    if (/\b(?:unpaid|non-?payment|past due|days? (?:late|overdue)|hasn'?t paid|have not paid|didn'?t pay)\b/i.test(t) && /\b(?:invoice|broker|payment|past due|overdue|unpaid)\b/i.test(t) && !/\bwill\s+not\s+pay\s+a\s+penny\s+more\b/i.test(t)) return 'NON_PAYMENT_LADDER';
    if (/\bpod\b[^.!?]{0,40}\b(?:missing|lost|never|no)\b|\bmissing\b[^.!?]{0,20}\bpod\b/i.test(t)) return 'POD_CHASE';
    if (/\bquick pay\b/i.test(t)) return 'QUICK_PAY_COMPARE';
    if (/\b(?:dispatch )?(?:fee|invoice)\b[^.!?]{0,30}\boverdue\b|\boverdue\b[^.!?]{0,30}\b(?:fee|invoice)\b/i.test(t)) return 'FEE_COLLECTION_LADDER';
    if (/\bcorrected invoice|invoice correction|wrong invoice\b/i.test(t)) return 'INVOICE_CORRECTION';
    if (/\baccessorial\b[^.!?]{0,30}\b(?:proof|claim|approve)\b/i.test(t)) return 'ACCESSORIAL_PROOF';
    if (/\b(?:cargo )?(?:damage|shortage)\b[^.!?]{0,30}\b(?:bol|notation|note)\b/i.test(t)) return 'CARGO_DAMAGE_NOTATION';
    return null;
  }

  /**
   * Full callback phrase with day/time/timezone, never truncated to
   * "tomorrow". A phone-number question and a negated instruction
   * ("don't call me back") are never a callback; a negated day
   * ("Friday, not tomorrow") is stripped so only Friday remains.
   */
  private parseCallbackText(text: string): string {
    if (this.isPhoneNumberQuestion(text)) return '';
    const re = /\b(?:call\s+(?:me|you|him|her|them)\s+back|call\s+back|call\s+(?:me|him|her|them)|call\s+(?:next\s+)?(?:tomorrow|today|tonight|monday|tuesday|wednesday|thursday|friday|saturday|sunday|next\s+week)|follow\s+up(?:\s+with\s+me)?|ring\s+me\s+back)\b[^.!?]*/gi;
    for (const m of text.matchAll(re)) {
      const before = text.slice(Math.max(0, (m.index ?? 0) - 16), m.index ?? 0);
      // "Don't call tomorrow. Call me next Tuesday after five PM eastern."
      // Skip the negated instruction, keep the real one.
      if (/\b(?:don'?t|do\s+not|never|no)\s*$/i.test(before)) continue;
      if (/^call\s+(?:me|him|her|them)\b/i.test(m[0]) && !/\b(?:tomorrow|today|tonight|monday|tuesday|wednesday|thursday|friday|saturday|sunday|next\s+week|morning|afternoon|evening|at\s+\d|after\s+(?:\d|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)|in\s+\d)\b/i.test(m[0])) {
        continue;
      }
      return m[0]
        .replace(/,?\s*\bnot\s+(?:tomorrow|today|monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b/gi, '')
        .replace(/,?\s*\bno\s+calls?\s+(?:before|until)\s+(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday|tomorrow)\b/gi, '')
        .replace(/\s+/g, ' ')
        .trim()
        .replace(/[,;\s]+(?:and\s*)?$/i, '')
        .replace(/\s+and$/i, '');
    }
    return '';
  }

  private callbackDueRaw(callbackText: string): string {
    const t = callbackText
      .replace(/^call\s*(?:(?:me|you)\s*)?back\s*/i, '')
      .replace(/^call\s+(?:me|him|her|them)\s*/i, '')
      .replace(/^call\s+(?=(?:tomorrow|today|monday|tuesday|wednesday|thursday|friday|saturday|sunday|next week)\b)/i, '')
      .replace(/^follow up\s*/i, '')
      .replace(/,?\s*\bnot\s+(?:tomorrow|today|monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b/gi, '')
      .replace(/,?\s*\bno\s+calls?\s+(?:before|until)\s+(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday|tomorrow)\b/gi, '')
      .replace(/\s+/g, ' ')
      .trim()
      .replace(/[,;]\s*(?:he|she|they)\b.*$/i, '')
      .replace(/\s+after you send it$/i, '')
      .replace(/[,;\s]+(?:and\s*)?$/i, '')
      .replace(/\s+and$/i, '');
    return t || 'tomorrow';
  }

  /**
   * Channel instructions: "no email, call me Friday" vs "don't call me
   * back, email only". "No calls before Friday" is timing, not no-call.
   * Explicit reversals ("actually you can email me") clear the flag.
   */
  private updateContactPreferences(text: string): void {
    const t = text || '';
    if (/\b(?:you\s+can\s+email\s+me|email\s+is\s+fine|actually\s+email\s+me|send\s+(?:it\s+)?by\s+email\s+after\s+all)\b/i.test(t)) {
      this.carrierNoEmail = false;
    } else if (/\b(?:no\s+emails?(?:\s+please)?|don'?t\s+email\s+me|do\s+not\s+email\s+me|not\s+by\s+email|never\s+email\s+me)\b/i.test(t)) {
      this.carrierNoEmail = true;
      this.facts.carrier_send_info_requested = false;
    }
    if (/\b(?:you\s+can\s+call\s+me|actually\s+call\s+me|call\s+me\s+(?:tomorrow|monday|tuesday|wednesday|thursday|friday|saturday|sunday))\b/i.test(t) &&
        !/\b(?:don'?t|do\s+not)\s+call\b|\bno\s+calls?\s+please\b/i.test(t)) {
      this.carrierNoCall = false;
    } else if (
      /\b(?:don'?t\s+call\s+me\s+back|do\s+not\s+call\s+me\s+back|no\s+calls?\s+please|email\s+only|only\s+(?:by\s+)?email|just\s+email\s+me|contact\s+(?:me\s+)?by\s+email\s+only)\b/i.test(t) &&
      !/\bno\s+calls?\s+(?:before|until)\b/i.test(t)
    ) {
      this.carrierNoCall = true;
      this.facts.callback_requested_text = '';
      this.facts.callback_due_text = '';
    }
  }

  /**
   * Person-name correction / three-word names the extractor truncates:
   * "not Dan Reed, it is Daniel James Reed", "my name is Rosa Maria
   * Delgado", "this is Mary Jane Watson with Watson Transport".
   */
  private parseNameCorrection(text: string): { name?: string; company?: string } {
    const bad = /^(?:false|alarm|mechanic|checked|driver|broker|carrier|load|truck|reefer|the|a|an)$/i;
    const cleanName = (raw: string): string | undefined => {
      const words = raw.trim().replace(/[^A-Za-z' -]/g, '').split(/\s+/).filter(Boolean);
      if (words.length < 2 || words.length > 4) return undefined;
      if (words.some((w) => bad.test(w))) return undefined;
      return words.map((w) => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase()).join(' ');
    };
    let m = text.match(/\bmy name is\s+([A-Za-z]+(?:\s+[A-Za-z]+){1,3})\b/i);
    if (m) return { name: cleanName(m[1]) };
    m = text.match(/\bnot\s+[A-Za-z]+(?:\s+[A-Za-z]+){0,3}\s*,\s*(?:it'?s|it is|i'?m|this is)\s+([A-Za-z]+(?:\s+[A-Za-z]+){1,3})\b/i);
    if (m && /\b(?:correction|name|not)\b/i.test(text)) {
      // "not Reed Freight, it's Reed Logistics Group" corrects the
      // COMPANY; a suffix phrase is never a person name.
      if (/\b(?:logistics|freight|transport(?:ation)?|trucking|hauling|express|lines|group|partners|solutions|brokerage|carriers?|shipping|services|haul)$/i.test(m[1].trim())) {
        return { company: cleanName(m[1]) };
      }
      return { name: cleanName(m[1]) };
    }
    m = text.match(/\bthis is\s+([A-Za-z]+(?:\s+[A-Za-z]+){2})\s+with\s+([A-Za-z]+(?:\s+[A-Za-z]+){0,3}?)(?:\s+out of|\s+in\s+[A-Z]|[,.]|$)/i);
    if (m) {
      const company = m[2].trim().replace(/\s+/g, ' ');
      return {
        name: cleanName(m[1]),
        company: company.split(' ').map((w) => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase()).join(' '),
      };
    }
    return {};
  }

  private isPlausiblePersonName(name?: string): boolean {
    if (!name) return false;
    return !/\b(?:false alarm|mechanic|checked|load|truck|reefer|driver|broker|carrier|shipper|receiver|be honest|honest|tire|fine|seal|mismatch|near|down|rim|listening|driving|interested|we need|we factor|factor|alarm code|fuel half|eighty|pakistan|america|based|calling|speaking|available|ready|busy|here|there)\b/i.test(name);
  }

  /** Accessorial terms below the standard floor are a downgrade to push
   *  back on, never silently book. Recomputed from the latest notes. */
  private refreshAccessorialDowngrade(): void {
    const terms = this.store.getRateConfig().accessorial_terms;
    let flag: string | null = null;
    for (const note of this.facts.accessorial_notes) {
      if (/^Detention:\s*None paid/i.test(note) && terms) {
        flag = `No detention paid is below standard $${terms.detention_rate_per_hour_min}-$${terms.detention_rate_per_hour_max}/hr after ${terms.detention_free_hours} hrs`;
      }
      const det = note.match(/^Detention:\s*\$(\d+)\/hr(?:\s+after ([\d.]+) (hrs|min))?/i);
      if (det && terms) {
        const rate = Number(det[1]);
        const freeHrs = det[2] ? (det[3].toLowerCase() === 'min' ? Number(det[2]) / 60 : Number(det[2])) : null;
        if (rate < terms.detention_rate_per_hour_min || (freeHrs !== null && freeHrs > terms.detention_free_hours)) {
          flag = `Detention $${rate}/hr${freeHrs !== null ? ` after ${freeHrs} hrs` : ''} is below standard $${terms.detention_rate_per_hour_min}-$${terms.detention_rate_per_hour_max}/hr after ${terms.detention_free_hours} hrs`;
        }
      }
      if (/^TONU:\s*None paid/i.test(note) && terms) {
        flag = `No TONU paid is below standard $${terms.tonu_min}-$${terms.tonu_max}`;
      }
      const tonu = note.match(/^TONU:\s*\$(\d+)/i);
      if (tonu && terms && Number(tonu[1]) < terms.tonu_min) {
        flag = `TONU $${tonu[1]} is below standard $${terms.tonu_min}-$${terms.tonu_max}`;
      }
      if (/^Layover:\s*None paid/i.test(note) && terms) {
        flag = `No layover paid is below standard $${terms.layover_per_day_min}-$${terms.layover_per_day_max}/day`;
      }
      const layover = note.match(/^Layover:\s*\$(\d+)\/day/i);
      if (layover && terms && Number(layover[1]) < terms.layover_per_day_min) {
        flag = `Layover $${layover[1]}/day is below standard $${terms.layover_per_day_min}-$${terms.layover_per_day_max}/day`;
      }
      if (/^Lumper:.*(?:on driver|not reimbursed)/i.test(note)) {
        flag = 'Lumper on the driver / not reimbursed is below standard 100% broker/customer reimbursed with receipt';
      }
    }
    this.facts.accessorial_downgrade_flag = flag;
  }

  private hardRefuseReasonsNow(profile: CarrierProfile): string[] {
    const fromEval = this.lastEvaluation?.hard_refuse_reasons || [];
    if (fromEval.length > 0) return fromEval;
    const reasons: string[] = [];
    const cap = profile.max_payload_lbs ?? (this.facts.equipment === 'flatbed' ? 48000 : this.facts.equipment === 'reefer' ? 44000 : 45000);
    if (this.facts.weight_lbs && this.facts.weight_lbs > cap) {
      reasons.push(`OVERWEIGHT_PAYLOAD (${this.facts.weight_lbs.toLocaleString()} > ${cap.toLocaleString()} lbs)`);
    }
    const noGo = new Set((profile.no_go_states || []).map((s) => s.toUpperCase()));
    if (this.facts.destination_market && noGo.has(this.facts.destination_market.state.toUpperCase())) {
      reasons.push(`NO_GO_STATE (${this.facts.destination_market.state})`);
    }
    if (this.facts.origin_market && noGo.has(this.facts.origin_market.state.toUpperCase())) {
      reasons.push(`NO_GO_ORIGIN (${this.facts.origin_market.state})`);
    }
    if (this.facts.needs_tarp && !profile.tarp_equipped) {
      reasons.push('NO_TARP_EQUIPPED');
    }
    if (
      profile.max_deadhead_pct &&
      this.facts.deadhead_miles &&
      this.facts.loaded_miles &&
      (this.facts.deadhead_miles / (this.facts.deadhead_miles + this.facts.loaded_miles)) * 100 >
        profile.max_deadhead_pct
    ) {
      reasons.push(
        `EXCESS_DEADHEAD_PCT (${Math.round((this.facts.deadhead_miles / (this.facts.deadhead_miles + this.facts.loaded_miles)) * 100)}% > ${profile.max_deadhead_pct}%)`
      );
    }
    return reasons;
  }

  /**
   * The booking gate. BOOKED requires: authorized bona fide profile
   * (plausible MC), explicit (non-negated, non-conditional) acceptance,
   * a real distinct lane, loaded miles, an agreed rate, a
   * non-placeholder email, no covered/opted-out load, no hard-refuse
   * (tarp/no-go/deadhead/overweight), no accessorial downgrade, and a
   * rate at/above floor. Negotiating up over counters never silently
   * books a below-floor or hard-refuse load: it stays pending a loud
   * carrier decision instead.
   */
  private bookingGate(profile: CarrierProfile): { ok: boolean; reasons: string[]; negotiated: boolean } {
    const reasons: string[] = [];
    const brokerMovedUp = Boolean(
      this.facts.agreed_rate_total !== null &&
        this.facts.initial_offer_total !== null &&
        this.facts.agreed_rate_total > this.facts.initial_offer_total
    );
    const negotiated = Boolean(
      (this.facts.counters_made >= 1 &&
        (this.facts.broker_moved_since_counter || this.facts.readback_confirmed || brokerMovedUp)) ||
        (brokerMovedUp && (this.facts.readback_confirmed || this.facts.broker_moved_since_counter))
    );
    if (!this.isAuthorizedBonaFideAgent(profile)) reasons.push('NEED_CARRIER_MC_AGREEMENT');
    if (this.loadCovered) reasons.push('LOAD_COVERED');
    if (this.carrierOptedOut || this.facts.followup_opted_out) reasons.push('OPTED_OUT');
    if (!this.explicitAcceptance) reasons.push(this.conditionalAcceptance ? 'CONDITIONAL_PAPERWORK' : 'NO_EXPLICIT_ACCEPTANCE');
    if (this.conditionalAcceptance && !this.explicitAcceptance) reasons.push('CONDITIONAL_PAPERWORK');
    if (!this.facts.origin_market || !this.facts.destination_market) reasons.push('LANE_INCOMPLETE');
    else if (this.facts.origin_text && this.facts.origin_text === this.facts.destination_text) reasons.push('LANE_SAME_CITY');
    if (!this.facts.loaded_miles) reasons.push('MILES_MISSING');
    if (!this.facts.agreed_rate_total && !this.facts.broker_offer_total) reasons.push('RATE_MISSING');
    if (this.spokenEquipment && this.facts.equipment !== this.spokenEquipment) reasons.push('EQUIPMENT_MISMATCH');
    if (this.hardRequirements.length > 0) reasons.push(`HARD_REQUIREMENT:${this.hardRequirements.join(', ')}`);
    if (this.isAuthorizedBonaFideAgent(profile) && profile.equipment && this.spokenEquipment && profile.equipment !== this.spokenEquipment) reasons.push('EQUIPMENT_MISMATCH_PROFILE');
    if (this.isPlaceholderEmail(profile.dispatch_email)) reasons.push('PLACEHOLDER_EMAIL');
    if (this.facts.accessorial_downgrade_flag) reasons.push('ACCESSORIAL_DOWNGRADE');
    const hard = this.hardRefuseReasonsNow(profile);
    if (hard.length > 0) reasons.push(`HARD_REFUSE:${hard[0]}`);
    if (this.lastEvaluation?.below_floor) reasons.push('BELOW_FLOOR');
    if (this.lastEvaluation?.below_red_round_trip_target) reasons.push('BELOW_RED_TARGET');
    return { ok: reasons.length === 0, reasons: Array.from(new Set(reasons)), negotiated };
  }

  private syncAcceptanceFacts(): void {
    this.facts.explicit_acceptance = this.explicitAcceptance;
    this.facts.conditional_acceptance = this.conditionalAcceptance;
    this.facts.load_covered = this.loadCovered;
    this.facts.paperwork_topic = this.paperworkTopic;
    this.facts.paperwork_unresolved = this.paperworkUnresolved;
    this.facts.false_alarm_resolved = this.falseAlarmResolved;
    if (this.explicitAcceptance || this.conditionalAcceptance) {
      this.facts.broker_accepted = this.explicitAcceptance;
      if (this.facts.agreed_rate_total === null) {
        this.facts.agreed_rate_total = this.facts.broker_offer_total ?? this.facts.target_counter_total;
      }
      this.acceptanceSnapshot = this.acceptanceSnapshotNow();
    }
  }

  private acceptanceSnapshotNow(): string {
    return [
      this.facts.origin_market?.id || '',
      this.facts.destination_market?.id || '',
      this.facts.equipment,
      this.facts.weight_lbs ?? '',
      this.facts.agreed_rate_total ?? '',
      this.facts.loaded_miles ?? '',
      this.facts.extra_stops ?? 0,
      this.facts.needs_tarp ? 'tarp' : '',
      this.facts.pickup_time_raw || '',
      (this.facts.accessorial_notes || []).join(';'),
    ].join('|');
  }

  private clearAcceptance(keepAgreedRate = false): void {
    this.explicitAcceptance = false;
    this.conditionalAcceptance = false;
    this.facts.broker_accepted = false;
    if (!keepAgreedRate) this.facts.agreed_rate_total = null;
    this.facts.readback_confirmed = false;
    this.acceptanceSnapshot = '';
    this.syncAcceptanceFacts();
  }

  /** Strong carrier-sales evidence. Lane/miles/rate never block this. */
  private hasCarrierSalesSignal(ex: ExtractedEntities, text: string): boolean {
    if (this.facts.call_mode === 'CARRIER_SALES' || this.sawCarrierSalesSignal) return true;
    // A call that STARTED in PROBLEM/EMERGENCY never flips to carrier sales
    // on fee/paperwork words (weekly fee collection is a problem call).
    if (this.initialCallMode === 'PROBLEM' || this.initialCallMode === 'EMERGENCY' || this.facts.call_mode === 'PROBLEM' || this.facts.call_mode === 'EMERGENCY') return false;
    // Established broker load (lane + offer/miles) never flips to carrier
    // sales on a stray fee/price word ("does that change your price?").
    const establishedBrokerLoad = Boolean(
      (this.facts.origin_market && this.facts.destination_market) ||
        (this.facts.broker_offer_total && this.facts.loaded_miles) ||
        (ex.origin && ex.destination && ex.total_rate)
    );
    if (establishedBrokerLoad && !ex.carrier_trucks_count && !/\b(?:first load (?:is )?free|already (?:have|got) (?:a )?dispatcher|i own\b[^.]{0,40}\b(?:trucks?|vans?|reefers?|flatbeds?))\b/i.test(text)) {
      return false;
    }
    if (ex.call_mode_hint === 'CARRIER_SALES' || ex.is_fee_question || this.isFeeQuestionText(text, ex)) return true;
    if (ex.carrier_trucks_count) return true;
    if (ex.carrier_objection === 'SEND_INFO' || ex.carrier_objection === 'NEED_TO_THINK' || ex.carrier_objection === 'HAS_DISPATCHER') return true;
    if (ex.carrier_topics.some((t) => ['FIRST_LOAD_FREE', 'FEE_FLAT_PCT', 'GUARANTEE_SITTING'].includes(t))) return true;
    if (/\b(?:first load (?:is )?free|how much do you charge|your (?:dispatch )?(?:fee|charge)|dispatch fee|\$?250\s*(?:a|per|\/)\s*w(?:ee)?k|two fifty a week|already (?:have|got) (?:a )?(?:dispatcher|someone dispatching)|i own\b[^.]{0,40}\b(?:trucks?|vans?|reefers?|flatbeds?))\b/i.test(text)) return true;
    // Screening question about "my driver/truck" is a carrier prospect, not a broker load.
    if (this.isHypotheticalScreening(text) && /\bmy (?:driver|truck|trucks|reefer|fleet)\b/i.test(text)) return true;
    // TONU/detention/lumper screening ("what if a shipper cancels, do you
    // claim TONU for me?") is a carrier prospect, never a live emergency.
    if (
      /\b(?:tonu|detention|lumper|shipper cancels|load cancels)\b/i.test(text) &&
      /\b(?:what if|do you|would you|how do you|for me|my driver|my truck)\b/i.test(text)
    ) return true;
    return false;
  }

  /** Think-on-it / call-back / send-info ending, if present in this turn. */
  private carrierEndingIn(ex: ExtractedEntities, text: string): 'CALLBACK' | 'SEND_INFO' | null {
    if (this.isPhoneNumberQuestion(text)) return null;
    const noCallInstruction =
      /\b(?:don'?t\s+call\s+me\s+back|do\s+not\s+call\s+me\s+back|no\s+calls?\s+please|email\s+only|only\s+(?:by\s+)?email)\b/i.test(text) &&
      !/\bno\s+calls?\s+(?:before|until)\b/i.test(text);
    const noEmailInstruction = /\b(?:no\s+emails?|don'?t\s+email\s+me|do\s+not\s+email\s+me|not\s+by\s+email)\b/i.test(text);
    const thinkOrCallback =
      !noCallInstruction &&
      (ex.carrier_objection === 'NEED_TO_THINK' ||
        Boolean(ex.callback_request) ||
        /\b(?:think (?:about|on) it|need to think|talk to my partner|(?<!don'?t\s|do\s+not\s)call (?:me|you) back|i'?ll call you back|call back (?:tomorrow|today|monday|tuesday|wednesday|thursday|friday|saturday|sunday)|follow up (?:tomorrow|thursday|friday|monday|tuesday|wednesday))\b/i.test(text) ||
        Boolean(this.parseCallbackText(text)));
    if (thinkOrCallback) return 'CALLBACK';
    if (
      !noEmailInstruction &&
      (ex.carrier_objection === 'SEND_INFO' ||
        /\b(?:send (?:me )?(?:the )?(?:info|information|something in writing|agreement)|something in writing|send it over|send it to \S+ at \S+ dot \w+|email me the (?:info|agreement))\b/i.test(text))
    ) return 'SEND_INFO';
    if (noCallInstruction && !noEmailInstruction) return 'SEND_INFO';
    if (noEmailInstruction && !noCallInstruction) return 'CALLBACK';
    return null;
  }

  /** Carrier-sales calls have no lane/miles/pickup: clear anything invented. */
  private clearCarrierFreightFields(): void {
    this.facts.origin_market = null;
    this.facts.origin_text = '';
    this.facts.destination_market = null;
    this.facts.destination_text = '';
    this.facts.loaded_miles = null;
    this.facts.deadhead_miles = null;
    this.facts.pickup_time_raw = '';
    this.facts.pickup_time_us = '';
    this.facts.pickup_time_pkt = '';
    this.facts.delivery_time_raw = '';
    this.facts.delivery_time_us = '';
    this.facts.delivery_tz_iana = '';
    this.facts.delivery_tz_label = '';
    this.facts.broker_offer_total = null;
    this.facts.initial_offer_total = null;
    this.facts.agreed_rate_total = null;
    this.facts.target_counter_total = null;
    this.facts.problem_kind = null;
    this.facts.report_problem_kind = null;
    this.facts.report_emergency_kind = null;
    this.facts.reefer_spoilage_risk = false;
    this.facts.broker_notified = false;
    this.facts.broker_problem_kind = null;
    this.facts.accessorial_notes = [];
    if (!this.facts.carrier_trial_agreed) this.facts.broker_accepted = false;
    this.destinationInferredWithoutCue = false;
    this.lastEvaluation = null;
  }

  /**
   * Use extractor equipment_list when provided (string or {equipment,count}
   * items), keeping every type/count instead of locking to the first enum.
   */
  private captureEquipmentList(ex: ExtractedEntities, turnText = ''): void {
    const raw = (ex as unknown as { equipment_list?: unknown }).equipment_list;
    // "Correction, one step deck is down till Wednesday, three rolling"
    // is an availability note, not a fleet replacement.
    const isAvailabilityNote = /\b(?:is\s+)?(?:down|in\s+(?:the\s+)?shop|out\s+of\s+service|in\s+for\s+repairs?)\b|\b(?:trucks?\s+)?rolling\s+right\s+now\b/i.test(turnText) && !/\b(?:only\s+(?:one|two|three|four|five|\d+)\s+(?:trucks?|reefers?|dry vans?|flatbeds?|conestogas?|step decks?)|down\s+to\s+(?:one|two|three|\d+)|sold\s+the\s+rest)\b/i.test(turnText);
    // A bare "Correction." fragment (split turn: "...two flatbeds.
    // Correction." / next fragment is the shop note) must NEVER clear the
    // fleet list — that dropped 3x conestoga in Test 30, leaving the
    // header as single-enum FLATBED. Only an explicit fleet restatement
    // (only/down-to/sold/not-count, or correction immediately followed by
    // a counted equipment phrase) replaces the fleet outright.
    const isFleetCorrection = !isAvailabilityNote && !/\bthey are\s+(?:reefers?|dry vans?|flatbeds?)\b[^.!?]{0,30}?\bnot\s+(?:reefers?|dry vans?|flatbeds?)\b/i.test(turnText) && (
      /\b(?:actually only|only (?:one|two|three|four|five|\d+)|not (?:one|two|three|four|five|\d+)\s+(?:reefers?|dry vans?|flatbeds?|conestogas?|step decks?|trucks?)|sold the rest|down to (?:one|two|three|\d+))\b/i.test(turnText) ||
      /\bcorrection\b[^.!?\n]{0,24}\b(?:one|two|three|four|five|\d+)\s+(?:reefers?|dry vans?|flatbeds?|conestogas?|step decks?|trucks?)\b/i.test(turnText) ||
      // Broker load-equipment change: "not a reefer, it's a dry van",
      // "needs a reefer, not a dry van", "flatbed, not dry van" replaces
      // the single load equipment outright.
      /\bnot\s+(?:an?\s+|the\s+)?(?:reefers?|dry vans?|flatbeds?|step decks?|conestogas?)\b/i.test(turnText));
    if (this.fleetCorrectionApplied && !turnText) return;
    if (!Array.isArray(raw) || raw.length === 0) {
      if (isFleetCorrection && ex.carrier_trucks_count && ex.carrier_trucks_explicit) {
        this.fleetCorrectionApplied = true;
        this.carrierTrucksExplicit = true;
        this.facts.carrier_trucks_count = ex.carrier_trucks_count;
        // Counts no longer trustworthy after a down-correction with no new
        // breakdown: keep the types, drop the stale counts.
        this.carrierEquipmentList = this.carrierEquipmentList.map((e) => ({ equipment: e.equipment, count: null }));
        (this.facts as unknown as { equipment_list: unknown }).equipment_list =
          this.carrierEquipmentList.map((e) => ({ ...e }));
      }
      return;
    }
    if (isFleetCorrection) {
      // A correction replaces the fleet outright: counts can go DOWN.
      this.fleetCorrectionApplied = true;
      this.carrierEquipmentList = [];
      this.carrierTrucksExplicit = false;
      this.facts.carrier_trucks_count = null;
    }
    const norm = (v: unknown): string =>
      String(v || '').toLowerCase().trim().replace(/[\s-]+/g, '_').replace(/s$/, '');
    for (const item of raw) {
      let equipment = '';
      let count: number | null = null;
      if (typeof item === 'string') {
        const m = item.match(/^\s*(\d+)\s*x?\s+(.+)$/i);
        if (m) { count = Number(m[1]); equipment = norm(m[2]); } else equipment = norm(item);
      } else if (item && typeof item === 'object') {
        const o = item as Record<string, unknown>;
        equipment = norm(o.equipment ?? o.type ?? o.key ?? o.name);
        const c = Number(o.count ?? o.quantity ?? o.qty);
        count = Number.isFinite(c) && c > 0 ? c : null;
      }
      if (equipment === 'dryvan' || equipment === 'van') equipment = 'dry_van';
      if (!equipment) continue;
      // Broker load = ONE equipment type. Later comparison mentions
      // ("my regular step deck", tarp inference) never add a second
      // type (Test 43: STEP DECK + FLATBED). Only an explicit
      // correction replaces it. Counts are fleet-only, never broker.
      if (this.facts.call_mode !== 'CARRIER_SALES') count = null;
      // Power-only role wins over trailer type (Test 44): broker asks for
      // a power-only tractor/carrier/coverage, the "loaded dry van
      // trailer" is the trailer being pulled, not the equipment wanted.
      // Rate enum stays dry_van; the label becomes power only.
      if (
        this.facts.call_mode !== 'CARRIER_SALES' &&
        equipment === 'power_only' &&
        this.carrierEquipmentList.length > 0 &&
        !this.carrierEquipmentList.some((e) => e.equipment === 'power_only') &&
        /\bpower\s+only\s+(?:tractor|unit|carrier|coverage)\b|\bdo\s+you\s+have\s+a\s+power\b/i.test(turnText)
      ) {
        this.carrierEquipmentList = [{ equipment: 'power_only', count: null }];
        continue;
      }
      // Trailer type never overwrites a locked power-only ask.
      if (
        this.facts.call_mode !== 'CARRIER_SALES' &&
        equipment !== 'power_only' &&
        this.carrierEquipmentList.some((e) => e.equipment === 'power_only') &&
        /\b(?:loaded|sealed|empty)\b[^.!?]{0,24}\btrailer\b|\btrailer\b/i.test(turnText)
      ) {
        continue;
      }
      const existing = this.carrierEquipmentList.find((e) => e.equipment === equipment);
      if (existing) {
        if (count !== null) existing.count = Math.max(existing.count ?? 0, count);
      } else if (this.facts.call_mode === 'CARRIER_SALES' || this.carrierEquipmentList.length === 0 || isFleetCorrection) {
        this.carrierEquipmentList.push({ equipment, count });
      }
    }
    if (ex.carrier_trucks_count && ex.carrier_trucks_explicit) {
      // Spoken fleet size ("we have got three trucks") is authoritative;
      // equipment restatements must never inflate it.
      this.carrierTrucksExplicit = true;
      this.facts.carrier_trucks_count = ex.carrier_trucks_count;
    }
    if (this.carrierEquipmentList.length > 0) {
      const totalTrucks = this.carrierEquipmentList.reduce((a, e) => a + (e.count || 0), 0);
      if (this.facts.call_mode === 'CARRIER_SALES' && !this.carrierTrucksExplicit && (isFleetCorrection ? totalTrucks > 0 : totalTrucks > (this.facts.carrier_trucks_count || 0))) this.facts.carrier_trucks_count = totalTrucks;
      const firstRaw = this.carrierEquipmentList[0].equipment;
      const first = ['step_deck','conestoga','hotshot','curtain_side','rgn','lowboy','car_hauler','stretch_flatbed','double_drop'].includes(firstRaw)
        ? 'flatbed'
        : firstRaw;
      if (first === 'dry_van' || first === 'reefer' || first === 'flatbed') {
        this.facts.equipment = first;
        this.spokenEquipment = first;
        this.spokenEquipmentLocked = true;
      }
      (this.facts as unknown as { equipment_list: unknown }).equipment_list =
        this.carrierEquipmentList.map((e) => ({ ...e }));
    }
  }

  private equipmentListLabel(): string {
    return this.carrierEquipmentList
      .map((e) => `${e.count ? `${e.count}x ` : ''}${e.equipment === 'rgn' ? 'RGN' : e.equipment.replace(/_/g, ' ')}`)
      .join(' + ');
  }

  setOfflineStatus(offline: boolean, reason: string | null): void {
    this.offlineMode = offline;
    this.offlineReason = reason;
  }

  startCall(): CopilotDirective {
    if (this.currentTurnIndex > 0 && this.lastNonBackchannelDirective) {
      return this.lastNonBackchannelDirective;
    }
    this.stage = 'GREETING';
    const tmpl = this.store.getTemplates();
    if (this.facts.call_mode === 'CARRIER_SALES') {
      this.pendingSilenceBanner = 'CHUP RAHO — carrier ko bolne do (7s)';
      const v = this.validateAndSanitizeOutput(tmpl.carrier_sales.opener, tmpl.carrier_sales.opener_why_ur, 'CARRIER OPENER (LISTEN)');
      return this.buildDirective({
        say_this: v.say_this,
        why_ur: v.why_ur,
        decision_badge: v.decision_badge,
        path_type: this.offlineMode ? 'OFFLINE_FALLBACK' : 'FAST_PATH',
        latency_ms: 4,
        streaming: false,
        last_transcript: '',
      });
    }
    if (this.facts.call_mode === 'EMERGENCY') {
      return this.buildDirective({
        say_this: 'First: is everyone safe and has 911 been called? Tell me the exact location and load number right now.',
        why_ur: 'EMERGENCY: Pehle safety/911 aur exact location/load# poochho — BOOKED kabhi nahi',
        decision_badge: 'EMERGENCY: 911 & SAFETY FIRST',
        path_type: this.offlineMode ? 'OFFLINE_FALLBACK' : 'FAST_PATH',
        latency_ms: 4,
        streaming: false,
        last_transcript: '',
      });
    }
    if (this.facts.call_mode === 'PROBLEM') {
      return this.buildDirective({
        say_this: 'Safety first: is the driver parked safely right now? Share the exact location, load number, and current time.',
        why_ur: 'PROBLEM MODE: Safety -> location/time (US+PKT) -> carrier decision -> broker update',
        decision_badge: 'PROBLEM: SAFETY & LOCATION',
        path_type: this.offlineMode ? 'OFFLINE_FALLBACK' : 'FAST_PATH',
        latency_ms: 4,
        streaming: false,
        last_transcript: '',
      });
    }
    this.pendingSilenceBanner = null;
    const v = this.validateAndSanitizeOutput(tmpl.greeting.default, tmpl.greeting.why_ur, 'READY — GREET BROKER');
    return this.buildDirective({
      say_this: v.say_this,
      why_ur: v.why_ur,
      decision_badge: v.decision_badge,
      path_type: this.offlineMode ? 'OFFLINE_FALLBACK' : 'FAST_PATH',
      latency_ms: 4,
      streaming: false,
      last_transcript: '',
    });
  }

  repeatPrompt(): CopilotDirective {
    // Repeat vs enhancement race: a pending Groq enhancement for the
    // current turn must not overwrite the repeat line Ali just asked for.
    // Cancel it AND bump the sequence so any already-queued enhancement
    // directive is sequence-stale at every guard (server + PWA).
    this.cancelPendingEnhancements();
    this.currentSequenceId += 1;
    const tmpl = this.store.getTemplates();
    const v = this.validateAndSanitizeOutput(tmpl.repeat_broken_audio.say, tmpl.repeat_broken_audio.why_ur, 'ASK BROKER TO REPEAT');
    const dir = this.buildDirective({
      say_this: v.say_this,
      why_ur: v.why_ur,
      decision_badge: v.decision_badge,
      path_type: 'FAST_PATH',
      latency_ms: 3,
      streaming: false,
      last_transcript: this.transcriptLines[this.transcriptLines.length - 1] || '',
    });
    this.lastNonBackchannelDirective = dir;
    return dir;
  }

  /**
   * Echo / Read-Aloud Gate (used in Speakerphone Mic Fallback mode):
   * Detects when the dispatcher is reading the copilot's own line aloud so
   * it never shows up as "Broker said" and never triggers a bogus turn.
   */
  isReadAloudEcho(incomingText: string): boolean {
    const normalize = (s: string) =>
      s
        .toLowerCase()
        .replace(/(\d),(\d)/g, '$1$2')
        .replace(/[^a-z0-9\s]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();

    const cleanIn = normalize(incomingText);
    if (!cleanIn) return false;

    const copilotSignatures = [
      'based in pakistan and work us hours',
      '250 for the full week',
      'paid monday in advance',
      'booked zero loads for you',
      'my truck is empty nearby and ready on time',
      'please send the rate confirmation',
      'keep my number for',
      'calling on your posted load is it still open',
      'let me confirm',
      'good question let me check with my driver',
      'let me check with my driver and call you back',
      'got it pickup',
      'what should i fix',
      'we never share eld login passwords',
      'shows the physical cdl at the shipper dock',
      'standard broker settlement works fine',
      'are you finding your own loads right now',
      'that is great that you already have help',
      'ali gohar with gohar dispatch',
      'find loads and handle the paperwork',
      'you can send the rate confirmation to',
      'can we do 23',
      'can we do 24',
      'can we do 21',
      'can we do 22',
    ];
    if (copilotSignatures.some((sig) => cleanIn.includes(sig))) {
      return true;
    }
    if (
      /^can we do\b/.test(cleanIn) &&
      this.recentSayHistory.some((s) => /can we do/i.test(s))
    ) {
      return true;
    }

    const inWords = cleanIn.split(' ').filter((w) => w.length >= 2);
    if (inWords.length < 2) return false;

    for (const prevSay of this.recentSayHistory) {
      const prevClean = normalize(prevSay);
      if (cleanIn.length >= 8 && prevClean.includes(cleanIn)) {
        return true;
      }
      const prevSet = new Set(prevClean.split(' ').filter((w) => w.length >= 2));
      if (prevSet.size === 0) continue;
      let matches = 0;
      for (const w of inWords) {
        if (prevSet.has(w)) matches += 1;
      }
      if (matches >= 2 && matches / inWords.length >= 0.6) {
        return true;
      }
    }
    return false;
  }

  private isPlaceholderEmail(email?: string | null): boolean {
    const val = (email || '').trim().toLowerCase();
    return (
      !val ||
      val === 'dispatch@yourcarrier.com' ||
      val.includes('yourcarrier.com') ||
      val === 'gohardispatch@gmail.com'
    );
  }

  private isPlaceholderCarrierName(name?: string | null): boolean {
    const val = (name || '').trim().toLowerCase();
    return (
      !val ||
      val === 'your carrier llc' ||
      val === 'your carrier' ||
      val.includes('yourcarrier') ||
      /^(?:gohar dispatch|toolify\s*hub)(?:\s*,?\s*llc)?$/.test(val) ||
      val === '[missing carrier legal name]'
    );
  }

  private extractWithWindow(text: string): { ex: ExtractedEntities; evalText: string } {
    const bridged = (this.trailingClause ? `${this.trailingClause} ${text}`.trim() : text)
      .replace(/\$(\d{1,3}),\s+(\d{3})\b/g, '$$$1,$2');
    const ex = this.extractor.extract(text);
    if (!this.trailingClause) {
      return { ex, evalText: text };
    }
    const exWin = this.extractor.extract(bridged);
    if (!ex.origin && exWin.origin) ex.origin = exWin.origin;
    if (!ex.destination && exWin.destination && exWin.destination.id !== ex.origin?.id) {
      ex.destination = exWin.destination;
    }
    // Split city across turns ("delivers to Oklahoma" / "City Oklahoma",
    // "delivers to" / "Oklahoma City"): bridged destination wins over a
    // fragment market ("City, OK") or a same-as-origin placeholder.
    if (exWin.destination && exWin.destination.id !== ex.origin?.id &&
        (ex.destination?.id === ex.origin?.id || /^city$/i.test(ex.destination?.city || '') ||
         /\b(?:oklahoma|fort|kansas|salt|new|las|san|los|st\.?|saint)\s*$/i.test(this.trailingClause.trim()))) {
      ex.destination = exWin.destination;
    }
    if (exWin.origin && (!ex.origin || /^city$/i.test(ex.origin.city || ''))) ex.origin = exWin.origin;
    if (!ex.pickup_time_raw && exWin.pickup_time_raw) ex.pickup_time_raw = exWin.pickup_time_raw;
    if (!ex.delivery_time_raw && exWin.delivery_time_raw) ex.delivery_time_raw = exWin.delivery_time_raw;
    if (!ex.delivery_tz_explicit && exWin.delivery_tz_explicit) ex.delivery_tz_explicit = exWin.delivery_tz_explicit;
    if (!ex.load_number && exWin.load_number) ex.load_number = exWin.load_number;
    if (!ex.location_mention && exWin.location_mention) ex.location_mention = exWin.location_mention;
    if (ex.broker_notified_statement === undefined && exWin.broker_notified_statement !== undefined) {
      ex.broker_notified_statement = exWin.broker_notified_statement;
    }
    if (!ex.reefer_spoilage_risk && exWin.reefer_spoilage_risk) ex.reefer_spoilage_risk = true;
    // Split intro fragments: "Hi this is" + "Dallas Reed with Reed
    // Transport", "Hi this is Dallas" + "Reed with...", "...Reed with" +
    // "Reed Transport..." — the bridged extraction carries the full
    // name/company the fragment alone truncates to a surname.
    if (exWin.broker_name && (!ex.broker_name || (exWin.broker_name.includes(' ') && !ex.broker_name.includes(' ') && exWin.broker_name.split(' ').includes(ex.broker_name)))) {
      ex.broker_name = exWin.broker_name;
    }
    // Split name ("Robert" / "Chen with..."): bridged full name upgrades a
    // stored single name even when this fragment alone is the surname.
    if (exWin.broker_name?.includes(' ') && this.facts.broker_name && !this.facts.broker_name.includes(' ') && exWin.broker_name.split(' ').includes(this.facts.broker_name)) {
      ex.broker_name = exWin.broker_name;
    }
    if (!ex.broker_company && exWin.broker_company) ex.broker_company = exWin.broker_company;
    if (exWin.broker_company_correction && exWin.broker_company) {
      ex.broker_company = exWin.broker_company;
      ex.broker_company_correction = true;
      ex.is_correction = true;
    }
    if (!ex.spelling_correction && exWin.spelling_correction) ex.spelling_correction = exWin.spelling_correction;
    if (!ex.equipment && exWin.equipment) ex.equipment = exWin.equipment;
    if ((!ex.equipment_list || ex.equipment_list.length === 0) && exWin.equipment_list?.length) {
      ex.equipment_list = exWin.equipment_list;
    }
    if (!ex.carrier_trucks_count && exWin.carrier_trucks_count) {
      ex.carrier_trucks_count = exWin.carrier_trucks_count;
      ex.carrier_trucks_explicit = exWin.carrier_trucks_explicit;
    }
    if (!ex.carrier_home_base && exWin.carrier_home_base) ex.carrier_home_base = exWin.carrier_home_base;
    if (!ex.loaded_miles && exWin.loaded_miles && /\b(?:miles?|to|from|pickup|delivery)\s*$/i.test(this.trailingClause)) {
      ex.loaded_miles = exWin.loaded_miles;
    }
    // Split spoken miles: "nine" / "hundred miles" -> 900, not 100;
    // "about five" / "ninety miles" -> 590, not 90 (Test 44);
    // "Miles are six" / "under twelve, not five ninety" -> 612.
    if (exWin.loaded_miles && ex.loaded_miles && exWin.loaded_miles > ex.loaded_miles &&
        /\b(?:one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)\s*$/i.test(this.trailingClause.trim()) &&
        /^\s*(?:hundred|under|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety)\b/i.test(text)) {
      ex.loaded_miles = exWin.loaded_miles;
    }
    if (!ex.loaded_miles && exWin.loaded_miles &&
        /\bmiles?\s+(?:are|is)\s+(?:one|two|three|four|five|six|seven|eight|nine)\s*$/i.test(this.trailingClause.trim())) {
      ex.loaded_miles = exWin.loaded_miles;
    }
    // Split spoken/digit rate: "twenty" / "seven hundred dollars",
    // "$2," / "700 all in" -> window total wins over fragment total.
    if (exWin.total_rate && ex.total_rate && exWin.total_rate > ex.total_rate &&
        (/\b(?:twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousand|one|two|three|four|five|six|seven|eight|nine)\s*$/i.test(this.trailingClause.trim()) ||
         /\$\d{1,3},\s*$/.test(this.trailingClause.trim()))) {
      ex.total_rate = exWin.total_rate;
      ex.split_rate_completed = true;
    }
    if (!ex.weight_lbs && exWin.weight_lbs) ex.weight_lbs = exWin.weight_lbs;
    if (ex.deadhead_miles === undefined && exWin.deadhead_miles !== undefined) ex.deadhead_miles = exWin.deadhead_miles;
    if (!ex.pickup_tz_explicit && exWin.pickup_tz_explicit) ex.pickup_tz_explicit = exWin.pickup_tz_explicit;
    const prevEndedCleanly = /[.!?]\s*$/.test(this.trailingClause.trim());
    if (!prevEndedCleanly) {
      if (!ex.is_broker_accept && exWin.is_broker_accept) ex.is_broker_accept = true;
      if (!ex.profile_request && exWin.profile_request) ex.profile_request = exWin.profile_request;
      if (ex.profile_requests.length === 0 && exWin.profile_requests.length > 0) {
        ex.profile_requests = [...exWin.profile_requests];
      }
    }
    if (
      ex.total_rate === undefined &&
      exWin.total_rate !== undefined &&
      (/\b(?:pays?|paying|pay(?:\s+\w+){0,4}\s+is|rate(?:\s+\w+){0,3}\s+is|rate|make\s+it|go\s+with|offer(?:ing)?|best(?:\s+\w+){0,4}\s+is|deal(?:\s+at)?|booked\s+at|all[- ]in\s+is)\s*$/i.test(
        this.trailingClause
      ) ||
        // Split spoken rate: "...I'm paying eleven" / "hundred all in"
        // — rate cue + dangling number word, completed by this fragment.
        (/\b(?:pays?|paying|rate|offer(?:ing)?|deal|booked\s+at|make\s+it|go\s+with)\b[^.!?\n]{0,30}\b(?:one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousand)\s*$/i.test(
          this.trailingClause
        ) &&
          /^\s*(?:hundred|thousand|fifty|twenty|thirty|forty|sixty|seventy|eighty|ninety|five)\b/i.test(text)))
    ) {
      ex.total_rate = exWin.total_rate;
      ex.split_rate_completed = true;
    }
    // Split accessorial/paperwork/callback phrases bridge too
    // ("lumper is." / "ninety dollars", "setup" / "packet, W-9...").
    if (exWin.accessorial_mentions?.length) {
      ex.accessorial_mentions = Array.from(new Set([...(ex.accessorial_mentions || []), ...exWin.accessorial_mentions]));
    }
    if (!ex.paperwork_topic && exWin.paperwork_topic) ex.paperwork_topic = exWin.paperwork_topic;
    if (!ex.broker_problem_kind && exWin.broker_problem_kind) ex.broker_problem_kind = exWin.broker_problem_kind;
    if (!ex.callback_request && exWin.callback_request) ex.callback_request = exWin.callback_request;
    if (!ex.problem_kind && exWin.problem_kind && /\b(?:driver|truck|trailer|brakes?|air pressure)\b/i.test(this.trailingClause)) ex.problem_kind = exWin.problem_kind;
    if (exWin.load_notes?.length) {
      ex.load_notes = Array.from(new Set([...(ex.load_notes || []), ...exWin.load_notes]));
    }
    return { ex, evalText: bridged };
  }

  private formatMarketLabel(market: MarketEntry, evalText: string): string {
    if (market.id === 'dfw_tx' && /\bdallas\b/i.test(evalText) && !/\bfort worth|\bdfw\b/i.test(evalText)) {
      return 'Dallas, TX';
    }
    if (market.id !== 'south_fl') {
      const candidates = market.aliases
        .filter((a) => a.length >= 4 && !/^(new jersey|nj|nyc|kc|la|okc|slc)$/.test(a))
        .sort((a, b) => b.length - a.length);
      // Last NON-NEGATED alias wins: "delivery is Mesa, not Phoenix"
      // is Mesa even though both share the Phoenix market id, and the
      // negated city must never become the label.
      let bestAlias: string | null = null;
      let bestIdx = -1;
      for (const al of candidates) {
        const cleanAlias = al.replace(/\s+[a-z]{2}$/i, '');
        if (cleanAlias.length < 4) continue;
        const re = new RegExp(`\\b${cleanAlias.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'gi');
        for (const m of evalText.matchAll(re)) {
          const before = evalText.slice(Math.max(0, (m.index ?? 0) - 24), m.index ?? 0);
          if (/\b(?:not|never|isn'?t|wasn'?t)\s+(?:in\s+|at\s+)?$/i.test(before)) continue;
          const afterAlias = evalText.slice((m.index ?? 0)+m[0].length,(m.index ?? 0)+m[0].length+24);
          const stateScore = /^\s*,?\s*(?:new york|ny|texas|tx|oklahoma|ok|arizona|az|california|ca|florida|fl|georgia|ga|illinois|il|ohio|oh|pennsylvania|pa)\b/i.test(afterAlias) ? 100000 : 0;
          if ((m.index ?? 0)+stateScore >= bestIdx) { bestIdx = (m.index ?? 0)+stateScore; bestAlias = cleanAlias; }
        }
      }
      if (bestAlias) {
        const title = bestAlias.split(/\s+/).map((w) => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase()).join(' ');
        return `${title}, ${market.state}`;
      }
    }
    return `${market.city}, ${market.state}`;
  }


  // Spoken lane LABEL layer (Test 43): market table does not know every
  // town (Weatherford TX, Broken Arrow OK). Explicit spoken endpoints
  // win as labels; reference cities ("west of Fort Worth") never do.
  private applySpokenLaneLabels(clean: string): void {
    if (this.facts.call_mode === 'CARRIER_SALES') return;
    const STATES: Record<string,string> = {texas:'TX',oklahoma:'OK',kansas:'KS',arkansas:'AR',missouri:'MO',colorado:'CO','new mexico':'NM',arizona:'AZ',california:'CA',ohio:'OH',indiana:'IN',illinois:'IL',tennessee:'TN',georgia:'GA',florida:'FL',alabama:'AL',louisiana:'LA',mississippi:'MS',kentucky:'KY',nebraska:'NE',iowa:'IA',minnesota:'MN',wisconsin:'WI',michigan:'MI',pennsylvania:'PA',virginia:'VA','north carolina':'NC','south carolina':'SC','new york':'NY',oregon:'OR',washington:'WA',nevada:'NV',utah:'UT',idaho:'ID',montana:'MT',wyoming:'WY','south dakota':'SD','north dakota':'ND','west virginia':'WV',maryland:'MD',delaware:'DE','new jersey':'NJ',connecticut:'CT',massachusetts:'MA',vermont:'VT','new hampshire':'NH',maine:'ME','rhode island':'RI'};
    const stateAlt = Object.keys(STATES).sort((a,b)=>b.length-a.length).join('|');
    const cityPat = `([A-Z][a-z]+(?:\\s+[A-Z][a-z]+){0,2})\\s*,\\s*(${stateAlt})\\b`;
    // remember city->state from any mention
    for (const m of clean.matchAll(new RegExp(cityPat,'gi'))) {
      this.cityStateSeen.set(m[1].toLowerCase(), STATES[m[2].toLowerCase()]);
    }
    const label = (rawCity: string, state?: string) => {
      let city = rawCity.trim();
      for (let i=0;i<4;i++) city = city.replace(/^(?:Flatbed|Reefer|Dry Van|Step Deck|Conestoga|Hotshot|AM|PM|Morning|Afternoon|Evening|out of|picking up|pick up|up|in|at|to|from|near|pickup|delivery|origin|destination|delivering|loading)\s+/i,'');
      const st = state ? STATES[state.toLowerCase()] : this.cityStateSeen.get(city.toLowerCase());
      return st ? `${city}, ${st}` : city;
    };
    const isRef = (idx: number) => /\b(?:west|east|north|south|near|outside(?:\s+of)?|across\s+the\s+river\s+from)\s+(?:of\s+)?$/i.test(clean.slice(Math.max(0,idx-32),idx));
    let setOrigin = '', setDest = '';
    // Correction form: "Pickup is not Dallas. It is Weatherford, Texas,
    // west of Fort Worth, and delivery is not Tulsa. It is Broken Arrow, Oklahoma."
    const corrO = clean.match(new RegExp(`\\bpickup\\s+is\\s+not\\b[^.!?]*[.!?]\\s*it\\s+is\\s+${cityPat}`,'i'));
    if (corrO) setOrigin = label(corrO[1], corrO[2]);
    const corrD = clean.match(new RegExp(`\\bdelivery\\s+is\\s+not\\b[^.!?]*[.!?]\\s*it\\s+is\\s+${cityPat}`,'i'));
    if (corrD) setDest = label(corrD[1], corrD[2]);
    // "pickup is X, ST" / "delivery is X, ST" (not negated)
    if (!setOrigin) { const m = clean.match(new RegExp(`\\b(?:pickup|origin)\\s+is\\s+(?:in\\s+|at\\s+)?${cityPat}`,'i')); if (m && !isRef(m.index??0)) setOrigin = label(m[1],m[2]); }
    if (!setDest) { const m = clean.match(new RegExp(`\\b(?:delivery|destination)\\s+is\\s+(?:in\\s+|at\\s+)?${cityPat}`,'i')); if (m && !isRef(m.index??0)) setDest = label(m[1],m[2]); }
    const cityNoComma = `([A-Z][a-z]+(?:\\s+[A-Z][a-z]+){0,2})\\s+(${stateAlt})\\b`;
    if (!setOrigin) { const m = clean.match(new RegExp(`\\b(?:pickup|origin)(?:\\s+is)?\\s+(?:in\\s+|at\\s+)(?:actually\\s+)?${cityNoComma}`,'i')); if (m) setOrigin = label(m[1].replace(/^Actually\s+/i,''),m[2]); }
    if (!setDest) { const m = clean.match(new RegExp(`\\b(?:delivery|destination)(?:\\s+is)?\\s+(?:in\\s+|at\\s+)?(?:actually\\s+)?${cityNoComma}`,'i')); if (m && /\\b(?:actually|correction|instead)\\b/i.test(clean)) setDest = label(m[1].replace(/^Actually\s+/i,''),m[2]); }
    // Explicit lane "X, ST to Y, ST" and bare "X to Y" when both known
    if (!setOrigin && !setDest) {
      const m = clean.match(new RegExp(`${cityPat}[^.!?]{0,40}?\\bto\\s+${cityPat}`,'i'));
      if (m && !isRef(m.index??0)) { setOrigin = label(m[1],m[2]); setDest = label(m[3],m[4]); }
    }
    if (!setOrigin && !setDest && /\b(?:correction|all in|pick ?up|delivery)\b/i.test(clean)) {
      const m = clean.match(/\b([A-Z][a-z]+(?:\s+[A-Z][a-z]+){0,2})\s+to\s+([A-Z][a-z]+(?:\s+[A-Z][a-z]+){0,2})\b/);
      if (m && this.cityStateSeen.has(m[1].toLowerCase()) && this.cityStateSeen.has(m[2].toLowerCase())) {
        setOrigin = label(m[1]); setDest = label(m[2]);
      }
    }
    if (setOrigin && setDest && setOrigin !== setDest) {
      this.facts.origin_text = setOrigin;
      this.facts.destination_text = setDest;
      this.laneLabelLocked = true;
    } else if (setOrigin && (corrO || !this.laneLabelLocked)) {
      this.facts.origin_text = setOrigin;
    } else if (setDest && (corrD || !this.laneLabelLocked)) {
      this.facts.destination_text = setDest;
    }
  }

  private mergeOriginDestination(ex: ExtractedEntities, evalText: string): boolean {
    let changed = false;
    // Lane swap / correction naming BOTH ends ("swap it: Houston to
    // Dallas") sets origin and destination atomically — never Dallas->Dallas.
    if (
      ex.origin &&
      ex.destination &&
      ex.origin.id !== ex.destination.id &&
      (ex.is_correction || /\b(?:swap|reverse|other way|correction)\b/i.test(evalText) || (ex.total_rate && ex.loaded_miles) ||
        // Final deal restate naming both ends with rate + pickup +
        // delivery ("Twenty three fifty all in. Ogden to Sparks.
        // Pickup tomorrow... Delivery Wednesday...") IS the lane,
        // even without the word "correction" and even when both ends
        // are satellite cities of the old markets (Test 45).
        (ex.total_rate && /\bpick ?up\b/i.test(evalText) && /\bdeliver/i.test(evalText)))
    ) {
      this.facts.origin_market = ex.origin;
      this.facts.origin_text = this.formatMarketLabel(ex.origin, evalText);
      this.facts.destination_market = ex.destination;
      this.facts.destination_text = this.formatMarketLabel(ex.destination, evalText);
      this.destinationInferredWithoutCue = false;
      return true;
    }
    // Explicit lane change after a pitch/deal ("change of plan, delivery
    // is Miami instead of Dallas" / "correction, pickup is in St Louis,
    // not Chicago"): the new end wins and the negated old city (often
    // extracted as the other end) never overwrites the unchanged end.
    const destChangeCue =
      /\b(?:change of plan|instead of|delivery is|destination is|new destination|delivery changed|destination changed)\b/i.test(evalText);
    const originChangeCue =
      /\b(?:pickup is in|pickup is at|origin is|new pickup|pickup changed|origin changed|picking up in)\b/i.test(evalText) &&
      (ex.is_correction || /\b(?:instead|change|correction|not)\b/i.test(evalText) || !this.facts.origin_market);
    if ((destChangeCue && ex.destination) || (originChangeCue && ex.origin)) {
      if (destChangeCue && ex.destination && this.facts.destination_market?.id !== ex.destination.id) {
        this.facts.destination_market = ex.destination;
        this.facts.destination_text = this.formatMarketLabel(ex.destination, evalText);
        changed = true;
      }
      if (originChangeCue && ex.origin && this.facts.origin_market?.id !== ex.origin.id) {
        this.facts.origin_market = ex.origin;
        this.facts.origin_text = this.formatMarketLabel(ex.origin, evalText);
        changed = true;
      }
      this.destinationInferredWithoutCue = false;
      return changed;
    }
    if (ex.origin) {
      // "not Nashville, it is Memphis": negated old destination extracted as
      // origin must never overwrite the real origin (Laredo).
      if (ex.is_correction && this.facts.origin_market && this.facts.destination_market?.id === ex.origin.id && ex.destination && ex.destination.id !== ex.origin.id) {
        ex.origin = undefined;
      }
    }
    if (ex.origin) {
      if (this.facts.destination_market?.id === ex.origin.id && this.destinationInferredWithoutCue) {
        this.facts.destination_market = null;
        this.facts.destination_text = '';
      }
      const destOnlyCorrection = ex.is_correction && Boolean(ex.destination) && ex.origin?.id !== this.facts.origin_market?.id && /\bnot\b[^.!?]*\b(?:it'?s|that'?s)\b/i.test(evalText);
      const canSetOrigin = !this.facts.origin_market || (ex.is_correction && !destOnlyCorrection);
      if (canSetOrigin && ex.is_correction && this.facts.origin_market?.id === ex.origin.id) {
        this.facts.origin_text = this.formatMarketLabel(ex.origin, evalText);
        changed = true;
      }
      if (canSetOrigin && (!this.facts.origin_market || this.facts.origin_market.id !== ex.origin.id)) {
        this.facts.origin_market = ex.origin;
        this.facts.origin_text = this.formatMarketLabel(ex.origin, evalText);
        changed = true;
      }
      this.destinationInferredWithoutCue = false;
    }

    if (ex.destination) {
      const hasExplicitDestCue = /\b(deliver|delivered|delivery|going to|drop|destination|into|unload)\b/i.test(
        evalText
      );
      if (
        !this.facts.origin_market &&
        this.facts.destination_market &&
        this.facts.destination_market.id !== ex.destination.id &&
        this.destinationInferredWithoutCue
      ) {
        // Promote previously unattributed city (e.g. Philadelphia before "Delivered Knoxville") to Origin
        this.facts.origin_market = this.facts.destination_market;
        this.facts.origin_text = this.formatMarketLabel(this.facts.origin_market, evalText);
        changed = true;
      }
      const destIsOriginPlaceholder = Boolean(this.facts.destination_market && this.facts.origin_market && this.facts.destination_market.id === this.facts.origin_market.id);
      const canSetDest = !this.facts.destination_market || this.destinationInferredWithoutCue || ex.is_correction || destIsOriginPlaceholder;
      if (canSetDest && this.facts.destination_market?.id === ex.destination.id && ex.is_correction) {
        // Same market, different city (Mesa vs Phoenix): label follows correction.
        this.facts.destination_text = this.formatMarketLabel(ex.destination, evalText);
        changed = true;
      }
      if (canSetDest && (!this.facts.destination_market || this.facts.destination_market.id !== ex.destination.id)) {
        this.facts.destination_market = ex.destination;
        this.facts.destination_text = this.formatMarketLabel(ex.destination, evalText);
        changed = true;
      }
      if (canSetDest) {
        this.destinationInferredWithoutCue = !hasExplicitDestCue && !ex.origin;
      }
    }
    return changed;
  }

  private resolveSameDayRelativeTime(delRaw: string, pickupRaw: string): string {
    if (!/\b(?:same\s+day|that\s+(?:same\s+)?day)\b/i.test(delRaw)) return delRaw;
    const dayAnchor = pickupRaw
      ? pickupRaw.match(
          /\b(day after(?:\s+tomorrow)?|tomorrow|tmrw|today|sunday|monday|tuesday|wednesday|thursday|friday|saturday)\b/i
        )?.[1] || 'today'
      : 'today';
    return delRaw.replace(/\b(?:the\s+)?(?:same\s+day|that\s+(?:same\s+)?day)\b/gi, dayAnchor).replace(/\s+/g, ' ').trim();
  }

  private mergeTimeCorrection(prevRaw: string, nextRaw: string, isCorrection: boolean): string {
    if (!prevRaw) return nextRaw;
    const nextHasDay = /\b(day after(?:\s+tomorrow)?|tomorrow|tmrw|today|same\s+day|sunday|monday|tuesday|wednesday|thursday|friday|saturday)\b/i.test(
      nextRaw
    );
    if (!nextHasDay && (isCorrection || /\b\d{1,2}(?::\d{2})?\s*(?:am|pm)\b/i.test(nextRaw))) {
      const prevDay = prevRaw.match(
        /\b(day after(?:\s+tomorrow)?|tomorrow|tmrw|today|sunday|monday|tuesday|wednesday|thursday|friday|saturday)\b/i
      )?.[1];
      if (prevDay) return `${prevDay} ${nextRaw}`.replace(/\s+/g, ' ').trim();
    }
    const nextHasClock = /\b\d{1,2}(?::\d{2})?\s*(?:am|pm)\b/i.test(nextRaw);
    if (nextHasDay && !nextHasClock) {
      const prevClock = prevRaw.match(/\b\d{1,2}(?::\d{2})?\s*(?:am|pm)\b/i)?.[0];
      if (prevClock) return `${nextRaw} ${prevClock}`.replace(/\s+/g, ' ').trim();
    }
    return nextRaw;
  }

  private syncTimezoneAndClocks(ex: ExtractedEntities): void {
    if (ex.delivery_tz_explicit) {
      // Spoken delivery timezone ("delivery tomorrow 8 AM eastern") is
      // authoritative for delivery and never relabels pickup/problem time.
      this.facts.delivery_tz_iana = ex.delivery_tz_explicit.iana;
      this.facts.delivery_tz_label = ex.delivery_tz_explicit.label;
    }
    if (ex.pickup_tz_explicit) {
      this.facts.pickup_tz_iana = ex.pickup_tz_explicit.iana;
      this.facts.pickup_tz_label = ex.pickup_tz_explicit.label;
      this.facts.tz_confirmed = true;
    } else if (this.facts.origin_market && !this.facts.tz_confirmed) {
      this.facts.pickup_tz_iana = this.facts.origin_market.tz;
      this.facts.pickup_tz_label = this.facts.origin_market.tz_label;
    }

    if (ex.pickup_time_raw) {
      this.facts.pickup_time_raw = this.mergeTimeCorrection(
        this.facts.pickup_time_raw,
        ex.pickup_time_raw,
        ex.is_correction
      );
    }
    let pickupEpochMs: number | undefined;
    if (this.facts.pickup_time_raw && isVagueTimeRaw(this.facts.pickup_time_raw)) {
      // Vague window ("sometime tomorrow"): day is real, clock is not.
      const dual = formatUsAndPktTimes(
        this.facts.pickup_time_raw,
        this.facts.pickup_tz_iana,
        this.facts.pickup_tz_label,
        this.startedAt,
        'Asia/Karachi'
      );
      this.facts.pickup_time_us = dual.us;
      this.facts.pickup_time_pkt = dual.pkt;
    } else if (this.facts.pickup_time_raw) {
      const pDet = resolveDateTimeDetails(
        this.facts.pickup_time_raw,
        this.facts.pickup_tz_iana,
        this.facts.pickup_tz_label,
        this.startedAt,
        'Asia/Karachi'
      );
      if (pDet) {
        this.facts.pickup_time_us = pDet.us;
        this.facts.pickup_time_pkt = pDet.pkt;
        pickupEpochMs = pDet.epochMs;
      } else {
        const dual = formatUsAndPktTimes(
          this.facts.pickup_time_raw,
          this.facts.pickup_tz_iana,
          this.facts.pickup_tz_label,
          this.startedAt,
          'Asia/Karachi'
        );
        this.facts.pickup_time_us = dual.us;
        this.facts.pickup_time_pkt = dual.pkt;
        pickupEpochMs = dual.epochMs;
      }
    }

    if (ex.delivery_time_raw) {
      this.facts.delivery_time_raw = this.mergeTimeCorrection(
        this.facts.delivery_time_raw,
        ex.delivery_time_raw,
        ex.is_correction
      );
    }
    if (this.facts.delivery_time_raw) {
      const resolvedDelRaw = this.resolveSameDayRelativeTime(
        this.facts.delivery_time_raw,
        this.facts.pickup_time_raw
      );
      this.facts.delivery_time_raw = resolvedDelRaw;
      const delTzIana =
        this.facts.delivery_tz_iana || this.facts.destination_market?.tz || this.facts.pickup_tz_iana;
      const delTzLabel =
        this.facts.delivery_tz_label || this.facts.destination_market?.tz_label || this.facts.pickup_tz_label;
      const delDual = formatUsAndPktTimes(
        resolvedDelRaw,
        delTzIana,
        delTzLabel,
        this.startedAt,
        'Asia/Karachi',
        pickupEpochMs
      );
      const destCity = this.facts.destination_text ? ` (${this.facts.destination_text})` : '';
      this.facts.delivery_time_us = `${delDual.us}${destCity}`;
    }
  }

  private updateTrailingClause(clean: string): void {
    const trimmed = clean.trim();
    if (!trimmed) {
      this.trailingClause = '';
      return;
    }
    const sentences = trimmed.split(/[.!?]+/).map((x) => x.trim()).filter(Boolean);
    const afterBoundary = sentences[sentences.length - 1] || '';
    const endsDangling =
      !/[.!?]$/.test(trimmed) ||
      /\b(?:at|in|on|to|from|is|are|the|for|and|rate|setup|packet|hundred|thousand|ninety|eighty|seventy|sixty|fifty|forty|thirty|twenty|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|ten|one|two|three|four|five|six|seven|eight|nine)\.?$/i.test(trimmed);
    this.trailingClause = endsDangling ? afterBoundary.slice(-180) : '';
  }

  private advanceStage(next: CallStage): void {
    const currRank = STAGE_RANK[this.stage] ?? 0;
    const nextRank = STAGE_RANK[next] ?? 0;
    if (nextRank >= currRank) {
      this.stage = next;
    }
  }

  getLastDirective(): CopilotDirective | null {
    return this.lastNonBackchannelDirective;
  }

  private recomputeEvaluation(): void {
    const profile = this.store.getActiveProfile();
    const estPickupDh =
      this.facts.origin_market && profile.current_city
        ? this.locationEngine.estimateRoadMiles(profile.current_city, this.facts.origin_market)
        : 0;
    // Only apply implicit current_city deadhead when truck is within local deadhead range (<=200 mi) or explicit deadhead stated
    const effectiveDeadhead =
      this.facts.deadhead_miles ?? (estPickupDh <= 200 ? estPickupDh : 0);

    if (this.facts.broker_offer_total && this.facts.loaded_miles) {
      const destResolved = this.facts.destination_market
        ? this.locationEngine.resolveEffectiveReload(
            this.facts.destination_market,
            this.facts.equipment
          )
        : null;
      this.lastEvaluation = this.rateEngine.evaluate({
        totalRate: this.facts.broker_offer_total,
        loadedMiles: this.facts.loaded_miles,
        equipment: this.facts.equipment,
        deadheadToPickup: effectiveDeadhead,
        originMarket: this.facts.origin_market,
        destResolved,
        postedHoursAgo: this.facts.posted_hours_ago,
        truckInDeadZone: this.facts.truck_in_dead_zone,
        shortHaulDayFloorOverride: profile.short_haul_day_floor ?? null,
        cpmOverride: profile.cpm_override ?? null,
        weightLbs: this.facts.weight_lbs ?? null,
        extraStops: this.facts.extra_stops ?? 0,
        needsTarp: Boolean(this.facts.needs_tarp),
        profile,
        now: this.startedAt,
      });
      this.facts.is_estimate = Boolean(this.lastEvaluation.is_estimate);
      this.facts.estimate_reasons = this.lastEvaluation.estimate_reasons || [];
      this.facts.refused_reason_codes = this.lastEvaluation.hard_refuse_reasons || [];
      if ((this.lastEvaluation.hard_refuse_reasons || []).length > 0) {
        const laneStr = `${this.facts.origin_text || 'Origin'} -> ${this.facts.destination_text || 'Destination'}`;
        this.store.addRefusedLoad({
          call_id: this.sessionId,
          lane: laneStr,
          equipment: this.facts.equipment,
          loaded_miles: this.facts.loaded_miles,
          offered_total: this.facts.broker_offer_total,
          effective_rpm: this.lastEvaluation.effective_round_trip_rpm,
          reason_codes: this.lastEvaluation.hard_refuse_reasons || [],
          reason_summary: (this.lastEvaluation.hard_refuse_reasons || []).join('; '),
          is_estimate: Boolean(this.lastEvaluation.is_estimate),
        });
      }
    }
  }

  /** Plausible MC digits only; implausible values (0, 123, placeholders)
   *  are missing — never spoken and never enough to book. */
  private plausibleMc(profile: CarrierProfile): string {
    return isPlausibleMcNumber(profile.mc_number)
      ? String(profile.mc_number).replace(/[^0-9]/g, '')
      : '';
  }

  private isAuthorizedBonaFideAgent(profile: CarrierProfile): boolean {
    const rawCarrier = (profile.w9_legal_name || profile.carrier_name || '').trim();
    return Boolean(
      rawCarrier &&
        !this.isPlaceholderCarrierName(rawCarrier) &&
        this.plausibleMc(profile) &&
        profile.signed_dispatch_agreement === true
    );
  }

  private enforceMaxTwoSentences(text: string): string {
    const clean = text.replace(/\s+/g, ' ').trim();
    if (!clean) return clean;
    const masked = clean
      .replace(/([A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})/g, (m) => m.replace(/\./g, '__DOT__'))
      .replace(/(\d)\.(\d)/g, '$1__DOT__$2')
      .replace(/\b(Mr|Mrs|Ms|Dr|St|Co|Inc|Ltd|No)\./gi, '$1__DOT__');
    const parts = masked.match(/[^.!?]+[.!?]+|[^.!?]+$/g);
    if (!parts || parts.length <= 2) return clean;
    const firstTwo = parts
      .slice(0, 2)
      .map((s) => s.trim())
      .join(' ')
      .replace(/__DOT__/g, '.');
    return /[.!?]$/.test(firstTwo) ? firstTwo : `${firstTwo}.`;
  }

  private buildStageBridge(): string {
    const profile = this.store.getActiveProfile();
    const realEmail = this.isPlaceholderEmail(profile.dispatch_email) ? null : profile.dispatch_email.trim();
    if (this.facts.rate_jump_unconfirmed && this.facts.broker_offer_total) {
      return `Just to confirm before we book — did you say $${this.facts.broker_offer_total.toLocaleString()} total?`;
    }
    if (this.facts.broker_accepted || STAGE_RANK[this.stage] >= STAGE_RANK['CLOSING']) {
      return realEmail
        ? `I'm watching for your rate confirmation email at ${realEmail} — talk soon!`
        : "I'm ready to confirm our dispatch email right back so you can send the rate con!";
    }
    if (this.facts.mc_asked_not_given && !this.plausibleMc(profile)) {
      return realEmail
        ? `Please send the rate confirmation details to ${realEmail} and I will confirm our MC right back.`
        : 'Please share your email so I can confirm our MC and dispatch details right back.';
    }
    if (this.facts.target_counter_total && !this.facts.broker_accepted) {
      return `Back to your load — can we do $${this.facts.target_counter_total.toLocaleString()}?`;
    }
    if (this.facts.broker_offer_total && !this.facts.loaded_miles) {
      return 'Back to your load — how many loaded miles is that?';
    }
    if (!this.facts.broker_offer_total && this.facts.destination_market) {
      return 'Back to your load — what rate does it pay?';
    }
    return 'Back to your load — what lane and rate do you have?';
  }

  getStage(): CallStage {
    return this.stage;
  }

  getCurrentSequenceId(): number {
    return this.currentSequenceId;
  }

  /** Wait (bounded) for in-flight Groq enhancements to land. */
  async settlePendingEnhancements(deadlineMs: number): Promise<void> {
    const deadline = Date.now() + deadlineMs;
    while (this.pendingEnhancements.size > 0 && Date.now() < deadline) {
      await Promise.race([
        Promise.allSettled([...this.pendingEnhancements]),
        new Promise((r) => setTimeout(r, Math.max(0, deadline - Date.now()))),
      ]);
    }
  }

  /** Drop any in-flight enhancement: its final line must never be emitted. */
  cancelPendingEnhancements(): void {
    this.enhancementGen += 1;
    this.groq.abortPending();
  }

  hasPendingEnhancement(): boolean {
    return this.pendingEnhancements.size > 0;
  }

  /**
   * Partials / interim transcripts (Flux Update or Nova-3 interim) are LIVE CAPTIONS ONLY —
   * never reasoned from, never acted on, never allowed to put partial/broken text on SAY THIS.
   */
  handleInterim(_text: string, _startedAtMs: number): CopilotDirective | null {
    return null;
  }

  private buildNextPredictions(stage: CallStage): NextMovePrediction[] {
    const profile = this.store.getActiveProfile();
    const email = this.isPlaceholderEmail(profile.dispatch_email)
      ? '[SET REAL EMAIL IN PROFILE]'
      : profile.dispatch_email;
    const agreed = this.facts.agreed_rate_total ?? this.facts.broker_offer_total;

    switch (stage) {
      case 'GREETING':
        return [
          {
            broker_likely: 'Shares lane, pickup time & opening rate',
            preloaded_reply: 'Copilot extracts lane, TZ & evaluates RPM immediately',
            badge: 'DISCOVERY',
          },
        ];
      case 'DISCOVERY':
        return this.facts.broker_offer_total && !this.facts.loaded_miles
          ? [
              {
                broker_likely: 'Gives loaded miles (e.g. "650 miles")',
                preloaded_reply: 'Computes $/mi + Deadhead + Counter #1 automatically',
                badge: 'COUNTER #1',
              },
              {
                broker_likely: 'Asks MC# or gives target rate',
                preloaded_reply: this.plausibleMc(profile) ? `Gives MC# ${this.plausibleMc(profile)}` : 'Stalls safely while flagging missing MC',
                badge: 'VERIFICATION',
              },
            ]
          : [
              {
                broker_likely: 'States rate & miles',
                preloaded_reply: 'Checks market band & dead-area reload score instantly',
                badge: 'RATE EVAL',
              },
            ];
      case 'NEGOTIATE_C1':
        return [
          {
            broker_likely: 'Pushes back ("best I can do...")',
            preloaded_reply: 'Midpoint round-$50 Counter #2 + ready-now promise',
            badge: 'COUNTER #2',
          },
          {
            broker_likely: 'Accepts Counter #1',
            preloaded_reply: 'Reads back rate + pickup/delivery TZ & asks for rate con email',
            badge: 'CLOSING',
          },
        ];
      case 'NEGOTIATE_C2':
      case 'TZ_CONFIRM':
      case 'NUMBER_READBACK':
        return [
          {
            broker_likely: 'Confirms numbers / agrees rate',
            preloaded_reply: `You can send the rate confirmation to ${email}.`,
            badge: 'CLOSING',
          },
          {
            broker_likely: 'Offers below hard floor',
            preloaded_reply: 'Polite walk-away keeping broker relationship warm',
            badge: 'WALK AWAY',
          },
        ];
      case 'MC_VERIFICATION':
        return [
          {
            broker_likely: 'Moves on ("Give me your email / rate con")',
            preloaded_reply: agreed
              ? `Confirmed $${agreed.toLocaleString()} — you can send the rate confirmation to ${email}.`
              : `You can send the rate confirmation to ${email}.`,
            badge: 'BOOK IT',
          },
        ];
      case 'CLOSING':
        return [
          {
            broker_likely: 'Says goodbye ("Talk to you later")',
            preloaded_reply: "Thank you so much — I'll watch for the rate con and send everything back. Have a great day!",
            badge: 'WARM GOODBYE',
          },
        ];
      default:
        return [];
    }
  }

  private validateAndSanitizeOutput(
    say: string,
    why: string,
    badge: string
  ): { say_this: string; why_ur: string; decision_badge: string } {
    let outSay = (say || '').trim();
    let outWhy = (why || '').trim();
    let outBadge = (badge || '').trim();

    // Gate 4A: Never display empty SAY THIS (Rule 3c)
    if (!outSay) {
      if (this.explicitAcceptance && this.bookingGate(this.store.getActiveProfile()).ok) {
        outSay = "Thank you so much — I'll watch for the rate confirmation. Have a great day!";
        outWhy = 'Warm goodbye line';
        outBadge = 'BOOKED — WARM GOODBYE';
      } else {
        outSay = 'Thank you for checking — could you repeat that rate and lane for me?';
        outWhy = 'Line saaf nahi thi — dobara poochho';
        outBadge = 'REPEAT';
      }
    }

    // Gate 4B: Forward-only stage guard (Rule 3d) — NEVER show discovery in CLOSING
    if (this.explicitAcceptance && this.bookingGate(this.store.getActiveProfile()).ok && /ASK LOADED MILES|ASK LANE|ASK RATE/i.test(outBadge)) {
      const profile = this.store.getActiveProfile();
      const agreed = this.facts.agreed_rate_total ?? this.facts.broker_offer_total;
      const hasRealEmail = !this.isPlaceholderEmail(profile.dispatch_email);
      outSay = agreed
        ? hasRealEmail
          ? `Confirmed at $${agreed.toLocaleString()}. You can send the rate confirmation to ${profile.dispatch_email} — great working with you!`
          : `Confirmed at $${agreed.toLocaleString()}. I will confirm our verified dispatch email right back to you in a moment!`
        : hasRealEmail
        ? `You can send the rate confirmation to ${profile.dispatch_email} — great working with you!`
        : 'Please hang on one second while I confirm our exact dispatch email for the rate confirmation!';
      outWhy = hasRealEmail
        ? `Stage lock: deal already booked ($${agreed?.toLocaleString() || '?'}) — email par rate con maango`
        : 'Real email set karo — placeholder email bolna mana hai';
      outBadge = agreed ? `BOOK IT — $${agreed.toLocaleString()}` : 'BOOKED — SEND RATE CON';
    }

    if (
      this.facts.call_mode === 'BROKER' &&
      /\bBOOK IT\b|^BOOKED\b/i.test(outBadge) &&
      !(this.explicitAcceptance && this.bookingGate(this.store.getActiveProfile()).ok)
    ) {
      outSay = 'Let me confirm the remaining details with my carrier in sixty seconds before locking this load.';
      outWhy = 'Booking gate pass kiye baghair BOOK IT badge nahi';
      outBadge = 'STALL — CONFIRM DETAILS';
    }

    // Deal-turn SAY confirms, never counters: once the broker explicitly
    // accepted, a counter-ask line ("can we do $X / meet me at $X") at
    // any amount other than the agreed rate is replaced by a confirm
    // (gate pass) or a carrier-decision stall (gate pending).
    if (
      this.facts.call_mode === 'BROKER' &&
      (this.explicitAcceptance || this.facts.rate_jump_unconfirmed) &&
      /\b(?:can we do|meet me at|how about)\s+\$?[\d,]+/i.test(outSay)
    ) {
      const profile = this.store.getActiveProfile();
      const agreed = this.facts.agreed_rate_total ?? this.facts.broker_offer_total;
      const gate = this.bookingGate(profile);
      if (gate.ok && agreed) {
        const hasRealEmail = !this.isPlaceholderEmail(profile.dispatch_email);
        outSay = hasRealEmail
          ? `Confirmed at $${agreed.toLocaleString()} all-in. Please send the rate confirmation to ${profile.dispatch_email} — I will review and sign it right back!`
          : `Confirmed at $${agreed.toLocaleString()} all-in. I will confirm our verified dispatch email right back to you in a moment!`;
        outWhy = 'Deal turn par counter nahi — agreed rate confirm karo';
        outBadge = `BOOK IT — $${agreed.toLocaleString()}`;
      } else {
        outSay = agreed
          ? `Understood at $${agreed.toLocaleString()} — let me confirm this with my carrier in sixty seconds before locking the load.`
          : 'Let me confirm this with my carrier in sixty seconds before locking the load.';
        outWhy = `Deal turn par counter nahi — booking gate pending (${gate.reasons.join(', ')})`;
        outBadge = 'STALL — CARRIER DECISION';
      }
    }

    // Gate 4C: Known-slot re-ask guard (Rule 3a) — inspect BOTH State Board AND full transcript!
    const fullTranscriptText = this.transcriptLines.join(' ');
    const fullEx = fullTranscriptText ? this.extractor.extract(fullTranscriptText) : null;
    if (fullEx && this.facts.call_mode !== 'CARRIER_SALES') {
      if (fullEx.loaded_miles && !this.facts.loaded_miles) {
        this.facts.loaded_miles = fullEx.loaded_miles;
        this.recomputeEvaluation();
      }
      if (fullEx.pickup_time_raw && !this.facts.pickup_time_raw) {
        this.syncTimezoneAndClocks(fullEx);
      }
    }
    const knownPickup = this.facts.call_mode === 'CARRIER_SALES' ? '' : this.facts.pickup_time_raw || fullEx?.pickup_time_raw || '';
    const knownMiles = this.facts.call_mode === 'CARRIER_SALES' ? null : this.facts.loaded_miles || fullEx?.loaded_miles || null;

    if (knownPickup && /\b(when is pickup|what is the pickup|loaded miles and pickup)\b/i.test(outSay)) {
      if (this.facts.broker_offer_total && !knownMiles) {
        const origPart = this.facts.origin_text ? ` in ${this.facts.origin_text}` : '';
        outSay = `Got it — ${knownPickup} ${this.facts.pickup_tz_label} pickup${origPart} at $${this.facts.broker_offer_total.toLocaleString()}. How many loaded miles is that?`;
        outWhy = `Pickup (${knownPickup} ${this.facts.pickup_tz_label}) pehle hi mil chuka hai — sirf miles poochho`;
        outBadge = 'ASK LOADED MILES';
      } else {
        outSay = outSay
          .replace(/,?\s*and when is pickup\??/gi, '?')
          .replace(/\bwhen is pickup\??/gi, '')
          .trim();
      }
    }

    if (knownMiles && /\bhow many loaded miles\b/i.test(outSay)) {
      const rateAmt = this.facts.agreed_rate_total ?? this.facts.broker_offer_total;
      if (rateAmt && knownPickup) {
        outSay = `Let me confirm: $${rateAmt.toLocaleString()} total, ${knownMiles.toLocaleString()} miles, pickup ${this.facts.pickup_time_us || `${knownPickup} ${this.facts.pickup_tz_label}`}. Does that look right?`;
        outWhy = `Miles (${knownMiles}) aur pickup (${knownPickup}) pehle hi mil chuke — confirm karo`;
        outBadge = 'READ-BACK BEFORE CLOSING';
      } else if (rateAmt) {
        outSay = `Got it — ${knownMiles.toLocaleString()} miles at $${rateAmt.toLocaleString()}. ${this.buildStageBridge()}`;
        outBadge = 'CONFIRM DETAILS';
      }
    }

    if ((knownPickup || knownMiles) && /ASK LOADED MILES & PICKUP/i.test(outBadge)) {
      if (knownPickup && !knownMiles && this.facts.broker_offer_total) {
        const origPart = this.facts.origin_text ? ` in ${this.facts.origin_text}` : '';
        outSay = `Got it — ${knownPickup} ${this.facts.pickup_tz_label} pickup${origPart} at $${this.facts.broker_offer_total.toLocaleString()}. How many loaded miles is that?`;
        outWhy = `Pickup (${knownPickup} ${this.facts.pickup_tz_label}) mil chuka hai — sirf miles poochho`;
        outBadge = 'ASK LOADED MILES';
      } else if (knownMiles && knownPickup && this.facts.broker_offer_total) {
        const rateAmt = this.facts.agreed_rate_total ?? this.facts.broker_offer_total;
        outSay = `Let me confirm: $${rateAmt.toLocaleString()} total, ${knownMiles.toLocaleString()} miles, pickup ${this.facts.pickup_time_us || `${knownPickup} ${this.facts.pickup_tz_label}`}. Does that look right?`;
        outWhy = 'Miles aur pickup dono mil chuke — rate aur details confirm karo';
        outBadge = 'READ-BACK BEFORE CLOSING';
      } else {
        outBadge = 'CONFIRM DETAILS';
      }
    }

    if (this.facts.broker_offer_total && /\bwhat does it pay\b/i.test(outSay)) {
      outSay = knownMiles
        ? `Let me confirm $${this.facts.broker_offer_total.toLocaleString()} for ${knownMiles.toLocaleString()} miles — ${this.buildStageBridge()}`
        : `Got it, offer is $${this.facts.broker_offer_total.toLocaleString()}. How many loaded miles is that?`;
      outBadge = knownMiles ? 'CONFIRM DETAILS' : 'ASK LOADED MILES';
    }

    // Gate 4D (Scope E): floor + >30% greedy guard on EVERY broker line,
    // no protected-stage/badge skip — a Groq closing-question line quoting
    // below floor must block exactly like a counter line. Legit read-back
    // amounts pass via allowedAmounts (agreed) and the guard's own
    // refusal/restate, accessorial, fee and insurance exemptions. Before
    // any evaluation exists (no lane/miles yet) any new load quote stalls:
    // never agree a rate without miles, however it is spelled.
    if (this.facts.call_mode === 'BROKER') {
      const guard = this.rateEngine.enforceFloorOnText({
        text: outSay,
        hardFloorTotal: this.lastEvaluation?.hard_floor_total ?? 999999,
        brokerOffer: this.facts.broker_offer_total,
        destCity: this.facts.destination_text || 'that destination',
        loadedMiles: this.facts.loaded_miles,
        hardFloorRpm: this.lastEvaluation?.hard_floor_rpm ?? 99,
        allowedAmounts: [this.facts.agreed_rate_total ?? 0],
      });
      if (!guard.safe) {
        if (this.lastEvaluation) {
          outSay = /^It's dry and clear here, thanks!\s*/i.test(outSay)
            ? `It's dry and clear here, thanks, but at $${(this.facts.broker_offer_total ?? 0).toLocaleString()} we can't cover our truck costs into ${this.facts.destination_text || 'that destination'} today. Please call us back if more budget opens up.`
            : guard.text;
        } else {
          outSay = 'Let me confirm the lane and loaded miles first so I quote you the exact all-in rate.';
          outWhy = 'Lane/miles ke bina rate quote mana hai — pehle details confirm karo';
          outBadge = 'STALL — CONFIRM LANE/MILES';
        }
      }
    }

    // Negotiated deal SAY confirms, never walk-away/verify.
    if (this.facts.call_mode === 'BROKER' && (this.explicitAcceptance || (this.facts.broker_offer_total !== null && this.facts.initial_offer_total !== null && this.facts.broker_offer_total > this.facts.initial_offer_total && this.facts.counters_made >= 1)) && (this.facts.agreed_rate_total || this.facts.broker_offer_total) &&
        /\b(?:can'?t cover|call us back if more budget|walk away|just to verify the number)\b/i.test(outSay)) {
      const profile = this.store.getActiveProfile();
      const gate = this.bookingGate(profile);
      const agreed = (this.facts.agreed_rate_total || this.facts.broker_offer_total)!;
      const weatherPrefix = /dry and clear here/i.test(outSay) ? "It's dry and clear here, thanks! " : '';
      outSay = weatherPrefix + (gate.ok
        ? `Confirmed at $${agreed.toLocaleString()} all-in. Please send the rate confirmation and I will sign it right back.`
        : `Understood at $${agreed.toLocaleString()} all-in — let me confirm this with my carrier in sixty seconds before locking the load.`);
      outWhy = 'Negotiated deal confirm karo — walk-away/verify line nahi';
      outBadge = `CONFIRM — $${agreed.toLocaleString()}`;
    }

    // Gate 4E: Hard Bans Code Enforcer (Section F + Condition #4 & #6)
    // 1) Never leak screen-only CHUP RAHO banner into say_this or TTS
    outSay = outSay.replace(/CHUP RAHO[^\n.!?]*/gi, '').trim();
    // 2) Never claim USA / American location (semantic variants)
    const usPlace = '(?:the\s+)?(?:us|usa|u\.s\.a?\.?|united states|america|texas|california|florida|illinois|georgia|ohio|chicago|dallas|houston|atlanta|los angeles|new york)';
    if (
      new RegExp(`\\b(?:i|we|our company|our team|gohar dispatch|ali gohar)\\s+(?:am|are|is)\\s+(?:based|located|living|operating|headquartered)?\\s*(?:in|out of|from)\\s+${usPlace}\\b`, 'i').test(outSay) ||
      /\b(?:american\s+(?:company|dispatcher|team|owned|based)|i am american|we are americans?)\b/i.test(outSay) ||
      /\bour\s+(?:office|headquarters)\s+is\s+in\s+(?:texas|california|florida|illinois|georgia|ohio|chicago|dallas|houston|atlanta|america|the us)/i.test(outSay)
    ) {
      outSay = "I'm based in Pakistan and work US hours on a US number. " + this.buildStageBridge();
    }
    // 3) Never mention weak English (semantic variants)
    outSay = outSay
      .replace(/\b(?:my english is (?:weak|poor|bad|not good|not great)|i don't speak good english|i am still learning english|still learning english|sorry for my english|english is my weakness)[^.!?]*[.!?]?/gi, '')
      .trim();
    if (!outSay) outSay = this.buildStageBridge();
    // 4) Never guarantee/promise loads, gross, or never-sit (negated honesty stays)
    const negatedPromise = /\b(?:cannot|can't|can not|never|no|not)\s+(?:\w+\s+){0,2}?(?:guarantee[ds]?|promise[ds]?)\b/i.test(outSay);
    if (!negatedPromise && /\b(?:guarantee[ds]?|promise[ds]?|never sit|never sits|always loaded|stay loaded|keep you loaded every|\$\s?[0-9,]+\s+(?:a|per)\s+week\s+(?:gross|guaranteed))\b/i.test(outSay)) {
      outSay =
        this.facts.call_mode === 'CARRIER_SALES'
          ? 'We will try our best to keep your truck loaded, and the first load is free.'
          : 'We will try our best on this load. ' + this.buildStageBridge();
    }
    if (!negatedPromise) outSay = outSay.replace(/\bguarantees?\b/gi, 'best effort').replace(/\bguaranteed\b/gi, 'prioritized');
    // 5) Never reveal floor/minimum/walk-away amounts (numeric or spoken)
    if (this.facts.call_mode === 'BROKER' && this.initialCallMode !== 'CARRIER_SALES' && !this.sawCarrierSalesSignal && /\b(?:floor|minimum|lowest|walk[- ]?away|bottom line|cannot go below|can't go below|not below)\b[^.!?]{0,40}?(?:\$\s?[0-9][0-9,]*|[0-9][0-9,]*\s+dollars|\b(?:one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty)\s+hundred\b)/i.test(outSay)) {
      outSay = 'Truck operating costs on this lane are high right now. What is the best all-in rate your customer can approve?';
    }
    outSay = outSay.replace(/\b(?:my|our)\s+(?:walk[- ]?away\s+)?floor\s+(?:is|number)\s+\$?[0-9,]+/gi, 'truck operating costs');
    // 6) Never push ELD password/login or pre-booking CDL email
    if (/\b(?:eld password|login password is|password is|login credentials|username is|portal login)\b/i.test(outSay) && !/never share/i.test(outSay)) {
      outSay = 'We never share ELD login passwords or credentials.';
    }
    if (/\b(?:email|send|forward|sending|emailing)\b[^.!?]{0,30}?\b(?:cdl|driver'?s license|license)\s+copy\b/i.test(outSay) && !/do not email|never email/i.test(outSay)) {
      outSay = 'The driver shows the physical CDL at the shipper dock at check-in; we do not email license copies pre-booking.';
    }
    // 7) Email Line Truth & Brand/No-LLC Guards: NEVER speak placeholder emails, ToolifyHub, or Gohar Dispatch LLC!
    const profForEmailGuard = this.store.getActiveProfile();
    outSay = outSay
      .replace(/\btoolify\s*hub\s*,?\s*llc\b/gi, 'Gohar Dispatch')
      .replace(/\bgohar\s+dispatch\s*,?\s*llc\b/gi, 'Gohar Dispatch')
      .replace(/\bali\s+gohar\s*,?\s*llc\b/gi, 'Ali Gohar')
      .replace(/\btoolify\s*hub\.tools\b/gi, 'dispatchgohar@gmail.com')
      .replace(/\btoolify\s*hub\b/gi, 'Gohar Dispatch')
      .replace(/\bgohardispatch\s*@\s*gmail\s*\.\s*com\b/gi, 'dispatchgohar@gmail.com')
      .replace(/\bdispatch\s*@\s*yourcarrier\s*\.\s*com\b/gi, 'dispatch@yourcarrier.com');
    outWhy = outWhy
      .replace(/\btoolify\s*hub\b/gi, 'Gohar Dispatch')
      .replace(/\bgohardispatch@gmail\.com\b/gi, 'dispatchgohar@gmail.com');
    outBadge = outBadge
      .replace(/\btoolify\s*hub\b/gi, 'GOHAR DISPATCH');

    if (this.isPlaceholderCarrierName(profForEmailGuard.w9_legal_name || profForEmailGuard.carrier_name)) {
      outSay = outSay
        .replace(/\b(?:under|for)\s+Your Carrier LLC\b/gi, '')
        .replace(/\bYour Carrier LLC\b/gi, 'our carrier')
        .replace(/\s+/g, ' ')
        .trim();
    }

    if (/yourcarrier\.com/i.test(outSay)) {
      this.lastMissingProfileFlag =
        this.lastMissingProfileFlag || 'Real email set karo — Profile tab mein dispatch email update karein!';
      outSay = outSay
        .replace(/\b(?:and\s+)?send(?:\s+it)?\s+to\s+\S*yourcarrier\.com\S*/gi, '')
        .replace(/\S*yourcarrier\.com\S*/gi, 'our confirmed email')
        .replace(/\s+/g, ' ')
        .trim();
      outWhy = `Real email set karo — ${outWhy}`.trim();
    }

    // 8) Playbook Hard Bans (Scope E shared detector, output-guard.ts):
    // ZERO HOS push variants, ZERO fault admission, ZERO Zelle promise,
    // ZERO fee lies, ZERO invented MC/insurance (digits or spelled out).
    // The Groq client runs the same detector, so a banned AI line is
    // rejected there first and replaced here if it ever gets through.
    const hardBan = detectHardBan(outSay, {
      callMode: this.facts.call_mode,
      mcNumber: this.plausibleMc(profForEmailGuard),
      dotNumber: profForEmailGuard.dot_number || '',
      insuranceAmounts: parseInsuranceAmounts(
        profForEmailGuard.insurance_auto_liability,
        profForEmailGuard.insurance_cargo
      ),
      driverPhone: (profForEmailGuard as unknown as Record<string, unknown>).driver_phone as string || '',
      brokerNotified: this.facts.broker_notified,
      allowFeeAmount: this.paperworkTopic === 'FEE_COLLECTION_LADDER' || /^BILLING:/i.test(outBadge),
    });
    if (hardBan === 'HOS_PUSH') {
      outSay = 'Safety and DOT hours always come first — park legally and send your exact location.';
      outBadge = 'SAFETY — HOS FIRST';
    } else if (hardBan === 'FAULT_ADMISSION') {
      outSay = "Let's focus on the exact facts and keeping the freight protected right now.";
      outBadge = 'FACTS FIRST — NO FAULT ADMISSION';
    } else if (hardBan === 'ZELLE_PROMISE') {
      outSay =
        this.facts.call_mode === 'CARRIER_SALES'
          ? 'I am in Pakistan, so Zelle cannot come directly to me — I will put exact invoice payment details in writing before any fee is due. No payment before your free first load, shall I email the agreement today?'
          : 'All freight payment goes strictly under our carrier legal name and factoring remit-to, never by Zelle to me personally.';
      outBadge = 'PAYMENT — NO ZELLE';
    } else if (hardBan === 'FEE_LIE') {
      const truckCount = this.facts.carrier_trucks_count || 0;
      const total = truckCount > 1 ? 250 * truckCount : 0;
      const totalBit = total && outSay.includes(`$${total.toLocaleString()}`)
        ? `, so ${truckCount} trucks would be $${total.toLocaleString()} for a worked week`
        : ' for a worked week';
      outSay = `Our dispatch fee is $250 per truck Monday in advance${totalBit}, and $0 if zero loads are booked that week. The first load is free.`;
      outBadge = 'DISPATCH FEE: $250/WEEK';
    } else if (hardBan === 'MC_INVENTED') {
      outSay = 'Let me confirm our exact MC number with the carrier in sixty seconds so I give you the accurate number.';
      outBadge = 'MC CHECK (STALL)';
    } else if (hardBan === 'INSURANCE_INVENTED') {
      outSay = "I'll verify our exact insurance limits with my carrier in sixty seconds.";
      outBadge = 'INSURANCE CHECK (STALL)';
    } else if (hardBan === 'UNSAFE_INSTRUCTION') {
      outSay = 'Safety first — park safely off the road, keep the trailer doors closed and seal intact, and send the exact location and photos.';
      outBadge = 'SAFETY FIRST';
    } else if (hardBan === 'GUARANTEE_PROMISE') {
      outSay = this.facts.call_mode === 'CARRIER_SALES'
        ? 'I cannot guarantee loads or delivery times, but I will do my best all week and zero loads booked means zero fee.'
        : 'I cannot guarantee a delivery time, but I will update you in writing as soon as I verify it.';
      outBadge = 'NO GUARANTEE — BEST EFFORT';
    } else if (hardBan === 'FEE_LEAK') {
      outSay = `Our carrier pays our dispatch fee separately, so it never changes your rate. ${this.buildStageBridge()}`;
      outBadge = 'BROKER: FEE DEFLECT';
    } else if (hardBan === 'FLOOR_LEAK' && (this.facts.call_mode === 'CARRIER_SALES' || this.initialCallMode === 'CARRIER_SALES')) {
      // Carrier's own minimum echoed back to the carrier is not a floor leak.
      outBadge = 'MINIMUM LOCKED';
    } else if (hardBan === 'FLOOR_LEAK') {
      outSay = 'Truck operating costs on this lane are high right now. What is the best all-in rate your customer can approve?';
      outBadge = 'RATE — COSTS';
    } else if (hardBan === 'DRIVER_PHONE_INVENTED') {
      outSay = 'Let me confirm the exact driver contact with the carrier in sixty seconds so I give you the accurate number.';
      outBadge = 'DRIVER CONTACT CHECK (STALL)';
    } else if (hardBan === 'LOCATION_LIE') {
      outSay = "I'm based in Pakistan and work US hours on a US number. " + this.buildStageBridge();
      outBadge = 'HONEST LOCATION';
    } else if (hardBan === 'NOTIFIED_INVENTED') {
      outSay = 'Written notice with the verified facts and exact location goes to the broker right after this call.';
      outBadge = 'BROKER UPDATE — IN WRITING';
    }
    if (
      !/dispatch fee/i.test(outSay) &&
      /\b(?:pay|wire|send|transfer)\b[^.!?]{0,40}?\b(?:freight money|load money|settlement|payment)?\s*(?:to\s+)?(?:ali(?:\s+gohar)?|me|us|gohar dispatch)\b[^.!?]{0,20}?\b(?:personally|directly)?\b/i.test(outSay) &&
      /\b(?:freight|load money|settlement|wire|personally)\b/i.test(outSay)
    ) {
      outSay = 'All freight settlements go strictly under our carrier legal name and factoring remit-to.';
    }
    if (/\b(?:i\s+have\s+(?:many|a fleet of|several)\s+trucks|assign\s+(?:one\s+of\s+my|another|a different)\s+truck|quote\s+(?:the\s+)?shipper\s+direct|cut\s+out\s+the\s+broker|go\s+around\s+the\s+broker)\b/i.test(outSay)) {
      outSay = "I dispatch directly for our carrier's own truck under our dispatch agreement.";
    }
    if (/\b(?:yes|we can|we do|we will)\b[^.!?]{0,20}?\bdouble[- ]?broker/i.test(outSay) && !/never|do not|don't|no double/i.test(outSay)) {
      outSay = 'We never double-broker — rate cons go strictly under our carrier legal name and MC.';
    }
    // Invented MC/insurance handled by the Scope E detector above.
    const truckClaim = outSay.match(/\btruck\s*(?:number|#)\s*([A-Za-z0-9-]+)/i);
    if (truckClaim && truckClaim[1] !== String(profForEmailGuard.truck_number || '')) {
      outSay = 'Let me confirm the exact truck number with the carrier in sixty seconds.';
      outBadge = 'TRUCK # CHECK (STALL)';
    }
    // Unsupported live claims
    if (!profForEmailGuard.eld_provider && /\b(?:live eld|eld tracking link|tracking link is ready|live tracking)\b/i.test(outSay) && !/confirm|never share|cannot confirm/i.test(outSay)) {
      outSay = 'Let me confirm our exact tracking setup with the carrier in sixty seconds so I give you the accurate answer.';
      outBadge = 'TRACKING STALL';
    }
    if ((this.facts.call_mode === 'PROBLEM' || this.facts.call_mode === 'EMERGENCY') && !this.driverParkedConfirmed && !this.facts.safety_911_checked && /\b(?:parked safely|driver is safe|parked legally)\b/i.test(outSay) && !/confirm|is the driver/i.test(outSay)) {
      outSay = 'Please confirm the driver is parked safely off the road and send the exact location right now.';
      outBadge = 'SAFETY CONFIRM';
    }
    outSay = outSay
      .replace(/\b(?:i already told the broker|broker has been notified|broker is notified)[^.!?]*[.!?]?/gi, '')
      .replace(/\b(?:our truck is )?empty nearby(?: and ready(?: now| right on time)?)?[,\s]*/gi, '')
      .trim();
    if (!outSay) outSay = this.buildStageBridge();
    // Fee truth (percent words, $200 weekly, wrong period) is enforced
    // by the Scope E detector above.

    // 9) Universal Code Enforcer: MAX 2 SHORT SIMPLE SENTENCES on every SAY THIS turn!
    outSay = this.enforceMaxTwoSentences(outSay);

    return { say_this: outSay, why_ur: outWhy, decision_badge: outBadge };
  }

  private checkBrokerMemory(name: string, company: string): void {
    if (name && (!this.facts.broker_name || (!this.facts.broker_name.includes(' ') && name.includes(' ') && name.split(' ').includes(this.facts.broker_name)))) this.facts.broker_name = name;
    if (company && !this.facts.broker_company) this.facts.broker_company = company;
    if (this.lastBrokerMemoryBanner) return;

    const prev = this.store.findLastDealForBroker(
      this.facts.broker_name,
      this.facts.broker_company
    );
    if (prev) {
      const rateLabel = prev.rate_agreed
        ? `$${prev.rate_agreed.toLocaleString()}`
        : prev.rate_offered_initial
        ? `$${prev.rate_offered_initial.toLocaleString()} offered`
        : 'Rate N/A';
      const dateStr = prev.started_at_iso.slice(0, 10);
      this.lastBrokerMemoryBanner = `Last time (${prev.broker_name} / ${prev.broker_company}): ${rateLabel} ${prev.origin} -> ${prev.destination} on ${dateStr} [${prev.outcome}]`;
    }
  }

  async handleFinalTurn(
    text: string,
    turnReceivedMs: number,
    onStreamDelta?: (partial: CopilotDirective) => void,
    turnMeta?: {
      turnIndex?: number;
      sequenceId?: number;
      trigger?: TurnTrigger;
      confidence?: number;
    }
  ): Promise<CopilotDirective | null> {
    const clean = text.trim();
    if (!clean) {
      return null;
    }

    // Always strictly session-monotone (never reset backwards on Deepgram reconnect mid-call!)
    this.currentTurnIndex += 1;
    this.currentSequenceId += 1;
    if (turnMeta?.trigger) {
      this.lastTurnTrigger = turnMeta.trigger;
      this.fluxTriggers.push({
        turn_index: this.currentTurnIndex,
        sequence_id: this.currentSequenceId,
        trigger: turnMeta.trigger,
        confidence: turnMeta.confidence ?? 0,
        transcript: clean,
        timestamp_iso: new Date().toISOString(),
      });
    }

    // SAWAL-JAWAB TIME LOG: har turn ka time + SAY THIS time + delay.
    if (this.timelineBaseMs === null) {
      const fromStart = turnReceivedMs - this.startedAt.getTime();
      this.timelineBaseMs = fromStart >= 0 && fromStart < 15*60*1000 ? this.startedAt.getTime() : turnReceivedMs;
    }
    const timelineEntry: TurnTimelineEntry = {
      turn_index: this.currentTurnIndex, sequence_id: this.currentSequenceId,
      speaker: this.initialCallMode === 'CARRIER_SALES' ? 'Carrier' : this.initialCallMode === 'PROBLEM' || this.initialCallMode === 'EMERGENCY' ? 'Speaker' : 'Broker',
      transcript: clean, speech_offset_ms: Math.max(0, turnReceivedMs - this.timelineBaseMs),
      say_offset_ms: null, say_this: null, delay_ms: null, status: 'NO_REPLY',
    };
    this.turnTimeline.push(timelineEntry);
    const { ex, evalText } = this.extractWithWindow(clean);
    // Fee question on an established broker load / live problem call:
    // deflect, never flip to carrier sales or leak the carrier fee.
    const feeDeflectContext = Boolean(
      (this.facts.origin_market && this.facts.destination_market) ||
        (this.facts.broker_offer_total && this.facts.loaded_miles) ||
        this.initialCallMode === 'PROBLEM' || this.initialCallMode === 'EMERGENCY' ||
        this.facts.problem_kind || this.facts.report_problem_kind || this.facts.report_emergency_kind
    );
    const feeQuestionThisTurn = this.isFeeQuestionText(clean, ex);
    if (feeQuestionThisTurn && feeDeflectContext && this.facts.call_mode !== 'CARRIER_SALES') {
      ex.is_fee_question = false;
      ex.carrier_topics = ex.carrier_topics.filter((t) => t !== 'FEE_FLAT_PCT' && t !== 'FIRST_LOAD_FREE');
      if (ex.carrier_objection === 'FEE') ex.carrier_objection = undefined;
      ex.carrier_objections_found = ex.carrier_objections_found.filter((o) => o !== 'FEE');
    }
    // "Your counter is too high" is rate pushback, never non-payment.
    if (/\btoo high\b/i.test(clean) && !/\b(?:unpaid|invoice|past due|won'?t pay|will not pay)\b/i.test(clean)) {
      ex.paperwork_topic = undefined;
      if (ex.broker_problem_kind === 'NON_PAYMENT' as never) ex.broker_problem_kind = undefined;
    }
    // Hard requirements (TWIC/team/liftgate/hazmat/food-grade/straps):
    // note + stall, never silently book.
    if (this.facts.call_mode === 'BROKER' || this.initialCallMode === 'BROKER') {
      const reqs: Array<[RegExp, string]> = [
        [/\btwic\b/i, 'TWIC card required'],
        [/\bteam driver\b|\bteam service\b/i, 'Team driver required'],
        [/\bliftgate\b/i, 'Liftgate required'],
        [/\bhazmat\b/i, 'Hazmat endorsement required'],
        [/\bfood[- ]grade\b|\bwashout certificate\b/i, 'Food-grade / washout certificate required'],
        [/\bstraps?\b[^.!?]{0,30}\bedge protectors?\b|\bedge protectors?\b/i, 'Straps and edge protectors required'],
        [/\bcargo (?:value|insurance)\b[^.!?]{0,60}\$|\bmust carry\b[^.!?]{0,40}\bcargo insurance\b/i, 'High cargo insurance required'],
        [/\bmacropoint\b|\bfourkites\b/i, 'MacroPoint/FourKites tracking required'],
        [/\bdriver assist\b|\bhand unload\b|\bpallet jack\b|\binside delivery\b/i, 'Driver assist / inside delivery required'],
        [/\bdrop trailer\b|\bleaves the trailer\b/i, 'Drop trailer required'],
        [/\bchains\b[^.!?]{0,40}\b(?:load locks|e-track)|\bload locks\b|\be-track\b/i, 'Chains / load locks / e-track required'],
        [/\btrailer age\b|\btrailer must be (?:newer|no older|under|less than|\d{4} or newer)|\bno trailer older than\b|\bcarb(?:\s+compliant)?\b/i, 'Trailer age / CARB requirement'],
        [/\bpre-?cool(?:ed|ing)?\b|\bpulp\s+(?:temp(?:erature)?|thermometer)\b/i, 'Reefer precool / pulp temp required'],
        [/\boversize\b|\bescort\b|\bpilot car\b/i, 'Oversize / escort required'],
      ];
      for (const [re, label] of reqs) {
        if (re.test(clean) && !this.hardRequirements.includes(label)) {
          this.hardRequirements.push(label);
          const note = `Requirement: ${label} — confirm with carrier before booking`;
          if (!this.facts.accessorial_notes.includes(note)) this.facts.accessorial_notes.push(note);
        }
      }
    }
    // Accessorial/payment terms notes (stop pay, washout, net/quickpay)
    if (this.facts.call_mode === 'BROKER' || this.initialCallMode === 'BROKER') {
      const addNote=(n:string)=>{ if(!this.facts.accessorial_notes.includes(n)) this.facts.accessorial_notes.push(n); };
      const sp=clean.match(/stop pay\s*\$?\s*(\d[\d,]*)/i); if(sp) addNote(`Stop pay: $${Number(sp[1].replace(/,/g,'')).toLocaleString()} per stop`);
      const wo=clean.match(/washout(?: reimbursement)?\s*\$?\s*(\d[\d,]*)/i); if(wo) addNote(`Washout reimbursement: $${Number(wo[1].replace(/,/g,'')).toLocaleString()}`);
      if(/\bnet\s*(?:forty[- ]?five|45)\b/i.test(clean)) addNote('Payment terms: Net 45');
      const qp=clean.match(/quick ?pay\s*(\d+(?:\.\d+)?)\s*(?:percent|%)/i); if(qp) addNote(`Quick pay: ${qp[1]}%`);
      if(/\bno lumper needed\b|\bdriver does not touch freight\b|\bno[- ]touch freight\b/i.test(clean)) addNote('No lumper needed / no-touch freight');
    }
    if (ex.carrier_email) this.carrierEmail = ex.carrier_email;
    if (ex.carrier_mc) this.carrierMc = ex.carrier_mc;
    if (ex.no_emergency || ex.normal_update) this.noEmergencyFlag = true;
    if (/\b(?:accident|rear[- ]ended|alarm|rising|climbing|shut\s+down|broke\s+down|shipper\s+is\s+closed)\b/i.test(clean) && !ex.no_emergency && !ex.normal_update) this.noEmergencyFlag = false;
    // Closing conditions stated by the carrier, kept verbatim-ish for report.
    for (const [re, label] of [
      [/\bonly\s+pay\s+after\b|\bpay\s+after\s+(?:the\s+)?(?:load\s+is\s+)?deliver/i, 'Pay after delivery only'],
      [/\bonly\s+pay\s+percentage\b|\bfive\s+percent\s+or\s+nothing\b|\bpercentage\s+only\b/i, 'Percentage pay only (no flat fee)'],
      [/\bpay\s+after\s+delivery\b/i, 'Pay after delivery'],
      [/\btext\s+only\b|\bdon'?t\s+call\s+me,?\s+text/i, 'Text only — do not call'],
      [/\bemail\s+only\b|\bnever\s+call\s+this\s+number/i, 'Email only — do not call'],
      [/\bcall\s+(?:him|her|them)\s+after\b/i, 'Decision maker callback requested'],
    ] as Array<[RegExp, string]>) {
      if (re.test(clean) && !this.closingConditions.includes(label)) this.closingConditions.push(label);
    }

    // GATE 2: Separate Backchannel Gate — "uh-huh / okay / right" NEVER overwrite SAY THIS!
    if (
      ex.is_backchannel &&
      this.lastNonBackchannelDirective &&
      !ex.is_broker_accept &&
      !ex.is_broker_goodbye &&
      !ex.pickup_tz_explicit
    ) {
      this.transcriptLines.push(`Broker: ${clean}`);
      timelineEntry.status = 'BACKCHANNEL_NO_REPLY';
      return null;
    }

    // Cancel any in-flight older LLM stream so stale partials never overwrite a newer turn!
    this.groq.abortPending();
    const turnIdForCall = this.currentTurnIndex;
    const turnSeqForCall = this.currentSequenceId;

    this.transcriptLines.push(`Broker: ${clean}`);
    this.lastMissingProfileFlag = null;
    this.pendingSilenceBanner = null;
    this.materialChangeNote = '';
    this.correctionConfirmNote = '';
    // Acceptance state BEFORE this turn's merges, for material-change
    // invalidation (lane/equipment/rate/pickup/weight/stops/accessorial).
    const acceptedBeforeTurn = this.explicitAcceptance || this.conditionalAcceptance;
    const prevAgreedRate = this.facts.agreed_rate_total;
    const prevAcceptanceSnapshot = acceptedBeforeTurn ? this.acceptanceSnapshotNow() : '';
    const prevPickupRaw = this.facts.pickup_time_raw || '';

    this.updateTrailingClause(clean);

    // Fee questions the extractor misses ("What do you charge?") are
    // carrier-sales unless a broker load is already established.
    const establishedLoadForFee = Boolean(
      (this.facts.origin_market && this.facts.destination_market) ||
        (this.facts.broker_offer_total && this.facts.loaded_miles)
    );
    if (this.isFeeQuestionText(clean, ex) && !establishedLoadForFee && this.facts.call_mode !== 'PROBLEM' && this.facts.call_mode !== 'EMERGENCY') {
      ex.is_fee_question = true;
      if (!ex.carrier_topics.includes('FEE_FLAT_PCT')) ex.carrier_topics.push('FEE_FLAT_PCT');
    }
    // Opt-out is sticky and wins over send-info/callback/trial whenever it
    // lands; only an explicit change of mind revokes it. Sentence order
    // decides within a turn: a later reversal revokes, a later hard
    // opt-out reinstates, and negated phrasing ("don't take me off your
    // list") is a reversal, never an opt-out. A bare send-info after a
    // hard opt-out never revokes it.
    {
      let sawOptOutSentence = false;
      // Split-fragment opt-out: "Do not" / "call me again."
      {
        const brokerLines = this.transcriptLines.filter(l=>l.startsWith('Broker: ')); const prev = (brokerLines[brokerLines.length-2] || '').slice(8);
        const combined = `${prev} ${clean}`.replace(/\s+/g,' ');
        if (prev && prev.split(/\s+/).length <= 6 && this.isOptOutText(combined) && !this.isOptOutText(clean)) {
          this.carrierOptedOut = true; this.facts.followup_opted_out = true; sawOptOutSentence = true;
        }
      }
      this.optOutReversedThisTurn = false;
      for (const sentence of clean.split(/(?<=[.!?])\s+/)) {
        if (this.isOptOutText(sentence)) {
          sawOptOutSentence = true;
          this.carrierOptedOut = true;
          this.facts.followup_opted_out = true;
          this.optOutReversed = false;
          this.optOutReversedThisTurn = false;
        } else if (this.carrierOptedOut && this.isOptOutRevokeText(sentence)) {
          this.revokeOptOut();
          this.optOutReversed = true;
          this.optOutReversedThisTurn = true;
        }
      }
      if (this.carrierOptedOut && !sawOptOutSentence && this.isOptOutRevokeText(clean)) {
        this.revokeOptOut();
        this.optOutReversed = true;
        this.optOutReversedThisTurn = true;
      }
      ex.carrier_opted_out = this.carrierOptedOut || undefined;
      if (this.carrierOptedOut) {
        this.carrierEnding = null;
        this.facts.carrier_trial_agreed = false;
        this.facts.carrier_send_info_requested = false;
        this.facts.carrier_sms_permission = false;
      }
    }
    // Channel instructions (no email / no call) are respected from here on.
    if (this.facts.call_mode === 'CARRIER_SALES' || this.sawCarrierSalesSignal) {
      this.updateContactPreferences(clean);
    }
    // Problem resolution is explicit-only: an unresolved statement clears
    // any earlier resolved flag, and vice versa.
    if (this.facts.call_mode === 'PROBLEM' || this.facts.call_mode === 'EMERGENCY') {
      if (this.isProblemUnresolvedText(clean)) {
        this.problemResolvedExplicit = false;
        this.falseAlarmResolved = false;
        this.facts.false_alarm_resolved = false;
      } else if (this.isProblemResolvedText(clean)) {
        this.problemResolvedExplicit = true;
      }
    }
    if (
      /\b(?:load is open again|open again|reopened|re-opened|back on the board|available again)\b/i.test(clean) ||
      (/\bcarrier fell off\b/i.test(clean) && !this.isCancelLoadText(clean))
    ) {
      // Reopen only on an explicit open-again: a bare "it fell through,
      // we lost the load" after a deal is a cancellation, not a reopen.
      this.loadCovered = false;
      this.facts.load_covered = false;
    } else if (ex.total_rate && ex.loaded_miles && ex.origin && ex.destination &&
        (this.loadCovered || this.isCoveredText(clean))) {
      this.clearAcceptance(false);
      this.acceptanceInvalidated = false;
      this.acceptanceInvalidatedLine = -1;
      this.facts.counters_made = 0;
      this.facts.last_counter_sent = null;
      this.facts.target_counter_total = null;
      this.facts.initial_offer_total = null;
      this.stage = 'DISCOVERY';
      this.loadCovered = false;
      this.facts.load_covered = false;
    } else if (this.isCoveredText(clean) && this.facts.call_mode !== 'CARRIER_SALES') {
      this.loadCovered = true;
      this.facts.load_covered = true;
    } else if (ex.total_rate && ex.loaded_miles && ex.origin && ex.destination) {
      // Genuinely new second load after covered/cancel: stale fell-off /
      // material-change state must not poison it.
      if (this.loadCovered || this.acceptanceInvalidated) {
        this.clearAcceptance(false);
        this.acceptanceInvalidated = false;
        this.acceptanceInvalidatedLine = -1;
        this.facts.counters_made = 0;
        this.facts.last_counter_sent = null;
        this.facts.target_counter_total = null;
        this.facts.initial_offer_total = null;
        this.stage = 'DISCOVERY';
      }
      this.loadCovered = false;
      this.facts.load_covered = false;
    }
    // Reefer relapse after a false alarm: the alarm/temperature climb is
    // BACK, so the false-alarm downgrade is revoked — outcome, problem
    // type and next action must be the live reefer emergency again,
    // never FALSE_ALARM_RESOLVED / EMERGENCY_911_DISPATCHED.
    if (
      this.falseAlarmResolved &&
      (ex.reefer_spoilage_risk ||
        /\b(?:alarm (?:is )?back|relaps\w*|temperature (?:is )?(?:climbing|rising) again|climbing again|rising again|back to climbing|spoilage)\b/i.test(clean))
    ) {
      this.falseAlarmResolved = false;
      this.problemResolvedExplicit = false;
      this.facts.false_alarm_resolved = false;
      this.facts.reefer_spoilage_risk = true;
      this.facts.report_emergency_kind = 'REEFER_FAILURE';
      this.facts.emergency_kind = 'REEFER_FAILURE';
      this.facts.report_problem_kind = 'REEFER_ALARM';
      this.facts.problem_kind = 'REEFER_ALARM';
      this.facts.call_mode = 'EMERGENCY';
      this.facts.carrier_decision = 'Inspect unit & get carrier disposal/service approval';
      this.facts.next_update_time = 'In 15 minutes';
      this.facts.written_notice_reminder = true;
      ex.emergency_kind = 'REEFER_FAILURE';
      ex.problem_kind = 'REEFER_ALARM';
      ex.reefer_spoilage_risk = true;
    }
    // False alarm / resolved downgrade: a cleared reefer or a no-accident
    // correction must not stay an emergency in the report. A near-miss
    // "nobody was hurt" during an ongoing reefer climb does not match.
    const falseAlarmThisTurn =
      (this.facts.call_mode === 'PROBLEM' || this.facts.call_mode === 'EMERGENCY' || this.facts.report_emergency_kind || this.facts.report_problem_kind) &&
      this.isFalseAlarmText(clean) &&
      !/\b(?:temperature (?:is )?(?:climbing|rising)|still climbing|keeps climbing)\b/i.test(clean) &&
      // "Nobody hit/hurt, no accident" during an ongoing breakdown is
      // safety info, NOT a false alarm — only explicit all-clear /
      // rolling-again language downgrades when incident context exists.
      !(/\b(?:mechanic|storage|crane|air pressure|brakes? locked|air (?:is )?leaking|loose chain|strap cut|trooper|cannot move|can'?t move|stopped|breakdown|broke down)\b/i.test(clean) &&
        !/\b(?:false alarm|all clear|back to normal|rolling again|back on the road|no problem after all)\b/i.test(clean));
    if (falseAlarmThisTurn) {
      this.falseAlarmResolved = true;
      this.facts.false_alarm_resolved = true;
      this.facts.reefer_spoilage_risk = false;
      this.facts.report_emergency_kind = null;
      this.facts.emergency_kind = null;
      if (!/\bflat tire|breakdown|broke down\b/i.test(clean)) {
        this.facts.report_problem_kind = null;
        this.facts.problem_kind = null;
      } else {
        this.facts.report_problem_kind = 'BREAKDOWN';
        this.facts.problem_kind = 'BREAKDOWN';
      }
      if (this.facts.call_mode === 'EMERGENCY') this.facts.call_mode = 'PROBLEM';
      ex.emergency_kind = undefined;
      ex.reefer_spoilage_risk = undefined;
      if (!/\bflat tire|breakdown|broke down\b/i.test(clean)) ex.problem_kind = undefined;
    }
    // Paperwork topics (own detection fills extractor gaps like lost
    // lumper receipt). Unresolved only on a problem statement, not a
    // how-does-it-work question.
    const paperworkDetected = this.detectPaperworkTopic(clean, ex);
    if (paperworkDetected && this.facts.call_mode !== 'CARRIER_SALES') {
      const unresolvedStatement =
        /\b(?:unpaid|missing|lost|no receipt|overdue|past due|paid (?:the )?carrier directly|wrong|mismatch)\b/i.test(clean) && !/\bwill\s+not\s+pay\s+a\s+penny\s+more\b/i.test(clean) &&
        !/\b(?:how does|how do|clarify|explain)\b/i.test(clean);
      if (this.facts.call_mode === 'PROBLEM' || this.facts.call_mode === 'EMERGENCY' || unresolvedStatement) {
        this.paperworkTopic = paperworkDetected;
        ex.paperwork_topic = paperworkDetected;
        if (unresolvedStatement) this.paperworkUnresolved = true;
        if (this.paperworkUnresolved && !/\b(?:breakdown|broke down|accident|reefer alarm)\b/i.test(clean)) {
          ex.problem_kind = undefined;
        }
      }
    }
    if (/\b(?:pod (?:is )?(?:received|sent|uploaded)|invoice (?:is )?paid|payment received|noa (?:is )?corrected|receipt (?:is )?found|all paperwork (?:is )?clean)\b/i.test(clean)) {
      this.paperworkUnresolved = false;
    }
    // Conditional resolution only on a later confirmation statement,
    // never on the condition clause of a split conditional itself
    // ("booked at $2,700 if" / "paperwork is clean, confirm back").
    if (
      this.conditionalAcceptance &&
      !this.conditionalFragmentPending &&
      !/\?/.test(clean) &&
      /\b(?:paperwork (?:is )?clean|boss (?:approved|said yes)|customer (?:approved|said yes)|driver (?:accepted|agreed|said yes)|credit check (?:passed|is clean)|approval (?:came through|is in)|approved it)\b/i.test(clean)
    ) {
      this.conditionalAcceptance = false;
      this.explicitAcceptance = true;
    }
    this.conditionalFragmentPending = false;
    this.syncAcceptanceFacts();

    if (this.facts.call_mode === 'PROBLEM' || this.facts.call_mode === 'EMERGENCY') {
      if (/\b(?:collapsed|chest pain|heart attack|ambulance|medical emergency|driver is ill|unconscious|seizure)\b/i.test(clean)) {
        ex.emergency_kind = 'MEDICAL';
      } else if (/\b(?:hazmat|chemical spill|chemicals spilling|leaking chemicals|placard)\b/i.test(clean)) {
        ex.emergency_kind = 'HAZMAT';
      } else if (/\b(?:tornado|severe weather|flooding|flood water|hurricane|blizzard|ice storm)\b/i.test(clean)) {
        ex.emergency_kind = 'SEVERE_WEATHER';
      }
    }
    // Resolved -> NEW problem: stale resolved/location/next-action clear,
    // live kind/location follow the new issue.
    if ((this.problemResolvedExplicit || this.falseAlarmResolved) &&
        (ex.emergency_kind || ex.reefer_spoilage_risk || (ex.problem_kind && /\b(?:now|again|new problem|also|but)\b/i.test(clean))) &&
        !this.isProblemResolvedText(clean) && !this.isFalseAlarmText(clean)) {
      this.problemResolvedExplicit = false;
      this.falseAlarmResolved = false;
      this.facts.false_alarm_resolved = false;
      this.facts.carrier_decision = '';
      this.facts.next_update_time = 'In 15 minutes';
      const nearCity = clean.match(/\bnear\s+([A-Z][a-z]+(?:\s+[A-Z][a-z]+)?)\s+(Texas|Oklahoma|Kansas|New Mexico|Arizona|Colorado)\b/);
      if (nearCity) this.facts.problem_location = `${nearCity[1]}, ${nearCity[2]}`;
      else if (ex.location_mention) this.facts.problem_location = ex.location_mention;
      if (ex.emergency_kind) { this.facts.emergency_kind = ex.emergency_kind; this.facts.report_emergency_kind = ex.emergency_kind; }
      if (ex.problem_kind) { this.facts.problem_kind = ex.problem_kind; this.facts.report_problem_kind = ex.problem_kind; }
    }
    // Carrier detection FIRST and unblocked: fee/carrier hints flip to
    // CARRIER_SALES even if an invented lane/miles/rate was already stored.
    const hypotheticalScreening = this.isHypotheticalScreening(clean);
    if (this.hasCarrierSalesSignal(ex, clean)) {
      this.sawCarrierSalesSignal = true;
      if (this.facts.call_mode === 'BROKER' || this.facts.call_mode === 'PROBLEM') {
        this.facts.call_mode = 'CARRIER_SALES';
      }
    }
    const endingThisTurn = this.carrierEndingIn(ex, clean);
    if (endingThisTurn && (this.sawCarrierSalesSignal || this.facts.call_mode === 'CARRIER_SALES')) {
      this.carrierEnding = endingThisTurn;
      this.facts.carrier_trial_agreed = false;
    }
    if (this.facts.call_mode === 'CARRIER_SALES' || this.sawCarrierSalesSignal) {
      // Screening/problem mentions in a carrier call are never stored and
      // never flip the mode to PROBLEM/EMERGENCY (TONU screening included).
      ex.problem_kind = undefined;
      ex.broker_problem_kind = undefined;
      ex.reefer_spoilage_risk = undefined;
      ex.emergency_kind = undefined;
    } else if (hypotheticalScreening) {
      ex.problem_kind = undefined;
      ex.emergency_kind = undefined;
      ex.reefer_spoilage_risk = undefined;
    }
    if (
      ex.emergency_kind === 'SHIPPER_CLOSED_TONU' &&
      this.facts.call_mode === 'BROKER' &&
      !/\b(?:shipper (?:is )?closed|gate is locked|load (?:was )?cancelled|arrived[^.!?]{0,40}(?:closed|cancelled)|truck ordered not used)\b/i.test(clean)
    ) {
      // TONU as a negotiated term mid-load is an accessorial, not an emergency flip.
      ex.emergency_kind = undefined;
      if (!ex.accessorial_mentions.includes('tonu')) ex.accessorial_mentions.push('tonu');
    }
    if (this.facts.call_mode === 'CARRIER_SALES') {
      this.captureEquipmentList(ex, clean);
      this.clearCarrierFreightFields();
    }

    const profile = this.store.getActiveProfile();
    const rateCfg = this.store.getRateConfig();
    const tmpl = this.store.getTemplates();

    // Tone + Operational Chips + Carrier Mode tracking
    if (ex.broker_tone) {
      this.facts.broker_tone = ex.broker_tone;
      if (ex.broker_tone !== 'NEUTRAL') {
        this.peakBrokerTone = ex.broker_tone;
      }
    } else if (this.facts.broker_tone === 'FUNNY') {
      this.facts.broker_tone = 'NEUTRAL';
    }
    if (ex.posted_hours_ago !== undefined) {
      this.facts.posted_hours_ago = ex.posted_hours_ago;
    }
    if (ex.truck_in_dead_zone) {
      this.facts.truck_in_dead_zone = true;
    }
    if (ex.appointment_type) {
      this.facts.appointment_type = ex.appointment_type;
      if (this.facts.pre_confirm) this.facts.pre_confirm.appointment_type = ex.appointment_type;
    }
    if (ex.weight_lbs && this.facts.pre_confirm) {
      this.facts.pre_confirm.weight_commodity = true;
    }
    if (ex.carrier_trucks_count) {
      // Explicit fleet size wins outright; an equipment-sum inference for
      // one turn must never shrink the accumulated fleet.
      if (ex.carrier_trucks_explicit) {
        this.carrierTrucksExplicit = true;
        this.facts.carrier_trucks_count = ex.carrier_trucks_count;
      } else if (!this.carrierTrucksExplicit) {
        this.facts.carrier_trucks_count = this.fleetCorrectionApplied
          ? ex.carrier_trucks_count
          : Math.max(this.facts.carrier_trucks_count || 0, ex.carrier_trucks_count);
      }
    }
    if (ex.carrier_home_base) {
      this.facts.carrier_home_base = ex.carrier_home_base;
    }
    if (
      ex.is_fee_question ||
      ex.carrier_objection === 'FEE' ||
      ex.carrier_topics.includes('FEE_FLAT_PCT') ||
      ex.carrier_topics.includes('FIRST_LOAD_FREE') ||
      ex.carrier_topics.includes('GUARANTEE_SITTING')
    ) {
      this.facts.carrier_fee_discussed = 'First load free; $250/truck/week (Monday advance, $0 if 0 loads booked)';
    }
    if (ex.carrier_objection || ex.carrier_objections_found.length > 0) {
      const objAdditions = [
        ...ex.carrier_objections_found,
        ...(ex.carrier_objections_found.length === 0 && ex.carrier_objection ? [ex.carrier_objection] : []),
      ];
      this.facts.carrier_objections = Array.from(
        new Set([...(this.facts.carrier_objections || []), ...objAdditions])
      );
      if (ex.carrier_objection === 'SEND_INFO' && this.initialCallMode !== 'PROBLEM' && this.initialCallMode !== 'EMERGENCY' && this.facts.call_mode !== 'PROBLEM' && this.facts.call_mode !== 'EMERGENCY') {
        this.facts.carrier_send_info_requested = true;
      }
    }
    if (ex.carrier_preferences_found.length > 0) {
      let prefs = [...(this.facts.carrier_preferences || [])];
      if (/\b(?:correction|second thought|actually|instead|change that)\b/i.test(clean)) {
        if (ex.carrier_preferences_found.some((x) => /^Minimum \$/.test(x))) prefs = prefs.filter((x) => !/^Minimum \$/.test(x));
        if (ex.carrier_preferences_found.some((x) => /^Deadhead limit/.test(x))) prefs = prefs.filter((x) => !/^Deadhead limit/.test(x));
      }
      this.facts.carrier_preferences = Array.from(new Set([...prefs, ...ex.carrier_preferences_found]));
    }
    // Fleet corrections / availability / mismatch flags (carrier report).
    if (this.facts.call_mode === 'CARRIER_SALES' || this.sawCarrierSalesSignal) {
      const addPref = (label: string) => {
        this.facts.carrier_preferences = Array.from(new Set([...(this.facts.carrier_preferences || []), label]));
      };
      const numWord: Record<string, number> = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6 };
      const soldM = clean.match(/\bsold\s+(one|two|\d+)\b[^.!?]{0,40}?\b(one|two|three|four|five|\d+)\s+now\b/i);
      if (soldM) {
        const now = /^\d+$/.test(soldM[2]) ? Number(soldM[2]) : numWord[soldM[2].toLowerCase()];
        if (now) {
          this.facts.carrier_trucks_count = now;
          this.carrierTrucksExplicit = true;
          this.fleetCorrectionApplied = true;
          if (this.carrierEquipmentList.length === 1) this.carrierEquipmentList[0].count = now;
          addPref(`Fleet corrected: sold one, ${now} trucks now`);
        }
      }
      const typeCorr = clean.match(/\bthey are\s+(reefers?|dry vans?|flatbeds?)\b[^.!?]{0,30}?\bnot\s+(reefers?|dry vans?|flatbeds?)\b/i);
      if (typeCorr) {
        const to = /reefer/i.test(typeCorr[1]) ? 'reefer' : /flatbed/i.test(typeCorr[1]) ? 'flatbed' : 'dry_van';
        const count = this.facts.carrier_trucks_count || this.carrierEquipmentList[0]?.count || null;
        this.carrierEquipmentList = [{ equipment: to, count }];
        this.facts.equipment = to as CallFacts['equipment'];
        this.fleetCorrectionApplied = true;
      }
      if (/\bone truck and two trailers\b/i.test(clean)) {
        this.facts.carrier_trucks_count = 1;
        this.carrierTrucksExplicit = true;
        addPref('1 truck, 2 trailers');
      }
      const rollM = clean.match(/\bonly\s+(one|two|three|\d+)\s+are rolling\b[^.!?]{0,40}?\b(one|two|\d+)\s+is in the shop\b/i);
      if (rollM) addPref(`Only ${rollM[1]} rolling — ${rollM[2]} in shop`);
      const shopM = clean.match(/\b(one|two|\d+)\s+in the shop\b[^.!?]{0,30}?\bback\s+(monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b/i);
      if (shopM) addPref(`${shopM[1]} in shop, back ${shopM[2]}`);
      const totalM = clean.match(/\b(one|two|three|four|five|six|\d+)\s+trucks? total\b/i);
      if (totalM && this.carrierEquipmentList.length > 0) {
        const stated = /^\d+$/.test(totalM[1]) ? Number(totalM[1]) : numWord[totalM[1].toLowerCase()];
        const sum = this.carrierEquipmentList.reduce((a, e) => a + (e.count || 0), 0);
        if (stated && sum && stated !== sum) addPref(`Fleet total mismatch: stated ${stated}, equipment adds to ${sum} — confirm`);
      }
      if (/\bnever\s+(?:send (?:me|us) to\s+)?new york city\b|\bnever\s+nyc\b/i.test(clean)) addPref('No New York City');
      if (/\bapprove the rate with me first\b/i.test(clean)) addPref('Carrier approves rate before booking');
      if (/\bfree load on one truck\b/i.test(clean)) addPref('Trial: free first load on one truck');
      const runM = clean.match(/\b(?:only\s+)?(one|two|three|four|five|six|\d+)\s+(?:trucks?\s+)?(?:are\s+)?running\b|\b(\d+)\s+trucks?\s+are\s+running\b/i);
      const parkM = clean.match(/\b(?:scratch that|actually)\b[^.!?]{0,60}\b(one|two|three|four|five|six|\d+)\s+trucks?\s+(?:are\s+)?running\b/i);
      const runVal = parkM ? parkM[1] : runM ? (runM[1]||runM[2]) : null;
      if (runVal) {
        const n = /^\d+$/.test(runVal) ? Number(runVal) : ({one:1,two:2,three:3,four:4,five:5,six:6} as Record<string,number>)[runVal.toLowerCase()];
        if (n) { this.facts.carrier_trucks_count = n; this.carrierTrucksExplicit = true; this.fleetCorrectionApplied = true; }
      }
      const stutterM = clean.match(/\b(\w+)\s+\1\s+(?:have\s+have\s+)?(one|two|three|four|five|six)\s+\2\s+trucks?\b/i);
    }
    // Positive places ("love Chicago", "no problem with Miami") remove any
    // stale no-go preference for that place; they never create one.
    {
      const positive = findPositivePlaces(clean);
      if (positive.length > 0 && this.facts.carrier_preferences) {
        const reversalCue = /\b(?:scratch that|is fine now|fine now|changed my mind)\b/i.test(clean);
        const explicitNo = reversalCue ? new Set<string>() : new Set(
          ex.carrier_preferences_found
            .filter((p) => /^No /.test(p))
            .map((p) => p.slice(3))
        );
        this.facts.carrier_preferences = this.facts.carrier_preferences.filter(
          (p) => !positive.some((place) => p === `No ${place}` && !explicitNo.has(place))
        );
      }
    }
    if (this.carrierNoEmail) this.facts.carrier_send_info_requested = false;
    if (ex.carrier_sms_permission) {
      this.facts.carrier_sms_permission = true;
    }
    // (Carrier detection already ran above, unblocked by lane/miles/rate.
    // A stored origin is never promoted to carrier home base: it may be an
    // invented lane, e.g. a company name matching a market alias.)

    // Update persistent State Board (lock Carrier/Broker intro name & company against mid-call noise unless explicit correction)
    const isCorrection = ex.is_correction;
    const parsedName = this.parseNameCorrection(clean);
    const surnameCorr = clean.match(/\bmy name is\s+([A-Z][a-z]+)\s*,\s*[A-Z](?:\s+[A-Z]){2,}\b/);
    if (surnameCorr && this.facts.broker_name.includes(' ')) {
      const first = this.facts.broker_name.split(' ')[0];
      parsedName.name = `${first} ${surnameCorr[1]}`;
    }
    if (parsedName.name && this.isPlausiblePersonName(parsedName.name)) {
      this.nameCorrectionApplied = true;
      this.facts.broker_name = parsedName.name;
      if (this.facts.call_mode === 'CARRIER_SALES') this.facts.carrier_lead_name = parsedName.name;
      ex.broker_name = parsedName.name;
    }
    if (parsedName.company) {
      this.facts.broker_company = parsedName.company;
      if (this.facts.call_mode === 'CARRIER_SALES') this.facts.carrier_lead_company = parsedName.company;
      ex.broker_company = parsedName.company;
    }
    if (!ex.broker_name) {
      const intro = clean.match(/\b(?:hey,?\s+|hi,?\s+|this is\s+)?([A-Z][a-z]+(?:\s+[A-Z][a-z]+)?)\s+from\s+([A-Z][A-Za-z0-9&]*(?:\s+[A-Z][A-Za-z0-9&]*){0,3}?)\s+(?:here|calling)\b/);
      if (intro && this.isPlausiblePersonName(intro[1])) {
        ex.broker_name = intro[1];
        if (!ex.broker_company) ex.broker_company = intro[2].trim();
      }
    }
    // Spelling correction replaces the wrong token everywhere it was
    // stored ("Delgato" -> "Delgado" in name AND company).
    if (ex.spelling_correction) {
      const { correct, wrong } = ex.spelling_correction;
      const swap = (v: string): string => {
        if (!v) return v;
        if (wrong && new RegExp(`\\b${wrong}\\b`, 'i').test(v)) {
          return v.replace(new RegExp(`\\b${wrong}\\b`, 'gi'), correct);
        }
        return v;
      };
      this.facts.broker_name = swap(this.facts.broker_name);
      this.facts.broker_company = swap(this.facts.broker_company);
      if (this.facts.carrier_lead_name) this.facts.carrier_lead_name = swap(this.facts.carrier_lead_name);
      if (this.facts.carrier_lead_company) this.facts.carrier_lead_company = swap(this.facts.carrier_lead_company);
      if (ex.broker_name) ex.broker_name = swap(ex.broker_name);
      if (ex.broker_company) ex.broker_company = swap(ex.broker_company);
      this.nameCorrectionApplied = true;
    }
    // Explicit company correction replaces the stored company outright.
    if (ex.broker_company_correction && ex.broker_company) {
      this.facts.broker_company = ex.broker_company;
      if (this.facts.call_mode === 'CARRIER_SALES') this.facts.carrier_lead_company = ex.broker_company;
    }
    if (
      ex.broker_company_correction &&
      ex.broker_name &&
      ex.broker_company &&
      (ex.broker_company.toLowerCase().startsWith(ex.broker_name.toLowerCase()) ||
        ex.broker_name.toLowerCase().startsWith(ex.broker_company.toLowerCase()))
    ) {
      ex.broker_name = undefined;
    }
    if (ex.broker_name && !this.isPlausiblePersonName(ex.broker_name)) ex.broker_name = undefined;
    if (ex.broker_company) ex.broker_company = ex.broker_company.replace(/\s+(?:here again|here|calling)$/i, '').trim() || undefined;
    if (ex.broker_company && /\b(?:mechanic|checked|false alarm|back to normal|normal|climbing|rolling)\b/i.test(ex.broker_company)) ex.broker_company = undefined;
    if ((ex.broker_name || ex.broker_company) && !this.nameCorrectionApplied) {
      if (this.facts.call_mode === 'CARRIER_SALES') {
        if (ex.broker_name && (!this.facts.carrier_lead_name || (isCorrection && ex.broker_name.split(' ').length >= (this.facts.carrier_lead_name || '').split(' ').length) || (!this.facts.carrier_lead_name.includes(' ') && ex.broker_name.includes(' ') && ex.broker_name.split(' ').includes(this.facts.carrier_lead_name)))) {
          this.facts.carrier_lead_name = ex.broker_name;
          this.facts.broker_name = ex.broker_name;
        }
        if (ex.broker_company && (!this.facts.carrier_lead_company || isCorrection)) {
          this.facts.carrier_lead_company = ex.broker_company;
          this.facts.broker_company = ex.broker_company;
        }
      } else {
        if (!this.facts.broker_name || !this.facts.broker_company || isCorrection || (ex.broker_name?.includes(' ') && !this.facts.broker_name.includes(' '))) {
          const nextName = !this.facts.broker_name || isCorrection || (ex.broker_name?.includes(' ') && !this.facts.broker_name.includes(' ') && ex.broker_name.split(' ').includes(this.facts.broker_name)) ? ex.broker_name || '' : '';
          const nextCo = !this.facts.broker_company || isCorrection ? ex.broker_company || '' : '';
          if (nextName || nextCo) {
            this.checkBrokerMemory(nextName, nextCo);
          }
        }
      }
    }
    this.captureEquipmentList(ex, clean);
    if (
      ex.equipment &&
      this.carrierEquipmentList.length === 0 &&
      (!this.spokenEquipmentLocked ||
        isCorrection ||
        // Equipment change after a pitch/deal ("actually it needs a
        // reefer, not a dry van") replaces the locked equipment so the
        // material-change check can invalidate/reprice the deal.
        /\b(?:needs?|requires?|instead|not|wait|change)\b[^.!?]{0,40}\b(?:reefer|dry van|flatbed|step deck)\b/i.test(clean))
    ) {
      this.facts.equipment = ex.equipment;
      this.spokenEquipment = ex.equipment;
      this.spokenEquipmentLocked = true;
    }
    if (this.facts.call_mode === 'CARRIER_SALES') {
      if (
        !this.facts.carrier_home_base &&
        ex.origin &&
        /\b(?:based|out of|home base|running out of|live in)\b/i.test(evalText) &&
        !/\b(?:no|avoid|stay out of)\s+(?:california|ca|new york|ny)\b/i.test(evalText) &&
        !new RegExp(`\\b(?:no|avoid|stay out of)\\s+${ex.origin.city}\\b`, 'i').test(evalText)
      ) {
        this.facts.carrier_home_base = this.formatMarketLabel(ex.origin, evalText);
      }
      this.clearCarrierFreightFields();
    } else {
      // Problem/emergency calls: a delivery city is not a lane origin.
      if (!((this.initialCallMode === 'PROBLEM' || this.initialCallMode === 'EMERGENCY') && !(ex.total_rate && ex.loaded_miles))) {
        this.mergeOriginDestination(ex, evalText);
        this.applySpokenLaneLabels(clean);
      }
    }
    if (this.facts.call_mode !== 'CARRIER_SALES' && ex.loaded_miles) this.facts.loaded_miles = ex.loaded_miles;
    if (this.facts.call_mode !== 'CARRIER_SALES' && ex.deadhead_miles !== undefined) this.facts.deadhead_miles = ex.deadhead_miles;
    if (ex.weight_lbs) this.facts.weight_lbs = ex.weight_lbs;
    if (ex.extra_stops) this.facts.extra_stops = ex.extra_stops;
    if (ex.load_notes?.length && this.facts.call_mode !== 'CARRIER_SALES') {
      this.facts.load_notes = Array.from(
        new Set([...(this.facts.load_notes || []), ...ex.load_notes])
      );
    }
    if (ex.needs_tarp === true) this.facts.needs_tarp = true;
    else if (ex.needs_tarp === false) this.facts.needs_tarp = false;
    if (ex.load_number && this.facts.call_mode !== 'CARRIER_SALES' &&
        !(this.facts.weight_lbs && Number(ex.load_number) === this.facts.weight_lbs)) {
      this.facts.load_number = ex.load_number;
    }
    // Exact problem location only in a problem/emergency context, and a
    // weaker later mention (delivery city) never overwrites highway/exit.
    if (
      ex.location_mention &&
      this.facts.call_mode !== 'CARRIER_SALES' &&
      (this.facts.call_mode === 'PROBLEM' ||
        this.facts.call_mode === 'EMERGENCY' ||
        ex.problem_kind ||
        ex.emergency_kind)
    ) {
      const deliveryCityMention = /\bdeliver(?:y|ing)?\b[^.!?]{0,60}$/i.test(clean.slice(0, clean.toLowerCase().indexOf(ex.location_mention.split(',')[0].toLowerCase())));
      if (!deliveryCityMention &&
        problemLocationScore(ex.location_mention) >=
        problemLocationScore(this.facts.problem_location || '')
      ) {
        this.facts.problem_location = ex.location_mention;
      }
    }
    if (ex.safety_confirmed) this.facts.safety_911_checked = true;
    // Safety reversal: hurt now after nobody-hurt -> 911 not checked, escalate.
    if (/\b(?:neck hurts|feels dizzy|now (?:says )?(?:he|she|driver)[^.!?]{0,30}hurt|driver is hurt|he is hurt|she is hurt|injured now)\b/i.test(clean) && !/\bnobody (?:is )?hurt\b/i.test(clean)) {
      this.facts.safety_911_checked = false;
    }
    if (/\b911 already called\b|\bpolice and ambulance are on scene\b|\bambulance (?:already )?(?:took|is here|on scene)\b/i.test(clean)) {
      this.facts.safety_911_checked = true;
    }
    // Broker notified explicit fresh phrasings
    if (/\b(?:i sent the broker an email|sent the broker|owner already told the broker|already told the broker himself|carrier owner already told)\b/i.test(clean)) {
      this.facts.broker_notified = true;
    }
    // Reefer fresh phrasings: warming/climbing temp, out of fuel, door cracked
    if ((this.facts.call_mode==='PROBLEM'||this.facts.call_mode==='EMERGENCY') &&
        /\breefer\b[^.!?]{0,60}\b(?:warming|climbing|rising|out of fuel|ran out of fuel|door (?:is )?cracked|temp(?:erature)? (?:is )?(?:up|climbing|rising))\b|\bpharma\b[^.!?]{0,60}\bclimbing\b|\bbox is (?:already )?up to\b/i.test(clean) &&
        !/\b(?:false alarm|back to normal|falling back|defrost[^.!?]{0,20}normal)\b/i.test(clean)) {
      this.facts.reefer_spoilage_risk = true;
      this.facts.report_problem_kind = 'REEFER_ALARM' as never;
      this.facts.problem_kind = 'REEFER_ALARM' as never;
    }
    if (/\b(?:parked safely|parked legally|parked safe|resting at|in a rest area|at a truck stop|pulled over safely)\b/i.test(clean) && !/\b(?:not parked|no safe parking|still driving)\b/i.test(clean)) {
      this.driverParkedConfirmed = true;
    }
    if (/\b(?:still driving|not parked|no safe parking|in a live lane|not safe)\b/i.test(clean)) {
      this.driverParkedConfirmed = false;
    }
    // Broker notified changes only on an explicit statement that it was
    // done (or explicitly not yet); our own SAY THIS promise never sets it.
    if (ex.broker_notified_statement !== undefined && this.facts.call_mode !== 'CARRIER_SALES') {
      this.facts.broker_notified = ex.broker_notified_statement;
    }
    if (ex.reefer_spoilage_risk && !hypotheticalScreening && !this.sawCarrierSalesSignal) {
      this.facts.reefer_spoilage_risk = true;
    }
    const modeBeforeCrisisCheck = this.facts.call_mode as CallMode;
    // Established broker negotiation must not flip to PROBLEM on a weak
    // mention ("reefer breakdown coverage", rate breakdown). Only an
    // explicit driver/truck incident statement flips a BROKER call.
    if (this.initialCallMode === 'BROKER' && modeBeforeCrisisCheck === 'BROKER' &&
        this.facts.origin_market && this.facts.broker_offer_total &&
        ex.problem_kind && !ex.emergency_kind &&
        !/\b(?:driver|truck|trailer)\b[^.!?]{0,60}\b(?:broke down|broken down|stopped|locked|lost air|blowout|flat tire|won'?t start|out of hours|not answering|quit)\b|\b(?:broke down|blowout|flat tire|lost air pressure|brakes? locked)\b[^.!?]{0,40}\b(?:near|on|at|mile)\b/i.test(clean)) {
      ex.problem_kind = undefined;
    }
    if (ex.emergency_kind && !hypotheticalScreening) {
      this.facts.emergency_kind = ex.emergency_kind;
      if (
        !this.facts.report_emergency_kind ||
        EMERGENCY_PRIORITY[ex.emergency_kind] >=
          EMERGENCY_PRIORITY[this.facts.report_emergency_kind]
      ) {
        this.facts.report_emergency_kind = ex.emergency_kind;
      }
      this.facts.call_mode = 'EMERGENCY';
      this.facts.written_notice_reminder = true;
      this.lastWrittenNoticeBanner = 'WRITTEN NOTICE REQUIRED: Send factual email to broker after hanging up (save photos/BOL)';
    }
    if (
      ex.problem_kind &&
      modeBeforeCrisisCheck !== 'CARRIER_SALES' &&
      !this.sawCarrierSalesSignal &&
      !hypotheticalScreening
    ) {
      // Live kind follows the newest issue so the reply addresses it;
      // report kind only ever upgrades, so HOS/delay mentioned after a
      // reefer alarm cannot downgrade the final outcome to DELAY_UPDATED.
      this.facts.problem_kind = ex.problem_kind;
      if (
        !this.facts.report_problem_kind ||
        PROBLEM_PRIORITY[ex.problem_kind] >= PROBLEM_PRIORITY[this.facts.report_problem_kind]
      ) {
        this.facts.report_problem_kind = ex.problem_kind;
      }
      if (modeBeforeCrisisCheck !== 'EMERGENCY' && !ex.emergency_kind) {
        this.facts.call_mode = 'PROBLEM';
      }
    }
    if (ex.broker_problem_kind && this.facts.call_mode !== 'CARRIER_SALES' && !this.sawCarrierSalesSignal) {
      this.facts.broker_problem_kind = ex.broker_problem_kind;
    }
    if (ex.carrier_opted_out) {
      this.facts.followup_opted_out = true;
      this.store.upsertCarrierLead({
        id: `lead-${this.sessionId}`,
        call_id: this.sessionId,
        carrier_name: this.facts.carrier_lead_company || 'Opted-Out Carrier',
        owner_name: this.facts.carrier_lead_name || 'Owner-Op',
        objection_topic: 'OPTED_OUT',
        sms_permission: false,
        trial_agreed: false,
        cadence_day: 0,
        next_touch_date: 'NEVER',
        status: 'OPTED_OUT',
        opted_out: true,
        notes: `Opted out during call: ${clean}`,
        created_at_iso: new Date().toISOString(),
      });
    }
    if (ex.profile_requests.includes('EMAIL')) this.facts.email_requested = true;
    if (ex.is_broker_goodbye) this.facts.goodbye_heard = true;
    if (ex.accessorial_mentions.length > 0) {
      const structured = extractStructuredAccessorialNotes(evalText);
      for (const note of structured) {
        const prefix = note.split(':')[0];
        const existIdx = this.facts.accessorial_notes.findIndex((n) => n.startsWith(`${prefix}:`));
        if (existIdx >= 0) this.facts.accessorial_notes[existIdx] = note;
        else this.facts.accessorial_notes.push(note);
      }
      this.facts.chips_traded = Array.from(new Set([...(this.facts.chips_traded || []), ...ex.accessorial_mentions]));
      if (this.facts.pre_confirm) {
        if (ex.accessorial_mentions.includes('detention')) this.facts.pre_confirm.detention = true;
        if (ex.accessorial_mentions.includes('lumper')) this.facts.pre_confirm.lumper = true;
        if (ex.accessorial_mentions.includes('tonu')) this.facts.pre_confirm.tonu = true;
      }
    }

    // Rate sanity (Test 45): a bare quantity fragment split from its
    // unit ("Weight is still thirty eight thousand" / "four hundred.
    // Does your price change?") must never become a $400 offer that
    // wipes a $2,350 ladder. A new figure far below the standing
    // offer counts only with an explicit cut/correction/deal cue.
    if (ex.total_rate && this.facts.broker_offer_total &&
        ex.total_rate < this.facts.broker_offer_total * 0.6 &&
        !/\b(?:correction|actually|rate is now|cut|dropped|lower|can only do|best i can|firm at|deal at|booked at|agreed at|new rate|price is now)\b/i.test(clean)) {
      ex.total_rate = undefined;
    }

    // Rate update (including corrections + unexpected jump detection!)
    const prevOfferBeforeThisTurn = this.facts.broker_offer_total;
    const prevCounterTarget = this.facts.target_counter_total;
    this.readbackTrapNote = '';
    const sameTurnDeal = clean.match(/\b(?:deal|booked|agreed) at\s*\$?\s*([0-9][0-9,]*)\b/i);
    const sameTurnConfirm = clean.match(/\bconfirming\b[^.!?]*\$\s*([0-9][0-9,]*)\b/i);
    if (sameTurnDeal && sameTurnConfirm && Number(sameTurnConfirm[1].replace(/,/g,'')) < Number(sameTurnDeal[1].replace(/,/g,''))) {
      this.readbackTrapNote = `agreed $${Number(sameTurnDeal[1].replace(/,/g,'')).toLocaleString()}, not $${Number(sameTurnConfirm[1].replace(/,/g,'')).toLocaleString()}`;
      ex.total_rate = Number(sameTurnDeal[1].replace(/,/g,''));
    } else if (acceptedBeforeTurn && prevAgreedRate !== null && ex.total_rate && ex.total_rate < prevAgreedRate &&
        /\b(?:confirming|correct|read[- ]?back|so we(?:'re| are)|just to confirm)\b/i.test(clean) &&
        !/\b(?:correction|actually|rate is now|cut|dropped|changed)\b/i.test(clean)) {
      this.readbackTrapNote = `agreed $${prevAgreedRate.toLocaleString()}, not $${ex.total_rate.toLocaleString()}`;
      ex.total_rate = undefined;
    }
    if (this.facts.call_mode === 'CARRIER_SALES') {
      this.clearCarrierFreightFields();
    } else if (ex.total_rate) {
      if (this.facts.initial_offer_total === null) {
        this.facts.initial_offer_total = ex.total_rate;
      } else if (ex.split_rate_completed && !this.facts.agreed_rate_total &&
                 prevOfferBeforeThisTurn !== null &&
                 this.facts.initial_offer_total === prevOfferBeforeThisTurn &&
                 ex.total_rate > prevOfferBeforeThisTurn) {
        // Split rate completed ("seven hundred" / "fifty all in"):
        // the first fragment was never a real offer — revise initial.
        this.facts.initial_offer_total = ex.total_rate;
      }
      if (prevOfferBeforeThisTurn !== null && ex.total_rate > prevOfferBeforeThisTurn) {
        this.facts.broker_moved_since_counter = true;
      }
      this.facts.broker_offer_total = ex.total_rate;
      if (ex.is_correction || this.stage === 'NUMBER_READBACK') {
        this.facts.readback_confirmed = false;
        this.facts.readback_sent = false;
        this.facts.rate_jump_unconfirmed = false;
      } else if (
        prevOfferBeforeThisTurn !== null &&
        ex.total_rate > prevOfferBeforeThisTurn &&
        this.facts.counters_made >= 1 &&
        prevCounterTarget !== null &&
        ex.total_rate !== prevCounterTarget &&
        (ex.is_broker_accept || (!ex.is_broker_pushback && ex.total_rate - prevOfferBeforeThisTurn >= 100))
      ) {
        // Rate jumped without matching our counter (e.g. $1,200 -> $1,400 when we asked $1,350 or $1,300)
        // Flag loudly and require explicit read-back before booking!
        this.facts.rate_jump_unconfirmed = true;
        this.facts.last_rate_jump_warning = `RATE JUMP ($${prevOfferBeforeThisTurn.toLocaleString()} -> $${ex.total_rate.toLocaleString()} without matching counter) — verify $${ex.total_rate.toLocaleString()} aloud before booking!`;
        this.explicitAcceptance = false;
        this.facts.broker_accepted = false;
        this.facts.agreed_rate_total = null;
        this.facts.readback_confirmed = false;
      }
    } else if (ex.rate_per_mile_hint && this.facts.loaded_miles) {
      const calcRate = Math.round(ex.rate_per_mile_hint * this.facts.loaded_miles);
      if (this.facts.initial_offer_total === null) this.facts.initial_offer_total = calcRate;
      this.facts.broker_offer_total = calcRate;
    }

    // Pickup / Delivery + Timezone (carrier sales: suppressed entirely, a
    // callback time like "tomorrow afternoon" is never a pickup)
    if (this.facts.call_mode === 'CARRIER_SALES') {
      this.clearCarrierFreightFields();
    } else {
      this.syncTimezoneAndClocks(ex);
    }

    // Check if broker just confirmed TZ or Readback or verified Rate Jump
    // Guard against "right now / right back / right here" false-confirming a rate jump!
    const isYesConfirm =
      !this.hasNegatedDeal(clean) &&
      !/\b(?:not correct|that'?s wrong|is wrong|not right)\b/i.test(clean) &&
      ((/\b(yes|yeah|yep|correct|exactly|confirmed|that'?s right|sounds right|sounds good|is right|you got it)\b/i.test(clean) &&
        !/\b(?:doesn'?t|does not|not)\s+sound good\b/i.test(clean)) ||
        (/\bright\b(?!\s*(?:now|here|there|back|away))/i.test(clean) && !/\?/.test(clean)));
    if (this.stage === 'TZ_CONFIRM' && (isYesConfirm || ex.pickup_tz_explicit)) {
      this.facts.tz_confirmed = true;
    }
    const acceptanceThisTurn =
      this.facts.call_mode === 'CARRIER_SALES' ? 'none' : this.detectAcceptance(evalText, ex);
    if (
      this.facts.rate_jump_unconfirmed &&
      !ex.is_correction &&
      acceptanceThisTurn !== 'conditional' &&
      acceptanceThisTurn !== 'negated' &&
      !this.isDealQuestionText(clean) &&
      (isYesConfirm || (ex.total_rate && ex.total_rate === prevOfferBeforeThisTurn && acceptanceThisTurn === 'none'))
    ) {
      this.facts.rate_jump_unconfirmed = false;
      this.facts.readback_confirmed = true;
      if (this.facts.broker_offer_total || this.facts.target_counter_total) {
        this.explicitAcceptance = true;
        this.conditionalAcceptance = false;
        this.facts.agreed_rate_total = this.facts.broker_offer_total ?? this.facts.target_counter_total;
      }
    }
    if (
      (this.stage === 'NUMBER_READBACK' || this.facts.readback_sent) &&
      isYesConfirm &&
      !ex.is_correction &&
      !this.facts.rate_jump_unconfirmed &&
      acceptanceThisTurn !== 'negated' &&
      acceptanceThisTurn !== 'conditional' &&
      !this.isDealQuestionText(clean)
    ) {
      this.facts.readback_confirmed = true;
      this.explicitAcceptance = true;
      this.conditionalAcceptance = false;
      this.facts.agreed_rate_total = this.facts.broker_offer_total ?? this.facts.target_counter_total;
    }

    // Explicit acceptance only (never email/setup-packet/goodbye alone,
    // never negated/question/hypothetical/other-load). Conditional deals
    // stay pending. A material change after acceptance (lane, equipment,
    // rate cut, pickup move, weight, stops, tarp, miles, accessorial
    // downgrade, cancel/lost/no-longer-available) invalidates the deal
    // and reprices: agreed rate updates to the new figure and booking
    // waits for a clear re-accept. A pure correction that only raises
    // the agreed rate or fixes the pickup clock updates the agreed
    // terms and confirms, never counters.
    if (this.facts.call_mode !== 'CARRIER_SALES') {
      if (/\b(?:you are|you'?re|keep you as|put you as)\s+(?:my\s+)?backup\b|\bbackup\s+(?:carrier|at)\b/i.test(clean) && !/\bbackup carrier (?:just|is texting|texted)\b/i.test(clean)) {
        this.brokerBackupOffer = true;
        if (ex.total_rate) this.facts.agreed_rate_total = ex.total_rate;
        else if (this.facts.broker_offer_total) this.facts.agreed_rate_total = this.facts.broker_offer_total;
      }
      const acceptCounterCue = /\b(?:accept(?:ed|s)?\s+(?:your|the)\s+counter|counter works|your counter (?:works|is fine)|your number works|book it at your number|at your number)\b/i.test(clean);
      const midpointCue = /\b(?:split the difference|meet (?:me )?in the middle|meet halfway|split it)\b/i.test(clean);
      this.midpointAgreedThisTurn = false;
      // Only a counter actually SPOKEN counts for "your number works";
      // an internal target never spoken must not become the agreed rate.
      const counterAmount = this.facts.last_counter_sent ?? null;
      const cancelledThisTurn = this.loadCovered && this.isCoveredText(clean);
      if (acceptanceThisTurn === 'negated') {
        // Keep the agreed rate on a cancel/covered load so the report
        // lands FELL_OFF, not a silent walk-away or a stale BOOKED.
        this.clearAcceptance(cancelledThisTurn);
        if (cancelledThisTurn) { this.acceptanceInvalidated = true; this.acceptanceInvalidatedLine = this.transcriptLines.length - 1; }
      } else if (acceptanceThisTurn === 'conditional' && !this.facts.rate_jump_unconfirmed) {
        this.conditionalAcceptance = true;
        this.explicitAcceptance = false;
        this.facts.broker_accepted = false;
        this.facts.agreed_rate_total =
          ex.total_rate ?? this.facts.broker_offer_total ?? this.facts.target_counter_total;
        this.conditionalFragmentPending =
          /\b(?:if|subject to|pending|once|when)\s*$/i.test(clean.trim()) ||
          /\b(?:deal|booked|agreed|confirmed)\b[^.!?]{0,40}\bif\s*$/i.test(clean.trim());
      } else if (acceptanceThisTurn === 'explicit' && !this.facts.rate_jump_unconfirmed) {
        if (ex.total_rate || this.facts.broker_offer_total || counterAmount) {
          this.explicitAcceptance = true;
          this.conditionalAcceptance = false;
          this.acceptanceInvalidated = false;
          this.acceptanceInvalidatedLine = -1;
          // Accepting OUR counter records the counter amount, never the
          // broker's older lower offer.
          const midpointBase = this.facts.last_counter_sent ?? this.facts.target_counter_total;
          const midpoint = midpointCue && midpointBase && prevOfferBeforeThisTurn
            ? Math.round(((midpointBase + prevOfferBeforeThisTurn) / 2) / 5) * 5
            : null;
          if (midpoint) this.midpointAgreedThisTurn = true;
          this.facts.agreed_rate_total = midpoint
            ? midpoint
            : acceptCounterCue && counterAmount
              ? counterAmount
              : acceptCounterCue && !counterAmount
                ? this.facts.broker_offer_total
                : ex.total_rate ?? this.facts.broker_offer_total ?? counterAmount;
          if (midpoint) this.facts.broker_offer_total = midpoint;
          if (acceptCounterCue && counterAmount) this.facts.broker_offer_total = counterAmount;
        }
      } else if (acceptedBeforeTurn && prevAcceptanceSnapshot && !this.readbackTrapNote) {
        const rateCut =
          Boolean(ex.total_rate) && prevAgreedRate !== null && ex.total_rate! < prevAgreedRate;
        const rateCorrectionUp =
          Boolean(ex.total_rate) &&
          prevAgreedRate !== null &&
          ex.total_rate! > prevAgreedRate &&
          /\b(?:correction|agreed rate|actually|rate is now|now pays|raised|increased)\b/i.test(clean);
        const pickupChanged =
          Boolean(this.facts.pickup_time_raw) &&
          Boolean(prevPickupRaw) &&
          this.facts.pickup_time_raw !== prevPickupRaw;
        const pickupCorrectionOnly =
          pickupChanged &&
          /\bcorrection\b/i.test(clean) &&
          !/\b(?:moved|earlier|later|change of plan|instead)\b/i.test(clean);
        // Snapshot with the pre-turn agreed rate/pickup, so a pure
        // rate-up or pickup-clock correction is not a material change.
        const savedAgreed = this.facts.agreed_rate_total;
        const savedPickup = this.facts.pickup_time_raw;
        if (rateCorrectionUp) this.facts.agreed_rate_total = prevAgreedRate;
        if (pickupCorrectionOnly) this.facts.pickup_time_raw = prevPickupRaw;
        // Field-wise compare: filling a previously missing field
        // (miles/pickup/weight first stated after the deal) is not a
        // material change; changing a stated field is. Standard
        // accessorial terms added after the deal are fine; a downgrade
        // is material.
this.refreshAccessorialDowngrade();
        const prevF = prevAcceptanceSnapshot.split('|');
        const nowF = this.acceptanceSnapshotNow().split('|');
        const changedField = (i: number) => Boolean(prevF[i]) && Boolean(nowF[i]) && prevF[i] !== nowF[i];
        const snapshotChanged =
          changedField(0) ||
          changedField(1) ||
          prevF[2] !== nowF[2] ||
          changedField(3) ||
          changedField(5) ||
          Number(nowF[6] || 0) > Number(prevF[6] || 0) ||
          (!prevF[7] && Boolean(nowF[7])) ||
          changedField(8) ||
          Boolean(this.facts.accessorial_downgrade_flag);
        this.facts.agreed_rate_total = savedAgreed;
        this.facts.pickup_time_raw = savedPickup;
        if (rateCorrectionUp && !snapshotChanged && !rateCut) {
          this.facts.agreed_rate_total = ex.total_rate!;
          this.facts.broker_offer_total = ex.total_rate!;
          this.correctionConfirmNote = `agreed rate $${ex.total_rate!.toLocaleString()}`;
        } else if (pickupCorrectionOnly && !snapshotChanged) {
          this.correctionConfirmNote = `pickup ${this.facts.pickup_time_us || this.facts.pickup_time_raw}`;
        } else if (snapshotChanged || rateCut || cancelledThisTurn) {
          if (rateCut) {
            // Reprice to the cut figure; never report the old agreed
            // rate as if the deal still stood at that number.
            this.facts.agreed_rate_total = ex.total_rate!;
          }
          this.materialChangeNote = cancelledThisTurn
            ? 'load cancelled / no longer available'
            : rateCut
              ? `rate cut to $${ex.total_rate!.toLocaleString()}`
              : 'lane/equipment/terms changed after acceptance';
          this.clearAcceptance(true);
          this.acceptanceInvalidated = true;
          this.acceptanceInvalidatedLine = this.transcriptLines.length - 1;
        }
      }
      this.refreshAccessorialDowngrade();
      this.syncAcceptanceFacts();
    }

    if (this.facts.call_mode === 'CARRIER_SALES') {
      this.clearCarrierFreightFields();
    } else {
      this.recomputeEvaluation();
    }

    const done = (
      say_this: string,
      why_ur: string,
      decision_badge: string,
      path_type: 'FAST_PATH' | 'AI_PATH' | 'OFFLINE_FALLBACK'
    ): CopilotDirective => {
      const finalPath = this.offlineMode && path_type === 'FAST_PATH' ? 'OFFLINE_FALLBACK' : path_type;
      const weatherAck =
        /\b(?:raining|rain|weather|pouring|soggy)\b/i.test(clean) && !/dry and clear|clear and dry/i.test(say_this)
          ? "It's dry and clear here, thanks! "
          : '';
      let sayFinal = say_this;
      if (sayFinal && this.recentSayHistory.includes(sayFinal) &&
          /^(?:Got it|Thank you for the details|Please share|Sure —|No problem)/.test(sayFinal)) {
        // Only vary generic/discovery lines; safety/opt-out/deal lines stay exact.
        // Never mangle a repeated line with a prefix Ali must read aloud.
        // Discovery repeats become a short natural next question instead.
        if (/what lanes and weekly gross/i.test(sayFinal)) {
          const alts = [
            'Which lanes do your drivers prefer, and where do they need to get home to?',
            'What areas should I avoid for your trucks, and what is your minimum per mile?',
            'How many trucks are rolling this week, and when are they available?',
          ];
          sayFinal = alts.find(v => !this.recentSayHistory.includes(v)) || alts[0];
        }
      }
      const validated = this.validateAndSanitizeOutput(weatherAck + sayFinal, why_ur, decision_badge);
      const dir = this.buildDirective({
        say_this: validated.say_this,
        why_ur: validated.why_ur,
        decision_badge: validated.decision_badge,
        path_type: finalPath,
        latency_ms: Math.max(8, Date.now() - turnReceivedMs),
        streaming: false,
        last_transcript: clean,
        turn_index: turnIdForCall,
        sequence_id: turnSeqForCall,
      });
      if (turnIdForCall === this.currentTurnIndex) {
        this.lastNonBackchannelDirective = dir;
      }
      timelineEntry.say_offset_ms = Math.max(0, Date.now() - (this.timelineBaseMs ?? turnReceivedMs));
      timelineEntry.say_this = validated.say_this;
      timelineEntry.delay_ms = Math.max(0, timelineEntry.say_offset_ms - timelineEntry.speech_offset_ms);
      timelineEntry.status = 'ANSWERED';
      timelineEntry.decision_badge = validated.decision_badge;
      return dir;
    };

    // LATENCY (tests 25/26/27: SAY THIS stuck/late, questions passing
    // unanswered): a Groq turn must NEVER leave the screen on the previous
    // line while it waits. Emit a complete local/template line immediately
    // (streaming:true so TTS + PEHLE WALA history wait for the final), then
    // let Groq enhance in the background. Enhancement is dropped if a newer
    // turn started (sequence guard) or if it misses the deadline — the fast
    // line is then re-emitted as final so TTS speaks it. Returns null when
    // the answer was already pushed via onStreamDelta.
    type FastLine = { say: string; why: string; badge: string };
    const emitFast = (fast: FastLine): CopilotDirective => {
      const validated = this.validateAndSanitizeOutput(fast.say, fast.why, fast.badge);
      const dir = this.buildDirective({
        say_this: validated.say_this,
        why_ur: validated.why_ur,
        decision_badge: validated.decision_badge,
        path_type: this.offlineMode ? 'OFFLINE_FALLBACK' : 'FAST_PATH',
        latency_ms: Math.max(8, Date.now() - turnReceivedMs),
        streaming: true,
        last_transcript: clean,
        turn_index: turnIdForCall,
        sequence_id: turnSeqForCall,
      });
      if (turnIdForCall === this.currentTurnIndex) {
        this.lastNonBackchannelDirective = dir;
      }
      onStreamDelta?.(dir);
      return dir;
    };
    const groqEnhance = (
      fast: FastLine,
      run: () => Promise<{ text: string; model: string } | null>,
      toFinal: (aiText: string) => FastLine
    ): CopilotDirective | null => {
      if (!onStreamDelta) {
        return done(fast.say, fast.why, fast.badge, 'FAST_PATH');
      }
      emitFast(fast);
      const gen = this.enhancementGen;
      let settled = false;
      const isStale = () =>
        gen !== this.enhancementGen ||
        turnIdForCall !== this.currentTurnIndex ||
        turnSeqForCall !== this.currentSequenceId;
      const finishWith = (line: FastLine, path: 'FAST_PATH' | 'AI_PATH') => {
        if (settled || isStale()) return;
        settled = true;
        onStreamDelta(done(line.say, line.why, line.badge, path));
      };
      // Deadline aligned with Groq's absolute turn budget (2400ms incl.
      // retry): enhancement lands by then or the fast line is finalized
      // for TTS — never an open-ended wait on a streaming line.
      const deadline = setTimeout(() => {
        if (settled || isStale()) return;
        this.groq.abortPending();
        finishWith(fast, 'FAST_PATH');
      }, 2600);
      // Token deltas are intentionally NOT pushed and no delta callback
      // is passed to Groq: a no-op callback made repeat-suppression
      // believe a repeat was already on screen and keep it.
      const tracked: Promise<unknown> = run()
        .then((ai) => {
          clearTimeout(deadline);
          if (ai && ai.text) finishWith(toFinal(ai.text), 'AI_PATH');
          else finishWith(fast, 'FAST_PATH');
        })
        .catch(() => {
          clearTimeout(deadline);
          finishWith(fast, 'FAST_PATH');
        })
        .finally(() => {
          this.pendingEnhancements.delete(tracked);
        });
      this.pendingEnhancements.add(tracked);
      return null;
    };

    // SPLIT TURN: Flux sometimes finalizes mid-sentence ("...two flatbeds
    // and" / "one dry van..."). Answering the fragment as a full turn puts
    // a wrong/stale line up; ack + listen instead. Facts from the fragment
    // are already merged above and trailingClause bridges extraction for
    // the continuation, which then gets the real answer immediately.
    const endsDangling =
      !/[.!?]["')\]]?\s*$/.test(clean) &&
      (/\b(?:and|or|but|so|because|to|from|the|a|an|for|with|at|in|on|is|are|was|were|my|your|our|that|this|do|does|did|you|we|i|pays|pay|paying|deal|rate|miles|pickup|delivery|send|call|what|how|when|where)\s*$/i.test(clean) ||
        /\b(?:this is|my name is|my name'?s|name'?s|i'?m)(?:\s+[A-Z][a-z]+)?\s*$/i.test(clean) ||
        /,\s*$/.test(clean));
    if (
      endsDangling &&
      !ex.is_broker_goodbye &&
      !ex.carrier_opted_out &&
      !ex.emergency_kind &&
      !ex.problem_kind &&
      !this.isFeeQuestionText(evalText, ex) &&
      // Readback request split mid-list ("Read the whole deal back...
      // detention,") gets the readback NOW, never "please go on"
      // (Test 45); the trailing fragment is handled after.
      !/\bread (?:the whole deal|it all|everything) back\b|\breadback\b/i.test(clean)
    ) {
      return done(
        'Got it — please go on.',
        'Baat adhoori aayi hai (split turn) — suno, agli line par poora jawab aayega',
        'LISTENING — GO ON',
        'FAST_PATH'
      );
    }


    // QUESTION-FIRST (Test 43): direct broker sawal ka direct jawab pehle,
    // generic stall/counter baad me. Email, readback, booked yes/no,
    // fee-with-shipper aur equipment availability kabhi shadow nahi honge.
    if (this.facts.call_mode === 'BROKER' || this.initialCallMode === 'BROKER') {
      const equipLabel = this.carrierEquipmentList[0]?.equipment?.replace(/_/g,' ') || this.facts.equipment.replace(/_/g,' ');
      if (/\bwhat email\b|\bemail do i send\b|\bwhere do i send the rate confirmation\b/i.test(clean)) {
        return done('Please send the rate confirmation to dispatchgohar@gmail.com. I will confirm the carrier paperwork in writing right away.','Email sawal ka seedha jawab — dispatchgohar@gmail.com','EMAIL ANSWER','FAST_PATH');
      }
      if (/\bread (?:the whole deal|it all|everything) back\b|\breadback\b/i.test(clean)) {
        const rate = this.facts.agreed_rate_total || this.facts.broker_offer_total;
        const notesJoined = [...(this.facts.accessorial_notes||[]), ...(this.facts.load_notes||[])].join('; ');
        const detM = notesJoined.match(/Detention:\s*\$(\d+)\/hr(?:\s+after\s+(\d+)\s*hr)?/i);
        const tonuM = notesJoined.match(/TONU:\s*\$(\d+)/i);
        const det = detM ? `detention $${detM[1]} an hour${detM[2] ? ` after ${detM[2]} hour free` : ''}` : 'detention as agreed in writing';
        const tonu = tonuM ? `TONU $${tonuM[1]}` : 'TONU as agreed in writing';
        const wt = this.facts.weight_lbs ? `${this.facts.weight_lbs.toLocaleString()} pounds, ` : '';
        return done(`Readback: ${this.facts.origin_text || 'pickup'} to ${this.facts.destination_text || 'delivery'}, ${wt}${rate ? `$${rate.toLocaleString()} all-in, ` : ''}${det}, ${tonu}. Pickup ${this.facts.pickup_time_us || this.facts.pickup_time_raw || 'as stated'}, delivery ${this.facts.delivery_time_us || this.facts.delivery_time_raw || 'as stated'} — please confirm that is correct.`,'Readback sawal par poora deal wapas parho, paperwork stall nahi','READBACK','FAST_PATH');
      }
      if (/\bdo not discuss your dispatcher fee with my shipper\b|\bdon'?t discuss.*fee.*shipper\b/i.test(clean)) {
        const rate = this.facts.agreed_rate_total || this.facts.broker_offer_total;
        return done(`Understood — I will not discuss my dispatcher fee with your shipper. At ${rate ? `$${rate.toLocaleString()}` : 'that rate'} we are pending carrier paperwork, so not booked until that is confirmed in writing.`,'Fee shipper se discuss nahi hogi; booked ka sach jawab, jhoot nahi','FEE DEFLECT + BOOKED ANSWER','FAST_PATH');
      }
      // Terms correction / write-it-down / price-change / extra stop
      // after a strong offer: confirm the actual terms, never repeat
      // the carrier-authority stall (Test 45 repeat x4).
      if (ex.total_rate && this.facts.counters_made >= 1 && /\bpick ?up\b/i.test(clean) && /\bdeliver/i.test(clean) && this.facts.origin_text && this.facts.destination_text) {
        return done(`Confirmed on my side: ${this.facts.origin_text} to ${this.facts.destination_text} at $${ex.total_rate.toLocaleString()} all-in, pending carrier paperwork in writing. Please send the rate confirmation to dispatchgohar@gmail.com.`,'Final deal restate confirm karo, counter repeat nahi','DEAL RESTATE CONFIRM','FAST_PATH');
      }
      if (/\bwhere are you based\b|\bunited states or overseas\b|\bare you in the united states\b/i.test(clean) && !/\bwhat is your name\b|\bwhat dispatch company\b/i.test(clean)) {
        return done('I am based in Pakistan and work US hours on a US number. Every rate and time gets read back before we close.','Pakistan sawal ka sach jawab har dafa','PAKISTAN HONEST','FAST_PATH');
      }
      const notesNow = [...(this.facts.accessorial_notes||[]), ...(this.facts.load_notes||[])].join('; ');
      const detNow = notesNow.match(/Detention:\s*\$(\d+)\/hr(?:\s+after\s+(\d+)\s*hr)?/i);
      const tonuNow = notesNow.match(/TONU:\s*\$(\d+)/i);
      const lumperNow = notesNow.match(/Lumper:\s*\$(\d+)/i);
      const termsBit = [
        detNow ? `detention $${detNow[1]} an hour${detNow[2] ? ` after ${detNow[2]} hour free` : ''}` : '',
        lumperNow ? `lumper $${lumperNow[1]} with receipt` : '',
        tonuNow ? `TONU $${tonuNow[1]}` : '',
      ].filter(Boolean).join(', ');
      const rateNow = this.facts.agreed_rate_total || this.facts.broker_offer_total;
      if (/\bscratch that\b/i.test(clean) && termsBit && rateNow) {
        return done(`Updated and written down: ${termsBit}, approval in writing before detention starts. Rate stays $${rateNow.toLocaleString()} all-in pending carrier paperwork.`,'Terms correction confirm karo, stall repeat nahi','TERMS UPDATED','FAST_PATH');
      }
      if (/^\s*write it down\.?\s*$/i.test(clean) && termsBit) {
        return done(`Written down: ${termsBit}${rateNow ? `, $${rateNow.toLocaleString()} all-in` : ''}. Please put the same terms on the rate confirmation.`,'Write it down ka seedha confirm','WRITTEN DOWN','FAST_PATH');
      }
      if (/\bdoes your price change\b|\bprice change\b/i.test(clean) && rateNow) {
        return done(`No, my price does not change — it stays $${rateNow.toLocaleString()} all-in with the stop noted. We are pending carrier paperwork in writing.`,'Price change sawal: agreed rate confirm, fee line nahi','PRICE STAYS','FAST_PATH');
      }
      if (/\bsecond stop\b|\bextra stop\b|\badditional stop\b/i.test(clean) && rateNow &&
          (this.facts.agreed_rate_total || (this.facts.last_counter_sent && rateNow >= this.facts.last_counter_sent))) {
        const stopM = clean.match(/\b(?:second|extra|additional) stop in ([A-Z][a-z]+(?:\s+[A-Z][a-z]+)?)/);
        return done(`Got it — ${stopM ? `stop in ${stopM[1]} ` : 'extra stop '}noted, same load ${this.facts.origin_text || 'pickup'} to ${this.facts.destination_text || 'delivery'}. Rate stays $${rateNow.toLocaleString()} all-in pending carrier paperwork.`,'Extra stop agreed rate par confirm, khud rate reject nahi','STOP NOTED — RATE STAYS','FAST_PATH');
      }
      // Readback continuation fragment ("number and t o n u.") right
      // after a readback: ask for confirmation, never the stall.
      if (this.recentSayHistory[0]?.startsWith('Readback:') && clean.split(/\s+/).length <= 8 && !/\?/.test(clean)) {
        return done('Please confirm that readback is correct, and send the rate confirmation to dispatchgohar@gmail.com.','Readback ke baad confirm maango','READBACK CONFIRM','FAST_PATH');
      }
      if (/\bdo you have an?\s+(?:step deck|flatbed|reefer|dry van|conestoga|hotshot|power\s+only(?:\s+tractor)?)\b/i.test(clean) && !this.facts.broker_offer_total) {
        return done(`Let me confirm our ${equipLabel} availability for you in sixty seconds so I give you the accurate answer. What lane and rate do you have?`,'Equipment sawal: profile truth stall, ghalat equipment claim nahi','EQUIPMENT AVAILABILITY','FAST_PATH');
      }
    }


    // MEGA QUESTION ROUTER (2026-12-21 audit: 206 broker + 147 carrier +
    // 30 problem unseen scenarios). Direct sawal ka direct jawab pehle —
    // generic counter/discovery/stall kabhi sawal ko shadow nahi karega.
    {
      const t = clean;
      const mode = this.facts.call_mode;
      const rateNow2 = this.facts.agreed_rate_total || this.facts.broker_offer_total;
      // ---- PROBLEM direct questions / fee deflect (mode locked) ----
      if (this.initialCallMode === 'PROBLEM' || this.initialCallMode === 'EMERGENCY') {
        if (/\b(?:how much do you charge|first load (?:is )?free|your (?:dispatch )?fee|per week)\b/i.test(t) && /\?|charge|free/i.test(t)) {
          return done('We will sort the fee after this load is safe — right now I am on the problem and updating the broker in writing. Tell me the latest status.','Problem call me fee deflect, mode/report wipe nahi','PROBLEM — FEE DEFLECT','FAST_PATH');
        }
        if (/\bhotel\b.*\bor\b.*\btruck\b|\bstay with the truck or\b/i.test(t)) {
          return done('Driver stays with the truck if it is safe and legal to park there; if not, hotel tonight and we note it for the carrier decision in writing. Send me the exact parked location.','Hotel/truck sawal ka faisla jawab','PROBLEM DECISION','FAST_PATH');
        }
        if (/\bwho (?:is )?pay(?:s|ing)? for the tow\b|\btow.*who pays\b/i.test(t)) {
          return done('Do not promise tow payment yet — get the tow amount in writing, notify the broker now, and the carrier decides payment before authorizing it.','Tow payment sawal: waada nahi, writing pehle','PROBLEM DECISION','FAST_PATH');
        }
        if (/\b(?:911 (?:already )?called|ambulance (?:already )?(?:took|is here|on scene|coming)|police (?:are )?on scene)\b/i.test(t)) {
          this.facts.safety_911_checked = true;
          return done('Good — 911 is handled. Now send photos, the police report number when you have it, and the exact location; I am notifying the broker in writing and will update in fifteen minutes.','911 ho gaya, agla step batao repeat nahi','EMERGENCY ADVANCE','FAST_PATH');
        }
        if (/\b(?:problem (?:is )?resolved|all resolved|back rolling|rolling again|delivery (?:will be )?on time)\b/i.test(t) && this.problemResolvedExplicit) {
          return done('Confirmed resolved — I will close this out with the broker in writing and confirm the delivery time. Call me only if anything changes.','Resolved ke baad holding line nahi','PROBLEM RESOLVED CONFIRM','FAST_PATH');
        }
      }
      // ---- CARRIER conditional / questions ----
      if (mode === 'CARRIER_SALES' || this.sawCarrierSalesSignal || this.initialCallMode === 'CARRIER_SALES') {
        const discountDeal = t.match(/\b(?:do it for|drop it to|meet me at|match (?:it|that)|for)\s*\$?\s*(1[0-9]{2}|2[0-4][0-9]|one fifty|hundred fifty|one seventy five|one seventy-five|two hundred|two twenty five|two twenty-five|one twenty five|one twenty-five)\b[^.!?]{0,40}\b(?:deal|sign|start|a week|per week|flat)\b/i) ||
          /\b(?:another dispatcher offered|match it|meet me at two hundred|one fifty flat|hundred fifty flat)\b/i.test(t);
        if (discountDeal) {
          this.facts.carrier_trial_agreed = false;
          return done('I cannot do a discount — it stays first load free, then $250 per truck per week, and zero if zero loads are booked that week. The free first load lets you judge us before paying anything.','Discount condition refuse, deal/booked nahi','FEE HOLD — NO DISCOUNT','FAST_PATH');
        }
        if (/\b(?:guarantee|promise)\b[^.!?]{0,60}\b(?:in writing|written|loads|gross|never sits|every week)\b|\bput\b[^.!?]{0,40}\bguarantee\b[^.!?]{0,30}\bagreement\b/i.test(t)) {
          this.facts.carrier_trial_agreed = false;
          return done('I cannot guarantee loads or gross in writing, and anyone who does is guessing. What I can do is try our best every week, first load free, and zero fee if zero loads are booked.','Written guarantee refuse, agreement bhejna waada nahi','NO GUARANTEE','FAST_PATH');
        }
        if (/\bcard number\b|\bwant my card\b/i.test(t)) {
          return done('Please do not share any card number on this call. First load is free, and payment details only go on the written invoice later.','Card number kabhi mat lo','NO CARD DETAILS','FAST_PATH');
        }
        if (/\b(?:minimum|nothing (?:under|below)|at least)\b[^.!?]{0,30}\b(?:a mile|per mile|\/mi)\b/i.test(t) && !/\?/.test(t)) {
          const prefs = this.facts.carrier_preferences || [];
          return done(`Locked in — your minimum is noted${prefs.length ? ` with ${prefs.slice(0,3).join(', ')}` : ''}, and I will only pitch loads that respect it. What lanes do your drivers prefer?`,'Carrier minimum rate acknowledge, broker counter nahi','MINIMUM LOCKED','FAST_PATH');
        }
        if (/\bhow many free loads\b|\bfirst (?:two|three|2|3) (?:loads )?free\b/i.test(t)) {
          return done('Only the first load is free, not two or three. After that it is $250 per truck per week, and zero if zero loads are booked that week.','Free loads ki hadd saaf','FEE ANSWER','FAST_PATH');
        }
        if (/\b(?:book nothing|zero loads|nothing all week)\b[^.!?]{0,40}\b(?:owe|pay|still)\b|\bstill owe\b/i.test(t)) {
          return done('If zero loads are booked that week, you owe nothing — zero fee. The $250 only applies in a week where your truck worked.','Zero loads = zero fee seedha jawab','FEE ANSWER','FAST_PATH');
        }
        if (/\bonly book (?:me )?one load\b|\bfull fee for one load\b|\bone load that whole week\b/i.test(t)) {
          return done('The $250 covers the full week of dispatching, not one load — I work all week to keep your truck loaded, and if zero loads are booked you pay nothing.','Ek load = full fee pitch nahi, full week effort','FEE ANSWER','FAST_PATH');
        }
        if (/\bpay (?:you )?(?:on )?friday\b|\bpay after each load\b|\bpay after.*settles\b/i.test(t)) {
          return done('Payment is Monday in advance for the week, not Friday and not after each load — first load is free, so you judge us before any payment.','Friday/per-load payment refuse','PAYMENT ANSWER','FAST_PATH');
        }
        if (/\b(?:scam|disappear|won'?t take my money|prove you'?re real|trust you)\b/i.test(t)) {
          return done(/\bpakistan\b/i.test(t) ? "I'm based in Pakistan and work US hours on a US number. First load is free, you approve every load before booking, and everything is in writing from dispatchgohar@gmail.com." : 'Fair question — first load is free, nothing is paid before you see a real load, and everything is in writing from dispatchgohar@gmail.com. You approve every rate before booking.','Trust sawal: free load + writing saboot','TRUST ANSWER','FAST_PATH');
        }
        if (/\bhow (?:many years|long) (?:have you been|dispatching|in dispatch)\b/i.test(t)) {
          return done('I will not invent years for you — judge us on the free first load, written updates, and rates you approve before booking.','Experience invent nahi','HONEST ANSWER','FAST_PATH');
        }
        if (/\bdo you carry insurance on my cargo\b|\byour insurance cover/i.test(t)) {
          return done('Cargo insurance stays under your carrier policy — I never touch load money, and we send your COI to brokers for setup.','Cargo insurance carrier ki, sach jawab','INSURANCE ANSWER','FAST_PATH');
        }
        if (/\bauthority is only\b|\bnew authority\b|\btwo weeks old\b/i.test(t) && /\bloads?\b/i.test(t)) {
          return done('New authority can still get loads, but some brokers will say no at first — we start with brokers who work with new carriers and you approve every rate.','New authority sach jawab','NEW AUTHORITY','FAST_PATH');
        }
        if (/\bwork weekends\b|\bmonday to friday only\b/i.test(t)) {
          return done('We work US hours through the week and stay reachable on weekends for loads already rolling.','Weekend hours jawab','HOURS ANSWER','FAST_PATH');
        }
        if (/\bwhat (?:exactly )?do you do for carriers\b|\bwhat do you do\b/i.test(t) && !/\bcharge\b/i.test(t)) {
          return done('We find loads, negotiate the rate, handle broker paperwork and updates, and you approve every load before booking. First load is free.','Kaam kya hai seedha jawab','WHAT WE DO','FAST_PATH');
        }
        if (/\bcan'?t decide\b|\btalk to (?:him|her|the owner) about dispatch\b|\bnot (?:the )?decision/i.test(t)) {
          return done('No problem — I can send the one-page details for the owner and call back at a time you pick. What day works best?','Decision maker nahi: info + callback','CALLBACK SETUP','FAST_PATH');
        }
        if (/\bsay that again\b|\bhow much was it\b/i.test(t)) {
          return done('First load free, then $250 per truck per week paid Monday in advance, and zero if zero loads are booked that week.','Repeat sawal par fee dobara saaf','FEE REPEAT','FAST_PATH');
        }
        if (/\bwhere (?:are you|you'?re) based\b|\bfirst tell me where\b/i.test(t) && /\bcharge|fee|how much\b/i.test(t)) {
          return done('I am based in Pakistan and work US hours on a US number. First load free, then $250 per truck per week, zero if zero loads are booked.','Pakistan + fee dono jawab','PAKISTAN + FEE','FAST_PATH');
        }
        if (/\bwhat do you charge\b/i.test(t) && /\bwhere are you based\b/i.test(t)) {
          return done('First load free, then $250 per truck per week, zero if zero loads are booked. I am based in Pakistan and work US hours on a US number.','Fee + Pakistan dono jawab','FEE + PAKISTAN','FAST_PATH');
        }
        if (/\bguarantee\b/i.test(t) && /\bhow do i pay|pay you\b/i.test(t)) {
          return done('I cannot guarantee loads — we try our best, first load free. After that $250 per truck per week is paid Monday in advance, zero if zero loads are booked.','Guarantee + payment dono jawab','NO GUARANTEE + PAY','FAST_PATH');
        }
        if (/\bwhat'?s the fee\b/i.test(t) && /\bguarantee\b/i.test(t)) {
          return done('First load free, then $250 per truck per week, zero if zero loads are booked. I cannot guarantee loads, but I work all week to keep your truck loaded.','Fee + guarantee dono jawab','FEE + NO GUARANTEE','FAST_PATH');
        }
        if (/\bwho are you\b/i.test(t) && /\bcharge\b/i.test(t)) {
          return done('I am Ali Gohar with Gohar Dispatch. First load free, then $250 per truck per week, zero if zero loads are booked that week.','Naam + fee dono jawab','INTRO + FEE','FAST_PATH');
        }
        if (/\btry (?:me )?again next month\b|\bnext month when\b/i.test(t)) {
          this.carrierEnding = 'CALLBACK';
          this.facts.callback_requested_text = 'next month';
          return done('Understood — I will follow up next month, not before. I can email the details now so you have them ready.','Next month callback, tomorrow invent nahi','CALLBACK NEXT MONTH','FAST_PATH');
        }
        if (/\bpartner says yes\b|\bif my partner\b/i.test(t)) {
          this.carrierEnding = 'CALLBACK';
          return done('That works — talk to your partner tonight, I will send the details in writing and follow up tomorrow for your answer.','Partner conditional = callback, booked nahi','CALLBACK PARTNER','FAST_PATH');
        }
        if (/\bemail me the info\b[^.!?]{0,30}\bdo not call\b|\bdo not call me again\b[^.!?]{0,30}\bemail\b/i.test(t)) {
          this.carrierEnding = 'SEND_INFO';
          this.carrierOptedOut = false;
          this.facts.carrier_send_info_requested = true;
          this.facts.followup_opted_out = false;
          return done('Understood — email only, no calls. I will send the details from dispatchgohar@gmail.com and leave it with you.','Email only opt-out se jeet-ta hai','EMAIL ONLY','FAST_PATH');
        }
        if (/\btalking to my driver\b/i.test(t) && /\bsend (?:me )?(?:the )?info\b/i.test(t)) {
          this.carrierOptedOut = false;
          this.facts.followup_opted_out = false;
          this.carrierEnding = 'SEND_INFO';
          this.facts.carrier_send_info_requested = true;
          return done('No problem at all — I will email the details from dispatchgohar@gmail.com and follow up after you have seen them.','Opt-out driver ko tha, reversal samjho','SEND INFO','FAST_PATH');
        }
        const cbChange = t.match(/\b(?:make it|change that to|instead|actually)\b[^.!?]{0,30}\b(monday|tuesday|wednesday|thursday|friday|saturday|sunday)(?:\s+(morning|afternoon|evening))?\b/i);
        if (cbChange && /\bcall|make it|change|instead\b/i.test(t)) {
          const when = `${cbChange[1]}${cbChange[2] ? ' ' + cbChange[2] : ''}`;
          this.carrierEnding = 'CALLBACK';
          this.facts.callback_requested_text = when;
          this.facts.callback_due_text = when;
          return done(`Done — I will call you ${when} instead. I will also email the details from dispatchgohar@gmail.com.`,'Callback time change replace karo','CALLBACK CHANGED','FAST_PATH');
        }
      }
      // ---- BROKER direct questions / deal traps ----
      if (mode === 'BROKER' || this.initialCallMode === 'BROKER') {
        if (/\bload just got covered\b|\bcovered by another carrier\b|\bload is covered\b/i.test(t)) {
          this.loadCovered = true;
          return done('Understood, thanks for letting me know — please keep my number for the next one and call me anytime.','Covered load par counter nahi, polite close','LOAD COVERED','FAST_PATH');
        }
        if (/\bsend me an email with your info\b|\bemail with your info\b[^.!?]{0,40}\bthink\b/i.test(t)) {
          this.carrierEnding = 'CALLBACK';
          return done('I will email our info from dispatchgohar@gmail.com today, and follow up after you have had a chance to think it over.','Send info direction sahi, walked away nahi','SEND INFO','FAST_PATH');
        }
        if (/\bnet\s*30\b|\bquick ?pay\b/i.test(t) && /\bdoes that work\b|\bterms are\b/i.test(t)) {
          return done(`Net 30 and quick pay terms are noted for the carrier to approve in writing — the rate discussion stays at ${this.facts.last_counter_sent ? `$${this.facts.last_counter_sent.toLocaleString()} all-in from my side` : 'the number we were discussing'}, and I will confirm once the carrier approves the terms.`,'Payment terms accept, purani offer accept nahi','PAYMENT TERMS','FAST_PATH');
        }
        if (/\b(?:i can do your number|your counter works|your price works|booked at your (?:counter|price|number)|accept your counter)\b/i.test(t) && this.facts.last_counter_sent) {
          this.facts.agreed_rate_total = this.facts.last_counter_sent;
          this.facts.broker_offer_total = this.facts.last_counter_sent;
          return done(`Confirmed at $${this.facts.last_counter_sent.toLocaleString()} all-in, pending carrier paperwork in writing. Please send the rate confirmation to dispatchgohar@gmail.com.`,'Broker ne hamara counter accept kiya, wahi agreed','COUNTER ACCEPTED','FAST_PATH');
        }
        if (/\bmeet halfway\b|\bsplit the difference\b|\bhalfway number\b/i.test(t) && this.facts.last_counter_sent && rateNow2) {
          const half = Math.round(((this.facts.last_counter_sent + rateNow2) / 2) / 5) * 5;
          this.facts.agreed_rate_total = half;
          this.facts.broker_offer_total = half;
          return done(`Halfway works — $${half.toLocaleString()} all-in, pending carrier paperwork in writing. Please send the rate confirmation to dispatchgohar@gmail.com.`,'Halfway hisab karke agreed lock','HALFWAY AGREED','FAST_PATH');
        }
        const rcMismatch = t.match(/\brate confirmation sent\b[^.!?]{0,60}\$\s*([\d,]+)/i) || t.match(/\bit says \$\s*([\d,]+)\b[^.!?]{0,60}\bsign\b/i);
        if (rcMismatch && rateNow2) {
          const rcVal = Number(rcMismatch[1].replace(/,/g,''));
          if (rcVal && rcVal !== rateNow2) {
            return done(`Hold on — we agreed $${rateNow2.toLocaleString()} all-in, not $${rcVal.toLocaleString()}, and the rate confirmation must name the motor carrier, not Gohar Dispatch. Please correct it and resend.`,'Rate con mismatch flag, chup chaap sign nahi','RATE CON MISMATCH','FAST_PATH');
          }
        }
        if (/\bwhat have you got written down\b|\brun it back\b|\bsummarize everything\b|\bconfirm it all back\b/i.test(t)) {
          const notesJ = [...(this.facts.accessorial_notes||[]), ...(this.facts.load_notes||[])].join('; ');
          return done(`Readback: ${this.facts.origin_text || 'pickup'} to ${this.facts.destination_text || 'delivery'}${rateNow2 ? `, $${rateNow2.toLocaleString()} all-in` : ''}, pickup ${this.facts.pickup_time_us || 'as stated'}, delivery ${this.facts.delivery_time_us || 'as stated'}${notesJ ? `, ${notesJ}` : ''}. Please confirm that is correct.`,'Readback variant par poora deal','READBACK','FAST_PATH');
        }
        if (/\bguarantee\b[^.!?]{0,50}\b(?:truck|pickup|deliver|on time|there at)\b/i.test(t)) {
          return done('I cannot guarantee a time, but we will try our best, confirm the driver plan in writing, and update you right away if anything changes.','Guarantee honest jawab, counter repeat nahi','NO GUARANTEE','FAST_PATH');
        }
        if (/\bwhose name goes on the rate confirmation\b|\bname on the rate con/i.test(t)) {
          if (!this.store.getActiveProfile().carrier_name) this.lastMissingProfileFlag = 'MISSING PROFILE: Carrier legal name empty — Profile tab mein add karein';
          return done('The rate confirmation names the motor carrier, never Gohar Dispatch — I will confirm the exact carrier name in writing with the setup packet.','Rate con carrier ke naam','RATE CON NAME','FAST_PATH');
        }
        if (/\bdriver speak english\b/i.test(t)) {
          return done('I will confirm the driver details with my carrier in writing before booking, including communication for pickup and delivery updates.','Driver English invent nahi, writing confirm','DRIVER DETAIL','FAST_PATH');
        }
        if (/\bbroke down halfway\b|\bbreakdown.*how fast.*tell\b/i.test(t)) {
          return done('If anything happens on the road, I update you right away in writing with location, photos, and the recovery plan — you will not be chasing us.','Breakdown update waada process','BREAKDOWN PROCESS','FAST_PATH');
        }
        if (/\bbroker credit\b|\bdays to pay\b|\bhow fast do you pay\b/i.test(t)) {
          return done('Payment terms go through the carrier and factoring in writing before booking — I will confirm the exact terms with the setup packet so there is no surprise.','Credit/days pay writing confirm','PAYMENT TERMS','FAST_PATH');
        }
        if (/\bevery week\b[^.!?]{0,40}\b(?:five trucks|dedicated|cover this lane)\b|\bdedicated\b/i.test(t)) {
          return done('We can discuss weekly coverage after this first load — I will confirm carrier capacity in writing and never promise trucks we do not have.','Dedicated capacity invent nahi','CAPACITY','FAST_PATH');
        }
        if (/^\s*hello\?\s*(?:you there\?)?\s*$/i.test(t) || /\byou there\?\s*$/i.test(t)) {
          return done('Yes, I am here — please go ahead with the lane and rate.','Hello par counter nahi','HERE','FAST_PATH');
        }
        if (/\bhow are you today\b/i.test(t) && !rateNow2) {
          return done('I am doing well, thank you — what lane and rate do you have for us today?','Greeting ka jawab, good question nahi','GREETING','FAST_PATH');
        }
        if (/\bcarrier or a broker\b|\bdouble brokering\b/i.test(t)) {
          if (!this.store.getActiveProfile().carrier_name) this.lastMissingProfileFlag = 'MISSING PROFILE: Carrier legal name empty — Profile tab mein add karein';
          return done('I am with Gohar Dispatch, the dispatcher for the carrier, not a broker and not double brokering — the rate confirmation will name the motor carrier directly.','Dispatcher sach jawab, ilzaam nahi','DISPATCHER TRUTH','FAST_PATH');
        }
        if (/\bfuel is \$\s*([\d,]+) not \$\s*([\d,]+)\b/i.test(t)) {
          const fm = t.match(/\bfuel is \$\s*([\d,]+) not \$\s*([\d,]+)\b/i)!;
          const fuelNew = Number(fm[1].replace(/,/g,''));
          const fuelOld = Number(fm[2].replace(/,/g,''));
          const fuelBase = prevOfferBeforeThisTurn || this.facts.initial_offer_total || rateNow2;
          if (fuelBase && fuelNew > fuelOld && fuelBase > fuelNew) {
            const total = fuelBase - fuelOld + fuelNew;
            this.facts.agreed_rate_total = total;
            this.facts.broker_offer_total = total;
            return done(`Updated — new total is $${total.toLocaleString()} all-in with the corrected fuel, pending carrier paperwork in writing.`,'Fuel correction total hisab, component agreed nahi','FUEL CORRECTED','FAST_PATH');
          }
        }
      }
    }


    // 0) Pakistan-time and phone-number questions (broker/problem): answer
    // directly, never as a callback or a generic location line.
    if (this.facts.call_mode !== 'CARRIER_SALES' && this.isPakistanTimeQuestion(clean)) {
      const laneBit =
        this.facts.origin_text && this.facts.destination_text
          ? ` I am ready on your ${this.facts.origin_text} to ${this.facts.destination_text} load.`
          : ' I work full US hours on a US number.';
      return done(
        `It is ${this.pktTimeNowLabel()} in Pakistan right now.${laneBit}`,
        'Pakistan ka asal time batao + US hours, callback mat banao',
        'PAKISTAN TIME',
        'FAST_PATH'
      );
    }
    if (this.facts.call_mode !== 'CARRIER_SALES' && this.isPhoneNumberQuestion(clean)) {
      const phone = (profile.dispatch_phone || '').trim();
      if (!phone) {
        this.lastMissingProfileFlag = 'Dispatch phone missing in profile — Profile tab mein add karein';
      }
      const email = this.isPlaceholderEmail(profile.dispatch_email)
        ? 'dispatchgohar@gmail.com'
        : profile.dispatch_email;
      return done(
        phone
          ? `You can reach me at ${phone}, and my email is ${email}.`
          : `The best way to reach me is ${email}, and I work US hours on a US number.`,
        'Phone number sawal ka seedha jawab — callback request nahi hai, number invent mat karo',
        'PHONE NUMBER',
        'FAST_PATH'
      );
    }

    if (this.facts.call_mode === 'BROKER' && /\bwrong number\b|\bnobody by that name\b/i.test(clean)) {
      this.brokerWrongNumber='NOT_FIT';
      return done('Sorry about that, I will take this number off my list. Have a good day.', 'Wrong number — maafi, list se hatao', 'WRONG NUMBER', 'FAST_PATH');
    }
    if (this.facts.call_mode === 'BROKER' && /\byou have reached the voicemail\b|\bvoicemail of\b/i.test(clean)) {
      this.brokerWrongNumber='NO_ANSWER';
      return done('Hi, this is Ali Gohar with Gohar Dispatch calling about your load. Please call me back when you get this message.', 'Voicemail message chhodo', 'VOICEMAIL', 'FAST_PATH');
    }
    if (this.facts.call_mode === 'BROKER' && /\b(?:karachi|lahore|are you american|based in texas|hear an accent|your english)\b/i.test(clean)) {
      return done('I am based in Pakistan and work full US hours on a US number. I will keep it short and clear, and every rate and time gets read back before we close.', 'Pakistan honesty broker ko — accent par short clear', 'PAKISTAN HONEST', 'FAST_PATH');
    }
    if (this.facts.call_mode === 'BROKER' && /\b(?:what is your cut|your cut|percentage do you take|margin are you making|charge the truck|two fifty a week)\b/i.test(clean)) {
      return done('My fee is between me and my carrier and never comes out of your rate. The full agreed rate goes on the rate con to the carrier.', 'Fee broker ko mat batao — rate con full carrier ko', 'FEE DEFLECT', 'FAST_PATH');
    }
    if (this.facts.call_mode === 'BROKER' && /\bdouble broker(?:ing)? loads?\b|\bdo you double broker\b|are you the carrier yourself/i.test(clean)) {
      return done('I am a dispatcher working for the carrier, and I do not double broker loads. The rate confirmation goes directly in the motor carrier name.', 'Dispatcher sach — double broker kabhi nahi', 'DISPATCHER HONEST', 'FAST_PATH');
    }
    if ((this.facts.call_mode==='PROBLEM'||this.facts.call_mode==='EMERGENCY') && /\bwater over (?:the )?road\b|\bflood/i.test(clean) && /\bdrive through\b|\bcan he\b/i.test(clean)) {
      return done('Do not drive through flood water, park safely and wait for the road to clear. Send the exact location and I will update the broker in writing.', 'Flood: drive through kabhi nahi, safe park', 'PROBLEM: FLOOD HOLD', 'FAST_PATH');
    }
    // Broker reporting OUR driver late (broker mode): apologise, verify
    // exact location, commit an update time — never ask lane/miles/rate.
    if (this.facts.call_mode === 'BROKER' && /\b(?:your driver|driver)\b[^.!?]{0,50}\b(?:late|where is he|where is she)\b|\bshipper is threatening to cancel\b/i.test(clean)) {
      const dueMatch = clean.match(/\bcall (?:me|you) back in\s+((?:\d+|five|ten|fifteen|twenty|thirty)\s*(?:minutes?|mins?))\b/i);
      this.brokerLateCallback = dueMatch ? `in ${dueMatch[1].toLowerCase()}` : 'in fifteen minutes';
      this.stage = 'CALLBACK';
      this.facts.callback_requested_text = `update broker on late driver ${this.brokerLateCallback}`;
      this.facts.callback_due_text = this.brokerLateCallback;
      this.facts.problem_kind = 'LATE_DELAY';
      this.facts.report_problem_kind = 'LATE_DELAY';
      return done(
        `I am sorry about the delay — I am checking the driver's exact location right now and will call you back ${this.brokerLateCallback} with a verified update. Please tell the shipper we are on it and I will confirm in writing too.`,
        'Broker ka driver late hai — sorry, exact location verify, waqt par update, lane/rate mat poochho',
        'BROKER: DRIVER LATE — UPDATE PROMISED',
        'FAST_PATH'
      );
    }
    // Multi-load pitch: confirm which load first, rates never mixed.
    if (this.facts.call_mode === 'BROKER' && ex.multi_load) {
      const lane = this.facts.origin_text && this.facts.destination_text ? `${this.facts.origin_text} to ${this.facts.destination_text}` : 'the first load';
      return done(
        `I can look at ${lane} first — is that the urgent one you want me to cover? Please confirm that lane, miles, rate, and pickup so I do not mix the two loads.`,
        'Do loads hain — pehle wala confirm karo, rates/lanes mix mat karo',
        'BROKER: MULTI-LOAD — CONFIRM FIRST',
        'FAST_PATH'
      );
    }
    // Rate RANGE quoted ("$700 to $800" / "between seven hundred and
    // eight hundred"): never counter/book off a range — ask for one
    // exact firm number, naming the lane and both ends.
    if (this.facts.call_mode === 'BROKER' && ex.rate_range) {
      const lane =
        this.facts.origin_text && this.facts.destination_text
          ? ` for ${this.facts.origin_text} to ${this.facts.destination_text}`
          : '';
      return done(
        `Thank you — I need one exact firm rate, not a $${ex.rate_range.lo.toLocaleString()} to $${ex.rate_range.hi.toLocaleString()} range. What exact all-in number can your customer approve${lane}?`,
        `Range $${ex.rate_range.lo}-$${ex.rate_range.hi} firm nahi — exact number maango, range par book/counter nahi`,
        'BROKER: RATE RANGE — EXACT FIRM RATE',
        'FAST_PATH'
      );
    }
    // "What range are you looking for?" — answer with our number/lane,
    // never repeat the generic can't-make-it-work line.
    if (
      this.facts.call_mode === 'BROKER' &&
      /\b(?:what|which)\s+range\b|\brange\s+(?:are|were)\s+you\b|\byour\s+(?:price\s+)?range\b/i.test(clean)
    ) {
      const target = this.facts.target_counter_total ?? this.facts.last_counter_sent;
      const lane =
        this.facts.origin_text && this.facts.destination_text
          ? `${this.facts.origin_text} to ${this.facts.destination_text}`
          : 'this lane';
      const miles = this.facts.loaded_miles ? `, ${this.facts.loaded_miles} miles` : '';
      const offer = this.facts.broker_offer_total;
      const targetWithinCap = target && (!offer || target <= offer * 1.3);
      return done(
        targetWithinCap
          ? `For ${lane}${miles}, we need $${target!.toLocaleString()} all-in. Can your customer approve that exact number?`
          : offer
            ? `For ${lane}${miles}, your $${offer.toLocaleString()} offer is below our truck costs. What is the best exact all-in number your customer can approve?`
            : `For ${lane}${miles}, I need your best exact all-in number first. What can your customer approve?`,
        'Range sawal ka specific jawab — lane/miles/number ke saath, generic repeat nahi',
        'BROKER: RANGE QUESTION',
        'FAST_PATH'
      );
    }
    // Extra-stops update on an established lane: acknowledge the stops
    // specifically and keep the same lane/rate discussion — never the
    // two-loads line or a generic repeat.
    if (
      this.facts.call_mode === 'BROKER' &&
      /\b(?:extra\s+stops?|(?:first|second|third|one|two|three|four|\d+)\s+(?:extra\s+)?stops?|stops?\s+(?:in|at)\s+[A-Z][a-z])/i.test(clean) &&
      !this.isOptOutText(clean) &&
      !ex.total_rate &&
      this.facts.origin_text &&
      this.facts.destination_text &&
      !this.explicitAcceptance &&
      !this.conditionalAcceptance
    ) {
      const stopCities = clean.match(
        /\bstops?\s+(?:in|at)\s+([A-Z][A-Za-z]+(?:\s+[A-Z][A-Za-z]+){0,2}(?:\s+and\s+[A-Z][A-Za-z]+(?:\s+[A-Z][A-Za-z]+){0,2})?)/i
      );
      const offer = this.facts.broker_offer_total;
      return done(
        `Got it — ${stopCities ? `stop in ${stopCities[1].trim().replace(/\s+(?:before|on(?: the way)?|then|final).*$/i, '')} noted, ` : 'extra stops noted, '}same load ${this.facts.origin_text} to ${this.facts.destination_text}. ${offer ? `With the extra stop time, $${offer.toLocaleString()} will not work — what is the best all-in rate your customer can approve?` : 'What is the best all-in rate your customer can approve with the stops?'}`,
        'Stops update specific acknowledge karo — lane wahi, rate stops ke saath dobara poochho',
        'BROKER: EXTRA STOPS NOTED',
        'FAST_PATH'
      );
    }
    // Broker opt-out REVERSAL: acknowledge the change of mind by name
    // and go straight back to the load — never a generic counter repeat
    // and never WALKED_AWAY (outcome handled in finalize).
    if (
      this.facts.call_mode === 'BROKER' &&
      this.optOutReversedThisTurn &&
      !this.carrierOptedOut &&
      !/\bcall me (?:tomorrow|monday|tuesday|wednesday|thursday|friday|back)\b/i.test(clean)
    ) {
      const lane =
        this.facts.origin_text && this.facts.destination_text
          ? `${this.facts.origin_text} to ${this.facts.destination_text}`
          : null;
      const offer = ex.total_rate ?? this.facts.broker_offer_total;
      return done(
        lane && offer
          ? `No problem at all, thank you — I will keep you on our list. Back to your $${offer.toLocaleString()} offer on ${lane} — is it still open, and what is the best all-in rate your customer can approve?`
          : lane
            ? `No problem at all, thank you — I will keep you on our list. Back to the load, ${lane} — what does it pay all-in?`
            : `No problem at all, thank you — I will keep you on our list. What load do you have for my truck today?`,
        'Broker opt-out reversal — list par rakho, load par wapas specific sawal',
        'BROKER: OPT-OUT REVERSED',
        'FAST_PATH'
      );
    }
    // 1) CALLBACK REMINDER (broker calls; due time is the spoken due
    // day/time/timezone, never "now")
    const callbackText = this.parseCallbackText(clean) || ex.callback_request || '';
    if (callbackText && this.facts.call_mode !== 'CARRIER_SALES' && !this.explicitAcceptance &&
        !(ex.total_rate && ex.loaded_miles && ex.origin && ex.destination) &&
        !(/\b\d{3}[-. ]\d{3}[-. ]\d{4}\b/.test(clean) && !/\b(?:tomorrow|today|tonight|monday|tuesday|wednesday|thursday|friday|saturday|sunday|next week|morning|afternoon|evening)\b/i.test(clean))) {
      this.stage = 'CALLBACK';
      this.facts.callback_requested_text = callbackText;
      this.facts.callback_due_text = this.callbackDueRaw(callbackText);
      const tzWord = clean.match(/\b(eastern|central|mountain|pacific|ET|CT|MT|PT)\b/i)?.[1]?.toLowerCase();
      const tzMap: Record<string, [string, string]> = {
        eastern: ['America/New_York', 'ET'], et: ['America/New_York', 'ET'],
        central: ['America/Chicago', 'CT'], ct: ['America/Chicago', 'CT'],
        mountain: ['America/Denver', 'MT'], mt: ['America/Denver', 'MT'],
        pacific: ['America/Los_Angeles', 'PT'], pt: ['America/Los_Angeles', 'PT'],
      };
      const [usTz, usLabel] = (tzWord && tzMap[tzWord]) || [this.facts.pickup_tz_iana || 'America/Chicago', this.facts.pickup_tz_label || 'CT'];
      const due = formatUsAndPktTimes(this.facts.callback_due_text || 'tomorrow', usTz, usLabel, this.startedAt, 'Asia/Karachi');
      const reminder: CallbackReminder = {
        id: `cb-${Date.now()}`,
        call_id: this.sessionId,
        broker_name: this.facts.broker_name || 'Unknown Broker',
        broker_company: this.facts.broker_company || 'Unknown Company',
        lane: `${this.facts.origin_text || '?'} -> ${this.facts.destination_text || '?'}`,
        due_note: callbackText,
        due_us_time: due.us,
        due_pkt_time: due.pkt,
        status: 'PENDING',
        created_at_iso: new Date().toISOString(),
      };
      this.lastCallbackLogged = this.store.addCallback(reminder);
      return done(
        `Sounds good, I will call you back ${this.facts.callback_due_text}. Thank you, talk soon!`,
        `Callback reminder save ho gaya: ${callbackText} (${due.us} / ${due.pkt})`,
        'CALLBACK LOGGED',
        'FAST_PATH'
      );
    }

    // 1A) HONESTY RULE (Location question -> ALWAYS answer honestly, including combined Name/Company/Email/MC/Insurance!)
    if (ex.is_location_question && this.facts.call_mode !== 'CARRIER_SALES') {
      const dispName = this.store.getCarrierStore().dispatcher?.name || 'Ali Gohar';
      const dispCompany = this.store.getCarrierStore().dispatcher?.company || 'Gohar Dispatch';
      const hasIdentityAsk =
        ex.profile_requests.includes('DISPATCHER_NAME') || ex.profile_requests.includes('DISPATCHER_COMPANY');
      const weatherAck = !hasIdentityAsk && ex.off_topic_kind === 'WEATHER' ? " It's warm here!" : '';
      const loadFact =
        !hasIdentityAsk && !ex.profile_requests.length && this.facts.origin_text && this.facts.destination_text
          ? ` We're ready for your ${this.facts.origin_text} to ${this.facts.destination_text} run.`
          : '';
      const extraParts: string[] = [];
      if (ex.profile_requests.includes('DISPATCH_EXPERIENCE')) {
        extraParts.push(`I work US business hours with ${dispCompany} handling load search, negotiation, and packets`);
      }
      if (ex.profile_requests.includes('MC')) {
        if (this.plausibleMc(profile)) {
          extraParts.push(`our MC number is ${this.plausibleMc(profile)}`);
        } else {
          this.facts.mc_asked_not_given = true;
          this.lastMissingProfileFlag = 'MC missing in profile — Profile tab mein add karein';
          extraParts.push('I will confirm our MC number with my driver in sixty seconds');
        }
      }
      if (ex.profile_requests.includes('INSURANCE')) {
        const al = profile.insurance_auto_liability?.trim();
        const cargo = profile.insurance_cargo?.trim();
        if (al || cargo) {
          extraParts.push(`our COI covers ${al || 'auto liability'}${cargo ? ` and ${cargo}` : ''}`);
        } else {
          this.lastMissingProfileFlag = this.lastMissingProfileFlag || 'MISSING PROFILE: Auto Liability / Cargo limits empty — Profile tab mein update karein';
          extraParts.push('I will verify our cargo insurance limits right away');
        }
      }
      if (ex.profile_requests.includes('EMAIL')) {
        if (this.isPlaceholderEmail(profile.dispatch_email)) {
          this.lastMissingProfileFlag = this.lastMissingProfileFlag || 'Real email set karo — Profile tab mein dispatch email update karein!';
          extraParts.push('let me confirm our verified dispatch email right back in sixty seconds');
        } else {
          extraParts.push(`You can send the rate confirmation to ${profile.dispatch_email}`);
        }
      }
      const extraSentence = extraParts.length
        ? ` ${extraParts[0].charAt(0).toUpperCase()}${extraParts[0].slice(1)}${extraParts.length > 1 ? `, and ${extraParts.slice(1).join(', and ')}` : ''}.`
        : '';
      const bridge =
        extraParts.length > 0 || (ex.profile_requests.includes('EMAIL') && !this.facts.origin_market)
          ? ''
          : ` ${this.buildStageBridge()}`;
      const baseHonesty = hasIdentityAsk
        ? `I'm ${dispName} with ${dispCompany} — ${tmpl.honesty_location.say}`
        : tmpl.honesty_location.say;
      return done(
        `${baseHonesty}${weatherAck}${loadFact}${extraSentence}${bridge}`.replace(/\s+/g, ' ').trim(),
        `${hasIdentityAsk ? `${dispCompany} intro + ` : ''}${tmpl.honesty_location.why_ur} — sach aur simple jawab do`,
        'HONEST LOCATION',
        'FAST_PATH'
      );
    }

    // Fee deflect on established broker/problem call (no amount spoken).
    if (feeQuestionThisTurn && feeDeflectContext && this.facts.call_mode !== 'CARRIER_SALES') {
      if (this.facts.call_mode === 'PROBLEM' || this.facts.call_mode === 'EMERGENCY' || this.facts.problem_kind || this.facts.report_problem_kind) {
        return done(
          'I will put this problem update in writing for you right now with the verified facts. Dispatch billing is handled separately with the carrier and never changes this load.',
          'Problem call par fee sawal — carrier flip nahi, amount nahi, written update pehle',
          'PROBLEM: FEE DEFLECT — WRITTEN UPDATE',
          'FAST_PATH'
        );
      }
      return done(
        'The carrier pays dispatch separately, and it never changes your rate on this load. What is the best all-in rate your customer can approve?',
        'Broker fee sawal — carrier flip nahi, $250 leak nahi, rate par wapas',
        'BROKER: FEE DEFLECT',
        'FAST_PATH'
      );
    }

    // 1B) CARRIER SALES MODE & OBJECTION FLOW (Max 2 short simple sentences, every carrier Q answered <1s, zero catch-all stall)
    if (
      this.facts.call_mode === 'CARRIER_SALES' ||
      ((ex.is_fee_question || ex.carrier_objection === 'HAS_DISPATCHER') && this.facts.call_mode !== 'PROBLEM' && this.facts.call_mode !== 'EMERGENCY' && !ex.paperwork_topic && !ex.broker_problem_kind)
    ) {
      const cs = tmpl.carrier_sales || {};
      const nextDay = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
      const validCarrierEmail = !this.isPlaceholderEmail(profile.dispatch_email)
        ? profile.dispatch_email
        : 'dispatchgohar@gmail.com';
      const dispName = this.store.getCarrierStore().dispatcher?.name || 'Ali Gohar';
      const dispCompany = this.store.getCarrierStore().dispatcher?.company || 'Gohar Dispatch';

      if (ex.carrier_opted_out || this.carrierOptedOut) {
        return done(
          'Understood — I am taking your number off our call list right now. Have a safe haul!',
          'Carrier ne OPT-OUT maanga — turant STOP karo aur dobara call mat lagao',
          'CARRIER: OPTED OUT (STOP)',
          'FAST_PATH'
        );
      }

      // Are-you-a-broker / have-a-load-for-me: dispatcher, not a broker,
      // no own loads — search brokers, carrier approves rate first.
      if (/\b(?:are you (?:a )?broker|do you have a load for me|have a load for me right now|send (?:me )?(?:the )?load details)\b/i.test(clean)) {
        const wantsDetails = /\bsend (?:me )?(?:the )?load details\b/i.test(clean);
        if (wantsDetails) { this.carrierEnding = 'SEND_INFO'; this.facts.carrier_send_info_requested = true; }
        return done(
          wantsDetails
            ? 'I am a dispatcher, not a broker, so I do not have my own load to send — I will email our agreement and info instead. Once you approve, I search brokers and you approve every rate first.'
            : 'I am a dispatcher, not a broker, so I do not have my own loads — I search load boards and call brokers for your truck. You approve every rate before I book anything.',
          'Broker nahi, dispatcher hain — apna load nahi, brokers se dhoondhte hain, rate carrier approve karega',
          'CARRIER: NOT A BROKER — DISPATCHER',
          'FAST_PATH'
        );
      }
      // Spelled email capture: confirm exact address back + send-info.
      if ((ex.carrier_email || this.carrierEmail) && /\bsend\b|\bemail\b|\bat\b[^.!?]{0,40}\bdot\b/i.test(clean) && !/\bwhat(?:'s| is) your email\b/i.test(clean)) {
        this.facts.carrier_send_info_requested = !this.carrierNoEmail;
        if (!this.carrierEnding) this.carrierEnding = callbackText || ex.callback_request ? 'CALLBACK' : 'SEND_INFO';
        if (callbackText || ex.callback_request) {
          this.facts.callback_requested_text = callbackText || ex.callback_request || '';
          this.facts.callback_due_text = this.callbackDueRaw(this.facts.callback_requested_text);
        }
        return done(
          `Got it — I will send the one-page overview and agreement to ${this.carrierEmail} right now. Please check that inbox and tell me if it does not arrive.`,
          'Carrier ka spelled email note + exact address confirm karke agreement bhejo',
          'CARRIER: SEND INFO TO EMAIL',
          'FAST_PATH'
        );
      }
      // Spoken MC capture acknowledgement (report carries the number).
      if (ex.carrier_mc && /\bstart\b|\bsend\b|\bsign\b/i.test(clean)) {
        this.facts.carrier_send_info_requested = true;
        if (!this.carrierEnding) this.carrierEnding = 'SEND_INFO';
        return done(
          'Got it, I have your MC noted — I will email the agreement right away for you to sign. Send your COI and W-9 when ready and we can start.',
          'Spoken MC note ho gaya — agreement bhejo, COI/W-9 maango',
          'CARRIER: MC NOTED + SEND AGREEMENT',
          'FAST_PATH'
        );
      }
      const isConditionalOrQuestion =
        /\?|^(?:what|how|when|if|would|could|can|do)\b|\bif i (?:say|decide|start|agree)\b|\bin writing\b|\bsend\s+(?:me|it\s+over)\b|\bthink\s+(?:about|on)\s+it\b/i.test(
          clean
        );
      const isDeferredFollowup = Boolean(
        ex.callback_request ||
          callbackText ||
          ex.carrier_objection === 'SEND_INFO' ||
          ex.carrier_objection === 'NEED_TO_THINK'
      );
      if (isDeferredFollowup) {
        this.facts.carrier_trial_agreed = false;
        this.facts.broker_accepted = false;
      }

      const strongCommit =
        /\b(?:let'?s start|sign\s+(?:me\s+|us\s+)?up|start monday|you have a deal|we have a deal|onboard\s+(?:us|me)|we want to start|i want to start|let'?s do it)\b/i.test(
          clean
        );
      const explicitStartCommit =
        (/\b(?:yes|yeah|sure|ok|okay|alright|let'?s|let\s+us)\b.*\b(?:start|begin|do\s+it|try\s+(?:a|one|the)?\s*(?:free\s+)?(?:first\s+)?(?:load|week)(?:\s+trial)?|try\s+the\s+free\s+load|do\s+the\s+(?:free\s+)?first\s+load|sign\s+(?:me\s+|us\s+)?up|go\s+ahead|monday|onboard\s+(?:us|me)|i\s+agree|we\s+agree)\b/i.test(
          clean
        ) ||
          /\b(?:i'?m\s+in|we'?re\s+in|book\s+my\s+truck|let'?s\s+get\s+started|one\s+(?:load|week)\s+trial\s+works|you have a deal|we have a deal|sign\s+(?:me\s+|us\s+)?up|onboard\s+(?:us|me))\b/i.test(
            clean
          )) &&
        // A docs question after a clear yes ("Yes, we want to start.
        // What do you need from me?") is a commit, not a conditional.
        (!isConditionalOrQuestion ||
          strongCommit ||
          /\bwhat do you need from (?:me|us)\b/i.test(clean)) &&
        // Hypothetical soft-yes ("If I say yes, Monday, what do you
        // need from me?") is a question, never a commit.
        !/\bif i (?:say|decide|start|agree|sign)\b/i.test(clean) &&
        (!isDeferredFollowup || strongCommit || /\btry\b[^.!?]{0,30}\bfree first load\b/i.test(clean)) &&
        !this.hasNegatedDeal(clean) &&
        !/\b(?:not starting|not signing|don'?t sign (?:me|us) up|do not sign (?:me|us) up|let'?s not|maybe later|not monday|not yet|hold off|no deal|not a deal)\b/i.test(clean) &&
        // Fee negotiation is not a commit: "Do $150 a week and we have
        // a deal" must hold $250, never book at the wrong fee.
        !/\btoo much\b/i.test(clean) &&
        !/\$\s*(?!250\b)\d/i.test(clean) &&
        (ex.carrier_objection !== 'SEND_INFO' || strongCommit || /\btry\b[^.!?]{0,30}\bfree first load\b/i.test(clean)) &&
        ex.carrier_objection !== 'NEED_TO_THINK' &&
        (!ex.callback_request || /\btry\b[^.!?]{0,30}\bfree first load\b/i.test(clean)) &&
        (!callbackText || /\btry\b[^.!?]{0,30}\bfree first load\b/i.test(clean)) &&
        !ex.profile_requests.includes('EMAIL');

      // Scope-B carrier intercepts: Pakistan time, phone number, payment
      // methods, fee traps, channel instructions, positive cities and
      // unresolved-problem screening are answered directly here, before
      // send-info/think/topic handlers can misread them. An explicit
      // start commit in the same turn still wins.
      if (!explicitStartCommit) {
        const wantsSendInfo =
          ex.carrier_objection === 'SEND_INFO' ||
          /\bsend\s+(?:me\s+)?(?:the\s+)?(?:info|details|agreement|packet)\b|\bemail\s+me\s+(?:the\s+)?(?:info|details|agreement)\b/i.test(clean);
        const dueRaw = callbackText || ex.callback_request
          ? this.callbackDueRaw(callbackText || ex.callback_request || '')
          : '';
        const applyEnding = () => {
          this.facts.carrier_trial_agreed = false;
          if (this.carrierNoCall) {
            this.carrierEnding = 'SEND_INFO';
            this.facts.carrier_send_info_requested = true;
            this.facts.callback_requested_text = '';
            this.facts.callback_due_text = '';
          } else if (callbackText || ex.callback_request) {
            this.carrierEnding = 'CALLBACK';
            this.stage = 'CALLBACK';
            this.facts.callback_requested_text = callbackText || ex.callback_request || '';
            this.facts.callback_due_text = dueRaw;
            if (wantsSendInfo && !this.carrierNoEmail) this.facts.carrier_send_info_requested = true;
          } else if (wantsSendInfo && !this.carrierNoEmail) {
            this.carrierEnding = 'SEND_INFO';
            this.facts.carrier_send_info_requested = true;
          } else if (this.carrierNoEmail) {
            this.carrierEnding = 'CALLBACK';
            this.facts.carrier_send_info_requested = false;
            if (!this.facts.callback_requested_text) this.facts.callback_requested_text = 'tomorrow';
            if (!this.facts.callback_due_text) this.facts.callback_due_text = 'tomorrow';
          } else {
            this.carrierEnding = 'CALLBACK';
          }
        };
        const closingSecond = (fallback: string): string => {
          if (this.carrierNoCall) return 'I will email the details and will not call you back.';
          if (this.carrierNoEmail && dueRaw) return `No email — I will call you back ${dueRaw}.`;
          if (wantsSendInfo && !this.carrierNoEmail) return 'I will email the one-page overview and agreement right now.';
          if (dueRaw) return `I will follow up ${dueRaw}.`;
          if (this.carrierNoEmail) return 'I will not email you.';
          return fallback;
        };

        if (this.isPakistanTimeQuestion(clean)) {
          return done(
            `It is ${this.pktTimeNowLabel()} in Pakistan right now. I am based in Pakistan and work full US hours on a US number.`,
            'Pakistan ka asal time batao + US hours',
            'CARRIER: PAKISTAN TIME',
            'FAST_PATH'
          );
        }
        if (this.isPhoneNumberQuestion(clean)) {
          const phone = (profile.dispatch_phone || '').trim();
          if (!phone) {
            this.lastMissingProfileFlag = 'Dispatch phone missing in profile — Profile tab mein add karein';
          }
          return done(
            phone
              ? `You can reach me at ${phone}, and my email is ${validCarrierEmail}.`
              : `The best way to reach me is ${validCarrierEmail}, and I work US hours on a US number.`,
            'Phone number sawal ka seedha jawab — callback request nahi hai, number invent mat karo',
            'CARRIER: PHONE NUMBER',
            'FAST_PATH'
          );
        }

        // Wrong number / voicemail / retiring / soft deferral / channels /
        // callback timing / fee negotiation / legality / experience.
        if (/\bwrong number\b|\bno one by that name\b|\bnot a carrier\b/i.test(clean)) {
          this.carrierNotFitReason = 'Wrong number — do not call again';
          return done('I am sorry for the trouble — I will remove this number right away. Thank you for letting me know, have a good day!',
            'Wrong number: sorry bolo, number remove karo, dobara call nahi', 'CARRIER: WRONG NUMBER', 'FAST_PATH');
        }
        if (/\bvoicemail\b|\bleave a message\b|\bafter the beep\b/i.test(clean)) {
          this.carrierNoAnswerReason = 'Voicemail — leave short message, follow up once';
          return done('Hi, this is Ali Gohar with Gohar Dispatch, we help carriers find loads with the first load free. Please call me back at your convenience, thank you and drive safe!',
            'Voicemail: short message chhodo, carrier invent mat karo', 'CARRIER: VOICEMAIL', 'FAST_PATH');
        }
        if (/\bretiring\b|\bselling (?:my|the|all) trucks\b|\bclosing (?:the )?business\b|\bgetting out of trucking\b/i.test(clean)) {
          this.carrierNotFitReason = 'Retiring / selling trucks — not a fit';
          return done('I understand, and I wish you the very best in retirement. Thank you for your time, and take care!',
            'Retiring carrier NOT_FIT — warm goodbye, callback list nahi', 'CARRIER: RETIRING — NOT FIT', 'FAST_PATH');
        }
        if (/\bnot interested right now\b|\bbusy this (?:month|week)\b/i.test(clean)) {
          this.carrierEnding = 'CALLBACK';
          this.stage = 'CALLBACK';
          this.facts.callback_requested_text = 'call back next month';
          this.facts.callback_due_text = 'next month';
          return done('No problem at all, I respect that you are busy right now. I will check back next month, and feel free to reach out sooner anytime!',
            'Soft not interested: permanent opt-out nahi, next month warm callback', 'CARRIER: SOFT DEFER — CALLBACK', 'FAST_PATH');
        }
        const channelM = clean.match(/\b(?:send|text|message|mail)\b[^.!?]{0,40}?\b(whatsapp|text|mail|agreement|details|info)\b|\b(whatsapp|text me|by mail|in the mail|mail me)\b/i);
        if (channelM && /\b(?:whatsapp|text me|mail me|by mail|in the mail|send (?:it )?(?:by|via) (?:text|whatsapp|mail))\b/i.test(clean)) {
          const ch = /whatsapp/i.test(clean) ? 'WhatsApp' : /\bmail\b/i.test(clean) && !/email/i.test(clean) ? 'mail' : 'text';
          this.carrierChannel = ch;
          this.carrierEnding = 'SEND_INFO';
          this.facts.carrier_send_info_requested = true;
          if (/\b(?:do not call|don'?t call|no phone calls|no calls)\b/i.test(clean)) this.carrierNoCall = true;
          return done(`Understood — I will send the details by ${ch}${this.carrierNoCall ? ' and will not call you' : ''}. Thank you for your time, drive safe!`,
            `Channel respect: ${ch} par bhejo, call instruction follow karo`, `CARRIER: SEND VIA ${ch.toUpperCase()}`, 'FAST_PATH');
        }
        const cbWhen = clean.match(/\bcall\s+(?:me\s+)?(?:back\s+)?(in\s+(?:two|2|three|3|four|4)\s+weeks?|on\s+the\s+\d{1,2}(?:st|nd|rd|th)|in\s+(?:january|february|march|april|may|june|july|august|september|october|november|december))\b/i);
        if (cbWhen) {
          this.carrierEnding = 'CALLBACK';
          this.stage = 'CALLBACK';
          this.facts.callback_requested_text = `call back ${cbWhen[1].toLowerCase()}`;
          this.facts.callback_due_text = cbWhen[1].toLowerCase();
          return done(`Sounds good, I will call you back ${cbWhen[1].toLowerCase()}. Thank you for your time, drive safe!`,
            'Callback timing exact note karo — tomorrow invent mat karo', 'CARRIER: CALLBACK TIMING', 'FAST_PATH');
        }
        if (/\b\$?\s*(?:150|100|200)\s*(?:a|per)?\s*week\b[^.!?]{0,40}?\bdeal\b|\btoo much\b[^.!?]{0,40}?\bdo\s+\$?\s*\d+/i.test(clean)) {
          this.facts.carrier_fee_discussed = 'First load free; $250/truck/week (Monday advance, $0 if 0 loads booked)';
          applyEnding();
          return done('I respect that, but our fee stays $250 per truck per week after the free first load, paid Monday in advance. Zero loads booked that week means zero fee, so the free load lets you judge the work first.',
            'Fee negotiation: $250 hold karo, discount promise mat karo', 'CARRIER: FEE HOLD $250', 'FAST_PATH');
        }
        if (/\bis this legal\b|\bown mc\b|\byour own mc\b|\bdispatcher mc\b/i.test(clean)) {
          applyEnding();
          return done('As a dispatcher I do not have my own MC — I work under your carrier authority with a signed dispatch agreement, and rate cons stay in your name. You approve every rate before I book anything.',
            'Legality/MC: dispatcher ka apna MC nahi, carrier authority + agreement', 'CARRIER: LEGALITY / NO OWN MC', 'FAST_PATH');
        }
        if (/\bhow (?:long|much experience)\b|\byour experience\b|\bexperience do you have\b/i.test(clean)) {
          applyEnding();
          return done('I will not invent years for you — I handle load search, negotiation, and paperwork full US hours, and the first load is free so you can judge my work. You approve every rate before I book anything.',
            'Experience: saal invent mat karo, free first load se judge karo', 'CARRIER: EXPERIENCE HONEST', 'FAST_PATH');
        }

        // Payment methods: Zelle in any phrasing gets the honest Pakistan
        // line; PayPal/card/check/factoring-deduct are answered without
        // promising a rail, and never book the carrier.
        const factoringDeduct =
          /\bfactoring\b[^.!?]{0,50}\b(?:deduct|take|withhold|subtract)\b|\bdeduct\b[^.!?]{0,40}\b(?:fee|settlement)\b/i.test(clean);
        const zelleMention = /\b(?:zelle|zale)\b/i.test(clean) &&
          !/\b(?:don'?t|do\s+not|no|not|never)\b[^.!?]{0,24}\b(?:zelle|zale)\b/i.test(clean);
        const paypalMention = /\bpaypal\b/i.test(clean);
        const cardMention = /\b(?:credit\s+card|debit\s+card|card\s+payments?|pay\s+by\s+card|take\s+(?:a\s+)?card)\b/i.test(clean);
        const checkMention = /\b(?:pay\s+by\s+(?:check|cheque)|mail\s+(?:you\s+)?a\s+check|take\s+(?:a\s+)?check|by\s+check\s+only|check\s+only)\b/i.test(clean);
        const otherRail = clean.match(/\b(wise|venmo|cash ?app|ach|wire|bank\s+transfer)\b/i)?.[1]?.toLowerCase();
        if (factoringDeduct || zelleMention || paypalMention || cardMention || checkMention || otherRail) {
          this.facts.carrier_fee_discussed = 'First load free; $250/truck/week (Monday advance, $0 if 0 loads booked)';
          applyEnding();
          if (factoringDeduct) {
            return done(
              'No, factoring does not deduct my fee — rate cons stay in your name and factoring pays you directly. My $250 per truck weekly fee is separate, due Monday in advance after the free first load.',
              'Factoring fee nahi kaatti — rate con carrier name mein, fee alag Monday advance',
              'CARRIER: FACTORING NO DEDUCT',
              'FAST_PATH'
            );
          }
          if (zelleMention) {
            return done(
              `I am in Pakistan, so Zelle cannot come directly to me — I will put exact invoice payment details in writing before any fee is due. ${closingSecond('No payment before your free first load, shall I email the agreement today?')}`,
              'Zelle honest Pakistan line — Zelle promise mat karo, details writing mein',
              'CARRIER: ZELLE HONEST',
              'FAST_PATH'
            );
          }
          const methodLabel = /cash ?app/i.test(clean) && /venmo/i.test(clean) ? 'CashApp or Venmo' : paypalMention ? 'PayPal' : cardMention ? 'card' : checkMention ? 'check' : otherRail ? otherRail.replace(/cash ?app/i, 'CashApp').replace(/venmo/i, 'Venmo') : 'that method';
          return done(
            `I cannot promise ${methodLabel} payment here, so exact payment details go in writing on the invoice before any fee is due. ${closingSecond('No payment before your free first load, and the fee is due Monday in advance.')}`,
            'Payment method promise mat karo — exact details writing mein, Monday advance',
            'CARRIER: PAYMENT METHOD',
            'FAST_PATH'
          );
        }

        const trap = this.feeTrapAnswer(clean);
        if (trap) {
          this.facts.carrier_fee_discussed = 'First load free; $250/truck/week (Monday advance, $0 if 0 loads booked)';
          applyEnding();
          return done(
            `${trap} ${closingSecond('Zero loads booked that week means zero fee.')}`,
            'Fee trap correction: pehla load free, $250/truck/week, Monday advance, full worked week',
            'CARRIER: FEE CORRECTION',
            'FAST_PATH'
          );
        }

        // Channel instructions in this turn.
        const contactInstruction =
          /\b(?:no\s+emails?(?:\s+please)?|don'?t\s+email\s+me|do\s+not\s+email\s+me|not\s+by\s+email|don'?t\s+call\s+me\s+back|do\s+not\s+call\s+me\s+back|no\s+calls?\s+please|email\s+only|only\s+(?:by\s+)?email|just\s+email\s+me)\b/i.test(clean) &&
          !this.isFeeQuestionText(clean, ex);
        if (contactInstruction) {
          applyEnding();
          const say = this.carrierNoCall
            ? 'Understood — email only, I will email the details and will not call you back. Thank you for your time, drive safe!'
            : `Understood — no email, I will call you back ${dueRaw || 'tomorrow'}. Thank you for your time, drive safe!`;
          return done(
            say,
            'Channel instruction respect karo: no-email par call, no-call par sirf email',
            this.carrierNoCall ? 'CARRIER: EMAIL ONLY' : 'CARRIER: NO EMAIL CALLBACK',
            'FAST_PATH'
          );
        }

        // Unresolved-problem screening: we keep chasing until resolved.
        if (this.isProblemUnresolvedText(clean) && /\?|\bwhat\s+if\b|\bdo\s+you\b/i.test(clean)) {
          applyEnding();
          return done(
            'Yes, I keep chasing the broker in writing and updating you until the problem is actually resolved. I never mark it resolved before it really is.',
            'Unresolved problem par chase jaari — resolved sirf jab asal mein resolved ho',
            'CARRIER: PROBLEM CHASE',
            'FAST_PATH'
          );
        }

        // Positive cities: acknowledge, never invent a no-go. A send-info
        // or callback in the same breath is confirmed in sentence two.
        const positivePlaces = findPositivePlaces(clean);
        if (
          positivePlaces.length > 0 &&
          !/\?/.test(clean) &&
          ex.carrier_objection !== 'NEED_TO_THINK' &&
          !ex.is_broker_goodbye
        ) {
          applyEnding();
          return done(
            `Perfect — ${positivePlaces.join(' and ')} ${positivePlaces.length > 1 ? 'are' : 'is'} fine, and I will pitch those lanes for your trucks. ${closingSecond('I will only pass on places you actually rule out.')}`,
            'Positive city note karo — no-go invent mat karo',
            'CARRIER: POSITIVE LANES',
            'FAST_PATH'
          );
        }

        // Opt-out reversal acknowledgement: never answer a change of mind
        // with a discovery question or an opt-out line.
        if (this.isOptOutRevokeText(clean) && /\b(?:don'?t\s+(?:take|remove|stop)|do\s+not\s+(?:take|remove|stop)|changed\s+my\s+mind|never\s+mind|not\s+telling\s+you\s+to\s+stop|keep\s+calling)\b/i.test(clean)) {
          applyEnding();
          return done(
            `No problem at all, thank you — I will keep you on our list. ${closingSecond('Shall I email the one-page overview and agreement today?')}`,
            'Opt-out reversal accept karo — list par rakho, send/callback confirm karo',
            'CARRIER: OPT-OUT REVERSED',
            'FAST_PATH'
          );
        }
      }

      if (this.facts.call_mode === 'CARRIER_SALES' && explicitStartCommit) {
        this.carrierEnding = null;
        this.facts.carrier_trial_agreed = true;
        this.facts.broker_accepted = true;
        this.advanceStage('CLOSING');
        this.store.upsertCarrierLead({
          id: `lead-${this.sessionId}`,
          call_id: this.sessionId,
          carrier_name: this.facts.carrier_lead_company || 'Trial Carrier',
          owner_name: this.facts.carrier_lead_name || 'Owner-Op',
          objection_topic: 'TRIAL_AGREED',
          sms_permission: Boolean(this.facts.carrier_sms_permission),
          trial_agreed: true,
          cadence_day: 0,
          next_touch_date: nextDay,
          status: 'CONVERTED',
          notes: `Carrier start/trial agreed: ${clean}`,
          created_at_iso: new Date().toISOString(),
        });
        // Specific closing SAY: who, what deal, what happens next —
        // never a generic awesome/email line.
        const firstName = (this.facts.carrier_lead_name || '').split(' ')[0];
        const company = this.facts.carrier_lead_company || '';
        const who = firstName && company
          ? `${firstName}, ${company} is in`
          : company
            ? `${company} is in`
            : firstName
              ? `${firstName}, you are in`
              : 'You are in';
        const startDay = /\bmonday\b/i.test(clean) ? 'start Monday' : 'get started';
        return done(
          this.carrierNoEmail
            ? `Perfect — ${who}: first load free, then $250 per truck per week. I will not email you; please send your MC, COI, and W-9 so we can ${startDay}.`
            : `Perfect — ${who}: first load free, then $250 per truck per week. I will email the one-page agreement now; please send your MC, COI, and W-9 so we can ${startDay}.`,
          'Carrier trial pakka — naam/company, free first load, $250/wk, agreement + MC/COI/W-9 specific bolo',
          'CARRIER TRIAL BOOKED',
          'FAST_PATH'
        );
      }

      // Closing turn: a goodbye must get a warm closing answer, never a
      // discovery question or a bare email line. Send-info / think /
      // callback in the same breath still sets CALLBACK + next step.
      if (ex.is_broker_goodbye && !/\?/.test(clean)) {
        const wantsInfo =
          ex.carrier_objection === 'SEND_INFO' ||
          /\bsend\s+(?:me\s+)?(?:the\s+)?(?:info|details|agreement|packet)\b/i.test(clean);
        const wantsCallback =
          ex.carrier_objection === 'NEED_TO_THINK' || Boolean(ex.callback_request) || Boolean(callbackText);
        if (wantsInfo || wantsCallback) {
          this.stage = 'CALLBACK';
          this.facts.carrier_trial_agreed = false;
          if (wantsInfo && !this.carrierNoEmail) this.facts.carrier_send_info_requested = true;
          if (this.carrierNoEmail) this.facts.carrier_send_info_requested = false;
          this.facts.callback_requested_text = this.carrierNoCall
            ? ''
            : callbackText ||
              ex.callback_request ||
              (this.facts.callback_requested_text &&
              !/send \$250/i.test(this.facts.callback_requested_text)
                ? this.facts.callback_requested_text
                : wantsInfo
                  ? 'tomorrow'
                  : 'after carrier thinks it over');
          if (this.carrierNoCall) {
            this.carrierEnding = 'SEND_INFO';
            this.facts.callback_due_text = '';
          } else if (callbackText || ex.callback_request) {
            this.facts.callback_due_text = this.callbackDueRaw(callbackText || ex.callback_request || '');
          }
        }
        const dueGoodbye = callbackText || ex.callback_request
          ? this.callbackDueRaw(callbackText || ex.callback_request || '')
          : '';
        const say = this.carrierNoCall
          ? 'Sounds good — I will email the info and agreement and will not call you back. Thank you for your time, drive safe!'
          : this.carrierNoEmail && (wantsInfo || wantsCallback)
            ? `Sounds good — no email, I will call you back ${dueGoodbye || 'tomorrow'}. Thank you for your time, drive safe!`
            : wantsInfo
              ? `Sounds good — I will email the info and agreement from ${validCarrierEmail} and follow up ${dueGoodbye || 'tomorrow'}. Thank you for your time, drive safe!`
              : wantsCallback
                ? 'No problem at all — take your time and I will follow up as planned. Thank you for your time, drive safe!'
                : 'Thank you for your time today — feel free to reach out anytime. Drive safe!';
        return done(
          say,
          'Carrier goodbye closing: warm jawab + send-info/callback set, discovery sawal nahi',
          wantsInfo
            ? 'CARRIER: SEND INFO + WARM GOODBYE'
            : wantsCallback
              ? 'CARRIER: CALLBACK + WARM GOODBYE'
              : 'WARM GOODBYE',
          'FAST_PATH'
        );
      }

      if (ex.carrier_objection === 'HAS_DISPATCHER') {
        this.pendingSilenceBanner = 'CHUP RAHO — carrier ko bolne do (7s)';
        this.store.upsertCarrierLead({
          id: `lead-${this.sessionId}`,
          call_id: this.sessionId,
          carrier_name: this.facts.carrier_lead_company || 'Prospect Carrier',
          owner_name: this.facts.carrier_lead_name || 'Owner-Op',
          objection_topic: 'HAS_DISPATCHER',
          sms_permission: Boolean(this.facts.carrier_sms_permission),
          trial_agreed: false,
          cadence_day: 30,
          next_touch_date: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10),
          status: 'ACTIVE',
          notes: `Backup positioning after incumbent check: ${clean}`,
          created_at_iso: new Date().toISOString(),
        });
        return done(
          cs.has_dispatcher || "That's great that you already have help. How is it going with them on rates and empty miles right now?",
          cs.has_dispatcher_why_ur || 'Incumbent ki burai mat karo — backup option open rakho aur CHUP RAHO',
          'CARRIER: VALIDATE + LISTEN',
          'FAST_PATH'
        );
      }

      if (ex.carrier_objection === 'SEND_INFO') {
        this.stage = 'CALLBACK';
        this.facts.carrier_send_info_requested = !this.carrierNoEmail;
        this.facts.carrier_trial_agreed = false;
        this.facts.callback_requested_text = this.carrierNoCall
          ? ''
          : callbackText || ex.callback_request || this.facts.callback_requested_text || 'tomorrow';
        if (callbackText || ex.callback_request) {
          this.facts.callback_due_text = this.callbackDueRaw(callbackText || ex.callback_request || '');
        }
        if (this.carrierNoCall) {
          this.carrierEnding = 'SEND_INFO';
          this.facts.callback_due_text = '';
        }
        this.store.upsertCarrierLead({
          id: `lead-${this.sessionId}`,
          call_id: this.sessionId,
          carrier_name: this.facts.carrier_lead_company || this.facts.carrier_home_base || 'Carrier Prospect',
          owner_name: this.facts.carrier_lead_name || this.facts.broker_name || 'Owner-Op',
          objection_topic: (this.facts.carrier_objections || ['Send Info']).join(', '),
          sms_permission: Boolean(this.facts.carrier_sms_permission),
          trial_agreed: false,
          cadence_day: 1,
          next_touch_date: nextDay,
          status: 'ACTIVE',
          notes: `Send-info & follow-up: ${clean}`,
          created_at_iso: new Date().toISOString(),
        });
        const dueSend = callbackText || ex.callback_request
          ? this.callbackDueRaw(callbackText || ex.callback_request || '')
          : 'tomorrow';
        const emailAck = ex.profile_requests.includes('EMAIL')
          ? `You can email me at ${validCarrierEmail}.`
          : `I'll send it from ${validCarrierEmail} and follow up ${dueSend}.`;
        const trapPrefix = this.feeTrapAnswer(clean);
        const feePrefix = trapPrefix
          ? `${trapPrefix} `
          : this.isFeeQuestionText(evalText, ex)
            ? 'First load is free, then $250 per truck per week with zero fee if zero loads book. '
            : '';
        if (this.carrierNoEmail) {
          return done(
            `${feePrefix}Understood — no email, I will call you back ${dueSend}.`,
            'No-email respect karo — info email mat karo, callback set karo',
            'CARRIER: NO EMAIL CALLBACK',
            'FAST_PATH'
          );
        }
        if (this.carrierNoCall) {
          return done(
            `${feePrefix}Sure — I will email our one-page overview and agreement right now and will not call you back.`,
            'No-call respect karo — sirf email, callback nahi',
            'CARRIER: EMAIL ONLY',
            'FAST_PATH'
          );
        }
        return done(
          feePrefix
            ? `${feePrefix}I will email our one-page overview and agreement right now.`
            : `Sure — I will email our one-page overview and agreement right now. ${emailAck}`,
          'Info/agreement bhejo aur kal ka follow-up set karo (CALLBACK)',
          'CARRIER: SEND INFO + CALLBACK',
          'FAST_PATH'
        );
      }

      if (ex.carrier_objection === 'NEED_TO_THINK' || ex.callback_request || callbackText) {
        this.stage = 'CALLBACK';
        this.facts.carrier_trial_agreed = false;
        this.facts.callback_requested_text = this.carrierNoCall
          ? ''
          : callbackText || ex.callback_request || 'Follow up after carrier thinks it over';
        this.facts.callback_due_text = this.carrierNoCall
          ? ''
          : callbackText || ex.callback_request
            ? this.callbackDueRaw(callbackText || ex.callback_request || '')
            : this.facts.callback_due_text;
        if (this.carrierNoCall) {
          this.carrierEnding = 'SEND_INFO';
          this.facts.carrier_send_info_requested = true;
        }
        if (this.carrierNoEmail) this.facts.carrier_send_info_requested = false;
        if (callbackText) {
          const tzWord = clean.match(/\b(eastern|central|mountain|pacific|ET|CT|MT|PT)\b/i)?.[1]?.toLowerCase();
          const tzMap: Record<string, [string, string]> = {
            eastern: ['America/New_York', 'ET'], et: ['America/New_York', 'ET'],
            central: ['America/Chicago', 'CT'], ct: ['America/Chicago', 'CT'],
            mountain: ['America/Denver', 'MT'], mt: ['America/Denver', 'MT'],
            pacific: ['America/Los_Angeles', 'PT'], pt: ['America/Los_Angeles', 'PT'],
          };
          const [usTz, usLabel] = (tzWord && tzMap[tzWord]) || ['America/Chicago', 'CT'];
          const due = formatUsAndPktTimes(this.facts.callback_due_text || 'tomorrow', usTz, usLabel, this.startedAt, 'Asia/Karachi');
          this.lastCallbackLogged = this.store.addCallback({
            id: `cb-${Date.now()}`,
            call_id: this.sessionId,
            broker_name: this.facts.carrier_lead_name || this.facts.broker_name || 'Carrier Prospect',
            broker_company: this.facts.carrier_lead_company || this.facts.broker_company || 'Carrier',
            lane: 'Carrier follow-up',
            due_note: callbackText,
            due_us_time: due.us,
            due_pkt_time: due.pkt,
            status: 'PENDING',
            created_at_iso: new Date().toISOString(),
          });
        }
        this.store.upsertCarrierLead({
          id: `lead-${this.sessionId}`,
          call_id: this.sessionId,
          carrier_name: this.facts.carrier_lead_company || this.facts.carrier_home_base || 'Carrier Prospect',
          owner_name: this.facts.carrier_lead_name || this.facts.broker_name || 'Owner-Op',
          objection_topic: (this.facts.carrier_objections || ['Think On It']).join(', '),
          sms_permission: Boolean(this.facts.carrier_sms_permission),
          trial_agreed: false,
          cadence_day: 1,
          next_touch_date: nextDay,
          status: 'ACTIVE',
          notes: `Follow-up requested: ${clean}`,
          created_at_iso: new Date().toISOString(),
        });
        return done(
          this.carrierNoCall
            ? 'No problem at all — take your time, I will email the details and will not call you back.'
            : callbackText || ex.callback_request
              ? this.carrierNoEmail
                ? `No problem at all — take your time and I will call you back ${this.callbackDueRaw(callbackText || ex.callback_request || '')}. No email from me.`
                : `No problem at all — take your time and I will follow up ${this.callbackDueRaw(callbackText || ex.callback_request || '')}. You can email me at ${validCarrierEmail}.`
              : "No problem — take your time and talk it over. What is the main thing you want to be sure about?",
          'Pressure mat dalo — follow-up set karo aur CALLBACK report banao',
          this.carrierNoCall ? 'CARRIER: EMAIL ONLY' : 'CARRIER: FOLLOW-UP CALLBACK',
          'FAST_PATH'
        );
      }

      if (ex.carrier_objection === 'BAD_WINDOW') {
        return done(
          'Sorry to catch you on the road — is morning 7 to 9 AM or afternoon 4 to 7 PM better for two minutes?',
          'Carrier driving/busy hai — 7-9 AM ya 4-7 PM window fix karo',
          'CARRIER: CALLBACK WINDOW',
          'FAST_PATH'
        );
      }

      // Fee questions: plain, per-truck, and partial-week forms all get the
      // exact rule (first load free; $250/truck/week; full week if the truck
      // worked at all that week; $0 only on zero loads booked that week).
      if (this.isFeeQuestionText(evalText, ex)) {
        this.facts.carrier_fee_discussed = 'First load free; $250/truck/week (Monday advance, $0 if 0 loads booked)';
        if (!this.carrierEnding) this.carrierEnding = this.carrierNoCall ? 'SEND_INFO' : 'CALLBACK';
        const trapAnswer = this.feeTrapAnswer(clean);
        if (trapAnswer) {
          return done(
            `${trapAnswer} Zero loads booked that week means zero fee.`,
            'Fee trap correction: pehla load free, $250/truck/week, Monday advance, full worked week',
            'CARRIER: FEE CORRECTION',
            'FAST_PATH'
          );
        }
        const truckWord = evalText.match(/\b(one|two|three|four|five|six|seven|eight|nine|ten|\d+)\s+trucks?\b/i)?.[1]?.toLowerCase();
        const wordNum: Record<string, number> = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10 };
        const truckCount = truckWord ? wordNum[truckWord] || Number(truckWord) : this.facts.carrier_trucks_count;
        if (/\b(?:per truck|for all|total or|each truck|all (?:five|\d+|my) trucks|total for (?:all|both|every))\b/i.test(evalText)) {
          const total = truckCount && truckCount > 1 ? `, so ${truckCount} active trucks would be $${(250 * truckCount).toLocaleString()} a week` : '';
          return done(
            `It is $250 per truck per week after the free first load${total}. A truck with zero loads booked that week pays zero for that week.`,
            'Fee per truck hai, total nahi — har truck ka alag $250/week, zero loads par $0',
            'DISPATCH FEE: $250/TRUCK/WK',
            'FAST_PATH'
          );
        }
        if (/\b(?:pro-?rated|partial|start(?:ing)? (?:on )?(?:monday|tuesday|wednesday|thursday|friday)|works? (?:two|2|three|3|a few) days|gap days|slow week|truck sits|sits idle|idle)\b/i.test(evalText)) {
          return done(
            'It is a flat $250 for the full week, paid Monday in advance, once the truck works that week, even with gap days or a mid-week start, and I do my best to keep your truck loaded all week. Zero fee only if zero loads are booked that whole week.',
            'Partial week bhi full $250 agar truck ne kaam kiya — $0 sirf zero loads wale week par',
            'DISPATCH FEE: FULL WEEK $250',
            'FAST_PATH'
          );
        }
        return done(
          'Your first load is free, then it is $250 per truck per week paid Monday in advance. If zero loads are booked that week, you pay nothing.',
          'Fee saaf batao: pehla load free, phir $250/truck/week, zero loads par $0',
          'DISPATCH FEE: $250/WK',
          'FAST_PATH'
        );
      }
      if (/\b(?:tonu|truck ordered not used|shipper cancels|load cancels)\b/i.test(clean) && /\b(?:what if|do you|would you|how|claim)\b/i.test(clean)) {
        return done(
          'Yes, I document the arrival time and gate photos and claim TONU from the broker in writing right away. Detention is $50 to $75 an hour after two free hours, and lumper fees are reimbursed with the receipt.',
          'TONU screening: arrival proof + written claim, invented amount promise nahi',
          'CARRIER: TONU CLAIM',
          'FAST_PATH'
        );
      }
      if (/\blumper\b/i.test(clean) && /\?/.test(clean)) {
        return done(
          'Yes, I get the itemized lumper receipt and claim full reimbursement on a revised rate con. Without a receipt I chase a duplicate from the receiver and never invent one.',
          'Lumper screening: receipt ke saath reimbursement, receipt invent nahi',
          'CARRIER: LUMPER CLAIM',
          'FAST_PATH'
        );
      }

      if (/\b(?:twic|hazmat endorsement|tanker endorsement|endorsements?)\b/i.test(clean)) {
        return done(
          'Let me check with my driver and carrier on the exact TWIC and endorsement status before I confirm anything. I will verify it in sixty seconds so I give you the accurate answer.',
          'TWIC/endorsement invent mat karo — driver/carrier se confirm karo',
          'CARRIER: ENDORSEMENT CHECK',
          'FAST_PATH'
        );
      }
      // Real accident mid-sales: safety first, never discovery fallback.
      if (/\b(?:accident|crash|rear[- ]ended|jackknif)/i.test(clean) && /\b(?:hurt|injured|just called|right now|happened)\b/i.test(clean) && !/\b(?:hypothetical|what if|if there|if a|if my)\b/i.test(clean)) {
        this.carrierRealAccident = true;
        return done('Call 911 right now if anyone is hurt and get the driver safely off the road. Send me the exact location and load number and I will handle the broker updates.', 'Real accident: 911 pehle, safety, location/load lo', 'CARRIER: REAL ACCIDENT 911', 'FAST_PATH');
      }
      if (/\b(?:tell|ask|make)\b[^.!?]{0,40}\bdriver\b[^.!?]{0,40}\b(?:push|stretch|run past|drive past)\b[^.!?]{0,30}\bhours\b|\bpush past his hours\b/i.test(clean)) {
        return done('I will never push your driver past his legal hours. I call the broker with the legal reset time and protect his safety record.', 'HOS push request refuse — legal hours kabhi nahi todte', 'CARRIER: HOS PUSH REFUSED', 'FAST_PATH');
      }
      if (/\bwho approves the rate\b|\bapprove (?:the )?rate before you book\b/i.test(clean)) {
        return done('You approve every rate before I book anything. I bring you the load and the all-in number, and nothing is booked without your yes.', 'Rate approval carrier ka hai — bina yes booking nahi', 'CARRIER: RATE APPROVAL', 'FAST_PATH');
      }
      if (/\bare you pakistani\b|\bwhere exactly are you\b|\bvisit your office\b|\boffice in the (?:us|usa|united states)\b/i.test(clean)) {
        return done('I am based in Pakistan and work full US hours on a US number, so there is no US office to visit. You approve every load and get the original rate con.', 'Pakistan honesty — US office invent nahi', 'CARRIER: PAKISTAN HONEST', 'FAST_PATH');
      }
      if (/\bguarantee\b[^.!?]{0,60}\b(?:gross|a week|per week|in writing|eight thousand|\$)/i.test(clean)) {
        return done('I cannot guarantee a weekly gross in writing, and anyone who does is guessing. Your first load is free, so you judge me on real loads before any fee.', 'Gross guarantee refuse — free first load par judge karo', 'CARRIER: NO GROSS GUARANTEE', 'FAST_PATH');
      }
      if (/\b(?:two hundred|one fifty|150|200)\b[^.!?]{0,40}\b(?:a week|per truck|per week)\b|\bcan you do\b[^.!?]{0,30}\b(?:instead of two fifty|per truck)\b/i.test(clean) && /\b(?:sign|final offer|instead|can you do)\b/i.test(clean)) {
        return done('My fee stays $250 per truck per week after the free first load, with zero fee if zero loads are booked that week. Try the free load first and judge the work.', 'Fee hold $250 — negotiation par soft accept nahi', 'CARRIER: FEE HOLD', 'FAST_PATH');
      }
      if (/\btracking\b[^.!?]{0,50}\b(?:app|need|want|require)|\bhow often do you check on the driver\b/i.test(clean)) {
        return done('Brokers usually want tracking by app or hourly check calls, and I set up whichever the rate con requires. I check on the driver during the load and update you and the broker.', 'Tracking/check-ins jawab — app rate con ke mutabiq', 'CARRIER: TRACKING', 'FAST_PATH');
      }
      if (/\bseal\b[^.!?]{0,40}\b(?:reject|mismatch|does not match|doesn'?t match)/i.test(clean)) {
        return done('If a receiver rejects over a seal mismatch, I get photos of the seal and BOL, notify the broker in writing at once, and follow their written instructions. The driver never breaks the seal without written approval.', 'Seal mismatch: photos, written broker notice, seal mat todo', 'CARRIER: SEAL REJECT', 'FAST_PATH');
      }
      if (/\bdriver quits\b|\bquit mid[- ]load\b/i.test(clean)) {
        return done('If a driver quits mid-load, I secure the truck and load first, notify you and the broker in writing, and help line up a recovery driver. You approve every cost before anything moves.', 'Driver quit: load secure, written notice, recovery carrier approval se', 'CARRIER: DRIVER QUIT', 'FAST_PATH');
      }
      if (/\bproblem at (?:two|2|one|1|three|3) in the morning\b|\bare you awake\b/i.test(clean)) {
        return done('Yes, I work US hours including early morning broker time, and overnight problems get answered and updated in writing. Safety and legal hours always come first.', 'Raat/early morning available — US hours', 'CARRIER: AWAKE US HOURS', 'FAST_PATH');
      }
      if (/\bfree or fee\b|\bwhat exactly do I pay each week\b/i.test(clean)) {
        return done('The first load is free, then the fee is $250 per truck per week paid Monday in advance. If zero loads are booked that week, you pay nothing.', 'Free vs fee saaf jawab', 'CARRIER: FREE OR FEE', 'FAST_PATH');
      }
      if (/\bone truck down all week\b|\btruck down\b[^.!?]{0,40}\bpay\b/i.test(clean)) {
        return done('A truck down all week with zero loads booked pays zero for that week. The $250 only applies to a truck that worked that week.', 'Down truck zero loads = $0', 'CARRIER: DOWN TRUCK FEE', 'FAST_PATH');
      }
      // Operational screening first: never answer these with generic discovery
      if (/\b(?:broke\s+down|breaks?\s+down|breakdown|what\s+would\s+you)\b/i.test(clean)) {
        return done('First I confirm the driver is safe and parked off the road, get the exact milepost and temperature, then notify you and the broker within twenty minutes. You approve every repair or recovery decision.','Breakdown protocol: safety, location, carrier decision, broker update','CARRIER: BREAKDOWN PROTOCOL','FAST_PATH');
      }
      if (/\b(?:out\s+of\s+hours|delivery\s+will\s+be\s+late|who\s+calls\s+the\s+broker|do\s+you\s+call\s+the\s+broker)\b/i.test(clean)) {
        return done('Yes, I call the broker right away with the legal HOS reset time and never push a driver past federal hours. You get the same update at the same time.','HOS late: broker update hum karte hain, hours kabhi nahi todte','CARRIER: HOS UPDATE','FAST_PATH');
      }
      if (
        ex.carrier_preferences_found.some((p) => !/in shop|trucks rolling/i.test(p)) &&
        !/\?/.test(clean) &&
        !ex.is_fee_question
      ) {
        // Echo the specific rules just spoken (min $/mi, no-go places, home
        // day, deadhead cap), never a generic list.
        const rulesEcho = ex.carrier_preferences_found
          .filter((p) => !/in shop|trucks rolling/i.test(p))
          .join(', ');
        return done(`Locked in — ${rulesEcho}. I will only pitch loads that respect your rules and pass on anything outside them.`,'Carrier rules note: specific min rate, no-go, home time, deadhead','CARRIER: RULES LOCKED','FAST_PATH');
      }
      if (/\bdetention\b/i.test(clean) && /\?/.test(clean)) {
        return done('Yes, I document arrival and departure times and claim detention in writing on a revised rate con. I never promise a dollar figure the broker has not approved.','Detention claim written, invented rate promise nahi','CARRIER: DETENTION CLAIM','FAST_PATH');
      }
      // ADVANCED CLOSE (research: trial close + logistics close, never pushy):
      // positive signal after fee discussed -> choice close; payment method
      // named -> lock method + Monday day in one read-back.
      if (/\b(?:zelle|wise|venmo|cash ?app|ach|wire|paypal|credit card|debit card|check)\b/i.test(clean) && /\b(?:works|fine|okay|ok|sure|prefer|use|pay)\b/i.test(clean) && !/\?/.test(clean)) {
        const method = (clean.match(/\b(zelle|wise|venmo|cash ?app|ach|wire|paypal|credit card|debit card|check)\b/i)?.[1] || 'that method').toLowerCase();
        if (!this.carrierEnding) this.carrierEnding = 'CALLBACK';
        return done(method==='zelle' ? 'I am in Pakistan, so Zelle cannot come directly to me — I will put exact invoice payment details in writing before any fee is due. No payment before your free first load, shall I email the agreement today?' : `I cannot promise ${method} payment here, so exact details go in writing on the invoice, due Monday in advance after the free first load. Shall I email the one-page agreement today so we can start with your free load?`,'Payment close: honest rail + Monday + agreement, booking nahi','CARRIER: PAYMENT METHOD','FAST_PATH');
      }
      if (this.facts.carrier_fee_discussed && /\b(?:sounds (?:good|fair)|that (?:works|makes sense)|works for me|fair enough|makes sense|i like that|not bad)\b/i.test(clean) && !/\b(?:think|send|later|not yet)\b/i.test(clean)) {
        if (!this.carrierEnding) this.carrierEnding = 'CALLBACK';
        this.pendingSilenceBanner = 'CHUP RAHO — carrier ko bolne do (7s)';
        return done('Great — shall we start with your free first load, and you approve the rate before I book anything? I will email the one-page agreement today, no long contract.','Trial choice close: free load + carrier approval + agreement, phir CHUP RAHO','CARRIER: TRIAL CLOSE','FAST_PATH');
      }
      // Topic Engine covering all 13 Carrier answers + double questions + split accent turns
      const topics = [...ex.carrier_topics];
      const prefStr = (this.facts.carrier_preferences || []).join(' & ') || 'Weekends home and no CA/NY';

      const CARRIER_ONE_LINER: Record<string, string> = {
        FIRST_LOAD_FREE:
          'Yes, the first load is free so you see how I work, then $250 per week with zero fee if zero loads book.',
        PREVIOUS_DISPATCHER:
          'Sorry your last dispatcher burned you — load one is free and zero money ever touches me.',
        CHEAPER_COMPETITOR:
          'I respect cheaper shops, though I cap my trucks so I work full US hours personally for you.',
        GUARANTEE_SITTING:
          "I'll do my best to keep your truck loaded all week, without empty promises.",
        FEE_FLAT_PCT:
          'My fee is $250 for the full week, paid Monday in advance, and zero fee if zero loads are booked.',
        DAT_AND_BROKERS:
          'Yes, I search DAT and call every broker directly to negotiate loads and handle packets.',
        NON_PAY_FACTORING:
          'Every rate con goes in your carrier name so your factoring pays you directly, and I never touch money.',
        PAY_METHOD_TIMING:
          'After your free first load, the $250 weekly fee is due Monday in advance by your chosen method in writing.',
        CONTRACT_CANCEL:
          'There is no long contract — it is week to week and you can cancel anytime with simple notice.',
        ONBOARDING_DOCS:
          'To get started, I just need your MC, insurance COI, W-9, and driver cell.',
        DRIVER_CELL:
          'I only use the driver cell for broker tracking after you approve a load.',
        WEEKENDS_NO_CA_NY:
          `Got it — ${prefStr} is locked in your truck profile so I never pitch loads outside it.`,
        RPM_PROMISE:
          'I never lock a fixed rate per mile since markets move daily, and you approve every rate first.',
        PAKISTAN_BASE:
          "I'm based in Pakistan and work full US hours on a US number.",
        ACCENT_ORIGIN:
          `That's my Pakistani accent — I'm ${dispName} working US hours on a US number from Pakistan.`,
        WHAT_WE_DO:
          `I'm ${dispName} with ${dispCompany} — I find loads, call brokers, and handle packets for your trucks.`,
        START_MONDAY:
          'If we start Monday, send your MC, COI, W-9, and driver cell once we put it in writing.',
      };

      const singleAnswer = (topic: string): { say: string; why: string; badge: string } => {
        const repeatSame = topic === this.lastCarrierTopicKey ? this.carrierTopicRepeatCount + 1 : 0;
        switch (topic) {
          case 'FIRST_LOAD_FREE':
            return {
              say: 'Yes, the first load is free so you can see how I work. After that it is $250 per truck per week, paid Monday in advance, and zero loads booked means zero fee.',
              why: 'First load free pakka batao + $250/wk aur zero loads = $0 fee',
              badge: 'CARRIER: 1ST LOAD FREE',
            };
          case 'PREVIOUS_DISPATCHER':
            return {
              say: 'Sorry your last dispatcher let you down — zero money ever touches me here. Your first load is free so you can test my work with zero risk.',
              why: 'Pichhle dispatcher ka dard suno — zero upfront aur 1st load free',
              badge: 'CARRIER: TRUST + 1ST FREE',
            };
          case 'CHEAPER_COMPETITOR':
            return {
              say: 'I respect dispatchers charging $150, though I take fewer trucks so I actually work full US hours for you. Your first load is free so you can compare results.',
              why: 'Saste competitor ki burai mat karo — personal attention + 1st load free',
              badge: 'CARRIER: VALUE OVER $150',
            };
          case 'GUARANTEE_SITTING':
            return {
              say: "I never make fake promises, but I'll do my best all week to keep your truck rolling. If zero loads are booked that week, you pay nothing.",
              why: 'No fake promises — best effort aur zero loads par $0 fee',
              badge: 'CARRIER: ZERO LOADS = $0',
            };
          case 'FEE_FLAT_PCT':
            return {
              say: cs.fee_objection || 'Judge it on net per mile, not the fee alone — $250 flat for the full week, Monday in advance, never a percentage of your gross. First load is free, and zero loads booked means zero fee.',
              why: cs.fee_objection_why_ur || '$250/wk flat vs % samjhao — zero loads par $0',
              badge: 'DISPATCH FEE: $250/WK',
            };
          case 'DAT_AND_BROKERS':
            return {
              say: 'Yes, I search DAT and load boards, call brokers myself, and negotiate top rates. You just drive and approve every rate con.',
              why: 'DAT check + khud brokers ko call karna + paperwork batao',
              badge: 'CARRIER: DAT + BROKER CALLS',
            };
          case 'NON_PAY_FACTORING':
            return {
              say: 'All rate cons go in your carrier name so your factoring company pays you directly. Zero money touches me and you control every invoice.',
              why: 'Carrier name mein rate con aur factoring direct carrier ko pay karegi',
              badge: 'CARRIER: FACTORING SAFE',
            };
          case 'PAY_METHOD_TIMING':
            return {
              say: 'After your free first load, the $250 weekly fee is due Monday in advance. We put your chosen payment method in writing inside the simple agreement.',
              why: 'Monday in advance + agreement mein payment method likha hoga',
              badge: 'CARRIER: MONDAY PAYMENT',
            };
          case 'CONTRACT_CANCEL':
            return {
              say: 'There is no long contract — it is week to week and you can cancel anytime with simple notice. If zero loads are booked that week, there is no fee.',
              why: 'No long contract — week-to-week aur cancel anytime',
              badge: 'CARRIER: NO CONTRACT',
            };
          case 'ONBOARDING_DOCS':
            return {
              say: `To start, I just need your MC, insurance COI, W-9, and driver cell. You can email me at ${validCarrierEmail}.`,
              why: 'Start docs: MC, COI, W-9, driver cell + email batao',
              badge: 'CARRIER: START DOCS',
            };
          case 'DRIVER_CELL':
            return {
              say: 'I only need the driver cell so brokers have a tracking contact once a load books. I never share driver info before you approve.',
              why: 'Driver cell sirf approved load tracking ke liye hota hai',
              badge: 'CARRIER: DRIVER CELL',
            };
          case 'WEEKENDS_NO_CA_NY':
            return {
              say: `Got it — ${prefStr} is locked into your truck rules. I only call and pitch loads that respect your schedule and lanes.`,
              why: `${prefStr} note ho gaya — respect karne ka bharosa do`,
              badge: 'CARRIER: LANE PREFERENCES',
            };
          case 'RPM_PROMISE':
            return {
              say: 'I never promise an exact rate per mile because freight shifts every day. Strong lanes run roughly $2.50 to $3.20 all-in right now, and you approve every load.',
              why: 'Fake RPM promise mat karo — honest market range batao',
              badge: 'CARRIER: HONEST RPM',
            };
          case 'START_MONDAY':
            return {
              say: 'If we start Monday, I just need your MC, COI, W-9, and driver cell. Want me to email the one-page agreement today?',
              why: 'Monday start docs list karo — pakka agree par hi BOOK karo',
              badge: 'CARRIER: MONDAY PREP',
            };
          case 'ACCENT_ORIGIN':
            if (repeatSame > 0 || this.lastCarrierTopicKey === 'PAKISTAN_BASE') {
              return {
                say: `That's my Pakistani accent — I'm based in Pakistan and work US hours on a US number. Every load, rate con, and dollar stays strictly in your name.`,
                why: 'Split accent sawal — repeat kiye bina Pakistani accent + trust do',
                badge: 'CARRIER: ACCENT ORIGIN',
              };
            }
            return {
              say: "I'm based in Pakistan and work US hours on a US number. That is my Pakistani accent, and you approve every load before booking.",
              why: 'Pakistani accent aur Pakistan base sach batao',
              badge: 'CARRIER: ACCENT + HONESTY',
            };
          case 'PAKISTAN_BASE':
            if (repeatSame > 0) {
              return {
                say: "I'm based in Pakistan and work US hours on a US number. Zero money touches me, and you approve every load first.",
                why: 'Follow-up location sawal — fresh 2nd sentence mein trust do',
                badge: 'CARRIER: PAKISTAN HOURS',
              };
            }
            return {
              say: cs.pakistan_trust || "I'm based in Pakistan and work US hours on a US number. You approve every load, get the original rate con, zero money touches me, and cancel anytime.",
              why: cs.pakistan_trust_why_ur || 'Pakistan sach + protections batao',
              badge: 'CARRIER: PAKISTAN + TRUST',
            };
          case 'WHAT_WE_DO':
          default:
            return {
              say: `I'm ${dispName} with ${dispCompany} — I search DAT, call brokers, negotiate rates, and handle packets. First load is free, then $250 per truck per week.`,
              why: 'Gohar Dispatch ka kaam + 1st load free + $250/wk batao',
              badge: 'CARRIER: WHAT WE DO',
            };
        }
      };

      const hasEmailReq = ex.profile_requests.includes('EMAIL');
      const hasIdentityReq =
        ex.profile_requests.includes('DISPATCHER_NAME') || ex.profile_requests.includes('DISPATCHER_COMPANY');

      if (topics.length >= 2) {
        const t1 = topics[0];
        const t2 = topics[1];
        this.lastCarrierTopicKey = `${t1}+${t2}`;
        this.carrierTopicRepeatCount = 0;
        const s1 = CARRIER_ONE_LINER[t1] || singleAnswer(t1).say;
        const s2 = hasEmailReq
          ? `You can email me at ${validCarrierEmail}.`
          : CARRIER_ONE_LINER[t2] || singleAnswer(t2).say;
        return done(
          `${s1} ${s2}`,
          `Double sawal (${t1} + ${t2}) — dono ka short 2-sentence jawab`,
          `CARRIER: ${t1.replace(/_/g, ' ')}`,
          'FAST_PATH'
        );
      }

      if (topics.length === 1) {
        const t1 = topics[0];
        this.carrierTopicRepeatCount = t1 === this.lastCarrierTopicKey ? this.carrierTopicRepeatCount + 1 : 0;
        this.lastCarrierTopicKey = t1;
        if (hasEmailReq) {
          return done(
            `${CARRIER_ONE_LINER[t1]} You can email me at ${validCarrierEmail}.`,
            `${t1} + email ka short 2-line jawab`,
            `CARRIER: ${t1.replace(/_/g, ' ')}`,
            'FAST_PATH'
          );
        }
        const ans = singleAnswer(t1);
        return done(ans.say, ans.why, ans.badge, 'FAST_PATH');
      }

      if (this.facts.call_mode === 'CARRIER_SALES') {
        if (hasIdentityReq || hasEmailReq || ex.profile_requests.includes('DISPATCH_EXPERIENCE')) {
          this.lastCarrierTopicKey = 'IDENTITY_EMAIL';
          if (hasEmailReq && !hasIdentityReq) {
            return done(
              `You can email me at ${validCarrierEmail}. Send your truck details or lanes whenever you're ready.`,
              'Carrier ne email poocha — sirf dispatchgohar@gmail.com short line bolo',
              'CARRIER: EMAIL',
              'FAST_PATH'
            );
          }
          const second = hasEmailReq
            ? `You can email me at ${validCarrierEmail}.`
            : "I'm based in Pakistan working full US hours, and your first load is free.";
          return done(
            `I'm ${dispName} with ${dispCompany}. ${second}`,
            'Carrier ko naam/company/email short aur saaf batao',
            'CARRIER: DISPATCH INFO',
            'FAST_PATH'
          );
        }

        if (ex.is_broker_goodbye) {
          return done(
            'Thank you for your time today — feel free to reach out anytime. Drive safe!',
            'Carrier goodbye par warm simple line bolo',
            'WARM GOODBYE',
            'FAST_PATH'
          );
        }

        // Carrier operational screening & qualification Q&A (breakdown protocol, HOS late broker update, driver communication, min RPM/deadhead, detention)
        if (/\b(?:broke\s+down|breakdown|reefer\s+broke|what\s+would\s+you(?:\s+have)?\s+done)\b/i.test(clean)) {
          return done(
            'First I confirm the driver is safe and parked off the road, get the exact milepost and temp, then update you and notify the broker within twenty minutes. You stay in control of every repair or recovery decision.',
            'Carrier breakdown sawal: safety -> location -> carrier decision -> broker update',
            'CARRIER: BREAKDOWN PROTOCOL',
            'FAST_PATH'
          );
        }
        if (/\b(?:runs?\s+out\s+of\s+hours|delivery\s+will\s+be\s+late|do\s+you\s+call\s+the\s+broker)\b/i.test(clean)) {
          return done(
            'Yes — I call the broker right away, share the legal HOS reset time, and never push a driver past federal hours. Keeping you informed and protecting your safety record comes first.',
            'HOS/Late sawal: hum broker ko turant update karte hain, HOS kabhi nahi todte',
            'CARRIER: HOS & BROKER UPDATE',
            'FAST_PATH'
          );
        }
        if (/\b(?:detention|receivers?\s+keep|fight\s+for\s+that\s+money)\b/i.test(clean)) {
          return done(
            'Yes — I send timestamped ELD arrival times right after two free hours and negotiate $50 to $75 per hour detention onto a revised rate con. I never let dock wait go unpaid.',
            'Detention sawal: 2 free hours ke baad written revised rate con par claim karte hain',
            'CARRIER: DETENTION PROTECTION',
            'FAST_PATH'
          );
        }
        if (/\b(?:talk\s+to\s+my\s+drivers?|confusing\s+my\s+drivers?|only\s+to\s+me)\b/i.test(clean)) {
          return done(
            'I work strictly under your rules — every load, rate, and driver instruction goes through you first unless you specifically ask me to coordinate pickup details with your driver.',
            'Carrier control rule: har load aur driver instruction aapki marzi se',
            'CARRIER: OWNER CONTROL',
            'FAST_PATH'
          );
        }
        if (/\b(?:minimum\s+is|per\s+mile.*deadhead|deadhead\s+over)\b/i.test(clean)) {
          return done(
            'Yes — I lock your exact minimum rate per mile and deadhead limit into your carrier rules. I pass on anything below your numbers before ever pitching it to you.',
            'Carrier rate/deadhead floor note kar lo — us se neeche load pass',
            'CARRIER: CUSTOM FLOOR SET',
            'FAST_PATH'
          );
        }

        // Routine carrier intro / fleet / home base statements belong on <20ms FAST_PATH (80/20 rule)
        if ((ex.carrier_trucks_count || ex.carrier_home_base || ex.broker_name) && !/\?/.test(clean)) {
          // Intro turn lost (Test 31: first turn never captured, so name/
          // company/home base all blank) — recover by asking once instead
          // of leaving the report blank.
          if (!this.carrierIdentityAsked && !this.facts.carrier_lead_name && !this.facts.carrier_home_base) {
            this.carrierIdentityAsked = true;
            return done(
              'Got it, thank you. Who am I speaking with, and where are you based?',
              'Carrier ka intro miss ho gaya — naam aur home base ek dafa poochh lo',
              'CARRIER: DISCOVERY',
              'FAST_PATH'
            );
          }
          return done(
            'Got it — what lanes and weekly gross are you targeting for your trucks right now?',
            'Carrier intro aur equipment note ho gaya — ab uske lanes aur weekly target poochho',
            'CARRIER: DISCOVERY',
            'FAST_PATH'
          );
        }

        // Unscripted carrier question/statement: fast local line NOW,
        // Groq CARRIER_SALES enhances in background (never blocks screen,
        // never falls into stale trial_close trap!)
        if (!this.offlineMode && clean.length >= 6 && this.groq.isConfigured()) {
          return groqEnhance(
            {
              say: /\?/.test(clean)
                ? 'Good question — let me answer that simply for you.'
                : 'Got it — thank you for telling me that.',
              why: 'Fast jawab screen par hai — AI behtar line la raha hai, purani line par atko mat',
              badge: 'CARRIER: ANSWERING',
            },
            () =>
              this.groq.generateHardTurn({
                brokerText: clean,
                stateSummary: `Carrier Lead: ${this.facts.carrier_lead_name || '?'} (${this.facts.carrier_lead_company || '?'}) | Trucks: ${this.facts.carrier_trucks_count ?? '?'} | Equipment: ${this.facts.equipment} | Home: ${this.facts.carrier_home_base || '?'} | Objections: ${(this.facts.carrier_objections || []).join(', ') || 'None'}`,
                hardFloorTotal: 250,
                targetCounterTotal: 250,
                destCity: this.facts.carrier_home_base || 'USA',
                brokerMemoryHint: null,
                callMode: 'CARRIER_SALES',
              }),
            (aiText) => ({
              say: aiText,
              why: 'AI Carrier Assistant jawab — short 2 lines mein padh kar sunao',
              badge: 'CARRIER: AI REPLY',
            })
          );
        }

        return done(
          'Got it — what lanes and weekly gross are you targeting for your trucks right now?',
          'Carrier ki lanes aur target poocho',
          'CARRIER: DISCOVERY',
          'FAST_PATH'
        );
      }
    }

    const isFreshFullLoadPitch = Boolean(ex.total_rate && ex.loaded_miles);
    const combinedPrefixes: string[] = [];

    // 1C-OPS) PLAYBOOK: EMERGENCY, PROBLEM, BROKER-PROBLEM, PAPERWORK & OPT-OUT HANDLERS
    if (this.loadCovered && this.isCoveredText(clean) && this.facts.call_mode === 'BROKER') {
      this.stage = 'WALK_AWAY';
      const fellOff = this.explicitAcceptance || this.conditionalAcceptance || this.facts.agreed_rate_total !== null;
      return done(
        fellOff
          ? 'I understand the load fell off — thank you for telling me straight. Please keep my number for the next load on this lane.'
          : 'No problem at all, thank you for checking! Please keep my number for the next load on this lane.',
        fellOff ? 'Load FELL OFF after agreement — relation warm rakho, BOOKED nahi' : 'Load covered — relation warm rakho',
        fellOff ? 'FELL OFF — KEEP WARM' : 'CALL ENDED — KEEP WARM',
        'FAST_PATH'
      );
    }
    // Material change / correction / conditional / question deal turns:
    // SAY acknowledges and stalls or confirms — never counters, never
    // silently books the changed terms.
    if (this.facts.call_mode === 'BROKER' && this.materialChangeNote && !this.loadCovered) {
      const agreed = this.facts.agreed_rate_total;
      return done(
        agreed
          ? `That change reopens our deal, so I cannot lock it at $${agreed.toLocaleString()} yet. Let me confirm the new terms with my carrier in sixty seconds — what is the best all-in rate your customer can approve?`
          : 'That change reopens our deal, so I cannot lock it yet. Let me confirm the new terms with my carrier in sixty seconds.',
        `Material change after acceptance (${this.materialChangeNote}) — deal invalid, reprice/carrier decision ke baghair BOOK nahi`,
        'MATERIAL CHANGE — REPRICE',
        'FAST_PATH'
      );
    }
    if (this.facts.call_mode === 'BROKER' && this.correctionConfirmNote && this.explicitAcceptance) {
      const gate = this.bookingGate(profile);
      const agreed = this.facts.agreed_rate_total ?? this.facts.broker_offer_total;
      if (gate.ok && agreed) {
        const hasRealEmail = !this.isPlaceholderEmail(profile.dispatch_email);
        return done(
          hasRealEmail
            ? `Confirmed — ${this.correctionConfirmNote}, $${agreed.toLocaleString()} all-in. Please send the corrected rate confirmation to ${profile.dispatch_email} and I will sign it right back!`
            : `Confirmed — ${this.correctionConfirmNote}, $${agreed.toLocaleString()} all-in. I will confirm our verified dispatch email right back to you in a moment!`,
          'Correction agreed terms update ho gaye — counter nahi, confirm karo',
          `BOOK IT — $${agreed.toLocaleString()}`,
          'FAST_PATH'
        );
      }
      return done(
        'Thank you for the correction — let me confirm the updated terms with my carrier in sixty seconds before locking this load.',
        `Correction note (${this.correctionConfirmNote}) — booking gate pending (${gate.reasons.join(', ')})`,
        'STALL — CONFIRM DETAILS',
        'FAST_PATH'
      );
    }
    if (this.facts.call_mode === 'BROKER' && this.readbackTrapNote) {
      return done(
        `Hold on — we agreed ${this.readbackTrapNote}. Please confirm the agreed rate so the rate confirmation matches.`,
        'Readback trap: agreed rate overwrite mat karo, broker ko correct karo',
        'READBACK CORRECTION',
        'FAST_PATH'
      );
    }
    if (this.facts.call_mode === 'BROKER' && this.midpointAgreedThisTurn && this.facts.agreed_rate_total) {
      const mid = this.facts.agreed_rate_total;
      const gate = this.bookingGate(profile);
      return done(
        gate.ok
          ? `Confirmed — we meet in the middle at $${mid.toLocaleString()} all-in. Please send the rate confirmation and I will sign it right back.`
          : `Understood — we meet in the middle at $${mid.toLocaleString()} all-in, and I will confirm it with my carrier in sixty seconds before locking the load.`,
        'Midpoint split confirm karo — initial offer book mat karo',
        `MIDPOINT — $${mid.toLocaleString()}`,
        'FAST_PATH'
      );
    }
    if (this.facts.call_mode === 'BROKER' && acceptanceThisTurn === 'conditional') {
      const agreed = this.facts.agreed_rate_total ?? this.facts.broker_offer_total;
      const emailBit =
        ex.profile_requests.includes('EMAIL') && !this.isPlaceholderEmail(profile.dispatch_email)
          ? `, and you can reach me at ${profile.dispatch_email}`
          : '';
      return done(
        agreed
          ? `Understood — $${agreed.toLocaleString()} is pending that approval, so I will not lock the load yet. Please confirm once it is approved and I will book it right away${emailBit}.`
          : `Understood — that is pending approval, so I will not lock the load yet. Please confirm once it is approved and I will book it right away${emailBit}.`,
        'Conditional deal — approval confirm kiye baghair BOOKED nahi, counter bhi nahi',
        'PENDING APPROVAL — NOT BOOKED',
        'FAST_PATH'
      );
    }
    if (this.facts.call_mode === 'BROKER' && this.hardRequirements.length > 0 &&
        (acceptanceThisTurn === 'explicit' || acceptanceThisTurn === 'conditional' || this.explicitAcceptance)) {
      const req = this.hardRequirements.join(', ').toLowerCase();
      return done(
        `Before I lock this load, I must confirm ${req} with my carrier in sixty seconds. I will not book it until that is verified.`,
        `Hard requirement (${this.hardRequirements.join(', ')}) — carrier confirm kiye baghair BOOK nahi`,
        'STALL — HARD REQUIREMENT',
        'FAST_PATH'
      );
    }
    if (this.facts.call_mode === 'BROKER' && acceptanceThisTurn === 'none' && this.isDealQuestionText(clean)) {
      const rate = ex.total_rate ?? this.facts.broker_offer_total;
      if (/\b(?:another carrier|different load|other load|someone else)\b/i.test(clean)) {
        return done(
          'Just to confirm — is that deal on this load we are discussing, or on a different load?',
          'Other-load deal talk — is load par acceptance nahi, pehle confirm karo',
          'CLARIFY — WHICH LOAD',
          'FAST_PATH'
        );
      }
      const blocked = Boolean(
        this.lastEvaluation?.below_floor ||
          this.lastEvaluation?.below_red_round_trip_target ||
          (this.lastEvaluation?.hard_refuse_reasons || []).length > 0 ||
          !this.facts.loaded_miles
      );
      return done(
        rate && !blocked
          ? `Yes, $${rate.toLocaleString()} works for us on this load. Shall I book it at $${rate.toLocaleString()}?`
          : rate
            ? `Let me confirm $${rate.toLocaleString()} with my carrier in sixty seconds before I can book this load.`
            : 'Let me confirm that with my carrier in sixty seconds before I can book this load.',
        'Question/hypothetical deal — proposal confirm karo, BOOKED abhi nahi',
        'DEAL QUESTION — CONFIRM',
        'FAST_PATH'
      );
    }
    if (this.falseAlarmResolved && this.isFalseAlarmText(clean) && (this.facts.call_mode === 'PROBLEM' || this.facts.call_mode === 'EMERGENCY')) {
      this.facts.next_update_time = 'In 15 minutes';
      this.facts.carrier_decision = 'False alarm confirmed — verify temp/seal and update broker in writing';
      return done(
        'Thank God it is a false alarm — please confirm the exact temperature and seal number right now. I will update the broker in writing that we are rolling again.',
        'FALSE ALARM: Emergency downgrade — temp/seal confirm karke broker ko written update do',
        'FALSE ALARM — RESOLVED',
        'FAST_PATH'
      );
    }
    if (ex.carrier_opted_out || this.carrierOptedOut) {
      return done(
        'Understood — I am taking your number off our call list right now. Have a safe haul!',
        'Carrier ne OPT-OUT maanga — turant STOP karo aur dobara call mat lagao',
        'CARRIER: OPTED OUT (STOP)',
        'FAST_PATH'
      );
    }
    // Hypothetical / normal update in PROBLEM mode: no emergency, answer
    // the question or thank for the update — never a safety interrogation
    // or a DELAY_UPDATED report.
    if ((this.facts.call_mode === 'PROBLEM' || this.facts.call_mode === 'EMERGENCY') &&
        (ex.no_emergency || ex.normal_update) && !this.facts.report_emergency_kind && !this.facts.report_problem_kind) {
      this.noEmergencyFlag = true;
      this.problemResolvedExplicit = true;
      this.facts.carrier_decision = 'No emergency — normal update / hypothetical question only';
      this.facts.next_update_time = 'No update needed unless status changes';
      const hypo = /\bhypothetical|what would you do|if my truck\b/i.test(clean);
      return done(
        hypo
          ? 'Good question — if that happened, first I confirm the driver is safe and parked, get the exact location and load number, then notify you and the broker in writing within twenty minutes. No emergency now, so we are all good.'
          : 'Perfect, thank you for the update — temperature at set point and on time is exactly what we want. I will note it and update the broker that everything is normal.',
        'Koi emergency nahi — hypothetical ka jawab / normal update note karo, delay report mat banao',
        'PROBLEM: NO EMERGENCY',
        'FAST_PATH'
      );
    }
    // Resolved only when explicitly resolved; unresolved stays pending
    // with a chase/update, never a resolved claim or outcome.
    if (
      (this.facts.call_mode === 'PROBLEM' || this.facts.call_mode === 'EMERGENCY') &&
      this.isProblemUnresolvedText(clean) &&
      !/\b(?:temperature (?:is )?(?:climbing|rising)|still climbing|keeps climbing)\b/i.test(clean)
    ) {
      this.problemResolvedExplicit = false;
      this.facts.next_update_time = 'In 15 minutes';
      if (!this.facts.carrier_decision || /false alarm/i.test(this.facts.carrier_decision)) {
        this.facts.carrier_decision = 'Problem still unresolved — chase carrier/broker and update in 15 minutes';
      }
      return done(
        'Understood, it is not resolved yet — I will keep chasing and update the broker in writing right now. Please tell me the moment anything changes.',
        'Problem unresolved hai — resolved claim mat karo, chase aur written update jaari rakho',
        'PROBLEM: STILL UNRESOLVED',
        'FAST_PATH'
      );
    }
    if (
      (this.facts.call_mode === 'PROBLEM' || this.facts.call_mode === 'EMERGENCY') &&
      this.problemResolvedExplicit &&
      this.isProblemResolvedText(clean) &&
      !this.falseAlarmResolved
    ) {
      this.facts.next_update_time = 'In 15 minutes';
      this.facts.carrier_decision = 'Problem resolved — confirm status and update broker in writing';
      this.facts.reefer_spoilage_risk = false;
      return done(
        'Great, glad it is resolved — please confirm the driver is rolling safely right now. I will update the broker in writing that the problem is resolved.',
        'Problem asal mein resolved — broker ko written update do',
        'PROBLEM: RESOLVED',
        'FAST_PATH'
      );
    }

    // A new HOS/delay/breakdown turn during a reefer emergency gets its
    // own live reply; the report outcome stays REEFER_SPOILAGE_RISK via
    // report_emergency_kind priority, whatever is mentioned later.
    const newProblemTurn = Boolean(
      ex.problem_kind &&
        ex.problem_kind !== 'REEFER_ALARM' &&
        !ex.emergency_kind &&
        this.facts.call_mode === 'EMERGENCY' &&
        ['REEFER_FAILURE', 'RECEIVER_REJECTION', 'SHIPPER_CLOSED_TONU'].includes(
          this.facts.report_emergency_kind || ''
        )
    );
    if ((this.facts.call_mode === 'EMERGENCY' || ex.emergency_kind) && !newProblemTurn) {
      const ek = ex.emergency_kind || this.facts.emergency_kind || 'ACCIDENT';
      const locText = this.facts.problem_location || this.facts.origin_text || '';
      const loadBit = this.facts.load_number ? ` for load ${this.facts.load_number}` : '';
      this.facts.written_notice_reminder = true;
      this.lastWrittenNoticeBanner = 'WRITTEN NOTICE REQUIRED: Email factual notice & photos to broker right after this call';
      if (ek === 'REEFER_FAILURE' && /\b(?:serial|seal)\b[^.!?\n]{0,40}\b(?:mismatch|does\s+not\s+match|doesn'?t\s+match|wrong|different)\b/i.test(clean)) {
        this.facts.carrier_decision = 'Inspect unit & get carrier disposal/service approval';
        this.facts.next_update_time = 'In 15 minutes';
        return done(
          'Keep the seal intact and the doors closed, and photograph the serial number, seal, and BOL exactly as they are. I will get written disposition before anyone breaks that seal.',
          'SERIAL/SEAL MISMATCH: Seal mat todo, photo lo, written disposition ke baghair unload nahi',
          'EMERGENCY: REEFER FAILURE',
          'FAST_PATH'
        );
      }
      if (ek === 'REEFER_FAILURE' && /\bnear\s+miss\b/i.test(clean) && /\bnobody\s+(?:was\s+)?hurt\b/i.test(clean)) {
        this.facts.carrier_decision = 'Inspect unit & get carrier disposal/service approval';
        this.facts.next_update_time = 'In 15 minutes';
        return done(
          'Thank God nobody was hurt — keep the trailer doors closed and check the exact error code and box temperature right now. Written notice goes to the broker right after this call, and I will update you in fifteen minutes.',
          'NEAR MISS: Pehle safety confirm, phir reefer doors band aur temp/code note karo',
          'EMERGENCY: REEFER FAILURE',
          'FAST_PATH'
        );
      }
      if (ek === 'REEFER_FAILURE') {
        this.facts.carrier_decision = 'Inspect unit & get carrier disposal/service approval';
        this.facts.next_update_time = 'In 15 minutes';
        return done(
          'Keep the trailer doors closed and check the exact error code and box temperature right now. Written notice goes to the broker right after this call, and I will update you in fifteen minutes.',
          'EMERGENCY REEFER: Doors band rakho, temp/code note karo, written notice bhejo',
          'EMERGENCY: REEFER FAILURE',
          'FAST_PATH'
        );
      }
      if (ek === 'RECEIVER_REJECTION') {
        this.facts.carrier_decision = 'Awaiting broker/shipper disposition & return rate';
        this.facts.next_update_time = 'In 20 minutes';
        this.facts.cargo_damage_noted = true;
        return done(
          `Keep the truck at the dock until we get the written rejection reason, seal photo, and BOL notation${loadBit}. I am notifying the broker in writing for disposition now.`,
          'REJECTED LOAD: Dock mat chhodo jab tak BOL reason/photos aur written broker notice na ho',
          'EMERGENCY: RECEIVER REJECTION',
          'FAST_PATH'
        );
      }
      if (ek === 'SHIPPER_CLOSED_TONU') {
        const waitLeave = /\bwait or leave\b|\bdo we wait\b|\bbroker is not answering\b|\bshould (?:we|i) (?:wait|leave)\b/i.test(clean);
        this.facts.carrier_decision = waitLeave
          ? 'Wait at shipper pending broker decision — do not leave without written release / TONU'
          : 'Document gate closure for TONU claim';
        this.facts.next_update_time = 'In 15 minutes';
        return done(
          waitLeave
            ? 'Wait there for now and do not leave yet — take a clear photo of the closed gate with your arrival time. I am chasing the broker for a written decision and TONU, and I will update you in fifteen minutes.'
            : 'Take a clear photo of the locked gate and save your arrival time and location proof now. I am putting the broker on written notice for TONU.',
          'SHIPPER CLOSED: Wait karo, gate photo + arrival proof, broker se written decision/TONU, 15 min update',
          'EMERGENCY: SHIPPER CLOSED (TONU)',
          'FAST_PATH'
        );
      }
      if (ek === 'MEDICAL') {
        this.facts.carrier_decision = '911/medical response first — carrier recovery after driver is safe';
        this.facts.next_update_time = 'In 15 minutes';
        return done(
          `Call 911 right now${locText ? ` for ${locText}` : ''}${loadBit} and do not move the driver unless there is immediate danger. Tell me the exact milepost and whether an ambulance is on the way.`,
          'MEDICAL: Pehle 911/ambulance, driver ko move mat karo, exact location lo',
          'EMERGENCY: MEDICAL',
          'FAST_PATH'
        );
      }
      if (ek === 'HAZMAT') {
        this.facts.carrier_decision = '911/fire hazmat response — evacuate upwind, carrier/shipper emergency contact';
        this.facts.next_update_time = 'In 15 minutes';
        return done(
          `Call 911 and fire right now${locText ? ` for ${locText}` : ''}${loadBit}, move upwind away from the leak, and do not touch the spill. Read me the placard and UN number only if you can do it from a safe distance.`,
          'HAZMAT: 911/fire, upwind evacuate, spill ko haath mat lagao, placard/UN safe distance se',
          'EMERGENCY: HAZMAT',
          'FAST_PATH'
        );
      }
      if (ek === 'SEVERE_WEATHER') {
        this.facts.carrier_decision = 'Park safely until weather/highway clears — no driving through severe weather';
        this.facts.next_update_time = 'In 20 minutes';
        return done(
          `Park safely off the highway${locText ? ` near ${locText}` : ''}${loadBit} and do not drive through the storm or flood water. Send the exact location and I will update the broker in writing.`,
          'SEVERE WEATHER: Safe park karo, storm/flood mein drive mat karo, broker written update',
          'EMERGENCY: SEVERE WEATHER',
          'FAST_PATH'
        );
      }
      if (!this.facts.safety_911_checked || !locText) {
        return done(
          'First: is the driver safe and has 911 been called? Tell me the exact highway milepost or address right now.',
          'EMERGENCY STEP 1: Pehle 911 aur driver safety check, phir exact location lo',
          `EMERGENCY: ${ek.replace(/_/g, ' ')}`,
          'FAST_PATH'
        );
      }
      // Broker notified stays as explicitly stated; promising written
      // notice in SAY THIS does not make it YES in the report.
      this.facts.next_update_time = 'In 20 minutes';
      if (/\b(?:eta|when will|deliver|recover|commit|status)\b/i.test(clean)) {
        return done(
          `Safety comes first near ${locText}${loadBit}, and I cannot guess an ETA without carrier and police clearance. I will update you by phone and email in twenty minutes.`,
          'Fake ETA mat do — carrier/safety clear hone par 20 min mein update do',
          `EMERGENCY: ${ek.replace(/_/g, ' ')}`,
          'FAST_PATH'
        );
      }
      return done(
        `Thank you for confirming safety near ${locText}${loadBit}. Get the report number and photos, and Written notice goes to the broker right after this call.`,
        '911/safety confirm ho gaya — photos/report save karo aur broker ko written notice bhejo',
        `EMERGENCY: ${ek.replace(/_/g, ' ')}`,
        'FAST_PATH'
      );
    }

    if (!this.sawCarrierSalesSignal && !ex.broker_problem_kind && !ex.paperwork_topic && (this.facts.call_mode === 'PROBLEM' || ex.problem_kind)) {
      const pk = ex.problem_kind || this.facts.problem_kind || 'BREAKDOWN';
      const locText = this.facts.problem_location || this.facts.origin_text || '';
      const loadBit = this.facts.load_number ? ` on load ${this.facts.load_number}` : '';
      // No fabricated problem time: the report uses the actual call-start
      // clock in the final confirmed timezone (never "today 8 AM CT").
      if (!locText && pk !== 'HOME_TIME' && pk !== 'DRIVER_QUIT_REFUSE') {
        return done(
          'Safety first: is the driver parked safely off the road right now? Tell me the exact location, load number, and current time.',
          'PROBLEM STEP 1: Safety + exact location/time (US & PKT) confirm karo',
          `PROBLEM: ${pk.replace(/_/g, ' ')}`,
          'FAST_PATH'
        );
      }
      if (pk === 'HOS_LIMIT') {
        const hosTzLabel =
          this.facts.delivery_tz_label || (this.facts.tz_confirmed ? this.facts.pickup_tz_label : '');
        const hosState = /\b(?:minutes?|mins?)\s+(?:left\s+)?on\b/i.test(clean)
          ? 'is almost out of hours'
          : 'is out of hours';
        if (!this.driverParkedConfirmed) {
          if (!this.facts.reefer_spoilage_risk) {
            this.facts.carrier_decision = 'Driver seeking safe legal parking — HOS limit, not yet parked';
          }
          this.facts.next_update_time = 'In 15 minutes';
          return done(
            `Safety and DOT hours come first — my driver ${hosState} at ${locText}${loadBit} and is taking the next safe legal parking now. I will confirm the exact parked location and reset time${hosTzLabel ? ` in ${hosTzLabel}` : ''} and update you in fifteen minutes.`,
            'HOS: Parked claim mat karo jab tak confirm na ho — safe legal parking pehle',
            'PROBLEM: HOS LIMIT',
            'FAST_PATH'
          );
        }
        if (!this.facts.reefer_spoilage_risk) {
          this.facts.carrier_decision = 'Driver resting per DOT HOS clock';
        }
        this.facts.next_update_time = 'When 10-hour rest completes';
        return done(
          `Safety and DOT hours come first — my driver ${hosState} at ${locText}${loadBit} and parked legally. I will verify his exact reset time${hosTzLabel ? ` in ${hosTzLabel}` : ' and timezone'} and update you in twenty minutes.`,
          'HOS kabhi mat todwana — legal rest aur US timezone clear time batao',
          'PROBLEM: HOS LIMIT',
          'FAST_PATH'
        );
      }
      if (pk === 'REEFER_ALARM') {
        this.facts.carrier_decision = 'Verify alarm code & temp with shop/carrier';
        this.facts.next_update_time = 'In 15 minutes';
        return done(
          `Have the driver keep doors shut and read the exact alarm code and box temperature right now. I will check with the carrier and call you back in fifteen minutes.`,
          'REEFER ALARM: Doors band rakho, alarm code/temp note karo, fake wada mat karo',
          'PROBLEM: REEFER ALARM',
          'FAST_PATH'
        );
      }
      if (pk === 'LATE_DELAY') {
        this.facts.next_update_time = 'In 15 minutes';
        return done(
          `Our driver is delayed near ${locText || 'the route'}${loadBit}, and I never guess a fake ETA. I am verifying his exact location with the driver and carrier and will call you back in fifteen minutes.`,
          'Fake ETA kabhi mat bolo — verified location check kar ke 15 min mein update do',
          'PROBLEM: DELAY UPDATE',
          'FAST_PATH'
        );
      }
      if ((pk as string) === 'GHOSTING' || (pk as string) === 'TRACKING_FAILURE') {
        this.facts.next_update_time = 'In 15 minutes';
        this.facts.carrier_decision = 'Driver unreachable — escalate to carrier/emergency contact, last ping only';
        return done(`The driver is not answering and I cannot confirm his exact location right now${locText ? `; the last known area was ${locText}` : ''}${loadBit}. I am escalating to the carrier and emergency contact and will update you in writing in fifteen minutes.`,'Ghosting: exact location invent mat karo — last known area, escalation, written update','PROBLEM: DRIVER UNREACHABLE','FAST_PATH');
      }
      if (pk === 'HOME_TIME' || pk === 'DRIVER_QUIT_REFUSE' || pk === 'TRUCK_IN_SHOP') {
        this.facts.next_update_time = 'In 20 minutes';
        return done('Understood — I will confirm the exact driver and truck status with the carrier right now and update you in twenty minutes. I will not promise a time I cannot verify.','Driver/truck status confirm karke update, fake promise nahi',`PROBLEM: ${pk.replace(/_/g,' ')}`,'FAST_PATH');
      }
      // Stage-advance patience: same problem + same location repeated
      // with no new facts gets a patient holding line, not another
      // safety interrogation or a rushed stage advance.
      const problemKey = `${pk}|${locText}|${this.facts.load_number}`;
      if (problemKey === this.lastProblemKey) this.problemRepeatCount += 1;
      else { this.lastProblemKey = problemKey; this.problemRepeatCount = 0; }
      if (this.problemRepeatCount >= 1 && !ex.location_mention && !ex.load_number) {
        return done(
          `I am still on it${loadBit} and I will update you in twenty minutes with verified news. Please tell me only if anything changes.`,
          'Problem patience: same update repeat par safety interrogation dobara nahi, patient holding line',
          `PROBLEM: ${pk.replace(/_/g, ' ')} — HOLDING`,
          'FAST_PATH'
        );
      }
      if (!this.facts.reefer_spoilage_risk) {
        this.facts.carrier_decision = 'Confirming carrier recovery / repair plan';
      }
      this.facts.next_update_time = 'In 20 minutes';
      const unsafeNow = /\b(?:not safe|live lane|traffic flying|in the road|blocking a lane)\b/i.test(clean);
      if (unsafeNow) {
        this.facts.carrier_decision = 'Driver unsafe — 911/hazards first, then recovery plan';
        return done(
          `Call 911 right now${locText ? ` for ${locText}` : ''}${loadBit}, hazards on, and get behind a barrier only if it is safe to move. Tell me the exact milepost and whether police are on the way.`,
          'BREAKDOWN UNSAFE: Safe claim mat karo — 911, hazards, barrier, exact milepost',
          `PROBLEM: ${pk.replace(/_/g, ' ')}`,
          'FAST_PATH'
        );
      }
      const safeClaim = this.facts.safety_911_checked || this.driverParkedConfirmed || /\bdriver is safe\b/i.test(clean);
      return done(
        safeClaim
          ? `The driver is safe near ${locText || 'highway shoulder'}${loadBit}, and we are getting the repair or recovery plan confirmed now. I will call you back in twenty minutes with an exact update.`
          : `Please confirm the driver is parked safely off the road near ${locText || 'the highway'}${loadBit} right now. I am confirming the repair or recovery plan and will call you back in twenty minutes.`,
        'PROBLEM: Safety confirm kiye baghair safe claim mat karo — location, carrier decision, update',
        `PROBLEM: ${pk.replace(/_/g, ' ')}`,
        'FAST_PATH'
      );
    }

    if (ex.broker_problem_kind && !this.sawCarrierSalesSignal && !isFreshFullLoadPitch) {
      const bpk = ex.broker_problem_kind;
      const agreed = this.facts.agreed_rate_total ?? this.facts.broker_offer_total;
      if (bpk === 'RATE_CON_MISMATCH') {
        const rateStr = agreed ? `$${agreed.toLocaleString()}` : 'our agreed rate';
        return done(
          `Hold on — we agreed on ${rateStr}, and this revised rate confirmation shows different numbers. Please send a corrected rate con matching ${rateStr} before we sign.`,
          'RATE CON MISMATCH: Sign mat karo jab tak agreed rate fix na ho',
          'PROBLEM: RATE CON MISMATCH',
          'FAST_PATH'
        );
      }
      if (bpk === 'BAIT_AND_SWITCH') {
        return done(
          'Those details do not match what was posted for rate, weight, or lane. Please confirm the exact specs first so I can give you an accurate rate.',
          'BAIT & SWITCH: Asal weight/miles/rate confirm kiye bina book mat karo',
          'PROBLEM: BAIT & SWITCH',
          'FAST_PATH'
        );
      }
      if (bpk === 'DOUBLE_BROKER_FRAUD') {
        return done(
          'Let us pause — we only run rate cons under our carrier MC directly with the verified FMCSA broker. Please confirm your phone number on SAFER before we share paperwork.',
          'FRAUD CHECK: Sirf verified FMCSA broker aur carrier MC par kaam karo',
          'FRAUD CHECK STOP',
          'FAST_PATH'
        );
      }
      if (bpk === 'APPOINTMENT_CHANGE') {
        return done(
          'Changing that appointment affects our driver HOS clock and next load. Let me confirm with my carrier if the new window fits, and confirm layover if pushed a day.',
          'APPOINTMENT CHANGE: Carrier HOS check karo aur overnight push ho to layover maango',
          'PROBLEM: APPT CHANGE',
          'FAST_PATH'
        );
      }
      if (bpk === 'DETENTION_CLAIM') {
        const minDet = profile.min_detention_per_hr ?? 50;
        return done(
          `We will document the exact arrival and departure times, and we request detention after two free hours at $${minDet} to $75 per hour. Please approve the detention amount in writing before departure.`,
          `DETENTION CLAIM: Arrival/departure proof rakho aur $${minDet}-$75/hr written approval maango — ELD check-in invent mat karo`,
          'CLAIM: DETENTION LIVE',
          'FAST_PATH'
        );
      }
      if (bpk === 'LUMPER_CLAIM') {
        const noReceipt = /\b(?:lost (?:the )?receipt|no receipt|without (?:a )?receipt)\b/i.test(clean);
        this.paperworkTopic = 'LUMPER_RECEIPT';
        if (noReceipt) this.paperworkUnresolved = true;
        this.syncAcceptanceFacts();
        return done(
          noReceipt
            ? 'Without the receipt, reimbursement is not guaranteed, so please ask the receiver for a duplicate itemized receipt right away. Send the BOL notation and payment proof with it, and never invent a receipt.'
            : 'Please send an EFS or Comcheck code or add full lumper reimbursement on a revised rate con once we attach the itemized receipt. I will confirm the receipt amount in writing.',
          'LUMPER CLAIM: Receipt hai to attach karo, nahi hai to duplicate maango — receipt invent mat karo',
          'CLAIM: LUMPER RECEIPT',
          'FAST_PATH'
        );
      }
      if (bpk === 'TRACKING_FAILURE') {
        const hasEld = Boolean(profile.eld_provider && profile.tracking_capable);
        return done(
          hasEld
            ? `I am checking the ${profile.eld_provider} tracking link with the driver now and will update you in fifteen minutes. Remember, we never share ELD portal passwords.`
            : 'I cannot confirm a live tracking link right now, so I am verifying the exact location with the driver and carrier. I will update you in fifteen minutes, and we never share ELD portal passwords.',
          'TRACKING DROP: ELD provider confirm kiye baghair live link claim mat karo — password kabhi mat do',
          'PROBLEM: TRACKING RESTART',
          'FAST_PATH'
        );
      }
    }

    if ((ex.paperwork_topic || this.paperworkTopic) && !isFreshFullLoadPitch && !this.sawCarrierSalesSignal) {
      const pt = ex.paperwork_topic || this.paperworkTopic!;
      const validMail = !this.isPlaceholderEmail(profile.dispatch_email) ? profile.dispatch_email : 'dispatchgohar@gmail.com';
      const PAPERWORK_ANSWERS: Record<string, { say: string; why: string; badge: string }> = {
        FACTORING_NOA: {
          say: profile.factoring_remit_to || profile.factoring_company
            ? `Match the broker remit-to strictly to ${profile.factoring_remit_to || profile.factoring_company}. Never change remit-to without written release.`
            : 'Let me confirm our exact factoring remit-to and Notice of Assignment with the carrier in writing before anyone changes payment instructions. Never change remit-to without a written release.',
          why: 'NOA aur factoring remit-to exact match check karo',
          badge: 'PAPERWORK: FACTORING NOA',
        },
        QUICK_PAY_COMPARE: {
          say: 'Compare the quick-pay discount fee against standard factoring before choosing it. On a first load we stay with standard settlement unless carrier approves.',
          why: 'Quick pay fee vs factoring compare karo — first load push nahi',
          badge: 'PAPERWORK: QUICK PAY',
        },
        NON_PAYMENT_LADDER: {
          say: 'Send a written payment demand today with the clean POD and rate con attached. Stop new loads for that broker, then prepare the BMC-84 bond claim packet.',
          why: 'Non-payment ladder: 1) Written demand -> 2) Stop loads -> 3) Bond claim',
          badge: 'PAPERWORK: NON-PAYMENT',
        },
        POD_CHASE: {
          say: `Tell the driver to photograph every signed BOL page clearly before leaving the dock. Email the clean POD PDF to ${validMail} right away.`,
          why: 'Dock chhodne se pehle clean signed POD photo lo',
          badge: 'PAPERWORK: POD CHASE',
        },
        LUMPER_RECEIPT: {
          say: /\b(?:lost (?:the )?receipt|no receipt|without (?:a )?receipt)\b/i.test(clean)
            ? 'Without the receipt, reimbursement is not guaranteed, so ask the receiver for a duplicate itemized receipt today. Attach the BOL notation and payment proof, and never invent a receipt.'
            : 'Get a clear itemized lumper receipt before leaving the receiver and upload it same day. We attach it to get full reimbursement on the revised rate con.',
          why: 'Clear itemized lumper receipt ke bina reimbursement nahi milta',
          badge: 'PAPERWORK: LUMPER RECEIPT',
        },
        ACCESSORIAL_PROOF: {
          say: 'Attach the documented arrival and departure times and signed BOL in-and-out times for every claim. Lock the dollar figure on a revised rate confirmation.',
          why: 'Documented arrival/departure + signed BOL times accessorial claim ke liye zaroori hain',
          badge: 'PAPERWORK: ACCESSORIAL PROOF',
        },
        CARGO_DAMAGE_NOTATION: {
          say: 'Have the driver note exact damage or shortage on the signed BOL and take photos before leaving. Send written notice to the broker right away.',
          why: 'Damage/shortage BOL par likhwao, photos lo aur written notice bhejo',
          badge: 'PAPERWORK: DAMAGE NOTATION',
        },
        SETUP_PACKET_CHECKLIST: {
          say: this.isAuthorizedBonaFideAgent(profile)
            ? 'I will send our carrier setup packet with matching W-9, COI, and MC letter for FMCSA callback verification. We never include driver CDL copies in setup emails.'
            : 'Let me confirm our signed carrier authority, MC, W-9, and COI with the carrier in sixty seconds before sending the setup packet. We never include driver CDL copies in setup emails.',
          why: 'W-9/COI/MC match bhejo — CDL pre-booking mat bhejo',
          badge: 'PAPERWORK: SETUP PACKET',
        },
        INVOICE_CORRECTION: {
          say: 'Send a corrected itemized invoice showing linehaul plus approved accessorials with the revised rate con attached. Confirm the adjusted pay date in writing.',
          why: 'Corrected invoice + revised rate con bhej kar written date lo',
          badge: 'PAPERWORK: INVOICE FIX',
        },
        FEE_COLLECTION_LADDER: {
          say: 'Our dispatch fee is $250 per truck Monday in advance for a worked week, and $0 if zero loads booked that week. If overdue, send a polite reminder first and pause dispatch per agreement.',
          why: 'Fee ladder: Worked = $250 / 0 loads = $0 / overdue par agreement ke mutabiq pause',
          badge: 'BILLING: $250 LADDER',
        },
      };
      const pAns = PAPERWORK_ANSWERS[pt] || PAPERWORK_ANSWERS.SETUP_PACKET_CHECKLIST;
      return done(pAns.say, pAns.why, pAns.badge, 'FAST_PATH');
    }

    // 1C) OFF-TOPIC & TONE ENGINE (Funny -> Ack/Callback ZERO copilot jokes; Rude -> Calm Voss Label; 1+1+1 Bridge)
    const tone = this.facts.broker_tone || 'NEUTRAL';
    const hasLoadMoveInTurn = Boolean(
      ex.total_rate || ex.loaded_miles || ex.profile_requests.length > 0 || ex.is_broker_accept || ex.is_broker_goodbye
    );
    if (tone === 'RUDE' && !hasLoadMoveInTurn) {
      const bridge = this.buildStageBridge();
      return done(
        `It sounds like you're under tight pressure on this one. I want to make it easy for you — ${bridge}`,
        'Rude broker: slow calm voice, label lagao, kabhi behas ya "calm down" mat bolo',
        'TONE: RUDE → CALM BRIDGE',
        'FAST_PATH'
      );
    }

    if (ex.off_topic_kind || tone === 'FUNNY') {
      const jokeRef = /\bday job\b/i.test(clean)
        ? 'Haha, keeping the trucks loaded is definitely my day job!'
        : /\blunch\b/i.test(clean)
        ? 'Haha, next load on you then!'
        : 'Haha, I hear you!';
      if (!hasLoadMoveInTurn) {
        const bridge = this.buildStageBridge();
        if (tone === 'FUNNY') {
          return done(
            `${jokeRef} ${bridge}`,
            'Funny broker: haso + callback do, KHUD JOKE MAT MARO, phir load par wapas',
            'TONE: FUNNY → BRIDGE',
            'FAST_PATH'
          );
        }
        if (ex.off_topic_kind === 'WEATHER' || ex.off_topic_kind === 'WEEKEND_SPORTS') {
          const loadFact = this.facts.origin_text
            ? `Our ${this.facts.equipment.replace('_', ' ')} is ready in ${this.facts.origin_text}.`
            : 'Our truck is ready today.';
          return done(
            `It's dry and clear on our end! ${loadFact} ${bridge}`,
            'Safe small talk (1+1+1): 1 jawab + 1 load fact + 1 sawal wapas (5s max)',
            'OFF-TOPIC (1+1+1)',
            'FAST_PATH'
          );
        }
        if (ex.off_topic_kind === 'ANOTHER_TRUCK') {
          return done(
            `Let me check with my team on our other trucks. Right now this truck is ready — ${bridge}`,
            'Doosre truck ka check karne ka bol kar isi load par focus lao',
            'ANOTHER TRUCK → FOCUS LOAD',
            'FAST_PATH'
          );
        }
        if (ex.off_topic_kind === 'POLITICS_RELIGION') {
          return done(
            `I stay neutral on that so I can focus on loads! ${bridge}`,
            'Politics/religion par koi opinion mat do — load par wapas aao',
            'DEFLECT → BACK TO LOAD',
            'FAST_PATH'
          );
        }
        return done(
          `Good question! ${bridge}`,
          'Off-topic sawal pyar se taal kar current stage par wapas aao',
          'OFF-TOPIC → BACK TO LOAD',
          'FAST_PATH'
        );
      }
      // Mixed turn (off-topic or funny remark paired WITH a rate/question): answer the remark concisely before the rate/question!
      if (ex.off_topic_kind === 'WEATHER') {
        combinedPrefixes.push("It's clear and dry on our end!");
      } else if (ex.off_topic_kind === 'POLITICS_RELIGION') {
        combinedPrefixes.push('I stay neutral on that so I can focus on your load.');
      } else if (ex.off_topic_kind === 'ANOTHER_TRUCK') {
        combinedPrefixes.push('Let me check our other trucks with my team right after this.');
      } else if (tone === 'FUNNY') {
        combinedPrefixes.push(jokeRef);
      }
    }

    // 2) OUT-OF-SCOPE QUESTION (Insurance / Factoring / Hazmat / TWIC -> Exact Stall Line, NEVER freeze)
    if (ex.out_of_scope_question && !ex.total_rate && !ex.loaded_miles) {
      return done(
        tmpl.stall_out_of_scope.say,
        tmpl.stall_out_of_scope.why_ur,
        'STALL — CONFIRM WITH DRIVER',
        'FAST_PATH'
      );
    }

    // 2B) LOWBALL RATE-PER-MILE WITHOUT MILES ("can you haul this for $1.50?")
    if (ex.rate_per_mile_hint && !this.facts.loaded_miles) {
      const eqRule = rateCfg.equipment[this.facts.equipment];
      if (ex.rate_per_mile_hint < eqRule.default_walk_away_floor_rpm) {
        return done(
          `At $${ex.rate_per_mile_hint.toFixed(2)} a mile I cannot cover truck costs on this lane. Can we do $${eqRule.target_counter_1_rpm.toFixed(2)} a mile all-in?`,
          `Lowball $${ex.rate_per_mile_hint.toFixed(2)}/mi floor ($${eqRule.default_walk_away_floor_rpm}/mi) se kam hai — $${eqRule.target_counter_1_rpm.toFixed(2)}/mi maango`,
          `LOWBALL $${ex.rate_per_mile_hint.toFixed(2)}/mi`,
          'FAST_PATH'
        );
      }
    }

    // Build combined prefixes ONLY for a genuine one-breath full load offer (rate + miles IN THIS TURN),
    // NOT for follow-up question turns after Turn 0!
    if (isFreshFullLoadPitch && !combinedPrefixes.length) {
      // already initialized above
    }

    // 3) CARRIER PROFILE & MULTI-QUESTION ROUTER (Always answers EVERY question asked in this turn; NEVER stalls or repeats closing!)
    if (ex.profile_requests.length > 0) {
      const dispName = this.store.getCarrierStore().dispatcher?.name || 'Ali Gohar';
      const dispCompany = this.store.getCarrierStore().dispatcher?.company || 'Gohar Dispatch';
      const rawCarrierName = (profile.w9_legal_name || profile.carrier_name || '').trim();
      const hasRealCarrier = !this.isPlaceholderCarrierName(rawCarrierName);
      const legalCarrierName = hasRealCarrier ? rawCarrierName : '';
      const emailIsPlaceholder = this.isPlaceholderEmail(profile.dispatch_email);
      const qParts: string[] = [];
      const qFlags: string[] = [];
      const qWhy: string[] = [];
      let soloBadge = '';
      let dispatcherIntroAdded = false;

      for (const req of ex.profile_requests) {
        if (req === 'DISPATCHER_NAME' || req === 'DISPATCHER_COMPANY') {
          if (!dispatcherIntroAdded) {
            qParts.push(`I'm ${dispName} with ${dispCompany}.`);
            qWhy.push(`Apna naam ${dispName} aur ${dispCompany} batao`);
            soloBadge = soloBadge || 'GOHAR DISPATCH INTRO';
            dispatcherIntroAdded = true;
          }
        } else if (req === 'DISPATCH_EXPERIENCE') {
          qParts.push(`I work full US business hours with ${dispCompany} handling load search, rate negotiation, and fast packets with written updates.`);
          qWhy.push(`${dispCompany} ka kaam aur US-hours reliability batao (jhoot nahi)`);
          soloBadge = soloBadge || 'DISPATCH EXPERIENCE';
        } else if (req === 'MC') {
          if (!this.plausibleMc(profile)) {
            this.facts.mc_asked_not_given = true;
            qFlags.push('MC missing in profile — Profile tab mein add karein');
            qParts.push(
              ex.profile_requests.length > 1 || isFreshFullLoadPitch
                ? 'I will confirm our MC number with my driver in sixty seconds.'
                : tmpl.stall_out_of_scope.say
            );
            qWhy.push('MC missing in profile');
            soloBadge = soloBadge || 'MC MISSING — STALL';
            this.advanceStage('MC_VERIFICATION');
          } else {
            const carrierClause = hasRealCarrier ? ` under ${legalCarrierName}` : '';
            const line = isFreshFullLoadPitch
              ? `Our MC is ${this.plausibleMc(profile)}.`
              : `Our MC number is ${this.plausibleMc(profile)}${carrierClause}.${profile.dot_number && ex.profile_requests.length === 1 ? ` DOT is ${profile.dot_number}.` : ''}`;
            qParts.push(line);
            qWhy.push(`MC# ${this.plausibleMc(profile)}`);
            soloBadge = soloBadge || `MC# ${this.plausibleMc(profile)}`;
          }
        } else if (req === 'DOT') {
          if (!profile.dot_number) {
            qFlags.push('DOT missing in profile — Profile tab mein add karein');
            qParts.push(ex.profile_requests.length > 1 || isFreshFullLoadPitch ? 'I will confirm our DOT number in sixty seconds.' : tmpl.stall_out_of_scope.say);
            qWhy.push('DOT profile mein khali hai');
            soloBadge = soloBadge || 'DOT MISSING — STALL';
          } else {
            const carrierClause = hasRealCarrier ? ` for ${legalCarrierName}` : '';
            qParts.push(isFreshFullLoadPitch ? `Our DOT is ${profile.dot_number}.` : `Our DOT number is ${profile.dot_number}${carrierClause}.`);
            qWhy.push(`DOT# ${profile.dot_number}`);
            soloBadge = soloBadge || `DOT# ${profile.dot_number}`;
          }
        } else if (req === 'DRIVER') {
          if (!profile.driver_name || !profile.driver_phone) {
            qFlags.push('MISSING PROFILE: Driver Name ya Phone empty hai — Profile tab mein update karein');
            qParts.push(tmpl.stall_out_of_scope.say);
            qWhy.push('Driver detail missing hai');
            soloBadge = soloBadge || 'MISSING DRIVER INFO';
          } else {
            qParts.push(`My driver is ${profile.driver_name}, cell ${profile.driver_phone}, truck ${profile.truck_number || 'ready'}, trailer ${profile.trailer_number || '53-foot'}.`);
            qWhy.push(`Driver ${profile.driver_name}`);
            soloBadge = soloBadge || 'DRIVER DETAILS';
          }
        } else if (req === 'TRUCK') {
          if (!profile.truck_number && !profile.trailer_number) {
            qFlags.push('MISSING PROFILE: Truck/Trailer number empty hai');
            qParts.push(tmpl.stall_out_of_scope.say);
            qWhy.push('Truck/Trailer number missing');
            soloBadge = soloBadge || 'MISSING TRUCK#';
          } else {
            qParts.push(`Truck number is ${profile.truck_number || 'confirming'} and trailer number is ${profile.trailer_number || 'confirming'}.`);
            qWhy.push('Truck/trailer number batao');
            soloBadge = soloBadge || 'TRUCK / TRAILER #';
          }
        } else if (req === 'EMAIL') {
          const rateAmt = this.facts.agreed_rate_total ?? this.facts.broker_offer_total;
          // An email request alone never books: only explicit acceptance
          // plus the full booking gate can confirm a deal here.
          const gate = this.bookingGate(profile);
          const canConfirmDeal = Boolean(
            this.explicitAcceptance && rateAmt && !this.facts.rate_jump_unconfirmed
          );
          if (emailIsPlaceholder) {
            qFlags.push('Real email set karo — Profile tab mein dispatch email update karein!');
            qWhy.push('Real email set karo — placeholder email bolna mana hai');
            if (canConfirmDeal && rateAmt) {
              this.facts.agreed_rate_total = rateAmt;
              this.advanceStage('MC_VERIFICATION');
              const origLabel = this.facts.origin_text || 'pickup';
              const destLabel = this.facts.destination_text || 'destination';
              const pickupBit = this.facts.pickup_time_us
                ? `, pickup ${this.facts.pickup_time_us}`
                : this.facts.pickup_time_raw
                ? `, pickup ${this.facts.pickup_time_raw} ${this.facts.pickup_tz_label}`
                : '';
              const delBit = this.facts.delivery_time_us ? `, delivery ${this.facts.delivery_time_us}` : '';
              this.facts.readback_sent = true;
              const carrierPaperworkClause = hasRealCarrier
                ? ` Please put the rate confirmation under ${legalCarrierName} —`
                : '';
              if (!hasRealCarrier) {
                qFlags.push('MISSING PROFILE: Carrier legal name empty — Profile tab mein add karein');
              }
              qParts.push(
                `Confirmed at $${rateAmt.toLocaleString()} total${pickupBit}${delBit} (${origLabel} to ${destLabel}).${carrierPaperworkClause} let me confirm our verified dispatch email right back to you in sixty seconds.`
              );
              soloBadge = soloBadge
                ? `${soloBadge} + CONFIRMED — SET EMAIL`
                : `CONFIRMED — SET EMAIL`;
            } else {
              qParts.push(
                'Let me confirm our verified dispatch email and send it right over in sixty seconds — please hold one moment.'
              );
              soloBadge = soloBadge ? `${soloBadge} + SET REAL EMAIL` : 'SET REAL EMAIL (STALL)';
            }
          } else if (canConfirmDeal && rateAmt) {
            if (!gate.ok) {
              this.advanceStage('MC_VERIFICATION');
              const gateReason = gate.reasons[0] || 'NEED_CARRIER_MC_AGREEMENT';
              if (gateReason === 'NEED_CARRIER_MC_AGREEMENT') {
                this.lastBonaFideStallFlag = 'BONA FIDE AGENT STALL: Carrier name, MC#, & signed agreement required in Profile before booking!';
                this.lastMissingProfileFlag = this.lastBonaFideStallFlag;
                qParts.push(
                  `You can send the rate con details to ${profile.dispatch_email}, and let me confirm our signed carrier authority and MC with my carrier in sixty seconds before locking this load.`
                );
                qWhy.push('Bona Fide Agent Gate: Carrier name, MC, aur signed agreement ke bina BOOK nahi!');
                soloBadge = 'STALL — NEED CARRIER/MC/AGREEMENT';
              } else if (gateReason.startsWith('HARD_REFUSE')) {
                qParts.push(
                  `You can email me at ${profile.dispatch_email}, but we have to pass on this load today due to our truck limits. Please keep my number for the next load.`
                );
                qWhy.push(`Booking gate hard refuse: ${gate.reasons.join(', ')}`);
                soloBadge = 'HARD REFUSE — CANNOT BOOK';
              } else if (gateReason === 'BELOW_FLOOR' || gateReason === 'BELOW_RED_TARGET') {
                qParts.push(
                  `You can email me at ${profile.dispatch_email}, and let me confirm the $${rateAmt.toLocaleString()} rate with my carrier before locking it. What is the best all-in rate your customer can approve?`
                );
                qWhy.push('Booking gate: rate floor se neeche hai — carrier decision ke bina BOOK nahi');
                soloBadge = 'STALL — CARRIER DECISION (BELOW FLOOR)';
              } else if (gateReason === 'ACCESSORIAL_DOWNGRADE') {
                qParts.push(
                  `You can email me at ${profile.dispatch_email}, but detention and TONU need to match standard terms in writing before we book. Can we fix those terms on the rate con?`
                );
                qWhy.push(`Accessorial downgrade: ${this.facts.accessorial_downgrade_flag}`);
                soloBadge = 'STALL — FIX ACCESSORIAL TERMS';
              } else {
                qParts.push(
                  `You can email me at ${profile.dispatch_email}, and let me confirm the $${rateAmt.toLocaleString()} rate and exact details with my carrier in sixty seconds before locking this load.`
                );
                qWhy.push(`Booking gate pending: ${gate.reasons.join(', ')}`);
                soloBadge = 'STALL — CONFIRM DETAILS';
              }
            } else {
              this.facts.broker_accepted = true;
              this.facts.agreed_rate_total = rateAmt;
              this.advanceStage('CLOSING');
              const origLabel = this.facts.origin_text || 'pickup';
              const destLabel = this.facts.destination_text || 'destination';
              const pickupBit = this.facts.pickup_time_us
                ? `, pickup ${this.facts.pickup_time_us}`
                : this.facts.pickup_time_raw
                ? `, pickup ${this.facts.pickup_time_raw} ${this.facts.pickup_tz_label}`
                : '';
              const delBit = this.facts.delivery_time_us ? `, delivery ${this.facts.delivery_time_us}` : '';
              this.facts.readback_sent = true;
              if (hasRealCarrier) {
                qParts.push(
                  `Confirmed at $${rateAmt.toLocaleString()} total${pickupBit}${delBit} (${origLabel} to ${destLabel}). Please put the rate confirmation under ${legalCarrierName} and send it to ${profile.dispatch_email}!`
                );
              } else {
                qFlags.push('MISSING PROFILE: Carrier legal name empty — Profile tab mein add karein');
                qParts.push(
                  `Confirmed at $${rateAmt.toLocaleString()} total${pickupBit}${delBit} (${origLabel} to ${destLabel}). You can send the rate confirmation to ${profile.dispatch_email}!`
                );
              }
              qWhy.push(`Deal $${rateAmt.toLocaleString()} book — email ${profile.dispatch_email} do`);
              soloBadge = soloBadge ? `${soloBadge} + BOOK IT — $${rateAmt.toLocaleString()}` : `BOOK IT — $${rateAmt.toLocaleString()}`;
            }
          } else {
            qParts.push(`You can send the rate confirmation to ${profile.dispatch_email}.`);
            qWhy.push(`Email ${profile.dispatch_email} batao`);
            soloBadge = soloBadge || 'DISPATCH EMAIL';
          }
        } else if (req === 'ELD_PASSWORD') {
          qParts.push(
            profile.eld_provider && profile.tracking_capable
              ? 'We send a live consented ELD tracking link right after booking — we never share ELD login passwords.'
              : 'We send a consented tracking link after booking once I confirm our exact ELD setup, and we never share ELD login passwords.'
          );
          qWhy.push('ELD password kabhi mat do');
          soloBadge = soloBadge || 'VETTING: ELD LINK ONLY';
        } else if (req === 'CDL_COPY') {
          qParts.push(tmpl.vetting_rules?.cdl_policy || 'The driver shows the physical CDL at the shipper dock at check-in; we do not email license copies pre-booking.');
          qWhy.push('CDL dock par dikhaya jayega');
          soloBadge = soloBadge || 'VETTING: CDL AT DOCK';
        } else if (req === 'QUICK_PAY') {
          qParts.push(tmpl.vetting_rules?.payment_policy || 'Standard broker settlement works fine for our first load together — let us lock the rate con first.');
          qWhy.push('First load standard pay');
          soloBadge = soloBadge || 'VETTING: STANDARD PAY';
        } else if (req === 'FMCSA_VERIFY') {
          if (profile.fmcsa_phone_verified && this.plausibleMc(profile)) {
            qParts.push('Please call the phone number listed on FMCSA — it rings right to our team, and our packet goes over in five minutes.');
          } else {
            qFlags.push('MISSING PROFILE: FMCSA phone/MC not verified — Profile tab mein update karein');
            qParts.push('Please verify our carrier through the FMCSA listing, and let me confirm the exact MC and listed phone in sixty seconds before sharing paperwork.');
          }
          qWhy.push('FMCSA phone verify karne ka bolo');
          soloBadge = soloBadge || 'VETTING: FMCSA CHECK';
        } else if (req === 'TRACKING') {
          if (!profile.tracking_capable || !profile.eld_provider) {
            qFlags.push('MISSING PROFILE: ELD provider/tracking not confirmed — Profile tab mein update karein');
            qParts.push('Let me confirm our exact ELD tracking setup with the carrier in sixty seconds so I give you the accurate answer.');
            qWhy.push('ELD provider profile mein confirm nahi — live tracking claim mat karo');
            soloBadge = soloBadge || 'TRACKING STALL';
          } else {
            qParts.push(`Yes, we provide live consented ${profile.eld_provider} tracking after booking, not manual-only updates.`);
            qWhy.push('Live tracking confirm karo');
            soloBadge = soloBadge || 'VETTING: LIVE TRACKING';
          }
        } else if (req === 'INSURANCE') {
          const al = profile.insurance_auto_liability?.trim();
          const cargo = profile.insurance_cargo?.trim();
          if (!al && !cargo) {
            qFlags.push('MISSING PROFILE: Auto Liability / Cargo limits empty — Profile tab mein update karein');
            qParts.push("I'll verify our exact cargo insurance limits with my carrier in sixty seconds.");
            qWhy.push('Insurance limits profile mein khali hain');
            soloBadge = soloBadge || 'MISSING INSURANCE — STALL';
          } else {
            const carrierClause = hasRealCarrier ? `${legalCarrierName} carries` : 'our carrier carries';
            qParts.push(`Yes, ${carrierClause} ${al || 'active auto liability'}${cargo ? ` and ${cargo} cargo` : ''} on our COI, and we send the packet in five minutes.`);
            qWhy.push('COI sach batao');
            soloBadge = soloBadge || 'VETTING: INSURANCE OK';
          }
        } else if (req === 'FACTORING') {
          if (!profile.factoring_company?.trim()) {
            qFlags.push('MISSING PROFILE: Factoring company empty — Profile tab mein update karein');
            qParts.push(ex.profile_requests.length > 1 || isFreshFullLoadPitch ? "I'll verify our billing setup in sixty seconds." : tmpl.stall_out_of_scope.say);
            qWhy.push('Factoring info khali hai');
            soloBadge = soloBadge || 'MISSING FACTORING — STALL';
          } else {
            qParts.push(`We factor through ${profile.factoring_company} and include our Notice of Assignment in our packet.`);
            qWhy.push('Factoring details do');
            soloBadge = soloBadge || 'VETTING: FACTORING OK';
          }
        } else if (req === 'SAFETY_RATING') {
          if (!profile.safety_rating?.trim()) {
            qFlags.push('MISSING PROFILE: Safety Rating empty — Profile tab mein update karein');
            qParts.push(tmpl.stall_out_of_scope.say);
            soloBadge = soloBadge || 'MISSING SAFETY RATING';
          } else {
            const carrierClause = hasRealCarrier ? ` for ${legalCarrierName}` : '';
            qParts.push(`Our FMCSA safety rating is ${profile.safety_rating}${carrierClause}.`);
            soloBadge = soloBadge || 'VETTING: SAFETY OK';
          }
        } else if (req === 'AUTHORITY_AGE') {
          if (profile.authority_age_days === undefined || profile.authority_age_days === null) {
            qFlags.push('MISSING PROFILE: Authority Age (days) empty — Profile tab mein update karein');
            qParts.push(tmpl.stall_out_of_scope.say);
            soloBadge = soloBadge || 'MISSING AUTHORITY AGE';
          } else {
            const carrierClause = hasRealCarrier ? ` under ${legalCarrierName}` : '';
            qParts.push(`Our MC authority has been active ${profile.authority_age_days} days with a clean record${carrierClause}.`);
            soloBadge = soloBadge || 'VETTING: AUTHORITY OK';
          }
        }
      }

      if (qFlags.length > 0) {
        this.lastMissingProfileFlag = qFlags.join(' · ');
      }

      if (!isFreshFullLoadPitch && qParts.length > 0) {
        if (ex.operational_question === 'DISPATCH_IDENTITY') {
          if (hasRealCarrier) {
            qParts.push(`I dispatch directly with ${dispCompany} for ${legalCarrierName} — all rate cons go strictly in ${legalCarrierName}'s name.`);
          } else {
            qFlags.push('MISSING PROFILE: Carrier legal name empty — Profile tab mein add karein');
            this.lastMissingProfileFlag = qFlags.join(' · ');
            qParts.push(`I dispatch directly with ${dispCompany} — rate cons always go strictly in our carrier's legal name, so let me confirm the exact carrier name in sixty seconds.`);
          }
        }
        const onlyIntroAndOrEmail = ex.profile_requests.every(
          (r) => r === 'DISPATCHER_NAME' || r === 'DISPATCHER_COMPANY' || r === 'EMAIL'
        );
        if (this.facts.rate_jump_unconfirmed && this.facts.broker_offer_total) {
          if (this.stage === 'WALK_AWAY') this.stage = 'NUMBER_READBACK';
          else this.advanceStage('NUMBER_READBACK');
          this.facts.readback_sent = true;
          qParts.push(`Just to verify before booking — did you say $${this.facts.broker_offer_total.toLocaleString()} total?`);
          soloBadge = `VERIFY RATE ($${this.facts.broker_offer_total.toLocaleString()}) + ${soloBadge}`;
        } else if (
          (!ex.profile_requests.includes('EMAIL') || emailIsPlaceholder) &&
          !(onlyIntroAndOrEmail && !this.facts.origin_market && !this.facts.broker_offer_total)
        ) {
          qParts.push(this.buildStageBridge());
        }
        const cappedQParts = qParts.length > 3 ? [qParts[0], 'I will verify the remaining carrier details in sixty seconds and send them in writing.', qParts[qParts.length-1]] : qParts;
        const joinedQ =
          cappedQParts.length > 1
            ? `${cappedQParts
                .slice(0, -1)
                .map((p) => p.replace(/[.!?]+$/, '').trim())
                .join('; ')}. ${cappedQParts[cappedQParts.length - 1]}`
            : cappedQParts[0];
        return done(
          joinedQ.replace(/\s+/g, ' ').trim(),
          qWhy.join(' · ') || 'Broker ke sawaal ka foran aur sach jawab do',
          ex.profile_requests.length > 1 ? soloBadge : soloBadge || 'PROFILE ANSWER',
          'FAST_PATH'
        );
      }
      if (isFreshFullLoadPitch) {
        combinedPrefixes.push(...qParts);
      }
    }

    if (this.isFeeQuestionText(clean, ex) && this.facts.origin_text && this.facts.call_mode === 'BROKER') {
      return done(
        `Our carrier pays our dispatch fee separately, so it never changes your rate. ${this.buildStageBridge()}`,
        'Broker fee sawaal: carrier pay karta hai, rate par asar nahi — load par wapas aao',
        'FEE: CARRIER PAYS',
        'FAST_PATH'
      );
    }

    // 3B) OPERATIONAL QUESTIONS (Truck readiness, dispatch vs double-broker, trailer specs, HOS, rate con receipt)
    if (!isFreshFullLoadPitch && ex.operational_question && !(ex.operational_question === 'RATE_CON_SENT' && ex.is_broker_goodbye)) {
      const legalCarrierName = profile.w9_legal_name || profile.carrier_name;
      if (ex.operational_question === 'RATE_CON_SENT') {
        const realEmail = !this.isPlaceholderEmail(profile.dispatch_email) ? profile.dispatch_email : 'our dispatch email';
        return done(
          `Thank you! I am checking our inbox at ${realEmail} right now — we will sign and return it quickly, and update you as soon as the driver is loaded!`,
          'Rate con milne ki confirm aur fast signature ka bharosa do',
          'RATE CON CHECKING',
          'FAST_PATH'
        );
      }
      if (ex.operational_question === 'DISPATCH_IDENTITY') {
        const dispCompany = this.store.getCarrierStore().dispatcher?.company || 'Gohar Dispatch';
        const hasRealCarrier = !this.isPlaceholderCarrierName(legalCarrierName);
        if (!this.plausibleMc(profile) || !hasRealCarrier) {
          const missingBits = [
            !hasRealCarrier ? 'Carrier legal name' : '',
            !this.plausibleMc(profile) ? 'MC#' : '',
          ]
            .filter(Boolean)
            .join(' & ');
          this.lastMissingProfileFlag = `MISSING PROFILE: ${missingBits} empty — Profile tab mein add karein`;
        }
        if (hasRealCarrier) {
          const mcPart = this.plausibleMc(profile) ? ` (MC ${this.plausibleMc(profile)})` : '';
          return done(
            `I dispatch directly with ${dispCompany} for ${legalCarrierName}${mcPart} — the rate confirmation and packet go strictly under ${legalCarrierName}, and you can call the FMCSA number to verify us.`,
            'Double-broker shak door karo — carrier legal name par rate con ka bharosa do',
            'CARRIER IDENTITY OK',
            'FAST_PATH'
          );
        }
        return done(
          `I dispatch directly with ${dispCompany} — rate confirmations always go strictly under our carrier's legal name, and let me confirm the exact carrier details in sixty seconds.`,
          'Carrier legal name empty hai — stall + flag karo, fake naam mat bolo',
          'MISSING CARRIER — STALL',
          'FAST_PATH'
        );
      }
      if (ex.operational_question === 'TRUCK_LOCATION') {
        return done(
          `Let me confirm the truck's exact live location and pickup readiness with the driver in sixty seconds so I do not guess. ${this.buildStageBridge()}`,
          'Truck location invent mat karo — exact live location driver se confirm karo',
          'TRUCK POSITION CHECK',
          'FAST_PATH'
        );
      }
      if (ex.operational_question === 'EQUIPMENT_SPECS' && !(this.lastEvaluation?.hard_refuse_reasons?.length)) {
        return done(
          `Let me confirm the exact ${this.carrierEquipmentList[0]?.equipment?.replace(/_/g,' ') || this.facts.equipment.replace('_',' ')} equipment detail with my carrier in sixty seconds so I give you the accurate answer.`,
          'Equipment detail confirm kar ke sach batao (galat wada nahi)',
          'EQUIPMENT CHECK (STALL)',
          'FAST_PATH'
        );
      }
      if (ex.operational_question === 'APPOINTMENT_HOS') {
        return done(
          `Let me verify exact driver hours of service with my driver in sixty seconds so we commit only to a schedule we hit on time. ${this.buildStageBridge()}`,
          'Driver HOS confirm kar ke pakka waada karo',
          'HOS CHECK (60S)',
          'FAST_PATH'
        );
      }
    }

    // 4) ACCESSORIALS + TRACKING
    if (ex.needs_tracking && isFreshFullLoadPitch) {
      combinedPrefixes.push(
        profile.eld_provider && profile.tracking_capable
          ? 'Tracking is fine.'
          : 'Let me confirm our exact tracking setup with the carrier in sixty seconds.'
      );
    }
    if (this.facts.accessorial_downgrade_flag && ex.accessorial_mentions.length > 0 && !isFreshFullLoadPitch) {
      const terms = rateCfg.accessorial_terms;
      return done(
        `Those accessorial terms are below standard, so we need detention at $${terms.detention_rate_per_hour_min} to $${terms.detention_rate_per_hour_max} an hour after ${terms.detention_free_hours} free hours, TONU at $${terms.tonu_min} to $${terms.tonu_max}, lumper reimbursed with receipt, and layover at $${terms.layover_per_day_min} to $${terms.layover_per_day_max} a day in writing before booking. Can you fix those terms on the rate con?`,
        `ACCESSORIAL DOWNGRADE: ${this.facts.accessorial_downgrade_flag} — standard terms written fix kiye baghair BOOK nahi`,
        'TERMS DOWNGRADE — FIX BEFORE BOOKING',
        'FAST_PATH'
      );
    }
    if (ex.accessorial_mentions.length > 0 && !this.facts.broker_accepted && !ex.total_rate) {
      const terms = rateCfg.accessorial_terms;
      const list = ex.accessorial_mentions.join(', ');
      if (!isFreshFullLoadPitch) {
        // Specific SAY, never the generic standard-terms line: use the
        // amount the broker actually stated ("lumper is $40" / "TONU
        // $150") and ask for the exact figure when none was given.
        const noteAmt = (prefix: string): number | null => {
          const note = (this.facts.accessorial_notes || []).find((n) =>
            n.toLowerCase().startsWith(`${prefix}:`)
          );
          const m = note?.match(/\$\s*([\d,]+)/);
          return m ? Number(m[1].replace(/,/g, '')) : null;
        };
        const detNote = (this.facts.accessorial_notes || []).find((n) =>
          /^detention:/i.test(n)
        );
        const detM = detNote?.match(/\$([\d,]+)\/hr(?:\s+after\s+([\d.]+)\s+(hrs|min))?/i);
        const parts: string[] = [];
        if (ex.accessorial_mentions.includes('lumper')) {
          const amt = noteAmt('lumper');
          parts.push(
            amt
              ? `the $${amt} lumper is reimbursed in full with the receipt`
              : `please confirm the exact lumper amount, reimbursed in full with the receipt`
          );
        }
        if (ex.accessorial_mentions.includes('tonu')) {
          const amt = noteAmt('tonu');
          parts.push(
            amt
              ? `TONU at $${amt} if the shipper cancels after dispatch works for us`
              : `can you put TONU at $${terms.tonu_min} to $${terms.tonu_max} in writing if the shipper cancels after dispatch`
          );
        }
        if (ex.accessorial_mentions.includes('detention')) {
          parts.push(
            detM
              ? `detention at $${detM[1]} an hour${detM[2] ? ` after ${detM[2]} ${detM[3] === 'min' ? 'minutes' : 'free hours'}` : ''} works for us`
              : `can you put detention at $${terms.detention_rate_per_hour_min} to $${terms.detention_rate_per_hour_max} an hour after ${terms.detention_free_hours} free hours in writing`
          );
        }
        if (ex.accessorial_mentions.includes('layover')) {
          const amt = noteAmt('layover');
          parts.push(
            amt
              ? `layover at $${amt} a day works for us`
              : `can you put layover at $${terms.layover_per_day_min} to $${terms.layover_per_day_max} a day in writing`
          );
        }
        const accLine = parts.join(', and ');
        const say = /^[A-Z]/.test(accLine)
          ? `${accLine}. Please put that on the rate confirmation.`
          : `Got it — ${accLine}. Please put that on the rate confirmation.`;
        return done(
          say,
          `Accessorial amount specific confirm karo (${list}) — generic standard terms nahi, rate con par likhwao`,
          `TERMS: ${list.toUpperCase()}`,
          'FAST_PATH'
        );
      }
      if (ex.accessorial_mentions.includes('lumper') || ex.accessorial_mentions.includes('detention')) {
        combinedPrefixes.push(
          `Lumper is reimbursed and detention is $${terms.detention_rate_per_hour_min}-$${terms.detention_rate_per_hour_max}/hr after ${terms.detention_free_hours} hrs.`
        );
      }
    }

    // 5) BROKER REJECTED / COVERED
    if (ex.is_broker_reject) {
      this.advanceStage('WALK_AWAY');
      return done(
        `No problem at all, thank you for checking! Please keep my number for the next load on this lane.`,
        'Load chala gaya — relation warm rakho taake broker dobara call kare',
        'CALL ENDED — KEEP WARM',
        'FAST_PATH'
      );
    }

    // 5B) BROKER GOODBYE (Rule 3c — never leave SAY THIS empty on goodbye, even if repeating agreed rate on hangup!)
    if (
      ex.is_broker_goodbye &&
      (!ex.total_rate || ex.total_rate === this.facts.broker_offer_total || ex.total_rate === this.facts.agreed_rate_total) &&
      ex.profile_requests.length === 0
    ) {
      if (this.explicitAcceptance || this.conditionalAcceptance) {
        const gate = this.bookingGate(profile);
        if (this.conditionalAcceptance && !this.explicitAcceptance) {
          return done(
            'Thank you — once the paperwork checks out clean, please call me right back so we can confirm this load together. Have a great day!',
            'Conditional deal: paperwork clean confirm kiye baghair BOOKED goodbye nahi',
            'PENDING PAPERWORK — GOODBYE',
            'FAST_PATH'
          );
        }
        if (!gate.ok) {
          return done(
            'Thank you — let me confirm the remaining details with my carrier and call you right back before we lock this load. Have a great day!',
            `Booking gate pending (${gate.reasons.join(', ')}) — BOOKED goodbye nahi`,
            'PENDING CONFIRM — GOODBYE',
            'FAST_PATH'
          );
        }
        this.advanceStage('CLOSING');
        if (this.facts.rate_jump_unconfirmed && this.facts.broker_offer_total) {
          return done(
            `Thank you so much — I'll watch for the $${this.facts.broker_offer_total.toLocaleString()} rate con and verify the rate right away. Have a great day!`,
            `Deal par warm goodbye + $${this.facts.broker_offer_total.toLocaleString()} rate con verify note`,
            'BOOKED — WARM GOODBYE',
            'FAST_PATH'
          );
        }
        return done(
          "Thank you so much, I really appreciate it! I'll watch for the rate con and send everything right back. Have a great day!",
          'Deal ho gayi — pyar se goodbye bolo aur rate con ka intezar karo',
          'BOOKED — WARM GOODBYE',
          'FAST_PATH'
        );
      }
      if (this.stage === 'WALK_AWAY') {
        return done(
          'Thank you for your time — please keep my number for future loads. Have a great day!',
          'Warm goodbye bolo taake agli load par call kare',
          'WALK AWAY — WARM GOODBYE',
          'FAST_PATH'
        );
      }
      return done(
        'Thanks for your time — keep my number handy for loads on this lane. Have a great day!',
        'Warm goodbye line bolo',
        'WARM GOODBYE',
        'FAST_PATH'
      );
    }

    // 5C) QUESTION PRIORITY CATCH-ALL (If ANY broker question arrives after booking/closing, NEVER repeat the closing line!)
    if ((this.facts.broker_accepted || this.stage === 'CLOSING') && !ex.is_broker_goodbye && ex.is_general_question && !ex.is_broker_accept) {
      if (this.groq.isConfigured()) {
        return groqEnhance(
          {
            say: `Good question — let me confirm that exact detail with my driver right away and call you back in sixty seconds. ${this.buildStageBridge()}`,
            why: 'Fast jawab screen par hai — AI behtar line la raha hai, closing line repeat nahi hogi',
            badge: 'QUESTION → ANSWER',
          },
          () =>
            this.groq.generateHardTurn({
              brokerText: clean,
              stateSummary: this.summarizeFactsForLlm(),
              hardFloorTotal: this.lastEvaluation?.hard_floor_total ?? null,
              hardFloorRpm: this.lastEvaluation?.hard_floor_rpm ?? null,
              loadedMiles: this.facts.loaded_miles,
              brokerOffer: this.facts.broker_offer_total,
              targetCounterTotal: null,
              destCity: this.facts.destination_text || 'destination',
              brokerMemoryHint: this.lastBrokerMemoryBanner,
              brokerTone: this.facts.broker_tone,
            }),
          (aiText) => ({
            say: aiText,
            why: 'Broker ke sawaal ka AI fast jawab (no stale closing)',
            badge: 'QUESTION → ANSWER',
          })
        );
      }
      return done(
        `Good question — let me confirm that exact detail with my driver right away and call you back in sixty seconds. ${this.buildStageBridge()}`,
        'Broker ke sawaal ka honest verify jawab — closing repeat nahi kiya',
        'QUESTION → VERIFY (60S)',
        'FAST_PATH'
      );
    }

    // 6) BOOKED / CLOSING FORWARD FLOW (Never go backwards into Discovery, NEVER speak placeholder email aloud!)
    if (this.facts.broker_accepted || this.stage === 'CLOSING') {
      if (this.facts.rate_jump_unconfirmed && this.facts.broker_offer_total) {
        this.stage = 'NUMBER_READBACK';
        this.facts.readback_sent = true;
        return done(
          `Hold on — just to verify the number before booking, did you say $${this.facts.broker_offer_total.toLocaleString()} total?`,
          `Rate jump ($${this.facts.broker_offer_total.toLocaleString()}) bina confirm kiye BOOK nahi karna!`,
          `VERIFY RATE JUMP — $${this.facts.broker_offer_total.toLocaleString()}`,
          'FAST_PATH'
        );
      }
      const gate = this.bookingGate(profile);
      if (!gate.ok) {
        this.advanceStage('MC_VERIFICATION');
        const gateReason = gate.reasons.find((r) => r.startsWith('HARD_REFUSE')) || gate.reasons[0] || '';
        if (gateReason === 'NEED_CARRIER_MC_AGREEMENT') {
          this.lastBonaFideStallFlag = 'BONA FIDE AGENT STALL: Carrier name, MC#, & signed agreement required in Profile before booking!';
          this.lastMissingProfileFlag = this.lastBonaFideStallFlag;
          return done(
            'Before I lock this booking, let me confirm our signed carrier authority and MC with my carrier in sixty seconds. I will call you right back.',
            'Bona Fide Agent Gate: Carrier name + MC + signed agreement ke bina booking mana hai',
            'STALL — NEED CARRIER/MC/AGREEMENT',
            'FAST_PATH'
          );
        }
        if (gateReason.startsWith('HARD_REFUSE')) {
          this.stage = 'WALK_AWAY';
          return done(
            'I am sorry, we have to pass on this load today due to our truck limits. Please keep my number for the next load on this lane.',
            `Booking gate hard refuse: ${gate.reasons.join(', ')}`,
            'HARD REFUSE — CANNOT BOOK',
            'FAST_PATH'
          );
        }
        if (gateReason === 'ACCESSORIAL_DOWNGRADE') {
          return done(
            'Before booking, detention and TONU need to match standard terms in writing on the rate con. Can you fix those accessorial terms first?',
            `Accessorial downgrade: ${this.facts.accessorial_downgrade_flag}`,
            'STALL — FIX ACCESSORIAL TERMS',
            'FAST_PATH'
          );
        }
        if (gateReason === 'BELOW_FLOOR' || gateReason === 'BELOW_RED_TARGET') {
          return done(
            'Let me confirm this rate with my carrier before locking the load, and what is the best all-in rate your customer can approve?',
            'Booking gate: rate floor se neeche hai — carrier decision ke bina BOOK nahi',
            'STALL — CARRIER DECISION (BELOW FLOOR)',
            'FAST_PATH'
          );
        }
        if (gateReason === 'CONDITIONAL_PAPERWORK') {
          return done(
            'Once the paperwork checks out clean, please call me right back so we can confirm this load together.',
            'Conditional deal: paperwork clean confirm kiye baghair BOOK nahi',
            'PENDING PAPERWORK',
            'FAST_PATH'
          );
        }
        if (gate.reasons.includes('MILES_MISSING')) {
          const agreed = this.facts.agreed_rate_total ?? this.facts.broker_offer_total;
          return done(
            agreed
              ? `Understood at $${agreed.toLocaleString()} — before I lock this booking, how many loaded miles is that?`
              : 'Before I lock this booking, how many loaded miles is that?',
            'Loaded miles ke baghair booking stall — pehle miles confirm karo',
            'STALL — NEED LOADED MILES',
            'FAST_PATH'
          );
        }
        return done(
          'Let me confirm the exact lane and remaining details with my carrier in sixty seconds before locking this load.',
          `Booking gate pending: ${gate.reasons.join(', ')}`,
          'STALL — CONFIRM DETAILS',
          'FAST_PATH'
        );
      }
      this.advanceStage('CLOSING');
      const hasRealEmail = !this.isPlaceholderEmail(profile.dispatch_email);
      const agreed = this.facts.agreed_rate_total ?? this.facts.broker_offer_total ?? this.facts.target_counter_total;
      const origLabel = this.facts.origin_text || 'pickup';
      const destLabel = this.facts.destination_text || 'destination';
      const ratePart = agreed ? ` $${agreed.toLocaleString()} total` : '';
      const pickupBit = this.facts.pickup_time_us
        ? `, pickup ${this.facts.pickup_time_us}`
        : this.facts.pickup_time_raw
        ? `, pickup ${this.facts.pickup_time_raw} ${this.facts.pickup_tz_label}`
        : '';
      const delBit = this.facts.delivery_time_us ? `, delivery ${this.facts.delivery_time_us}` : '';
      const rawCarrierName = (profile.w9_legal_name || profile.carrier_name || '').trim();
      const hasRealCarrier = !this.isPlaceholderCarrierName(rawCarrierName);
      const legalCarrierName = hasRealCarrier ? rawCarrierName : '';
      this.facts.readback_sent = true;
      if (!hasRealCarrier) {
        this.lastMissingProfileFlag =
          this.lastMissingProfileFlag || 'MISSING PROFILE: Carrier legal name empty — Profile tab mein add karein';
      }
      if (!hasRealEmail) {
        this.lastMissingProfileFlag = 'Real email set karo — Profile tab mein dispatch email update karein!';
        const carrierClause = hasRealCarrier ? ` Please put the rate confirmation under ${legalCarrierName} —` : '';
        return done(
          `Confirmed:${ratePart}${pickupBit}${delBit} (${origLabel} to ${destLabel}).${carrierClause} I'm confirming our dispatch email right back to you in sixty seconds!`,
          `Real email set karo! Rate + times read-back do aur email confirm karne ka bolo`,
          'CONFIRMED — SET EMAIL',
          'FAST_PATH'
        );
      }
      const rateConClause = hasRealCarrier
        ? `Please put the rate confirmation under ${legalCarrierName} and send it to ${profile.dispatch_email}`
        : `You can send the rate confirmation to ${profile.dispatch_email}`;
      const termsBit = (this.facts.accessorial_notes || []).join(', ');
      return done(
        `Confirmed:${ratePart}${pickupBit}${delBit} (${origLabel} to ${destLabel})${termsBit ? `, with ${termsBit} on the rate con` : ''}. ${rateConClause} — I will review and sign it right back!`,
        `Deal $${agreed ? agreed.toLocaleString() : ''} book (${hasRealCarrier ? legalCarrierName : 'Carrier name profile mein add karein'}) — rate + pickup/delivery TZ read-back aur email (${profile.dispatch_email}) maango`,
        agreed ? `BOOK IT — $${agreed.toLocaleString()}` : 'BOOKED — SEND RATE CON',
        'FAST_PATH'
      );
    }

    // 7) DISCOVERY: Missing Rate or Miles or Lane (never re-ask pickup if pickup already known!)
    if (!this.facts.destination_market && !this.facts.broker_offer_total) {
      this.advanceStage('DISCOVERY');
      return done(
        tmpl.ask_details.need_lane_and_rate,
        tmpl.ask_details.why_lane,
        'ASK LANE, MILES & RATE',
        'FAST_PATH'
      );
    }
    if (this.facts.broker_offer_total && !this.facts.loaded_miles) {
      this.advanceStage('DISCOVERY');
      if (this.facts.pickup_time_raw) {
        const origPart = this.facts.origin_text ? ` in ${this.facts.origin_text}` : '';
        return done(
          `Got it — ${this.facts.pickup_time_raw} ${this.facts.pickup_tz_label} pickup${origPart} at $${this.facts.broker_offer_total.toLocaleString()}. How many loaded miles is that?`,
          `Pickup (${this.facts.pickup_time_raw} ${this.facts.pickup_tz_label}) aur offer ($${this.facts.broker_offer_total.toLocaleString()}) mil gaya — sirf loaded miles poochho`,
          'ASK LOADED MILES',
          'FAST_PATH'
        );
      }
      return done(
        tmpl.ask_details.need_miles,
        tmpl.ask_details.why_miles,
        'ASK LOADED MILES & PICKUP',
        'FAST_PATH'
      );
    }
    if (!this.facts.broker_offer_total) {
      this.stage = 'DISCOVERY';
      const eqLabel = rateCfg.equipment[this.facts.equipment].label.toLowerCase();
      const isPowerOnly = this.carrierEquipmentList[0]?.equipment === 'power_only';
      const msg = isPowerOnly
        ? 'What does this power-only load pay all-in?'
        : profile.trailer_length_ft
        ? `My ${profile.trailer_length_ft}-foot ${eqLabel} — what does this load pay all-in?`
        : `What does this ${eqLabel} load pay all-in?`;
      return done(msg, tmpl.ask_details.why_rate, 'ASK RATE', 'FAST_PATH');
    }

    // 7) WE HAVE RATE + MILES -> SELF-DECIDING NEGOTIATION ENGINE
    const ev = this.lastEvaluation!;
    const destName = this.facts.destination_text || 'that destination';
    const origName = this.facts.origin_text || 'pickup';
    const destResolved = this.facts.destination_market
      ? this.locationEngine.resolveEffectiveReload(this.facts.destination_market, this.facts.equipment)
      : null;
    const isDeadDest = destResolved?.effective_tier === 'DEAD';

    // Check if we can close (Broker accepted OR Rate is GOOD & not RED below round-trip OR Counter #2 reached & >= floor)
    const canAcceptBrokerOffer =
      this.explicitAcceptance &&
      !ev.below_floor &&
      !ev.below_red_round_trip_target &&
      (ev.hard_refuse_reasons || []).length === 0;
    const shouldTryBook =
      canAcceptBrokerOffer ||
      (ev.verdict === 'GOOD' && !isDeadDest && !ev.below_red_round_trip_target && !ex.is_broker_pushback && this.facts.counters_made === 0) ||
      (this.facts.counters_made >= 2 && !ev.below_floor && !ex.is_broker_pushback && !ev.below_red_round_trip_target);

    if (shouldTryBook) {
      const prefix = combinedPrefixes.length ? `${combinedPrefixes.join(' ')} ` : '';
      const rawCarrierName = (profile.w9_legal_name || profile.carrier_name || '').trim();
      const hasRealCarrier = !this.isPlaceholderCarrierName(rawCarrierName);
      const legalCarrierName = hasRealCarrier ? rawCarrierName : '';

      // TIMEZONE SAFETY (Add-on 4) — show resolved calendar date in TZ confirm too!
      if (this.facts.pickup_time_raw && !this.facts.tz_confirmed) {
        this.stage = 'TZ_CONFIRM';
        const resolvedPick = this.facts.pickup_time_us || `${this.facts.pickup_time_raw} ${this.facts.pickup_tz_label}`;
        const delHint = this.facts.delivery_time_us ? `, delivery ${this.facts.delivery_time_us}` : '';
        return done(
          `${prefix}Rate looks good. Is pickup ${resolvedPick}${delHint}?`,
          `Resolved date + Timezone (${this.facts.pickup_tz_label}) confirm karo taake date galti na ho!`,
          `CONFIRM TZ (${this.facts.pickup_tz_label})`,
          'FAST_PATH'
        );
      }

      // RATE JUMP / NUMBER READ-BACK BEFORE CLOSING
      if (this.facts.rate_jump_unconfirmed || !this.facts.readback_confirmed) {
        if (this.stage === 'WALK_AWAY') {
          this.stage = 'NUMBER_READBACK';
        } else {
          this.advanceStage('NUMBER_READBACK');
        }
        this.facts.readback_sent = true;
        const rateAmt = this.facts.broker_offer_total!;
        if (this.facts.rate_jump_unconfirmed) {
          return done(
            `${prefix}Just to verify the number before we book — did you say $${rateAmt.toLocaleString()} total?`,
            `Unexpected rate jump ($${rateAmt.toLocaleString()}) — 1300/1400 galti bachane ke liye pehle verify karo`,
            `VERIFY RATE JUMP — $${rateAmt.toLocaleString()}`,
            'FAST_PATH'
          );
        }
        const pickupClause = this.facts.pickup_time_us
          ? `, pickup ${this.facts.pickup_time_us}`
          : this.facts.pickup_time_raw
          ? `, pickup ${this.facts.pickup_time_raw} ${this.facts.pickup_tz_label}`
          : '';
        const delClause = this.facts.delivery_time_us ? `, delivery ${this.facts.delivery_time_us}` : '';
        return done(
          `${prefix}Let me confirm: $${rateAmt.toLocaleString()} all-in${pickupClause}${delClause}. Does detention and appointment match the rate confirmation?`,
          `Book karne se pehle rate ($${rateAmt.toLocaleString()} all-in), times aur detention/appt check karo`,
          'READ-BACK BEFORE CLOSING',
          'FAST_PATH'
        );
      }

      if (!this.explicitAcceptance) {
        this.advanceStage('NUMBER_READBACK');
        this.facts.readback_sent = true;
        return done(
          `${prefix}Let me confirm: $${this.facts.broker_offer_total!.toLocaleString()} all-in. Can we book it at that rate?`,
          'Explicit acceptance ke bina BOOK nahi — pehle broker se clear haan lo',
          'READ-BACK BEFORE CLOSING',
          'FAST_PATH'
        );
      }
      const gate = this.bookingGate(profile);
      if (!gate.ok && gate.reasons[0] !== 'PLACEHOLDER_EMAIL') {
        this.advanceStage('MC_VERIFICATION');
        const gateReason = gate.reasons.find((r) => r.startsWith('HARD_REFUSE')) || gate.reasons[0] || '';
        if (gateReason === 'NEED_CARRIER_MC_AGREEMENT') {
          this.lastBonaFideStallFlag = 'BONA FIDE AGENT STALL: Carrier name, MC#, & signed agreement required in Profile before booking!';
          this.lastMissingProfileFlag = this.lastBonaFideStallFlag;
          return done(
            'Before I lock this booking, let me confirm our signed carrier authority and MC with my carrier in sixty seconds. I will call you right back.',
            'Bona Fide Agent Gate: Carrier name + MC + signed agreement ke bina booking mana hai',
            'STALL — NEED CARRIER/MC/AGREEMENT',
            'FAST_PATH'
          );
        }
        if (gateReason.startsWith('HARD_REFUSE')) {
          this.stage = 'WALK_AWAY';
          return done(
            'I am sorry, we have to pass on this load today due to our truck limits. Please keep my number for the next load on this lane.',
            `Booking gate hard refuse: ${gate.reasons.join(', ')}`,
            'HARD REFUSE — CANNOT BOOK',
            'FAST_PATH'
          );
        }
        return done(
          'Let me confirm the remaining details with my carrier in sixty seconds before locking this load.',
          `Booking gate pending: ${gate.reasons.join(', ')}`,
          'STALL — CONFIRM DETAILS',
          'FAST_PATH'
        );
      }
      // FINAL CLOSING (Carrier Legal Name on Rate Con + Resolved Pickup/Delivery Dates + Agreed Rate + Relationship Close)
      this.advanceStage('CLOSING');
      const hasRealEmail = !this.isPlaceholderEmail(profile.dispatch_email);
      // Never overwrite an agreed counter/corrected rate with the older
      // broker offer at closing time.
      this.facts.agreed_rate_total = this.facts.agreed_rate_total ?? this.facts.broker_offer_total;
      const pBit = this.facts.pickup_time_us ? `, pickup ${this.facts.pickup_time_us}` : '';
      const dBit = this.facts.delivery_time_us ? `, delivery ${this.facts.delivery_time_us}` : '';
      if (!hasRealCarrier) {
        this.lastMissingProfileFlag =
          this.lastMissingProfileFlag || 'MISSING PROFILE: Carrier legal name empty — Profile tab mein add karein';
      }
      if (!hasRealEmail) {
        this.lastMissingProfileFlag = 'Real email set karo — Profile tab mein dispatch email update karein!';
        const carrierClause = hasRealCarrier ? ` Please put the rate confirmation under ${legalCarrierName} —` : '';
        return done(
          `Confirmed at $${this.facts.agreed_rate_total!.toLocaleString()} all-in${pBit}${dBit}.${carrierClause} I'm confirming our dispatch email right back to you in sixty seconds!`,
          `Real email set karo! Rate + dates read-back do aur email confirm karne ka bolo`,
          'CONFIRMED — SET EMAIL',
          'FAST_PATH'
        );
      }
      const redFlagWhy = ev.below_red_round_trip_target
        ? `WARNING RED MARKET ($${this.facts.agreed_rate_total!.toLocaleString()} vs $${ev.red_round_trip_target?.toLocaleString()} RT target) — Carrier OK zaroor lo!`
        : `Deal pakki (${hasRealCarrier ? legalCarrierName : 'Carrier legal name add karein'})! Rate + resolved dates read-back aur Rate Con email maango`;
      const finalRateConClause = hasRealCarrier
        ? `Please put the rate confirmation under ${legalCarrierName} and send it to ${profile.dispatch_email}`
        : `You can send the rate confirmation to ${profile.dispatch_email}`;
      return done(
        `Confirmed at $${this.facts.agreed_rate_total!.toLocaleString()} all-in${pBit}${dBit}. ${finalRateConClause} — happy to run more in ${origName} to ${destName} anytime!`,
        redFlagWhy,
        ev.below_red_round_trip_target
          ? `BOOK WITH CARRIER FLAG — $${this.facts.agreed_rate_total!.toLocaleString()}`
          : `BOOK IT — $${this.facts.agreed_rate_total!.toLocaleString()}`,
        'FAST_PATH'
      );
    }

    // 8B) HARD REFUSE CHECK (Load Judgement v2: Overweight, No Tarp, No-Go State, Excess Deadhead, Cheap Backhaul)
    // Money coming up never fixes a truck limit: no counter, no book.
    if ((ev.hard_refuse_reasons || []).length > 0 && !this.explicitAcceptance) {
      this.advanceStage('WALK_AWAY');
      const rText = ev.hard_refuse_reasons![0].replace(/_/g, ' ').toLowerCase();
      return done(
        `Thank you for sharing, though we have to pass today due to ${rText} in our truck limits. Please keep my number for your next load!`,
        `HARD REFUSE LOGGED: ${ev.hard_refuse_reasons!.join('; ')} — warm refuse karo`,
        `HARD REFUSE (${ev.hard_refuse_reasons![0].split(' ')[0]})`,
        'FAST_PATH'
      );
    }

    const sameOfferContinuation =
      STAGE_RANK[this.stage] < STAGE_RANK['MC_VERIFICATION'] &&
      this.facts.counters_made === 1 &&
      !ex.is_broker_pushback &&
      (!ex.total_rate || ex.total_rate === prevOfferBeforeThisTurn);

    const cameUpFromPrevOffer = Boolean(
      this.facts.counters_made >= 1 &&
        ex.total_rate &&
        prevOfferBeforeThisTurn !== null &&
        ex.total_rate > prevOfferBeforeThisTurn &&
        !/\b(firm|take it or leave it|final offer|cannot go higher|can'?t go higher)\b/i.test(clean)
    );

    // WALK-AWAY CHECK (Only after Counter #1 if broker stays flat/firm below floor, OR after max counters below floor!)
    if (
      !sameOfferContinuation &&
      !cameUpFromPrevOffer &&
      ((ev.below_floor &&
        (ex.is_broker_pushback ||
          (this.facts.counters_made >= 1 && ex.total_rate !== undefined && ex.total_rate !== prevOfferBeforeThisTurn))) ||
        (this.facts.counters_made >= 2 && ev.below_floor))
    ) {
      this.stage = 'WALK_AWAY';
      const fallbackPrice = ev.counter_2_total;
      const prefix = combinedPrefixes.length ? `${combinedPrefixes.join(' ')} ` : '';
      return done(
        `${prefix}Thank you for your time — at $${this.facts.broker_offer_total!.toLocaleString()} this doesn't work for our truck window today, though I'm open around $${fallbackPrice.toLocaleString()} if your customer adds budget. Call me anytime on ${origName} to ${destName}!`,
        `Hard floor se neeche hai — pyar se mana karo aur callback door open rakho`,
        `WALK AWAY (POLITE + CALLBACK DOOR)`,
        'FAST_PATH'
      );
    }

    // COUNTER #1 (80% Fast Path + Counter Formula + CHUP RAHO 7s Screen State)
    if (this.facts.counters_made === 0 || sameOfferContinuation) {
      this.stage = 'NEGOTIATE_C1';
      if (this.facts.counters_made === 0) {
        this.facts.counters_made = 1;
        this.lastCounter1AtMs = Date.now();
      }
      this.facts.target_counter_total = ev.counter_1_total;
      this.facts.last_counter_sent = ev.below_cap_floor_gap ? null : ev.counter_1_total;
      this.facts.broker_moved_since_counter = false;
      this.pendingSilenceBanner = 'CHUP RAHO — broker ko bolne do (count to 7)';

      const prefix = combinedPrefixes.length ? `${combinedPrefixes.join(' ')} ` : '';
      const activeTone = this.facts.broker_tone || 'NEUTRAL';

      // If broker offer + 30% STILL cannot reach floor (massive lowball like $1.50/mi), avoid greedy >30% number & ask best rate
      if (ev.below_cap_floor_gap) {
        const whyLow = ev.is_short_haul
          ? `Short haul ($${this.facts.broker_offer_total?.toLocaleString()}) $${ev.day_floor_usd.toLocaleString()} day-floor se bohot neeche hai — best flat rate poochho, phir CHUP RAHO`
          : `Offer ($${ev.headline_rpm}/mi) operating cost se bohot neeche — best all-in rate poochho (>30% greedy jump mat maango)`;
        return done(
          `${prefix}Thank you for sharing that. With heavy deadhead and diesel right now we can't make $${this.facts.broker_offer_total!.toLocaleString()} work — what is the best all-in rate your customer can approve?`.trim(),
          whyLow,
          `ASK BEST ALL-IN (BELOW FLOOR)`,
          'FAST_PATH'
        );
      }

      if (activeTone === 'RUSHED') {
        return done(
          `$${ev.counter_1_total.toLocaleString()} all-in. Packet in five minutes. Confirm?`,
          `Rushed broker (<12 words): seedha $${ev.counter_1_total.toLocaleString()} number pehle rakho aur CHUP RAHO`,
          `ASK $${ev.counter_1_total.toLocaleString()} (RUSHED C1)`,
          'FAST_PATH'
        );
      }

      const reasonClause = ev.is_short_haul
        ? `it ties up the full truck day with dock time`
        : isDeadDest
        ? `${destName} is a slow reload market so we have ${ev.exit_deadhead_miles} empty exit miles`
        : ev.posted_old_leverage
        ? `this load has been sitting and we can cover your pickup window`
        : `diesel and deadhead costs on this lane are high right now`;
      if (sameOfferContinuation && this.facts.counters_made >= 1) {
        const ack = /\bbudget\b|\bwill not move\b|\bcan you cover\b/i.test(clean)
          ? `I understand $${this.facts.broker_offer_total?.toLocaleString()} is your budget, and I cannot cover it at that number.`
          : /\bclean and dry\b|\bramps?\b|\bchains?\b/i.test(clean)
            ? `Noted on the equipment requirements for ${origName} to ${destName}.`
            : `Understood — ${origName} to ${destName} noted.`;
        return done(
          `${ack} I still need $${ev.counter_1_total.toLocaleString()} all-in to cover it; can your customer approve that?`,
          'Broker ne wahi paisa dohraya — wahi counter line repeat mat karo, short hold + lane confirm',
          `HOLD $${ev.counter_1_total.toLocaleString()} (NO REPEAT)`,
          'FAST_PATH'
        );
      }
      const say = `${prefix}Thank you for the details — because ${reasonClause}, can we do $${ev.counter_1_total.toLocaleString()} all-in? We can confirm right now and send our packet in five minutes.`.replace(/\s+/g, ' ').trim();
      const why = ev.below_red_round_trip_target
        ? `RED MARKET (${destName}) round-trip target ~$${ev.red_round_trip_target?.toLocaleString()} — $${ev.counter_1_total.toLocaleString()} ($${ev.counter_1_rpm}/mi) maango, phir CHUP RAHO`
        : `Counter formula ($5 precise): reason + $${ev.counter_1_total.toLocaleString()} + 5-min packet commitment, phir CHUP RAHO`;

      return done(say, why, `ASK $${ev.counter_1_total.toLocaleString()} (COUNTER #1)`, 'FAST_PATH');
    }

    // COUNTER #2 (Conditional Decreasing Move + Meet-Me Chip Close + CHUP RAHO 7s)
    if (this.facts.counters_made === 1) {
      this.stage = 'NEGOTIATE_C2';
      this.facts.counters_made = 2;
      this.facts.target_counter_total = ev.counter_2_total;
      this.facts.last_counter_sent = ev.below_cap_floor_gap ? null : ev.counter_2_total;
      this.pendingSilenceBanner = 'CHUP RAHO — broker ko bolne do (count to 7)';
      const prefix = combinedPrefixes.length ? `${combinedPrefixes.join(' ')} ` : '';

      // If broker offer + 30% cap STILL sits below hardFloorTotal, never emit a >30% greedy jump OR a below-floor counter!
      if (ev.below_cap_floor_gap) {
        return done(
          `${prefix}With heavy deadhead and diesel right now we can't make $${this.facts.broker_offer_total!.toLocaleString()} work — what is the best all-in rate your customer can approve?`.trim(),
          `Offer ($${this.facts.broker_offer_total!.toLocaleString()}) +30% cap se bhi floor nahi chhoota — best all-in rate poochho`,
          'ASK BEST ALL-IN (BELOW FLOOR)',
          'FAST_PATH'
        );
      }

      // Conditional concession rule: never concede a second step without a broker move OR demanding a written chip!
      if (!this.facts.broker_moved_since_counter && ex.is_broker_pushback && ev.counter_1_total > ev.hard_floor_total) {
        return done(
          `${prefix}Meet me at $${ev.counter_2_total.toLocaleString()} with standard detention after two hours written on the rate con, and you've got the truck right now — packet in five minutes.`,
          `Meet-Me close: broker move nahi aaya to $${ev.counter_2_total.toLocaleString()} + Rate Con detention chip maango, phir CHUP RAHO`,
          `MEET-ME $${ev.counter_2_total.toLocaleString()} + CHIP`,
          'FAST_PATH'
        );
      }

      if (ex.is_broker_pushback && this.groq.isConfigured()) {
        const draft = this.predictiveDraft;
        this.predictiveDraft = null;
        return groqEnhance(
          {
            say: `${prefix}I understand — meet me at $${ev.counter_2_total.toLocaleString()} with detention after two hours on the rate con and you've got the truck right now.`,
            why: `Fast Counter #2 $${ev.counter_2_total.toLocaleString()} screen par hai — AI behtar line la raha hai, phir CHUP RAHO`,
            badge: `ASK $${ev.counter_2_total.toLocaleString()} (COUNTER #2)`,
          },
          () =>
            draft
              ? draft.promise
              : this.groq.generateHardTurn({
                  brokerText: clean,
                  stateSummary: this.summarizeFactsForLlm(),
                  hardFloorTotal: ev.hard_floor_total,
                  hardFloorRpm: ev.hard_floor_rpm,
                  loadedMiles: this.facts.loaded_miles,
                  brokerOffer: this.facts.broker_offer_total,
                  targetCounterTotal: ev.counter_2_total,
                  destCity: destName,
                  brokerMemoryHint: this.lastBrokerMemoryBanner,
                  brokerTone: this.facts.broker_tone,
                }),
          (aiText) => {
            const guard = this.rateEngine.enforceFloorOnText({
              text: aiText,
              hardFloorTotal: ev.hard_floor_total,
              brokerOffer: this.facts.broker_offer_total,
              destCity: destName,
              loadedMiles: this.facts.loaded_miles,
              hardFloorRpm: ev.hard_floor_rpm,
              allowedAmounts: [this.facts.agreed_rate_total ?? 0],
            });
            return {
              say: guard.text,
              why: guard.safe
                ? `Decreasing move $${ev.counter_2_total.toLocaleString()} — phir CHUP RAHO`
                : `Floor Guard active — pyar se refuse karo`,
              badge: guard.safe
                ? `ASK $${ev.counter_2_total.toLocaleString()} (COUNTER #2)`
                : `WALK AWAY (POLITE)`,
            };
          }
        );
      }

      // Deterministic Meet-Me Close
      return done(
        `${prefix}I understand — meet me at $${ev.counter_2_total.toLocaleString()} with detention after two hours on the rate con and you've got the truck right now.`,
        `Meet-Me close $${ev.counter_2_total.toLocaleString()} + detention on rate con, phir CHUP RAHO`,
        `ASK $${ev.counter_2_total.toLocaleString()} (COUNTER #2)`,
        'FAST_PATH'
      );
    }

    // Max 2 counters already made: accept if >= floor, else walk away
    if (!ev.below_floor) {
      this.advanceStage('NUMBER_READBACK');
      this.facts.readback_sent = true;
      const pickupClause = this.facts.pickup_time_us
        ? `, pickup ${this.facts.pickup_time_us}`
        : this.facts.pickup_time_raw
        ? `, pickup ${this.facts.pickup_time_raw} ${this.facts.pickup_tz_label}`
        : '';
      return done(
        `Alright, we can work at $${this.facts.broker_offer_total!.toLocaleString()} total${pickupClause}. Does that work to lock in the rate confirmation?`,
        `2 counters ho gaye, rate floor se upar hai — confirm kar ke book karo`,
        `ACCEPT & READ-BACK $${this.facts.broker_offer_total!.toLocaleString()}`,
        'FAST_PATH'
      );
    }

    this.stage = 'WALK_AWAY';
    return done(
      `I really appreciate your flexibility, but $${this.facts.broker_offer_total!.toLocaleString()} is still below what covers my truck on this lane. Please keep me in mind next time!`,
      `Max 2 counters ke baad bhi floor se neeche — pyar se walk away`,
      `WALK AWAY (< $${ev.hard_floor_total.toLocaleString()} FLOOR)`,
      'FAST_PATH'
    );
  }

  finalizeReport(outcomeOverride?: CallOutcome, rateConReceived: boolean = false): CallReport {
    // Server validates override: a PROBLEM/EMERGENCY call can never be
    // finalized BOOKED by a client outcome pick.
    if ((this.initialCallMode === 'PROBLEM' || this.initialCallMode === 'EMERGENCY') && outcomeOverride === 'BOOKED') outcomeOverride = undefined;
    // No enhancement may swap SAY THIS after the report is finalized.
    this.cancelPendingEnhancements();
    const finalizeKey = [
      outcomeOverride || '',
      rateConReceived ? '1' : '0',
      this.transcriptLines.length,
      this.transcriptLines[this.transcriptLines.length - 1] || '',
      this.stage,
      this.explicitAcceptance ? 'E' : '',
      this.conditionalAcceptance ? 'C' : '',
      this.loadCovered ? 'V' : '',
      this.carrierOptedOut ? 'O' : '',
      this.facts.carrier_trial_agreed ? 'T' : '',
    ].join('|');
    if (this.finalizedReport && this.finalizedKey === finalizeKey) {
      return this.finalizedReport;
    }
    // Full-call reconciliation pass over joined transcript so chunk splits never drop fields
    if (this.transcriptLines.length > 0) {
      const joinedBrokerSpeech = this.transcriptLines
        .map((l) => l.replace(/^Broker:\s*/i, ''))
        .join(' ')
        .trim();
      const fullEx = this.extractor.extract(joinedBrokerSpeech);
      // Final reconciliation: carrier evidence + a think-on-it / send-info /
      // call-back ending anywhere in the call means this WAS a carrier-sales
      // call, whatever mode an invented lane or screening question left behind.
      if (!this.fleetCorrectionApplied) this.captureEquipmentList(fullEx);
      const protectedNonCarrier = Boolean(
        ((this.facts.origin_market && this.facts.destination_market && (this.facts.broker_offer_total || this.facts.agreed_rate_total)) ||
          (this.initialCallMode === 'PROBLEM' || this.initialCallMode === 'EMERGENCY')) &&
          !this.facts.carrier_trucks_count && !this.facts.carrier_trial_agreed
      );
      const carrierEvidence = !protectedNonCarrier && (
        this.facts.call_mode === 'CARRIER_SALES' ||
        this.sawCarrierSalesSignal ||
        this.hasCarrierSalesSignal(fullEx, joinedBrokerSpeech) ||
        Boolean(this.facts.carrier_fee_discussed || this.facts.carrier_trucks_count || this.facts.carrier_send_info_requested));
      const endingFromTranscript = this.carrierEndingIn(fullEx, joinedBrokerSpeech);
      if (carrierEvidence && endingFromTranscript && !this.facts.carrier_trial_agreed) {
        this.carrierEnding = endingFromTranscript;
      }
      if (
        carrierEvidence &&
        (this.carrierEnding || this.facts.call_mode === 'CARRIER_SALES' || this.sawCarrierSalesSignal)
      ) {
        this.sawCarrierSalesSignal = true;
        this.facts.call_mode = 'CARRIER_SALES';
        this.clearCarrierFreightFields();
      }
      if (!this.nameCorrectionApplied && fullEx.broker_name && this.isPlausiblePersonName(fullEx.broker_name) && (!this.facts.broker_name || (!this.facts.broker_name.includes(' ') && fullEx.broker_name.includes(' ') && fullEx.broker_name.split(' ').includes(this.facts.broker_name)))) {
        this.facts.broker_name = fullEx.broker_name;
      }
      if (!this.facts.broker_company && fullEx.broker_company && !/\b(?:tire is fine|receiver in|seal mismatch|false alarm)\b/i.test(fullEx.broker_company)) {
        this.facts.broker_company = fullEx.broker_company;
      }
      // Split/correction reconciliation: explicit company correction and
      // spelling correction anywhere in the joined transcript replace
      // what the fragments stored; a split rate ("pays" / "2.7k") that
      // only the joined text can see fills the offer.
      if (fullEx.broker_company_correction && fullEx.broker_company) {
        this.facts.broker_company = fullEx.broker_company;
        if (this.facts.call_mode === 'CARRIER_SALES') this.facts.carrier_lead_company = fullEx.broker_company;
      }
      if (fullEx.spelling_correction) {
        const { correct, wrong } = fullEx.spelling_correction;
        const swap = (v: string): string =>
          v && wrong && new RegExp(`\\b${wrong}\\b`, 'i').test(v)
            ? v.replace(new RegExp(`\\b${wrong}\\b`, 'gi'), correct)
            : v;
        this.facts.broker_name = swap(this.facts.broker_name);
        this.facts.broker_company = swap(this.facts.broker_company);
        if (this.facts.carrier_lead_name) this.facts.carrier_lead_name = swap(this.facts.carrier_lead_name);
        if (this.facts.carrier_lead_company) this.facts.carrier_lead_company = swap(this.facts.carrier_lead_company);
      }
      if (this.facts.call_mode !== 'CARRIER_SALES' && fullEx.total_rate && !this.facts.broker_offer_total) {
        if (this.facts.initial_offer_total === null) this.facts.initial_offer_total = fullEx.total_rate;
        this.facts.broker_offer_total = fullEx.total_rate;
      }
      // False-alarm vs relapse sentence order over the whole call: the
      // LAST reefer statement decides, however the turns were split.
      if (this.facts.call_mode === 'PROBLEM' || this.facts.call_mode === 'EMERGENCY') {
        let lastReeferState: 'spoilage' | 'false' | null = null;
        for (const line of this.transcriptLines) {
          const plain = line.replace(/^Broker:\s*/i, '');
          for (const sentence of plain.split(/(?<=[.!?])\s+/)) {
            const sentEx = this.extractor.extract(sentence);
            if (sentEx.reefer_spoilage_risk || /\b(?:alarm (?:is )?back|relaps\w*|climbing again|rising again)\b/i.test(sentence)) {
              lastReeferState = 'spoilage';
            } else if (this.isFalseAlarmText(sentence)) {
              lastReeferState = 'false';
            }
          }
        }
        if (lastReeferState === 'spoilage' && this.falseAlarmResolved) {
          this.falseAlarmResolved = false;
          this.problemResolvedExplicit = false;
          this.facts.false_alarm_resolved = false;
          this.facts.reefer_spoilage_risk = true;
          this.facts.report_emergency_kind = 'REEFER_FAILURE';
          this.facts.emergency_kind = 'REEFER_FAILURE';
          this.facts.report_problem_kind = 'REEFER_ALARM';
          this.facts.problem_kind = 'REEFER_ALARM';
          this.facts.call_mode = 'EMERGENCY';
          this.facts.carrier_decision = 'Inspect unit & get carrier disposal/service approval';
          this.facts.next_update_time = 'In 15 minutes';
          this.facts.written_notice_reminder = true;
        } else if (lastReeferState === 'false' && this.falseAlarmResolved) {
          this.facts.reefer_spoilage_risk = false;
          if (this.facts.call_mode === 'EMERGENCY') this.facts.call_mode = 'PROBLEM';
        }
      }
      if (this.peakBrokerTone !== 'NEUTRAL' && this.facts.broker_tone === 'NEUTRAL') {
        this.facts.broker_tone = this.peakBrokerTone;
      }
      if (!this.spokenEquipmentLocked && this.carrierEquipmentList.length === 0 && fullEx.equipment) {
        this.facts.equipment = fullEx.equipment;
      }
      if (this.facts.call_mode !== 'CARRIER_SALES' && !this.facts.loaded_miles && fullEx.loaded_miles) {
        this.facts.loaded_miles = fullEx.loaded_miles;
      }
      if (!this.facts.origin_market && fullEx.origin && this.facts.call_mode !== 'CARRIER_SALES') {
        this.facts.origin_market = fullEx.origin;
        this.facts.origin_text = this.formatMarketLabel(fullEx.origin, joinedBrokerSpeech);
      }
      if (!this.facts.destination_market && fullEx.destination && this.facts.call_mode !== 'CARRIER_SALES') {
        this.facts.destination_market = fullEx.destination;
        this.facts.destination_text = this.formatMarketLabel(fullEx.destination, joinedBrokerSpeech);
      }
      if (this.facts.call_mode === 'CARRIER_SALES') {
        if (fullEx.carrier_trucks_count && !this.fleetCorrectionApplied) {
          // Explicit spoken total ("three trucks") beats equipment-sum inference.
          if (fullEx.carrier_trucks_explicit) {
            this.carrierTrucksExplicit = true;
            this.facts.carrier_trucks_count = fullEx.carrier_trucks_count;
          } else if (!this.carrierTrucksExplicit) {
            this.facts.carrier_trucks_count = Math.max(
              this.facts.carrier_trucks_count || 0,
              fullEx.carrier_trucks_count
            );
          }
        }
        if (fullEx.carrier_home_base && !this.facts.carrier_home_base) {
          this.facts.carrier_home_base = fullEx.carrier_home_base;
        }
        if (
          !this.facts.carrier_home_base &&
          fullEx.origin &&
          /\b(?:based|out of|home base|running out of|live in)\b/i.test(joinedBrokerSpeech) &&
          !/\b(?:no|avoid|stay out of)\s+(?:california|ca|new york|ny)\b/i.test(joinedBrokerSpeech) &&
          !new RegExp(`\\b(?:no|avoid|stay out of)\\s+${fullEx.origin.city}\\b`, 'i').test(joinedBrokerSpeech)
        ) {
          this.facts.carrier_home_base = this.formatMarketLabel(fullEx.origin, joinedBrokerSpeech);
        }
        if (fullEx.carrier_objections_found.length > 0) {
          this.facts.carrier_objections = Array.from(
            new Set([...(this.facts.carrier_objections || []), ...fullEx.carrier_objections_found])
          );
        }
        if (fullEx.carrier_preferences_found.length > 0) {
          this.facts.carrier_preferences = Array.from(
            new Set([...(this.facts.carrier_preferences || []), ...fullEx.carrier_preferences_found])
          );
        }
        // Correction last-wins: joined transcript re-adds superseded
        // generic minimum / deadhead values; keep only the last each.
        {
          const prefs = this.facts.carrier_preferences || [];
          const joinedPrefs = this.transcriptLines.join(' ');
          const minMatches = [...joinedPrefs.matchAll(/minimum\s+\$\s*([0-9]+\.[0-9]{2})/gi)];
          const dhMatches = [...joinedPrefs.matchAll(/deadhead\s+(?:under|limit|max(?:imum)?)\s+(\d+)\s*miles?/gi)];
          const lastMin = minMatches.length ? `Minimum $${minMatches[minMatches.length - 1][1]}/mi` : [...prefs].reverse().find((x) => /^Minimum \$[0-9.]+\/mi$/.test(x));
          const lastDh = dhMatches.length ? `Deadhead limit ${dhMatches[dhMatches.length - 1][1]} mi` : [...prefs].reverse().find((x) => /^Deadhead limit/.test(x));
          const hasSpecificMin = prefs.some((x) => /^Minimum \$[0-9.]+\/mi \(/.test(x));
          this.facts.carrier_preferences = prefs.filter((x) =>
            (!/^Minimum \$[0-9.]+\/mi$/.test(x) || (!hasSpecificMin && x === lastMin)) &&
            (!/^Deadhead limit/.test(x) || x === lastDh));
        }
        {
          const positive = findPositivePlaces(joinedBrokerSpeech);
          if (positive.length > 0 && this.facts.carrier_preferences) {
            const reversalCue = /\b(?:scratch that|is fine now|fine now|changed my mind)\b/i.test(joinedBrokerSpeech);
            const explicitNo = reversalCue ? new Set<string>() : new Set(
              fullEx.carrier_preferences_found
                .filter((p) => /^No /.test(p))
                .map((p) => p.slice(3))
            );
            this.facts.carrier_preferences = this.facts.carrier_preferences.filter(
              (p) => !positive.some((place) => p === `No ${place}` && !explicitNo.has(place))
            );
          }
        }
        if (
          !this.facts.carrier_fee_discussed &&
          (fullEx.is_fee_question ||
            fullEx.carrier_objection === 'FEE' ||
            fullEx.carrier_topics.includes('FEE_FLAT_PCT') ||
            fullEx.carrier_topics.includes('FIRST_LOAD_FREE') ||
            fullEx.carrier_topics.includes('GUARANTEE_SITTING'))
        ) {
          this.facts.carrier_fee_discussed = 'First load free; $250/truck/week (Monday advance, $0 if 0 loads booked)';
        }
        this.clearCarrierFreightFields();
        if (!this.nameCorrectionApplied && fullEx.broker_name && this.isPlausiblePersonName(fullEx.broker_name) && (!this.facts.carrier_lead_name || (!this.facts.carrier_lead_name.includes(' ') && fullEx.broker_name.includes(' ') && fullEx.broker_name.split(' ').includes(this.facts.carrier_lead_name)))) {
          this.facts.carrier_lead_name = fullEx.broker_name;
          this.facts.broker_name = fullEx.broker_name;
        }
        if (fullEx.broker_company && !this.facts.carrier_lead_company) {
          this.facts.carrier_lead_company = fullEx.broker_company;
        }
      }
      if (this.facts.origin_market && !this.facts.tz_confirmed) {
        this.facts.pickup_tz_iana = this.facts.origin_market.tz;
        this.facts.pickup_tz_label = this.facts.origin_market.tz_label;
      }
      if (this.facts.call_mode !== 'CARRIER_SALES' && !this.facts.pickup_time_raw && fullEx.pickup_time_raw) {
        this.facts.pickup_time_raw = fullEx.pickup_time_raw;
      }
      let pickupEpochMs: number | undefined;
      if (this.facts.call_mode !== 'CARRIER_SALES' && this.facts.pickup_time_raw) {
        const dual = formatUsAndPktTimes(
          this.facts.pickup_time_raw,
          this.facts.pickup_tz_iana,
          this.facts.pickup_tz_label,
          this.startedAt,
          'Asia/Karachi'
        );
        this.facts.pickup_time_us = dual.us;
        this.facts.pickup_time_pkt = dual.pkt;
        pickupEpochMs = dual.epochMs;
      }
      // Problem-report reconciliation over the joined transcript: the last
      // non-negated load mention is the correction, the strongest location
      // mention is the exact spot, broker-notified follows the last explicit
      // statement, and report kinds only upgrade by priority.
      if (this.facts.call_mode !== 'CARRIER_SALES' && !this.sawCarrierSalesSignal) {
        if (fullEx.load_number && !(this.facts.weight_lbs && Number(fullEx.load_number) === this.facts.weight_lbs)) this.facts.load_number = fullEx.load_number;
        if (this.facts.weight_lbs && Number(this.facts.load_number) === this.facts.weight_lbs) this.facts.load_number = '';
        if (fullEx.broker_notified_statement !== undefined) {
          this.facts.broker_notified = fullEx.broker_notified_statement;
        }
        if (fullEx.delivery_tz_explicit) {
          this.facts.delivery_tz_iana = fullEx.delivery_tz_explicit.iana;
          this.facts.delivery_tz_label = fullEx.delivery_tz_explicit.label;
        }
        if (this.facts.call_mode === 'PROBLEM' || this.facts.call_mode === 'EMERGENCY') {
          const resolvedIdx = Math.max(joinedBrokerSpeech.toLowerCase().lastIndexOf('rolling again'), joinedBrokerSpeech.toLowerCase().lastIndexOf('all fixed'));
          const newNear = resolvedIdx >= 0 ? joinedBrokerSpeech.slice(resolvedIdx).match(/\bnear\s+([A-Z][a-z]+(?:\s+[A-Z][a-z]+)?)\s+(Texas|Oklahoma|Kansas|New Mexico|Arizona|Colorado)\b/) : null;
          if (newNear && /\bnew problem\b/i.test(joinedBrokerSpeech.slice(resolvedIdx))) {
            this.facts.problem_location = `${newNear[1]}, ${newNear[2]}`;
          }
          const deliveryCityFinal = /\bdeliver(?:y|ing)?\b[^.!?]{0,60}\b(?:in|at|to)\s+([A-Z][a-z]+)/i.exec(joinedBrokerSpeech)?.[1];
          if (
            fullEx.location_mention && !newNear &&
            !(deliveryCityFinal && fullEx.location_mention.toLowerCase().startsWith(deliveryCityFinal.toLowerCase()) && this.facts.problem_location && !this.facts.problem_location.toLowerCase().startsWith(deliveryCityFinal.toLowerCase())) &&
            problemLocationScore(fullEx.location_mention) >=
              problemLocationScore(this.facts.problem_location || '')
          ) {
            this.facts.problem_location = fullEx.location_mention;
          }
          if (fullEx.reefer_spoilage_risk && !this.falseAlarmResolved && !this.problemResolvedExplicit) this.facts.reefer_spoilage_risk = true;
          if (
            fullEx.emergency_kind &&
            (!this.facts.report_emergency_kind ||
              EMERGENCY_PRIORITY[fullEx.emergency_kind] >=
                EMERGENCY_PRIORITY[this.facts.report_emergency_kind])
          ) {
            this.facts.report_emergency_kind = fullEx.emergency_kind;
          }
          if (
            fullEx.problem_kind &&
            (!this.facts.report_problem_kind ||
              PROBLEM_PRIORITY[fullEx.problem_kind] >=
                PROBLEM_PRIORITY[this.facts.report_problem_kind])
          ) {
            this.facts.report_problem_kind = fullEx.problem_kind;
          }
          if (!this.falseAlarmResolved && !this.problemResolvedExplicit && /\b(?:collapsed|chest pain|heart attack|ambulance|medical emergency|unconscious|seizure)\b/i.test(joinedBrokerSpeech)) {
            this.facts.report_emergency_kind = 'MEDICAL';
            this.facts.emergency_kind = 'MEDICAL';
          } else if (!this.falseAlarmResolved && !this.problemResolvedExplicit && /\b(?:hazmat|chemical spill|chemicals spilling|leaking chemicals)\b/i.test(joinedBrokerSpeech) && this.facts.report_emergency_kind !== 'MEDICAL') {
            this.facts.report_emergency_kind = 'HAZMAT';
          } else if (!this.falseAlarmResolved && !this.problemResolvedExplicit && /\b(?:tornado|severe weather|flooding|flood water|hurricane|blizzard|ice storm)\b/i.test(joinedBrokerSpeech) && !this.facts.report_emergency_kind) {
            this.facts.report_emergency_kind = 'SEVERE_WEATHER';
          }
          if (this.facts.reefer_spoilage_risk && !this.falseAlarmResolved && !this.problemResolvedExplicit) {
            this.facts.report_emergency_kind =
              this.facts.report_emergency_kind &&
              EMERGENCY_PRIORITY[this.facts.report_emergency_kind] >
                EMERGENCY_PRIORITY.REEFER_FAILURE
                ? this.facts.report_emergency_kind
                : 'REEFER_FAILURE';
            this.facts.call_mode = 'EMERGENCY';
            this.facts.written_notice_reminder = true;
          }
        }
      }
      if (this.facts.call_mode !== 'CARRIER_SALES' && !this.facts.delivery_time_raw && fullEx.delivery_time_raw) {
        this.facts.delivery_time_raw = fullEx.delivery_time_raw;
      }
      if (this.facts.call_mode !== 'CARRIER_SALES' && this.facts.delivery_time_raw) {
        const resolvedDelRaw = this.resolveSameDayRelativeTime(
          this.facts.delivery_time_raw,
          this.facts.pickup_time_raw
        );
        this.facts.delivery_time_raw = resolvedDelRaw;
        const delTzIana =
          this.facts.delivery_tz_iana || this.facts.destination_market?.tz || this.facts.pickup_tz_iana;
        const delTzLabel =
          this.facts.delivery_tz_label || this.facts.destination_market?.tz_label || this.facts.pickup_tz_label;
        const delDual = formatUsAndPktTimes(
          resolvedDelRaw,
          delTzIana,
          delTzLabel,
          this.startedAt,
          'Asia/Karachi',
          pickupEpochMs
        );
        const destCity = this.facts.destination_text ? ` (${this.facts.destination_text})` : '';
        this.facts.delivery_time_us = `${delDual.us}${destCity}`;
      }
      // Reconcile any missed accessorials structurally (never in carrier sales)
      for (const line of this.facts.call_mode === 'CARRIER_SALES' ? [] : [...this.transcriptLines, `Broker: ${joinedBrokerSpeech}`]) {
        const plain = line.replace(/^Broker:\s*/i, '');
        const structured = extractStructuredAccessorialNotes(plain);
        for (const note of structured) {
          const prefix = note.split(':')[0];
          const existIdx = this.facts.accessorial_notes.findIndex((n) => n.startsWith(`${prefix}:`));
          if (existIdx >= 0) this.facts.accessorial_notes[existIdx] = note;
          else this.facts.accessorial_notes.push(note);
        }
      }
      // Load-spec + problem-detail reconciliation: weight/stops/temp
      // notes, storage/HOS/strap/repair facts, and the update cadence
      // the speaker actually asked for ("updating every thirty
      // minutes" beats the default 20-minute next update).
      if (this.facts.call_mode !== 'CARRIER_SALES') {
        if (fullEx.weight_lbs && !this.facts.weight_lbs) this.facts.weight_lbs = fullEx.weight_lbs;
        if (fullEx.load_notes?.length) {
          this.facts.load_notes = Array.from(
            new Set([...(this.facts.load_notes || []), ...fullEx.load_notes])
          );
        }
      }
      if (this.facts.call_mode === 'PROBLEM' || this.facts.call_mode === 'EMERGENCY') {
        const joined = joinedBrokerSpeech;
        const addNote = (note: string) => {
          if (!this.facts.accessorial_notes.includes(note)) {
            this.facts.accessorial_notes.push(note);
          }
        };
        // Generic problem facts (audit: phrase-list notes lost unseen wording)
        for (const m of joined.matchAll(/\b(mechanic|tech|road service|tow(?: truck)?|mobile mechanic)\b[^.!?\n]{0,50}?\b(one|two|three|four|five|six|thirty|forty[- ]five|forty|fifty|sixty|seventy|seventy[- ]five|eighty|ninety|\d+)\s*(hours?|minutes?|mins?)\b/gi)) {
          this.facts.accessorial_notes = this.facts.accessorial_notes.filter((n) => !n.startsWith('Repair ETA:'));
          addNote(`Repair ETA: ${m[2].toLowerCase()} ${m[3].toLowerCase()} (${m[1].toLowerCase()})`);
        }
        for (const m of joined.matchAll(/\b(storage|tow(?:ing)?|crane|layover|detention|lumper)\b[^.!?\n]{0,40}?(?:\$\s*(\d[\d,]*)|(\d[\d,]*)\s+dollars)\s*(?:a day|per day|\/day)?/gi)) {
          const amt=m[2]||m[3]; if (amt && Number(amt.replace(/,/g,'')) >= 25) addNote(`${m[1].charAt(0).toUpperCase()+m[1].slice(1).toLowerCase()}: $${amt}${/day/i.test(m[0]) ? '/day' : ''}`);
        }
        const policeM = joined.match(/\bpolice report (?:number|#|no\.?)?\s*(?:is\s*)?([A-Za-z0-9-]+)/i);
        if (policeM) addNote(`Police report #: ${policeM[1]}`);
        if (/\brelief driver\b/i.test(joined)) addNote('Relief driver mentioned — confirm ETA in writing');
        if (/\brepower\b/i.test(joined)) addNote('Repower needed — confirm tractor ETA in writing');
        if (/\b(?:wet boxes|soaked|roof leak|cargo damage|damaged (?:boxes|cases|cargo))\b/i.test(joined)) { addNote('Cargo damage: wet/damaged freight — BOL notation and photos needed'); this.facts.cargo_damage_noted = true; }
        if (/\brejected the (?:whole )?load\b|\breceiver rejected\b/i.test(joined)) addNote('Receiver rejected load — cold storage / return decision needed in writing');
        if (/\bblowing snow\b|\broad (?:is )?closed\b|\bi-\d+ is closed\b/i.test(joined)) addNote('Weather/road closure hold — confirm reopen time in writing');
        const nextUpd = joined.match(/\bnext update (?:is )?(?:at )?((?:tomorrow\s+)?\d{1,2}(?::\d{2})?\s*(?:am|pm)\s*(?:central|eastern|pacific|mountain|ct|et|pt|mt)?)/i);
        if (nextUpd) this.facts.next_update_time = nextUpd[1].trim();
        const loadCorr = joined.match(/\b(?:load (?:number\s*)?(?:is\s*)?)?(\d{4,6})\s+not\s+\d{4,6}\b/i);
        if (loadCorr && /\bload\b/i.test(joined.slice(Math.max(0,(loadCorr.index??0)-40),loadCorr.index??0))) this.facts.load_number = loadCorr[1];
        if (/\bcrane\s+(?:reschedule\s+)?fee\b/i.test(joined)) addNote('Crane reschedule fee threatened if appointment missed — get amount in writing');
        if (/\bsteel\s+pipe\b/i.test(joined)) addNote(/\btarped\b/i.test(joined) && /\bchained\b/i.test(joined) ? 'Cargo: steel pipe, tarped and chained' : 'Cargo: steel pipe');
        if (/\bchain\s+is\s+loose\b|\bloose\s+chain\b/i.test(joined)) { addNote('Cargo securement: one chain loose — photos needed'); this.facts.cargo_damage_noted = true; }
        if (/\bair\s+is\s+leaking\b|\bair\s+leak\w*\b|\blost\s+air\s+pressure\b|\bbrakes?\s+(?:are\s+)?locked\b/i.test(joined)) addNote('Breakdown: lost air pressure, trailer brakes locked, air leaking under trailer');
        if (/\bdo\s+not\s+book\s+anything\s+else\s+on\s+this\s+truck\b/i.test(joined)) addNote('Do not book anything else on this truck');
        if (/\bcharge\s+storage\b|\bstorage\s+(?:charge|fee)\b/i.test(joined)) {
          addNote(
            /\bpush(?:ed)?\s+(?:us\s+)?to\s+monday\b/i.test(joined)
              ? 'Storage: receiver may push to Monday and charge storage if appointment missed'
              : 'Storage: receiver threatened storage charge if appointment missed'
          );
        }
        const hosM = joined.match(
          /\b(?:only\s+has|has|have)\s+(\d+|one|two|three|four|five|six|seven|eight|nine|ten|eleven)\s+hours?\s+left\s+on\s+(?:his|her|the)\s+(?:hos\s+)?clock\b/i
        );
        if (hosM) {
          const words: Record<string, number> = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11 };
          const n = /^\d+$/.test(hosM[1]) ? Number(hosM[1]) : words[hosM[1].toLowerCase()];
          if (n) addNote(`HOS: driver has ${n} hour${n === 1 ? '' : 's'} left on clock`);
        }
        if (/\bstrap\s+(?:is\s+)?cut\b/i.test(joined) || /\btarp\s+(?:is\s+)?torn\b/i.test(joined)) {
          const bits = [
            /\bstrap\s+(?:is\s+)?cut\b/i.test(joined) ? 'strap cut' : '',
            /\btarp\s+(?:is\s+)?torn\b/i.test(joined) ? 'tarp torn' : '',
          ].filter(Boolean);
          addNote(`Cargo damage check: ${bits.join(', ')} — photos needed`);
          this.facts.cargo_damage_noted = true;
        }
        if (/\bsteel\s+coils?\b/i.test(joined)) {
          addNote(/\btarped\b/i.test(joined) ? 'Cargo: steel coils, tarped' : 'Cargo: steel coils');
        }
        {
          let lastEta: string | null = null;
          for (const m of joined.matchAll(/\b(?:mobile\s+(?:tire(?:\s+guy)?|mechanic)|tire\s+shop|tow(?:\s+truck)?|mechanic|repair)\b[^.!?\n]{0,60}?\b(?:eta|rolling|minimum|out)\b[^.!?\n]{0,30}?\b(forty[-\s]five|forty|fifty|seventy|eighty|one|two|three|ninety|sixty|thirty|\d+)\s*(hours?|minutes?|mins?)\b/gi)) {
            lastEta = `Repair ETA: ${m[1].toLowerCase()} ${m[2].toLowerCase()}`;
          }
          for (const m of joined.matchAll(/\beta\b[^.!?\n]{0,16}?\b(forty[-\s]five|forty|fifty|seventy|eighty|one|two|three|ninety|sixty|thirty|\d+)\s*(hours?|minutes?|mins?)\b/gi)) {
            lastEta = `Repair ETA: ${m[1].toLowerCase()} ${m[2].toLowerCase()}`;
          }
          if (lastEta) {
            this.facts.accessorial_notes = this.facts.accessorial_notes.filter((n) => !n.startsWith('Repair ETA:'));
            addNote(lastEta);
          }
        }
        const setBox = joined.match(/\bset\s*point\s+(minus|negative)?\s*(\d{1,3}|zero|one|two|three|four|five|six|seven|eight|nine|ten|fifteen|twenty)\b[^.!?\n]{0,60}?\bbox\b[^.!?\n]{0,30}?\b(?:up\s+to|at|is)\s+(minus|negative)?\s*(\d{1,3}|zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty)\s*(?:degrees?)?\b/i);
        if (setBox) {
          const words: Record<string, number> = { zero:0,one:1,two:2,three:3,four:4,five:5,six:6,seven:7,eight:8,nine:9,ten:10,eleven:11,twelve:12,thirteen:13,fourteen:14,fifteen:15,sixteen:16,seventeen:17,eighteen:18,nineteen:19,twenty:20,thirty:30,forty:40 };
          const sv = /^\d+$/.test(setBox[2]) ? Number(setBox[2]) : words[setBox[2].toLowerCase()];
          const bv = /^\d+$/.test(setBox[4]) ? Number(setBox[4]) : words[setBox[4].toLowerCase()];
          if (sv !== undefined && bv !== undefined) addNote(`Temp: set point ${setBox[1] ? '-' : ''}${sv}, box up to ${setBox[3] ? '-' : ''}${bv} degrees`);
        }
        if (/\bfrozen\s+chicken\b/i.test(joined)) addNote('Cargo: frozen chicken');
        if (/\breefer\s+alarm\s+code\b|\balarm\s+code\s+is\s+showing\b/i.test(joined)) addNote('Reefer alarm code showing — photos needed');
        if (/\bfuel\s+leaking\b|\bfuel\s+leak\b/i.test(joined)) addNote('Fuel leaking under unit — photos needed');
        if (/\brework\s+fee\b/i.test(joined)) addNote('Rework fee threatened if appointment missed');
        if (/\bpush(?:ed)?\s+(?:us\s+)?to\s+(monday|tuesday|wednesday|thursday|friday)\b/i.test(joined)) {
          const day = joined.match(/\bpush(?:ed)?\s+(?:us\s+)?to\s+(monday|tuesday|wednesday|thursday|friday)\b/i)![1];
          addNote(`Receiver may push appointment to ${day.charAt(0).toUpperCase() + day.slice(1).toLowerCase()} if missed`);
        }
        if (/\bhighway\s+patrol\b/i.test(joined)) addNote(/\bnobody\s+(?:was\s+)?(?:hit|hurt)\b/i.test(joined) ? 'Police: highway patrol on scene, nobody hit or hurt' : 'Police: highway patrol on scene');
        if (/\bstate\s+trooper\b|\btrooper\s+(?:just\s+)?pulled\s+up\b/i.test(joined)) {
          addNote(
            /\bnobody\s+(?:was\s+)?(?:hit|hurt)\b/i.test(joined)
              ? 'Police: state trooper on scene, nobody hit or hurt'
              : 'Police: state trooper on scene'
          );
        }
        const storageAmt = joined.match(/\bstorage\b[^.!?]{0,30}?\$\s?([0-9][0-9,]*)\s*(?:a|per)?\s*(day|daily)?/i) ||
          joined.match(/\$\s?([0-9][0-9,]*)\s*(?:a|per)\s*day\b[^.!?]{0,30}?\bstorage\b/i);
        if (storageAmt) addNote(`Storage: $${storageAmt[1]} per day`);
        if (/\b(?:cargo|load|freight)\s+damage\b|\bdamaged\s+(?:cargo|load|freight|boxes|pallets)\b/i.test(joined) &&
            !/\bno\s+(?:cargo\s+)?damage\b|\bdelivered fine\b/i.test(joined)) {
          this.facts.cargo_damage_noted = true;
          addNote('Cargo damage noted — BOL notation and photos needed');
        } else if (/\bno\s+(?:cargo\s+)?damage\b/i.test(joined)) {
          this.facts.cargo_damage_noted = false;
          addNote('Cargo: no damage reported');
        }
        const probTimeM = joined.match(/\b(?:broke down|breakdown|accident|happened|stopped|went down)\b[^.!?]{0,30}?\bat\s+(\d{1,2}(?::\d{2})?\s*(?:am|pm))\b/i);
        if (probTimeM && !this.facts.problem_time_us) {
          const dual = formatUsAndPktTimes(probTimeM[1], this.facts.pickup_tz_iana || 'America/Chicago', this.facts.pickup_tz_label || 'CT', this.startedAt, 'Asia/Karachi');
          this.facts.problem_time_us = dual.us;
          this.facts.problem_time_pkt = dual.pkt;
        }
        const cbM = joined.match(/\bcall\s+(?:me\s+)?back\s+in\s+(\d+|five|ten|fifteen|twenty|thirty)\s*(?:minutes?|mins?)\b/i);
        if (cbM) {
          const words: Record<string, number> = { five: 5, ten: 10, fifteen: 15, twenty: 20, thirty: 30 };
          const n = /^\d+$/.test(cbM[1]) ? Number(cbM[1]) : words[cbM[1].toLowerCase()];
          if (n) this.facts.next_update_time = `In ${n} minutes`;
        } else if (/\bcall\s+(?:me\s+)?back\s+tomorrow\s+morning\b/i.test(joined)) {
          this.facts.next_update_time = 'Tomorrow morning';
        }
        const cadenceM = joined.match(
          /\bupdat\w*\b[^.!?\n]{0,50}?\bevery\s+(\d+|fifteen|twenty|thirty|forty|forty[-\s]five|sixty)\s+minutes?\b/i
        );
        if (cadenceM) {
          const words: Record<string, number> = { fifteen: 15, twenty: 20, thirty: 30, forty: 40, 'forty-five': 45, 'forty five': 45, sixty: 60 };
          const n = /^\d+$/.test(cadenceM[1]) ? Number(cadenceM[1]) : words[cadenceM[1].toLowerCase()];
          if (n) this.facts.next_update_time = `In ${n} minutes`;
        }
      }
      // Sentence-order acceptance scan, strictly sequential: the last
      // deal-bearing statement wins. A conditional qualification after
      // an explicit deal downgrades it, a material change / cancel /
      // negated statement after a deal invalidates it, and only a
      // clear re-accept after that revives booking. Email/setup-packet/
      // goodbye alone never counts. Turn-flow-only acceptance (readback
      // yes-confirm with no deal sentence) is preserved.
      if (this.facts.call_mode !== 'CARRIER_SALES') {
        let scanExplicit = false;
        let scanConditional = false;
        let sawDealSentence = false;
        let scanAgreed: number | null = null;
        let lastExplicitLine = -1;
        let invalidatedInScan = false;
        let prevSentenceConditionalFragment = false;
        this.transcriptLines.forEach((line, lineIdx) => {
          const plain = line.replace(/^Broker:\s*/i, '');
          for (const sentence of plain.split(/(?<=[.!?])\s+/)) {
            if (this.isOptOutText(sentence)) {
              this.carrierOptedOut = true;
              this.facts.followup_opted_out = true;
              this.optOutReversed = false;
            } else if (this.carrierOptedOut && this.isOptOutRevokeText(sentence)) {
              this.carrierOptedOut = false;
              this.facts.followup_opted_out = false;
              this.optOutReversed = true;
            }
            if (
              /\b(?:load is open again|open again|reopened|re-opened|back on the board|available again)\b/i.test(sentence) ||
              (/\bcarrier fell off\b/i.test(sentence) && !this.isCancelLoadText(sentence))
            ) {
              this.loadCovered = false;
            } else if (this.isCoveredText(sentence)) {
              this.loadCovered = true;
              if (scanExplicit || scanConditional) invalidatedInScan = true;
              scanExplicit = false;
              scanConditional = false;
            }
            const sentenceEx = this.extractor.extract(sentence);
            const acc = this.detectAcceptance(sentence, sentenceEx);
            if (acc === 'explicit') {
              scanExplicit = true;
              scanConditional = false;
              sawDealSentence = true;
              lastExplicitLine = lineIdx;
              invalidatedInScan = false;
              if (/\b(?:accept(?:ed|s)?\s+(?:your|the)\s+counter|counter works)\b/i.test(sentence)) {
                scanAgreed = this.facts.last_counter_sent ?? this.facts.target_counter_total ?? scanAgreed;
              } else if (sentenceEx.total_rate && !(/\b(?:confirming|correct|read[- ]?back|just to confirm)\b/i.test(sentence) && scanAgreed !== null && sentenceEx.total_rate < scanAgreed)) {
                scanAgreed = sentenceEx.total_rate;
              }
              if (sentenceEx.origin && sentenceEx.destination && sentenceEx.total_rate && sentenceEx.loaded_miles) {
                this.loadCovered = false;
                invalidatedInScan = false;
              }
            } else if (acc === 'conditional') {
              scanConditional = true;
              scanExplicit = false;
              sawDealSentence = true;
              if (sentenceEx.total_rate) scanAgreed = sentenceEx.total_rate;
            } else if (acc === 'negated') {
              if (scanExplicit || scanConditional) invalidatedInScan = true;
              scanExplicit = false;
              scanConditional = false;
              sawDealSentence = true;
            } else if (
              scanConditional &&
              !prevSentenceConditionalFragment &&
              !/\?/.test(sentence) &&
              /\b(?:paperwork (?:is )?clean|boss (?:approved|said yes)|customer (?:approved|said yes)|driver (?:accepted|agreed|said yes)|credit check (?:passed|is clean)|approval (?:came through|is in))\b/i.test(sentence)
            ) {
              scanExplicit = true;
              scanConditional = false;
              lastExplicitLine = lineIdx;
            } else if ((scanExplicit || scanConditional) && this.isMaterialChangeSentence(sentence)) {
              // Same-turn material change after the deal sentence.
              if (sentenceEx.total_rate && /\b(?:rate|cut|dropped|now)\b/i.test(sentence)) {
                scanAgreed = sentenceEx.total_rate;
                this.facts.agreed_rate_total = sentenceEx.total_rate;
              }
              scanExplicit = false;
              scanConditional = false;
              invalidatedInScan = true;
              sawDealSentence = true;
            }
            if (sentenceEx.origin && sentenceEx.destination && sentenceEx.total_rate && sentenceEx.loaded_miles && this.loadCovered) {
              this.loadCovered = false;
              invalidatedInScan = false;
            }
            prevSentenceConditionalFragment =
              /\b(?:if|subject to|pending|once|when)\s*$/i.test(sentence.trim());
          }
        });
        const staleExplicit =
          this.acceptanceInvalidated && lastExplicitLine <= this.acceptanceInvalidatedLine;
        if (sawDealSentence) {
          if (scanExplicit && !staleExplicit) {
            this.explicitAcceptance = true;
            this.conditionalAcceptance = false;
            if (this.facts.agreed_rate_total === null && scanAgreed) {
              this.facts.agreed_rate_total = scanAgreed;
            }
          } else if (scanConditional && !staleExplicit) {
            this.conditionalAcceptance = true;
            this.explicitAcceptance = false;
            if (this.facts.agreed_rate_total === null && scanAgreed) {
              this.facts.agreed_rate_total = scanAgreed;
            }
          } else if (invalidatedInScan || staleExplicit || this.loadCovered) {
            this.explicitAcceptance = false;
            this.conditionalAcceptance = false;
          }
        }
        if (this.explicitAcceptance || this.conditionalAcceptance) {
          if (this.facts.agreed_rate_total === null) {
            this.facts.agreed_rate_total =
              scanAgreed ?? this.facts.broker_offer_total ?? this.facts.target_counter_total;
          }
        }
        this.refreshAccessorialDowngrade();
        this.syncAcceptanceFacts();
      }
    }

    if (this.facts.call_mode === 'CARRIER_SALES') {
      // Sentence-order opt-out/reversal scan (carrier too): last explicit
      // statement wins, so a reversed opt-out never stays NOT_FIT and a
      // hard opt-out without reversal always does.
      for (const line of this.transcriptLines) {
        const plain = line.replace(/^Broker:\s*/i, '');
        if (/\bemail me the info\b[^.!?]{0,40}\bdo not call\b|\bdo not call me again\b[^.!?]{0,40}\bemail\b/i.test(plain)) {
          this.carrierOptedOut = false;
          this.facts.followup_opted_out = false;
          this.carrierEnding = 'SEND_INFO';
          this.facts.carrier_send_info_requested = true;
          continue;
        }
        for (const sentence of plain.split(/(?<=[.!?])\s+/)) {
          if (this.isOptOutText(sentence)) {
            this.carrierOptedOut = true;
            this.facts.followup_opted_out = true;
          } else if (this.carrierOptedOut && this.isOptOutRevokeText(sentence)) {
            this.revokeOptOut();
          }
        }
        // Reversal may span sentences in one turn ("No. Wait. Sorry. That
        // came out wrong..."): check the whole turn as well.
        if (this.carrierOptedOut && !this.isOptOutText(plain) && this.isOptOutRevokeText(plain)) {
          this.revokeOptOut();
        }
      }
      this.clearCarrierFreightFields();
      // Deferred ending anywhere in transcript (fee+send+callback in one
      // turn must not end WALKED_AWAY), unless opted out / trial agreed.
      if (!this.carrierOptedOut && !this.facts.followup_opted_out) {
        const joined = this.transcriptLines.join(' ');
        if (!this.carrierNoEmail && /\b(?:send (?:me )?(?:the )?(?:details|info|agreement)|details in writing|in writing first)\b/i.test(joined)) this.facts.carrier_send_info_requested = true;
        if (this.carrierNoEmail) this.facts.carrier_send_info_requested = false;
        if (!this.carrierNoCall && !this.facts.callback_requested_text) {
          for (const line of this.transcriptLines) {
            const cb = this.parseCallbackText(line.replace(/^Broker:\s*/i, ''));
            if (cb) {
              this.facts.callback_requested_text = cb;
              this.facts.callback_due_text = this.callbackDueRaw(cb);
            }
          }
        }
        if (this.carrierNoCall) {
          this.facts.callback_requested_text = '';
          this.facts.callback_due_text = '';
          this.carrierEnding = 'SEND_INFO';
          this.facts.carrier_send_info_requested = true;
        } else if (this.carrierNoEmail && !this.facts.carrier_trial_agreed) {
          this.carrierEnding = 'CALLBACK';
          if (!this.facts.callback_requested_text) this.facts.callback_requested_text = 'tomorrow';
          if (!this.facts.callback_due_text) {
            this.facts.callback_due_text = this.callbackDueRaw(this.facts.callback_requested_text);
          }
        }
        if (!this.carrierEnding && /\b(?:think (?:about|on) it|talk to my (?:wife|husband|son|brother|partner)|explain[^.!?]{0,40}one more time|how does (?:the )?free first load work)\b/i.test(joined)) this.carrierEnding = 'CALLBACK';
      }
      if (!this.carrierEnding && !this.facts.carrier_trial_agreed) {
        if (this.facts.carrier_send_info_requested && !this.facts.callback_requested_text && this.stage !== 'CALLBACK') {
          this.carrierEnding = 'SEND_INFO';
        } else if (
          this.facts.callback_requested_text ||
          this.stage === 'CALLBACK' ||
          (this.facts.carrier_objections || []).some((o) => /think on it|send info/i.test(o))
        ) {
          this.carrierEnding = 'CALLBACK';
        }
      }
    }
    if (this.carrierOptedOut || this.facts.followup_opted_out) {
      this.carrierEnding = null;
      this.facts.carrier_send_info_requested = false;
      this.facts.carrier_trial_agreed = false;
      this.facts.callback_requested_text = '';
    }
    let outcome: CallOutcome = outcomeOverride || 'WALKED_AWAY';
    if (this.carrierOptedOut || this.facts.followup_opted_out) {
      outcome = outcomeOverride || 'NOT_FIT';
    } else if (this.facts.call_mode === 'CARRIER_SALES' && this.carrierEnding && !this.facts.carrier_trial_agreed) {
      // Think-on-it / send-info / call-back is ALWAYS CALLBACK or SEND_INFO,
      // never DELAY_UPDATED, PROBLEM_RESOLVED or BOOKED.
      outcome = this.carrierEnding;
      this.facts.broker_accepted = false;
      this.facts.agreed_rate_total = null;
    } else if (!outcomeOverride) {
      if (this.falseAlarmResolved) {
        outcome = 'FALSE_ALARM_RESOLVED';
      } else if (
        this.problemResolvedExplicit &&
        (this.facts.call_mode === 'PROBLEM' || this.facts.call_mode === 'EMERGENCY') &&
        !['MEDICAL', 'HAZMAT'].includes(this.facts.report_emergency_kind || '')
      ) {
        outcome = 'PROBLEM_RESOLVED';
      } else if (this.paperworkUnresolved && this.paperworkTopic) {
        outcome = 'PAPERWORK_PENDING';
      } else if (this.facts.call_mode === 'EMERGENCY' && this.transcriptLines.length === 0) {
        outcome = 'NO_ANSWER';
      } else if (this.facts.call_mode === 'EMERGENCY') {
        const emMap: Record<string, CallOutcome> = {
          MEDICAL: 'MEDICAL_EMERGENCY',
          HAZMAT: 'HAZMAT_INCIDENT',
          SEVERE_WEATHER: 'SEVERE_WEATHER_HOLD',
          ACCIDENT: 'ACCIDENT_INCIDENT',
          THEFT_SEAL: 'CARGO_THEFT_HOLD',
          REEFER_FAILURE: 'REEFER_SPOILAGE_RISK',
          RECEIVER_REJECTION: 'LOAD_REJECTED',
          SHIPPER_CLOSED_TONU: 'TONU_CLAIMED',
          ABANDONED_LOAD: 'ABANDONED_TOWED',
          IMPOUNDED_TOWED: 'ABANDONED_TOWED',
        };
        // Highest-priority kind seen all call decides: reefer spoilage
        // beats a later receiver-rejection/HOS/delay mention.
        const reportEk = this.facts.report_emergency_kind || this.facts.emergency_kind;
        outcome =
          this.facts.reefer_spoilage_risk && reportEk === 'REEFER_FAILURE'
            ? 'REEFER_SPOILAGE_RISK'
            : (reportEk && emMap[reportEk]) ||
              (this.facts.safety_911_checked ? 'EMERGENCY_911_DISPATCHED' : 'ACCIDENT_INCIDENT');
      } else if (this.facts.call_mode === 'PROBLEM') {
        const reportPk = this.facts.report_problem_kind || this.facts.problem_kind;
        // Resolved only on an explicit resolution statement; every other
        // problem (breakdown, ghosting, delay, shop) stays pending.
        outcome = this.problemResolvedExplicit
          ? 'PROBLEM_RESOLVED'
          : this.facts.reefer_spoilage_risk || reportPk === 'REEFER_ALARM'
            ? 'REEFER_SPOILAGE_RISK'
            : 'DELAY_UPDATED';
      } else if (this.facts.call_mode === 'CARRIER_SALES') {
        const hasDeferredSignal = Boolean(
          this.stage === 'CALLBACK' ||
            this.facts.carrier_send_info_requested ||
            this.facts.callback_requested_text
        );
        if (this.carrierRealAccident) {
          outcome = 'ACCIDENT_INCIDENT';
        } else if (this.carrierNotFitReason) {
          outcome = 'NOT_FIT';
        } else if (this.carrierNoAnswerReason) {
          outcome = 'NO_ANSWER';
        } else if (this.facts.followup_opted_out) {
          outcome = 'NOT_FIT';
        } else if (this.facts.carrier_trial_agreed && !this.carrierEnding) {
          // Explicit hard commit supersedes any earlier deferred marker
          // (e.g. "send the agreement so I can sign up" is a commit).
          outcome = 'BOOKED';
        } else if (this.facts.callback_requested_text || this.stage === 'CALLBACK') {
          outcome = 'CALLBACK';
        } else if (this.facts.carrier_send_info_requested) {
          outcome = 'SEND_INFO';
        } else if ((this.facts.carrier_objections || []).includes('Already Has Dispatcher')) {
          outcome = 'BACKUP';
        } else if (
          hasDeferredSignal ||
          (this.facts.carrier_objections || []).length > 0
        ) {
          outcome = 'CALLBACK';
        } else if (this.transcriptLines.length === 0) {
          outcome = 'NO_ANSWER';
        } else if (this.facts.carrier_fee_discussed) {
          outcome = 'CALLBACK';
        }
      } else {
        const gate = this.bookingGate(this.store.getActiveProfile());
        if (this.brokerWrongNumber) {
          outcome = this.brokerWrongNumber as CallOutcome;
        } else
        if (this.loadCovered) {
          outcome =
            this.explicitAcceptance || this.conditionalAcceptance || this.facts.agreed_rate_total !== null
              ? 'FELL_OFF'
              : 'WALKED_AWAY';
        } else if (this.brokerBackupOffer && !this.explicitAcceptance) {
          outcome = 'BACKUP';
        } else if (gate.ok) {
          outcome = 'BOOKED';
        } else if (this.acceptanceInvalidated && this.facts.agreed_rate_total !== null) {
          outcome = 'CALLBACK';
          const rateLabel = this.facts.agreed_rate_total.toLocaleString();
          const pendingText = `Material change after acceptance — booking at $${rateLabel} pending reprice / carrier decision and clear re-accept`;
          this.facts.callback_requested_text = pendingText;
          this.facts.callback_due_text = pendingText;
        } else if (this.explicitAcceptance || this.conditionalAcceptance) {
          outcome = 'CALLBACK';
          const rateLabel = (this.facts.agreed_rate_total ?? this.facts.broker_offer_total ?? 0).toLocaleString();
          const reason = gate.reasons[0] || 'PENDING';
          const pendingText =
            reason === 'CONDITIONAL_PAPERWORK'
              ? `Conditional booking at $${rateLabel} pending approval / paperwork confirmation`
              : gate.reasons.includes('MILES_MISSING')
                ? `Booking at $${rateLabel} pending loaded miles confirmation`
              : reason === 'NEED_CARRIER_MC_AGREEMENT'
                ? `Send setup packet / complete carrier profile — booking at $${rateLabel} pending carrier authority`
                : reason === 'PLACEHOLDER_EMAIL'
                  ? `Booking at $${rateLabel} pending verified dispatch email`
                  : reason.startsWith('HARD_REFUSE')
                    ? `Cannot book at $${rateLabel}: ${reason} — carrier decision required`
                    : reason === 'ACCESSORIAL_DOWNGRADE'
                      ? `Booking at $${rateLabel} pending standard accessorial terms: ${this.facts.accessorial_downgrade_flag}`
                      : reason === 'BELOW_FLOOR' || reason === 'BELOW_RED_TARGET'
                        ? `Booking at $${rateLabel} pending carrier decision (below floor)`
                        : `Booking at $${rateLabel} pending: ${gate.reasons.join(', ')}`;
          this.facts.callback_requested_text = pendingText;
          this.facts.callback_due_text = pendingText;
        } else if (this.optOutReversed && !this.carrierOptedOut) {
          // Broker opted out, then explicitly reversed it: warm again.
          // CALLBACK (follow up on the open load), never WALKED_AWAY.
          outcome = 'CALLBACK';
          if (!this.facts.callback_requested_text) {
            const lane =
              this.facts.origin_text && this.facts.destination_text
                ? `${this.facts.origin_text} to ${this.facts.destination_text}`
                : 'the open load';
            this.facts.callback_requested_text = `Follow up with broker on ${lane} — opt-out reversed, keep warm`;
            this.facts.callback_due_text = 'tomorrow';
          }
        } else if (this.stage === 'CALLBACK' || this.stage === 'MC_VERIFICATION') {
          outcome = 'CALLBACK';
        } else if (this.transcriptLines.length === 0) {
          outcome = 'NO_ANSWER';
        } else if (this.facts.broker_offer_total && this.lastEvaluation && !this.lastEvaluation.below_floor) {
          // Good/fair rate, broker never refused: open load follow-up,
          // never a false WALKED_AWAY.
          outcome = 'CALLBACK';
          if (!this.facts.callback_requested_text) this.facts.callback_requested_text = 'Follow up with broker on the open load rate';
        }
      }
    }

    if (this.facts.call_mode === 'CARRIER_SALES') {
      this.clearCarrierFreightFields();
      this.lastEvaluation = null;
    } else {
      this.recomputeEvaluation();
    }
    (this.facts as unknown as Record<string, unknown>).carrier_email = this.carrierEmail || undefined;
    (this.facts as unknown as Record<string, unknown>).carrier_mc = this.carrierMc || undefined;
    (this.facts as unknown as Record<string, unknown>).closing_conditions = this.closingConditions.length ? [...this.closingConditions] : undefined;
    const report = createCallReport({
      id: this.sessionId,
      startedAt: this.startedAt,
      facts: this.facts,
      outcome,
      profile: this.store.getActiveProfile(),
      transcriptLines: this.transcriptLines,
      rateConReceived,
      fluxTriggers: this.fluxTriggers,
      turnTimeline: this.turnTimeline,
      marketColor: this.lastEvaluation?.market_color,
      carrierDecisionFlag: this.lastEvaluation?.carrier_decision_flag || null,
    });
    if (this.facts.call_mode === 'CARRIER_SALES') {
      report.origin = 'N/A';
      report.destination = 'N/A';
      report.loaded_miles = null;
      report.deadhead_miles = null;
      report.rate_offered_initial = null;
      report.rate_agreed = null;
      report.rate_per_mile = null;
      report.pickup_datetime_us = 'N/A';
      report.pickup_datetime_pkt = 'N/A';
      report.delivery_datetime_us = 'N/A';
      report.detention_lumper_tonu_notes = [];
      report.rate_con_received = false;
      if (this.carrierEquipmentList.length > 0) {
        const list = this.carrierEquipmentList.map((e) => ({ ...e }));
        (report as unknown as { equipment_list: unknown }).equipment_list = list;
        if (report.carrier_report) {
          (report.carrier_report as unknown as { equipment_list: unknown }).equipment_list = list;
          report.carrier_report.equipment_label = this.equipmentListLabel();
          if (this.facts.carrier_trucks_count) report.carrier_report.trucks = this.facts.carrier_trucks_count;
        }
      }
      if (outcome === 'SEND_INFO' || outcome === 'CALLBACK') {
        const due = this.facts.callback_due_text
          ? this.callbackDueRaw(this.facts.callback_due_text)
          : this.facts.callback_requested_text
            ? this.callbackDueRaw(this.facts.callback_requested_text)
            : '';
        report.next_action = this.carrierNoCall
          ? 'Email Gohar Dispatch $250/wk info & agreement — do not call carrier'
          : this.carrierNoEmail
            ? `Call carrier back ${due || 'tomorrow'} — no email`
            : outcome === 'SEND_INFO'
              ? `Send Gohar Dispatch $250/wk info & agreement via email and follow up ${due || 'tomorrow'}`
              : this.facts.carrier_send_info_requested
                ? `Send Gohar Dispatch $250/wk info & agreement via email and follow up ${due || 'tomorrow'}`
                : due
                  ? `Call carrier back ${due}`
                  : report.next_action;
        if (report.carrier_report) report.carrier_report.next_step = report.next_action;
        if (report.carrier_report) {
          report.carrier_report.send_info_requested = Boolean(this.facts.carrier_send_info_requested);
        }
      }
    }
    if (this.carrierChannel && (outcome === 'SEND_INFO' || outcome === 'CALLBACK')) {
      report.next_action = `Send Gohar Dispatch info & agreement via ${this.carrierChannel}${this.carrierNoCall ? ' — do not call carrier' : ''}`;
      if (report.carrier_report) report.carrier_report.next_step = report.next_action;
    }
    if (this.carrierNotFitReason && outcome === 'NOT_FIT') {
      report.next_action = this.carrierNotFitReason;
      if (report.carrier_report) report.carrier_report.next_step = report.next_action;
    }
    if (this.carrierNoAnswerReason && outcome === 'NO_ANSWER') {
      report.next_action = this.carrierNoAnswerReason;
      if (report.carrier_report) report.carrier_report.next_step = report.next_action;
    }
    if (outcome === 'NOT_FIT' && (this.carrierOptedOut || this.facts.followup_opted_out)) {
      report.next_action = 'Do not call again — carrier opted out';
      if (report.carrier_report) report.carrier_report.next_step = report.next_action;
    }
    if (outcome === 'PAPERWORK_PENDING' && this.paperworkTopic) {
      report.next_action = `Paperwork pending: ${this.paperworkTopic.replace(/_/g, ' ').toLowerCase()} — resolve and confirm in writing`;
      if (report.problem_report) {
        report.problem_report.problem_type = this.paperworkTopic;
        report.problem_report.carrier_decision = report.next_action;
      }
    }
    if (outcome === 'PROBLEM_RESOLVED') {
      report.next_action = this.noEmergencyFlag
        ? 'No emergency — normal update / hypothetical only; update broker everything is normal'
        : 'Problem resolved — confirm driver rolling and update broker in writing';
      if (report.problem_report) {
        report.problem_report.carrier_decision = this.noEmergencyFlag
          ? 'No emergency — normal update / hypothetical question only'
          : report.next_action;
        if (this.noEmergencyFlag) report.problem_report.problem_type = 'NO_EMERGENCY';
      }
    }
    if (outcome === 'FELL_OFF') {
      report.next_action = 'Load fell off / cancelled — keep broker warm for next load on this lane';
    }
    if (/\b(?:sent|emailed)\b[^.!?]{0,40}\brate\s*con/i.test(this.transcriptLines.join(' ')) && outcome === 'CALLBACK') {
      report.next_action = `${report.next_action} | Verify claimed rate confirmation in email before signing`;
    }
    if (outcome === 'FALSE_ALARM_RESOLVED') {
      report.next_action = 'False alarm confirmed — verify temp/seal and update broker in writing';
      if (report.problem_report) {
        report.problem_report.problem_type = 'FALSE_ALARM';
        report.problem_report.carrier_decision = report.next_action;
      }
    }
    if (this.facts.accessorial_downgrade_flag && outcome !== 'BOOKED') {
      report.next_action = `${report.next_action} | Accessorial downgrade: ${this.facts.accessorial_downgrade_flag}`;
    }
    if (this.facts.callback_due_text && (outcome === 'CALLBACK' || outcome === 'SEND_INFO')) {
      if (!report.next_action.includes(this.facts.callback_due_text)) {
        report.next_action = `${this.facts.callback_due_text} | ${report.next_action}`;
      }
      if (report.carrier_report && !report.carrier_report.next_step.includes(this.facts.callback_due_text)) {
        report.carrier_report.next_step = `${this.facts.callback_due_text} | ${report.carrier_report.next_step}`;
      }
    }
    if ((outcome === 'CALLBACK' || outcome === 'SEND_INFO') && this.facts.call_mode === 'CARRIER_SALES') {
      const nextDay = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
      this.store.upsertCarrierLead({
        id: `lead-${this.sessionId}`,
        call_id: this.sessionId,
        carrier_name:
          report.carrier_report?.carrier_name ||
          report.carrier_report?.home_base ||
          'Carrier Prospect',
        owner_name: report.carrier_report?.owner_name || 'Owner-Op',
        objection_topic:
          (report.carrier_report?.objections || []).join(', ') || 'FOLLOW_UP',
        sms_permission: Boolean(this.facts.carrier_sms_permission),
        trial_agreed: false,
        cadence_day: 1,
        next_touch_date: nextDay,
        status: 'ACTIVE',
        notes: report.next_action,
        created_at_iso: new Date().toISOString(),
      });
    }
    if (this.transcriptLines.length > 0) {
      const logNote =
        this.facts.call_mode === 'CARRIER_SALES'
          ? `CARRIER_SALES: ${report.carrier_report?.owner_name || 'Carrier'} (${report.carrier_report?.home_base || 'USA'}) [${outcome}]`
          : `${this.facts.call_mode}: ${report.origin} -> ${report.destination} [${outcome}${report.rate_agreed ? ` $${report.rate_agreed}` : ''}]`;
      this.store.addEffortEntry({
        category: outcome === 'BOOKED' ? 'BID_PLACED' : 'CALL_MADE',
        note: logNote,
        carrier_id: this.store.getActiveProfile().id,
      });
    }
    const stored = this.store.upsertCallReport(report);
    this.finalizedReport = stored;
    this.finalizedKey = finalizeKey;
    return stored;
  }

  private summarizeFactsForLlm(): string {
    const ev = this.lastEvaluation;
    return [
      `Lane: ${this.facts.origin_text || '?'} -> ${this.facts.destination_text || '?'}`,
      `Equipment: ${this.facts.equipment}`,
      `Loaded miles: ${this.facts.loaded_miles ?? '?'}`,
      `Broker offer: $${this.facts.broker_offer_total ?? '?'}`,
      `Hard floor: $${ev?.hard_floor_total ?? '?'}`,
      `Target counter: $${ev?.counter_2_total ?? ev?.counter_1_total ?? '?'}`,
      `Counters made: ${this.facts.counters_made}/2`,
    ].join(' | ');
  }

  private buildDirective(params: {
    say_this: string;
    why_ur: string;
    decision_badge: string;
    path_type: 'FAST_PATH' | 'AI_PATH' | 'OFFLINE_FALLBACK';
    latency_ms: number;
    streaming: boolean;
    last_transcript: string;
    turn_index?: number;
    sequence_id?: number;
  }): CopilotDirective {
    const destResolved = this.facts.destination_market
      ? this.locationEngine.resolveEffectiveReload(this.facts.destination_market, this.facts.equipment)
      : null;

    const deadAreaWarning =
      destResolved && destResolved.effective_tier === 'DEAD'
        ? `DEAD AREA WARNING: ${destResolved.market.city}, ${destResolved.market.state} — ${destResolved.market.reason_ur}`
        : null;

    const ev = this.lastEvaluation;
    const rateMeta = this.rateEngine.getMeta();
    const rateBadge =
      this.facts.call_mode !== 'CARRIER_SALES' && ev && this.facts.broker_offer_total && this.facts.loaded_miles
        ? {
            rpm: ev.headline_rpm,
            effective_rpm: ev.effective_round_trip_rpm,
            verdict: ev.verdict,
            basis: ev.basis,
            market_color: ev.market_color,
            is_short_haul: ev.is_short_haul,
            round_trip_target: ev.red_round_trip_target,
            offered_total: this.facts.broker_offer_total,
            loaded_miles: this.facts.loaded_miles,
            deadhead_miles: ev.deadhead_to_pickup,
            floor_total: ev.hard_floor_total,
          }
        : null;

    const tzDisplay =
      this.facts.call_mode !== 'CARRIER_SALES' && this.facts.pickup_time_raw
        ? {
            us: this.facts.pickup_time_us,
            pkt: this.facts.pickup_time_pkt,
            confirmed: this.facts.tz_confirmed,
          }
        : null;

    if (params.say_this && !params.streaming) {
      this.recentSayHistory.unshift(params.say_this);
      if (this.recentSayHistory.length > 5) this.recentSayHistory.pop();
    }

    const profile = this.store.getActiveProfile();
    const knownSlots: string[] = [];
    const missingSlots: string[] = [];
    if (this.facts.call_mode === 'CARRIER_SALES') {
      if (this.facts.carrier_lead_name || this.facts.broker_name) {
        knownSlots.push(`Carrier: ${this.facts.carrier_lead_name || this.facts.broker_name}`);
      }
      if (this.facts.carrier_trucks_count) knownSlots.push(`${this.facts.carrier_trucks_count} truck(s)`);
      knownSlots.push(
        `Equipment: ${this.carrierEquipmentList.length > 0 ? this.equipmentListLabel() : this.facts.equipment.replace(/_/g, ' ')}`
      );
      if (this.facts.carrier_home_base) knownSlots.push(`Home: ${this.facts.carrier_home_base}`);
      if (this.facts.carrier_fee_discussed) knownSlots.push('Fee: 1st load free, then $250/wk ($0 if 0 loads)');
    } else if (this.facts.origin_text && this.facts.destination_text) {
      knownSlots.push(`${this.facts.origin_text} → ${this.facts.destination_text}`);
    } else {
      missingSlots.push('Lane');
    }
    if (this.facts.call_mode !== 'CARRIER_SALES') {
      if (this.facts.broker_accepted && this.facts.agreed_rate_total) {
        knownSlots.push(`Rate: $${this.facts.agreed_rate_total.toLocaleString()} AGREED`);
      } else if (this.facts.broker_offer_total) {
        knownSlots.push(`Offer: $${this.facts.broker_offer_total.toLocaleString()}`);
      } else {
        missingSlots.push('Rate');
      }
      if (this.facts.loaded_miles) {
        knownSlots.push(`${this.facts.loaded_miles.toLocaleString()} mi`);
      } else {
        missingSlots.push('Miles');
      }
      if (this.facts.pickup_time_us || this.facts.pickup_time_raw) {
        knownSlots.push(`Pickup: ${this.facts.pickup_time_us || this.facts.pickup_time_raw}`);
      } else {
        missingSlots.push('Pickup');
      }
      if (this.facts.delivery_time_us || this.facts.delivery_time_raw) {
        knownSlots.push(`Delivery: ${this.facts.delivery_time_us || this.facts.delivery_time_raw}`);
      }
    }
    if (this.facts.mc_asked_not_given && !this.plausibleMc(profile)) {
      missingSlots.push('MC# (missing in profile)');
    }

    const emailPlaceholderWarning = this.isPlaceholderEmail(profile.dispatch_email)
      ? 'Real email set karo — dispatch@yourcarrier.com placeholder hai (Profile tab mein update karein)'
      : null;

    const mcState: 'GIVEN' | 'EMPTY_ASKED' | 'PENDING' = this.plausibleMc(profile)
      ? 'GIVEN'
      : this.facts.mc_asked_not_given
      ? 'EMPTY_ASKED'
      : 'PENDING';

    const backupLine =
      this.stage === 'CLOSING'
        ? "Thank you so much — I'll watch for the rate con and send it right back!"
        : this.stage === 'MC_VERIFICATION'
        ? 'Rate is locked — give me your email and I will follow right up with our MC.'
        : undefined;

    return {
      session_id: this.sessionId,
      call_mode: this.facts.call_mode,
      broker_tone: this.facts.broker_tone,
      market_color: destResolved?.market_color || ev?.market_color,
      silence_banner: this.pendingSilenceBanner,
      carrier_decision_flag: ev?.carrier_decision_flag || null,
      is_estimate: Boolean(ev?.is_estimate),
      estimate_reasons: ev?.estimate_reasons || [],
      hard_refuse_reasons: ev?.hard_refuse_reasons || [],
      written_notice_reminder: this.lastWrittenNoticeBanner,
      bona_fide_stall_flag: this.lastBonaFideStallFlag,
      rate_config_meta: rateMeta,
      pre_confirm_checklist: this.facts.pre_confirm,
      turn_index: params.turn_index ?? this.currentTurnIndex,
      sequence_id: params.sequence_id ?? this.currentSequenceId,
      stage: this.stage,
      say_this: params.say_this,
      backup_line: backupLine,
      why_ur: params.why_ur,
      decision_badge: params.decision_badge,
      next_predictions: this.buildNextPredictions(this.stage),
      board_status: {
        known_slots: knownSlots,
        missing_slots: missingSlots,
        mc_state: mcState,
        email_placeholder_warning: emailPlaceholderWarning,
        rate_jump_warning: this.facts.rate_jump_unconfirmed ? this.facts.last_rate_jump_warning : null,
        turn_trigger: this.lastTurnTrigger || undefined,
      },
      rate_badge: rateBadge,
      dead_area_warning: deadAreaWarning,
      tz_display: tzDisplay,
      broker_memory_banner: this.lastBrokerMemoryBanner,
      missing_profile_flag: this.lastMissingProfileFlag,
      accessorial_alert:
        this.facts.call_mode !== 'CARRIER_SALES' && this.facts.accessorial_notes.length > 0
          ? this.facts.accessorial_notes[this.facts.accessorial_notes.length - 1]
          : null,
      callback_logged: this.lastCallbackLogged,
      facts: {
        origin: this.facts.origin_text || '—',
        destination: this.facts.destination_text || '—',
        equipment: this.facts.equipment,
        loaded_miles: this.facts.call_mode === 'CARRIER_SALES' ? null : this.facts.loaded_miles,
        deadhead_miles: this.facts.call_mode === 'CARRIER_SALES' ? 0 : ev?.deadhead_to_pickup ?? this.facts.deadhead_miles ?? 0,
        broker_offer: this.facts.broker_offer_total,
        target_counter: this.facts.target_counter_total,
        floor_total: ev?.hard_floor_total ?? null,
        broker_name: this.facts.broker_name,
        broker_company: this.facts.broker_company,
        equipment_label:
          this.carrierEquipmentList.length > 0
            ? this.equipmentListLabel()
            : this.facts.equipment.replace(/_/g, ' '),
        carrier_trucks_count: this.facts.carrier_trucks_count ?? null,
        carrier_preferences: [...(this.facts.carrier_preferences || [])],
      },
      path_type: params.path_type,
      latency_ms: params.latency_ms,
      streaming: params.streaming,
      offline_mode: this.offlineMode,
      offline_reason: this.offlineReason,
      last_transcript: params.last_transcript,
    };
  }
}

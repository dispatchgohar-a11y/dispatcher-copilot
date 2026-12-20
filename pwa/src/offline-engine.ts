import type { CallMode, CarrierProfile, CopilotDirective, EquipmentKey, RateConfig } from './types';
import { OFFLINE_SEQ_BASE } from './call-infra.ts';

const DEAD_MARKETS = [
  { key: 'miami', label: 'South Florida (Miami / Homestead), FL', exitMiles: 260 },
  { key: 'homestead', label: 'South Florida (Miami / Homestead), FL', exitMiles: 260 },
  { key: 'vegas', label: 'Las Vegas, NV', exitMiles: 230 },
  { key: 'phoenix', label: 'Phoenix, AZ', exitMiles: 220 },
  { key: 'denver', label: 'Denver, CO', exitMiles: 240 },
  { key: 'midland', label: 'West Texas Permian Basin, TX', exitMiles: 250 },
  { key: 'odessa', label: 'West Texas Permian Basin, TX', exitMiles: 250 },
  { key: 'wyoming', label: 'Rural Wyoming, WY', exitMiles: 280 },
  { key: 'williston', label: 'Western North Dakota, ND', exitMiles: 300 },
  { key: 'marquette', label: 'Upper Michigan, MI', exitMiles: 270 },
  { key: 'myrtle beach', label: 'Coastal Carolinas, SC', exitMiles: 180 },
];

/**
 * Pure browser-local fallback engine used when BOTH Deepgram & Backend WS are unreachable
 * (Add-on 8: Offline Fallback). Guarantees a call never dies if APIs/network drop.
 */
// Offline directives previously carried no turn_index/sequence_id, so the
// PWA could not tell one offline turn from the next (TTS de-dupe, PEHLE
// WALA history and sequence guards all keyed on missing ids).
const offlineSeqBySession = new Map<string, number>();

export function resetOfflineSeqForSession(sessionId: string): void {
  offlineSeqBySession.delete(sessionId);
}

export function evaluateOfflineBrowserTurn(params: {
  sessionId: string;
  text: string;
  profile: CarrierProfile;
  rateConfig: RateConfig | null;
  callMode?: CallMode;
}): CopilotDirective {
  const seq = (offlineSeqBySession.get(params.sessionId) || 0) + 1;
  offlineSeqBySession.set(params.sessionId, seq);
  // Bound the map: session ids are per-call.
  if (offlineSeqBySession.size > 50) {
    const oldest = offlineSeqBySession.keys().next().value;
    if (oldest && oldest !== params.sessionId) offlineSeqBySession.delete(oldest);
  }
  const dir = evaluateOfflineBrowserTurnInternal(params);
  // Offset into a private range: offline seq 1 must not collide with the
  // server's seq 1 in TTS de-dupe / PEHLE WALA after reconnect.
  return { ...dir, turn_index: OFFLINE_SEQ_BASE + seq, sequence_id: OFFLINE_SEQ_BASE + seq };
}

function evaluateOfflineBrowserTurnInternal(params: {
  sessionId: string;
  text: string;
  profile: CarrierProfile;
  rateConfig: RateConfig | null;
  callMode?: CallMode;
}): CopilotDirective {
  const { sessionId, text, profile, rateConfig, callMode = 'BROKER' } = params;
  const lower = text.toLowerCase();

  let equip: EquipmentKey = profile.equipment || 'dry_van';
  if (/reefer|frozen/.test(lower)) equip = 'reefer';
  else if (/flatbed|flat bed/.test(lower)) equip = 'flatbed';

  const validEmail =
    profile.dispatch_email && !/yourcarrier\.com|gohardispatch@gmail\.com/i.test(profile.dispatch_email)
      ? profile.dispatch_email
      : 'dispatchgohar@gmail.com';

  if (callMode === 'EMERGENCY') {
    const say = /\b(rejected|refused)\b/i.test(lower)
      ? 'Keep the truck at the dock until we get the written rejection reason, seal photo, and BOL notation. Written notice goes to the broker after this call.'
      : 'First: is everyone safe and has 911 been called? Send the exact location right now and I will put written notice to the broker.';
    return {
      session_id: sessionId,
      call_mode: 'EMERGENCY',
      stage: 'DISCOVERY',
      say_this: say,
      why_ur: 'Offline EMERGENCY: Pehle 911/safety, exact location, photos aur written broker notice',
      decision_badge: 'EMERGENCY (OFFLINE)',
      written_notice_reminder: 'WRITTEN NOTICE REQUIRED: Email broker after call',
      rate_badge: null,
      dead_area_warning: null,
      tz_display: null,
      broker_memory_banner: null,
      missing_profile_flag: null,
      accessorial_alert: null,
      callback_logged: null,
      facts: {
        origin: '—',
        destination: 'N/A',
        equipment: equip,
        loaded_miles: null,
        deadhead_miles: 0,
        broker_offer: null,
        target_counter: null,
        floor_total: null,
        broker_name: '',
        broker_company: '',
      },
      path_type: 'OFFLINE_FALLBACK',
      latency_ms: 4,
      streaming: false,
      offline_mode: true,
      offline_reason: 'OFFLINE MODE — Emergency local guide active',
      last_transcript: text,
    };
  }

  // Goodbye/closing is answered immediately (EMERGENCY safety above
  // still wins) — never fall through to lane/rate or problem-discovery
  // questions on a plain "bye" (wrong final line).
  if (
    /\b(good ?bye|bye(?:[- ]bye)?|talk (?:to you )?(?:soon|later)|catch you later|have a (?:great|nice|wonderful|good) (?:day|afternoon|evening|night)|take care|gotta go|that'?s all(?: for now)?)\b/i.test(
      text
    ) &&
    !/\?/.test(text)
  ) {
    return {
      session_id: sessionId,
      call_mode: callMode,
      stage: 'CLOSING',
      say_this:
        callMode === 'CARRIER_SALES'
          ? 'Thank you for your time today — feel free to reach out anytime. Drive safe!'
          : callMode === 'PROBLEM'
            ? 'Thank you — please stay parked safely, and I will follow up with the next update shortly.'
            : 'Thank you so much — I appreciate your time. Have a great day!',
      why_ur: 'Goodbye par warm simple line bolo',
      decision_badge: 'WARM GOODBYE (OFFLINE)',
      rate_badge: null,
      dead_area_warning: null,
      tz_display: null,
      broker_memory_banner: null,
      missing_profile_flag: null,
      accessorial_alert: null,
      callback_logged: null,
      facts: {
        origin: '—',
        destination: '—',
        equipment: equip,
        loaded_miles: null,
        deadhead_miles: 0,
        broker_offer: null,
        target_counter: null,
        floor_total: null,
        broker_name: '',
        broker_company: '',
      },
      path_type: 'OFFLINE_FALLBACK',
      latency_ms: 3,
      streaming: false,
      offline_mode: true,
      offline_reason: 'OFFLINE MODE — Local Browser Engine active',
      last_transcript: text,
    };
  }

  if (callMode === 'PROBLEM') {
    const say = /\b(hos|out of hours)\b/i.test(lower)
      ? 'Safety and DOT hours come first — stay parked legally at your location. I will confirm your reset time and update the broker.'
      : 'Is the driver parked safely right now? Share the exact location, load number, and current time so I can update the broker.';
    return {
      session_id: sessionId,
      call_mode: 'PROBLEM',
      stage: 'DISCOVERY',
      say_this: say,
      why_ur: 'Offline PROBLEM: Safety -> location/time -> carrier decision -> broker update',
      decision_badge: 'PROBLEM MODE (OFFLINE)',
      rate_badge: null,
      dead_area_warning: null,
      tz_display: null,
      broker_memory_banner: null,
      missing_profile_flag: null,
      accessorial_alert: null,
      callback_logged: null,
      facts: {
        origin: '—',
        destination: 'N/A',
        equipment: equip,
        loaded_miles: null,
        deadhead_miles: 0,
        broker_offer: null,
        target_counter: null,
        floor_total: null,
        broker_name: '',
        broker_company: '',
      },
      path_type: 'OFFLINE_FALLBACK',
      latency_ms: 4,
      streaming: false,
      offline_mode: true,
      offline_reason: 'OFFLINE MODE — Problem local guide active',
      last_transcript: text,
    };
  }

  if (callMode === 'CARRIER_SALES') {
    let say = 'I work all week to keep your truck loaded — first load is free, then $250 per week. What lanes work best for you?';
    let why = 'Carrier offline mode: 1st load free + $250/wk pitch';
    let badge = 'CARRIER: TRIAL CLOSE';
    if (/\b(already have (?:a )?dispatcher|cousin dispatch)\b/i.test(text)) {
      say = "That's great that you already have help. How is it going with them on rates and empty miles right now?";
      why = 'Incumbent ki burai mat karo — backup option open rakho aur CHUP RAHO';
      badge = 'CARRIER: VALIDATE + LISTEN';
    } else if (/\b(first load.*free|free first load)\b/i.test(text)) {
      say = 'Yes, the first load is free so you can see how I work. After that it is $250 per truck per week, paid Monday in advance, and zero loads booked means zero fee.';
      why = 'Offline 1st load free + $250/wk + zero loads = $0 fee';
      badge = 'CARRIER: 1ST LOAD FREE';
    } else if (/\b(fee|250|two fifty|charge|sit|idle|guarantee)\b/i.test(text)) {
      say = "My fee is $250 for the full week, paid Monday in advance, and I work all week so you stay loaded. If zero loads are booked that week, you pay nothing.";
      why = 'Offline $250/wk pitch (zero loads = $0)';
      badge = 'DISPATCH FEE: $250/WK';
    } else if (/\b(dat|load board|call brokers)\b/i.test(text)) {
      say = 'Yes, I search DAT and call every broker directly to negotiate loads for you. You only drive and approve each rate con.';
      why = 'Offline DAT + broker calls jawab';
      badge = 'CARRIER: DAT + BROKERS';
    } else if (/\b(factoring|doesn'?t pay|touch.*money)\b/i.test(text)) {
      say = 'All rate cons go in your carrier name so your factoring company pays you directly. I never touch your money.';
      why = 'Offline factoring + zero money touch';
      badge = 'CARRIER: FACTORING SAFE';
    } else if (/\b(contract|cancel)\b/i.test(text)) {
      say = 'There is no long contract — it is week to week and you can cancel anytime. Zero loads booked means zero fee.';
      why = 'Offline no-contract + cancel anytime';
      badge = 'CARRIER: NO CONTRACT';
    } else if (/\b(weekends|california|new york)\b/i.test(text)) {
      // Acknowledge only what was actually said: never invent the rest
      // of the preference set or claim it is saved/locked in a profile
      // the offline engine cannot write to.
      say = 'Got it, thank you — I will keep that in mind and only pitch loads that match what you shared.';
      why = 'Offline preference sirf acknowledge karo, invent/save claim mat karo';
      badge = 'CARRIER: PREFERENCES';
    } else if (/\b(pakistan|where.*calling|accent|trust|overseas)\b/i.test(text)) {
      say = "I'm based in Pakistan and work US hours on a US number. You approve every load, get the original rate con, zero money touches me, and cancel anytime.";
      why = 'Offline Pakistan honesty + 5 protections';
      badge = 'CARRIER: PAKISTAN + TRUST';
    } else if (/\b(send.*info|send it over|something in writing|in writing|think (?:about|on) it|call .* back|email)\b/i.test(text)) {
      say = `Sure — I will send the agreement in writing and follow up tomorrow. You can email me at ${validEmail}.`;
      why = 'Offline info bhejo aur kal ka follow-up set karo (CALLBACK)';
      badge = 'CARRIER: SEND INFO + CALLBACK';
    }
    return {
      session_id: sessionId,
      call_mode: 'CARRIER_SALES',
      stage: /\b(send|think|call .* back)\b/i.test(text) ? 'CALLBACK' : 'DISCOVERY',
      say_this: say,
      why_ur: why,
      decision_badge: badge,
      rate_badge: null,
      dead_area_warning: null,
      tz_display: null,
      broker_memory_banner: null,
      missing_profile_flag: null,
      accessorial_alert: null,
      callback_logged: null,
      facts: {
        origin: 'N/A',
        destination: 'N/A',
        equipment: equip,
        loaded_miles: null,
        deadhead_miles: 0,
        broker_offer: null,
        target_counter: null,
        floor_total: null,
        broker_name: '',
        broker_company: '',
      },
      path_type: 'OFFLINE_FALLBACK',
      latency_ms: 4,
      streaming: false,
      offline_mode: true,
      offline_reason: 'OFFLINE MODE — Local Browser Engine active',
      last_transcript: text,
    };
  }

  const milesMatch = text.match(/(\d{1,2},\d{3}|\d{2,4})\s*(?:mi|miles)\b/i);
  const miles = milesMatch ? Number(milesMatch[1].replace(/,/g, '')) : null;
  const rate = ((): number | null => {
    // Per-mile quote with miles: total = rpm x miles ("$3.25 a mile,
    // 800 miles" previously read the 800 as the rate).
    const perMile = text.match(
      /\$?\s*(\d+(?:\.\d{1,2})?)\s*(?:\/\s*mi\b|per\s+(?:loaded\s+)?mile\b|a\s+mile\b)/i
    );
    if (perMile && miles) return Math.round(Number(perMile[1]) * miles);
    let bare: number | null = null;
    for (const m of text.matchAll(/(\$)?\s*(\d{1,3}(?:,\d{3})+|\d{3,5})\b/g)) {
      const tail = text.slice(m.index + m[0].length, m.index + m[0].length + 18);
      if (/^\s*(?:miles?|mi|lbs?|pounds?|kg|%|percent|trucks?|stops?)\b/i.test(tail)) continue;
      if (/^\s*(?:\/\s*mi|per\s+mile|a\s+mile)\b/i.test(tail)) continue;
      const head = text.slice(Math.max(0, m.index - 22), m.index);
      if (/(?:\bmc|\bdot|\btruck|\bload|\bexit|#|\bweight)\s*(?:number|#)?\s*$/i.test(head)) continue;
      const v = Number(m[2].replace(/,/g, ''));
      if (v < 100) continue;
      if (m[1]) return v; // $-marked total wins immediately
      // Bare number: only in a rate context, never a year/time/weight.
      if (bare === null && /\b(?:rate|pay|offer|all[- ]in|total|dollars|best|meet|do)\b/i.test(text)) {
        bare = v;
      }
    }
    return bare;
  })();

  const deadMatch = DEAD_MARKETS.find((d) => lower.includes(d.key));
  const deadWarning = deadMatch
    ? `DEAD AREA WARNING: ${deadMatch.label} — Wapsi load mushkil (+${deadMatch.exitMiles} mi khali)`
    : null;

  if (/\b(what(?:'s| is)? your name|who am i speaking|what company|dispatch company)\b/i.test(text)) {
    return {
      session_id: sessionId,
      call_mode: 'BROKER' as const,
      stage: 'GREETING',
      say_this: "I'm Ali Gohar with Gohar Dispatch.",
      why_ur: 'Apna naam Ali Gohar aur Gohar Dispatch batao',
      decision_badge: 'GOHAR DISPATCH INTRO',
      rate_badge: null,
      dead_area_warning: deadWarning,
      tz_display: null,
      broker_memory_banner: null,
      missing_profile_flag: null,
      accessorial_alert: null,
      callback_logged: null,
      facts: {
        origin: '—',
        destination: deadMatch?.label || '—',
        equipment: equip,
        loaded_miles: miles,
        deadhead_miles: 0,
        broker_offer: rate,
        target_counter: null,
        floor_total: null,
        broker_name: '',
        broker_company: '',
      },
      path_type: 'OFFLINE_FALLBACK',
      latency_ms: 4,
      streaming: false,
      offline_mode: true,
      offline_reason: 'OFFLINE MODE — Local Browser Engine active',
      last_transcript: text,
    };
  }

  if (/\bemail\b/i.test(text)) {
    const validEmail =
      profile.dispatch_email && !/yourcarrier\.com|gohardispatch@gmail\.com/i.test(profile.dispatch_email)
        ? profile.dispatch_email
        : 'dispatchgohar@gmail.com';
    return {
      session_id: sessionId,
      call_mode: 'BROKER' as const,
      // Giving an email is NOT closing/booking evidence.
      stage: 'DISCOVERY',
      say_this: `You can send the rate confirmation to ${validEmail}.`,
      why_ur: `Email ${validEmail} batao`,
      decision_badge: 'DISPATCH EMAIL',
      rate_badge: null,
      dead_area_warning: deadWarning,
      tz_display: null,
      broker_memory_banner: null,
      missing_profile_flag: null,
      accessorial_alert: null,
      callback_logged: null,
      facts: {
        origin: '—',
        destination: deadMatch?.label || '—',
        equipment: equip,
        loaded_miles: miles,
        deadhead_miles: 0,
        broker_offer: rate,
        target_counter: null,
        floor_total: null,
        broker_name: '',
        broker_company: '',
      },
      path_type: 'OFFLINE_FALLBACK',
      latency_ms: 4,
      streaming: false,
      offline_mode: true,
      offline_reason: 'OFFLINE MODE — Local Browser Engine active',
      last_transcript: text,
    };
  }

  if (/\bmc\b/i.test(text)) {
    const cleanCarrier =
      profile.carrier_name &&
      !/your\s*carrier|toolifyhub|gohar\s+dispatch/i.test(profile.carrier_name)
        ? profile.carrier_name.trim()
        : '';
    // Bona fide gate, same as the server: an MC is only spoken with a
    // real carrier name AND a signed dispatch agreement on file.
    const mcSpeakable = Boolean(
      profile.mc_number && cleanCarrier && profile.signed_dispatch_agreement === true
    );
    const say = mcSpeakable
      ? `Our MC number is ${profile.mc_number} under ${cleanCarrier}.`
      : 'Let me confirm that with my carrier and call you right back in two minutes.';
    return {
      session_id: sessionId,
      call_mode: 'BROKER' as const,
      stage: 'DISCOVERY',
      say_this: say,
      why_ur: mcSpeakable
        ? `Apna MC# ${profile.mc_number} batao`
        : 'MC bolne se pehle carrier name + signed agreement confirm karo!',
      decision_badge: mcSpeakable ? `MC# ${profile.mc_number}` : 'MISSING MC# — STALL',
      rate_badge: null,
      dead_area_warning: deadWarning,
      tz_display: null,
      broker_memory_banner: null,
      missing_profile_flag: mcSpeakable
        ? null
        : !profile.mc_number
          ? 'MISSING PROFILE: MC Number empty'
          : !cleanCarrier
            ? 'MISSING PROFILE: Carrier legal name empty'
            : 'MISSING PROFILE: Signed dispatch agreement required before speaking MC',
      accessorial_alert: null,
      callback_logged: null,
      facts: {
        origin: '—',
        destination: deadMatch?.label || '—',
        equipment: equip,
        loaded_miles: miles,
        deadhead_miles: 0,
        broker_offer: rate,
        target_counter: null,
        floor_total: null,
        broker_name: '',
        broker_company: '',
      },
      path_type: 'OFFLINE_FALLBACK',
      latency_ms: 4,
      streaming: false,
      offline_mode: true,
      offline_reason: 'OFFLINE MODE — Local Browser Engine active',
      last_transcript: text,
    };
  }

  if (rate && miles) {
    const eqRule = rateConfig?.equipment[equip] ?? {
      basis: 'all_in' as const,
      all_in_avg: 3.23,
      market_low: 2.85,
      market_high: 3.3,
      verdict_bands: { good_min: 3.23, fair_min: 2.85, low_below: 2.85 },
      default_walk_away_floor_rpm: 2.57,
      target_counter_1_rpm: 3.35,
    };
    const isShortHaul = miles < (rateConfig?.short_haul?.max_miles ?? 300);
    const dayFloor = profile.short_haul_day_floor ?? rateConfig?.short_haul?.day_floor_usd ?? 950;
    const rpm = Math.round((rate / miles) * 100) / 100;
    const marketColor = deadMatch ? 'RED' : 'AMBER';
    const roundTripTarget = deadMatch
      ? Math.round((((miles + deadMatch.exitMiles) * (eqRule.all_in_avg ?? eqRule.market_high) - 650) / 5)) * 5
      : null;
    const belowRed = Boolean(roundTripTarget && rate < roundTripTarget);
    const floorRpm = deadMatch ? Math.max(eqRule.default_walk_away_floor_rpm, 2.95) : eqRule.default_walk_away_floor_rpm;
    const floorTotal = Math.max(
      isShortHaul ? dayFloor : 0,
      Math.round((floorRpm * miles) / 5) * 5
    );
    const dayTarget = rateConfig?.short_haul?.day_target_usd ?? 1125;
    // GOOD must clear the floor too, not just the market band.
    const verdict =
      rate < floorTotal || belowRed
        ? 'LOW'
        : isShortHaul
        ? rate >= dayTarget
          ? 'GOOD'
          : rate >= dayFloor
          ? 'FAIR'
          : 'LOW'
        : rpm >= eqRule.verdict_bands.good_min
        ? 'GOOD'
        : rpm >= eqRule.verdict_bands.fair_min
        ? 'FAIR'
        : 'LOW';
    const targetRaw = Math.max(
      floorTotal + 25,
      isShortHaul ? dayTarget : 0,
      Math.round(((roundTripTarget ?? eqRule.target_counter_1_rpm * miles) * 1.05) / 5) * 5
    );
    // Counter cap: never greedy past +30% of the offer or +20% of market
    // (server parity), and never ask LESS than the broker already
    // offered. Exception: when even +30% cannot clear the floor, the
    // counter stays at floor+25 and is flagged for a carrier decision
    // instead of quoting below the floor.
    const postedCap = Math.floor((rate * 1.3) / 5) * 5;
    const marketCap =
      Math.round(
        (((isShortHaul
          ? Math.max(dayTarget, (eqRule.all_in_avg ?? eqRule.market_high) * miles)
          : (eqRule.all_in_avg ?? eqRule.market_high) * miles) *
          1.2) /
          5)
      ) * 5;
    const counterCap = Math.min(postedCap, marketCap);
    const belowCapFloorGap = counterCap < floorTotal + 25;
    let target = belowCapFloorGap ? floorTotal + 25 : Math.min(targetRaw, counterCap);
    if (!belowCapFloorGap && rate >= floorTotal && target <= rate) {
      target = Math.min(counterCap, Math.round((rate + 25) / 5) * 5);
    }

    const say =
      verdict === 'GOOD' && !deadMatch
        ? `Rate looks good. Before we lock it in, let me confirm: $${rate.toLocaleString()} all-in for ${miles.toLocaleString()} miles — and what is the pickup timezone?`
        : `Thank you for the details. Can we do $${target.toLocaleString()} all-in?`;

    return {
      session_id: sessionId,
      call_mode: 'BROKER' as const,
      market_color: marketColor,
      carrier_decision_flag:
        belowRed && roundTripTarget
          ? `CARRIER DECISION NEEDED: ${deadMatch!.label} (RED) offer $${rate.toLocaleString()} is below $${roundTripTarget.toLocaleString()} round-trip target.`
          : belowCapFloorGap
          ? `CARRIER DECISION NEEDED: offer $${rate.toLocaleString()} is far below the $${floorTotal.toLocaleString()} floor — counter $${target.toLocaleString()} needs carrier OK.`
          : null,
      silence_banner: verdict === 'GOOD' && !deadMatch ? null : 'CHUP RAHO — broker ko bolne do (count to 7)',
      stage: verdict === 'GOOD' && !deadMatch ? 'NUMBER_READBACK' : 'NEGOTIATE_C1',
      say_this: say,
      why_ur: deadMatch
        ? `RED MARKET — $${target.toLocaleString()} all-in maango, phir CHUP RAHO`
        : verdict === 'GOOD'
        ? 'Rate achha hai — timezone aur numbers confirm karo'
        : `Counter $${target.toLocaleString()} all-in maango, phir CHUP RAHO`,
      decision_badge: verdict === 'GOOD' && !deadMatch ? 'READ-BACK & BOOK' : `ASK $${target.toLocaleString()}`,
      rate_badge: {
        rpm,
        effective_rpm: Math.round((rate / (miles + (deadMatch?.exitMiles || 0))) * 100) / 100,
        verdict,
        basis: eqRule.basis || 'all_in',
        market_color: marketColor,
        is_short_haul: isShortHaul,
        round_trip_target: roundTripTarget,
        offered_total: rate,
        loaded_miles: miles,
        deadhead_miles: 0,
        floor_total: floorTotal,
      },
      dead_area_warning: deadWarning,
      tz_display: null,
      broker_memory_banner: null,
      missing_profile_flag: null,
      accessorial_alert: null,
      callback_logged: null,
      facts: {
        origin: '—',
        destination: deadMatch?.label || '—',
        equipment: equip,
        loaded_miles: miles,
        deadhead_miles: 0,
        broker_offer: rate,
        target_counter: target,
        floor_total: floorTotal,
        broker_name: '',
        broker_company: '',
      },
      path_type: 'OFFLINE_FALLBACK',
      latency_ms: 5,
      streaming: false,
      offline_mode: true,
      offline_reason: 'OFFLINE MODE — Local Browser Engine active',
      last_transcript: text,
    };
  }

  return {
    session_id: sessionId,
      call_mode: 'BROKER' as const,
    stage: 'DISCOVERY',
    say_this: 'Could you share the pickup and delivery cities, loaded miles, and what rate it pays?',
    why_ur: 'Offline mode: origin, destination, miles aur rate type karein',
    decision_badge: 'OFFLINE — NEED DETAILS',
    rate_badge: null,
    dead_area_warning: deadWarning,
    tz_display: null,
    broker_memory_banner: null,
    missing_profile_flag: null,
    accessorial_alert: null,
    callback_logged: null,
    facts: {
      origin: '—',
      destination: deadMatch?.label || '—',
      equipment: equip,
      loaded_miles: miles,
      deadhead_miles: 0,
      broker_offer: rate,
      target_counter: null,
      floor_total: null,
      broker_name: '',
      broker_company: '',
    },
    path_type: 'OFFLINE_FALLBACK',
    latency_ms: 3,
    streaming: false,
    offline_mode: true,
    offline_reason: 'OFFLINE MODE — Local Browser Engine active',
    last_transcript: text,
  };
}

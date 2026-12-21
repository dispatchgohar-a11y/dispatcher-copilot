import { EMERGENCY_OUTCOMES, type CallFacts, type CallOutcome, type CallReport, type CarrierProfile } from './types.js';
import { BUILD_ID } from './build-info.js';

export function formatDualClock(date: Date, usTz: string, usTzLabel: string): {
  pkt: string;
  us: string;
} {
  const pkt = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Karachi',
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
  }).format(date);

  const us = new Intl.DateTimeFormat('en-US', {
    timeZone: usTz || 'America/Chicago',
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
  }).format(date);

  return {
    pkt: `${pkt} PKT`,
    us: `${us} ${usTzLabel || 'CT'}`,
  };
}


// Dominant timezone by state, only to label the problem clock when the
// speaker stated a state ("I-75 exit 91, Ohio") but no timezone. Explicit
// spoken delivery/pickup timezones always win over this inference.
const STATE_TZ: Record<string, { iana: string; label: string }> = {};
for (const st of ['ohio','oh','pennsylvania','pa','new york','ny','georgia','ga','florida','fl','north carolina','nc','south carolina','sc','virginia','va','west virginia','wv','michigan','mi','indiana','in','kentucky','ky','tennessee east','maryland','md','delaware','de','new jersey','nj','connecticut','ct','massachusetts','ma','vermont','vt','new hampshire','nh','maine','me','rhode island','ri','district of columbia','dc']) STATE_TZ[st] = { iana: 'America/New_York', label: 'ET' };
for (const st of ['illinois','il','wisconsin','wi','minnesota','mn','iowa','ia','missouri','mo','arkansas','ar','louisiana','la','mississippi','ms','alabama','al','tennessee','tn','kansas','ks','nebraska','ne','oklahoma','ok','texas','tx','north dakota','nd','south dakota','sd']) STATE_TZ[st] = { iana: 'America/Chicago', label: 'CT' };
for (const st of ['colorado','co','wyoming','wy','montana','mt','new mexico','nm','utah','ut','idaho','id']) STATE_TZ[st] = { iana: 'America/Denver', label: 'MT' };
// Arizona does not observe DST: Phoenix is MST year-round.
for (const st of ['arizona','az']) STATE_TZ[st] = { iana: 'America/Phoenix', label: 'MST' };
for (const st of ['california','ca','oregon','or','washington','wa','nevada','nv']) STATE_TZ[st] = { iana: 'America/Los_Angeles', label: 'PT' };

// Cities whose zone differs from their state's dominant zone (or from
// the nearby-metro market inference): Knoxville TN is ET (TN dominant
// CT), Pensacola FL is CT (FL dominant ET), El Paso TX is MT (TX
// dominant CT), Gary IN is ET, Rapid City SD is MT (SD dominant CT),
// Phoenix AZ is MST with no DST.
const CITY_TZ: Record<string, { iana: string; label: string }> = {
  knoxville: { iana: 'America/New_York', label: 'ET' },
  chattanooga: { iana: 'America/New_York', label: 'ET' },
  pensacola: { iana: 'America/Chicago', label: 'CT' },
  'panama city': { iana: 'America/Chicago', label: 'CT' },
  'el paso': { iana: 'America/Denver', label: 'MT' },
  gary: { iana: 'America/Indiana/Indianapolis', label: 'ET' },
  indianapolis: { iana: 'America/Indiana/Indianapolis', label: 'ET' },
  'rapid city': { iana: 'America/Denver', label: 'MT' },
  phoenix: { iana: 'America/Phoenix', label: 'MST' },
  tucson: { iana: 'America/Phoenix', label: 'MST' },
  mesa: { iana: 'America/Phoenix', label: 'MST' },
};

function cityTzFromLocationText(loc: string): { iana: string; label: string } | undefined {
  const lower = ` ${(loc || '').toLowerCase().replace(/[^a-z ]+/g, ' ')} `;
  for (const city of Object.keys(CITY_TZ).sort((a, b) => b.length - a.length)) {
    if (lower.includes(` ${city} `)) return CITY_TZ[city];
  }
  return undefined;
}

function tzFromLocationText(loc: string): { iana: string; label: string } | undefined {
  const city = cityTzFromLocationText(loc);
  if (city) return city;
  const tail = (loc || '').split(',').pop()?.trim().toLowerCase() || '';
  if (STATE_TZ[tail]) return STATE_TZ[tail];
  const lower = ` ${(loc || '').toLowerCase()} `;
  for (const name of Object.keys(STATE_TZ).sort((a, b) => b.length - a.length)) {
    if (name.length > 2 && lower.includes(` ${name} `)) return STATE_TZ[name];
  }
  // Bare state abbreviation without a comma: "near Columbus OH today",
  // "I-75 exit 91 OH". Case-sensitive so ordinary words ("in", "or",
  // "me") never read as states; ambiguous IN/OR/ME/OK need a comma or
  // end-of-text position.
  const commaAbbrev = (loc || '').match(/,\s*([A-Z]{2})\b/);
  if (commaAbbrev && STATE_TZ[commaAbbrev[1].toLowerCase()]) {
    return STATE_TZ[commaAbbrev[1].toLowerCase()];
  }
  const abbrevTokens = (loc || '').match(/\b[A-Z]{2}\b/g) || [];
  for (const tok of [...abbrevTokens].reverse()) {
    const key = tok.toLowerCase();
    if (!STATE_TZ[key]) continue;
    if (['in', 'or', 'me', 'ok', 'hi'].includes(key)) continue;
    return STATE_TZ[key];
  }
  const endAbbrev = (loc || '').trim().match(/\b([A-Z]{2})$/);
  if (endAbbrev && STATE_TZ[endAbbrev[1].toLowerCase()]) {
    return STATE_TZ[endAbbrev[1].toLowerCase()];
  }
  return undefined;
}

// Hard bans in any driver-details draft: no tools-site brand, no Gohar
// Dispatch LLC (carrier legal-name LLC is preserved verbatim), no wrong
// dispatch email (reversed-name gmail / yourcarrier.com), no undefined/null
// fragments ("undefinedft"), and no booking claim before acceptance.
function sanitizeDraftField(raw: unknown, opts: { preserveLlc?: boolean } = {}): string {
  // Newlines never survive a draft field: a lane/name containing a line
  // break would inject fake headers/lines into the email draft.
  let out = String(raw ?? '')
    .replace(/[\r\n\u2028\u2029]+/g, ' ')
    .replace(/\bgohar[d]ispatch@gmail\.com\b/gi, 'dispatchgohar@gmail.com')
    .replace(/\S*yourcarrier\.com\S*/gi, 'dispatchgohar@gmail.com')
    .replace(/toolify[h]ub(?:\.tools)?/gi, '');
  // The carrier's legal name keeps its LLC verbatim ("ABC Trucking LLC"
  // is the rate-con name); only Gohar Dispatch must never gain an LLC.
  if (!opts.preserveLlc) out = out.replace(/,?\s*\bLLC\b\.?/gi, '');
  return out
    .replace(/\b(?:undefined|null|NaN)\b/gi, '')
    .replace(/\s{2,}/g, ' ')
    .replace(/\s+([,.])/g, '$1')
    .trim();
}

export function buildDriverDetailsEmail(facts: CallFacts, profile: CarrierProfile): string {
  const origin = sanitizeDraftField(facts.origin_text) || '[Origin]';
  const destination = sanitizeDraftField(facts.destination_text) || '[Destination]';
  const lane = `${origin} -> ${destination}`;
  const accepted = facts.broker_accepted === true;
  const rawRate = accepted
    ? facts.agreed_rate_total ?? facts.broker_offer_total
    : facts.agreed_rate_total ?? facts.broker_offer_total;
  const rate = typeof rawRate === 'number' && Number.isFinite(rawRate) && rawRate > 0 ? rawRate : null;
  const rateStr = rate ? `$${rate.toLocaleString()}` : '[Agreed Rate]';
  const pickupStr =
    sanitizeDraftField(facts.pickup_time_us || facts.pickup_time_raw) || '[Confirmed Pickup Time + TZ]';
  const rawCarrier = (profile.w9_legal_name || profile.carrier_name || '').trim();
  const legalCarrier =
    !rawCarrier || /your\s*carrier|toolify[h]ub|gohar\s+dispatch/i.test(rawCarrier)
      ? '[MISSING - ADD CARRIER LEGAL NAME]'
      : sanitizeDraftField(rawCarrier, { preserveLlc: true }) || '[MISSING - ADD CARRIER LEGAL NAME]';
  const rawEmail = (profile.dispatch_email || '').trim();
  const dispatchEmail =
    !rawEmail ||
    /yourcarrier\.com|gohar[d]ispatch@gmail\.com|toolify[h]ub/i.test(rawEmail) ||
    !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(rawEmail)
      ? 'dispatchgohar@gmail.com'
      : rawEmail;
  const trailerLength =
    typeof profile.trailer_length_ft === 'number' &&
    Number.isFinite(profile.trailer_length_ft) &&
    profile.trailer_length_ft > 0
      ? `${profile.trailer_length_ft}ft`
      : '';
  const equipmentRaw = facts.equipment || profile.equipment;
  const equipmentLabel =
    typeof equipmentRaw === 'string' && equipmentRaw.trim()
      ? sanitizeDraftField(equipmentRaw.replace(/_/g, ' ')).toUpperCase()
      : '';
  const trailerDetail = [trailerLength, equipmentLabel].filter(Boolean).join(' ');
  const mc = sanitizeDraftField(profile.mc_number);
  const brokerName = sanitizeDraftField(facts.broker_name) || 'Team';

  const intro = accepted
    ? `Thank you for booking ${lane} at ${rateStr} (Pickup: ${pickupStr}). Please issue the Rate Confirmation strictly in the Motor Carrier name below (W-9 / COI / FMCSA match):`
    : `Following up on ${lane} at the proposed ${rateStr} (Pickup: ${pickupStr}). This load is not booked yet — please confirm acceptance first. Once confirmed, please issue the Rate Confirmation strictly in the Motor Carrier name below (W-9 / COI / FMCSA match):`;

  const draft = [
    `Subject: Driver & Carrier Details${accepted ? '' : ' (Pending Confirmation)'} - ${lane} (${rateStr}) - MC ${mc || '[ADD MC#]'}`,
    '',
    `Hi ${brokerName},`,
    '',
    intro,
    '',
    `Carrier Legal Name (Rate Con Name): ${legalCarrier}`,
    `MC Number: ${mc || '[MISSING - ADD MC#]'}`,
    `DOT Number: ${sanitizeDraftField(profile.dot_number) || '[MISSING - ADD DOT#]'}`,
    `Driver Name: ${sanitizeDraftField(profile.driver_name) || '[MISSING - ADD DRIVER NAME]'}`,
    `Driver Phone: ${sanitizeDraftField(profile.driver_phone) || '[MISSING - ADD DRIVER PHONE]'}`,
    `Truck #: ${sanitizeDraftField(profile.truck_number) || '[MISSING - ADD TRUCK#]'}`,
    `Trailer #: ${sanitizeDraftField(profile.trailer_number) || '[MISSING - ADD TRAILER#]'}${trailerDetail ? ` (${trailerDetail})` : ''}`,
    '',
    `Please send the Rate Confirmation to: ${dispatchEmail}`,
    '',
    'Best regards,',
    'Ali Gohar — Gohar Dispatch',
    `Dispatching for: ${legalCarrier}`,
    `${sanitizeDraftField(profile.dispatch_phone)}`,
  ].join('\n');

  // Final sweep: banned strings never leave in a draft, whatever the
  // profile/facts contained.
  return draft
    .replace(/\bgohar[d]ispatch@gmail\.com\b/gi, 'dispatchgohar@gmail.com')
    .replace(/\S*yourcarrier\.com\S*/gi, 'dispatchgohar@gmail.com')
    .replace(/toolify[h]ub(?:\.tools)?/gi, '')
    .replace(/(gohar\s+dispatch),?\s+LLC\b\.?/gi, '$1')
    .replace(/\b(?:undefined|null|NaN)ft\b/gi, '')
    .replace(/\(\s*\)/g, '')
    .replace(/[ \t]{2,}/g, ' ');
}

export function createCallReport(params: {
  id: string;
  startedAt: Date;
  facts: CallFacts;
  outcome: CallOutcome;
  profile: CarrierProfile;
  driver_email_draft?: string;
  transcriptLines: string[];
  rateConReceived?: boolean;
  fluxTriggers?: import('./types.js').TriggerLogEntry[];
  turnTimeline?: import('./types.js').TurnTimelineEntry[];
  marketColor?: import('./types.js').MarketColor;
  carrierDecisionFlag?: string | null;
}): CallReport {
  const {
    id,
    startedAt,
    facts,
    outcome,
    profile,
    transcriptLines,
    rateConReceived = false,
    fluxTriggers = [],
    turnTimeline = [],
    marketColor,
    carrierDecisionFlag = null,
  } = params;
  // Split-zone city in the origin text (Knoxville TN, El Paso TX,
  // Phoenix AZ…) beats market inference; a confirmed spoken pickup
  // timezone still wins over both.
  const originCityTz = cityTzFromLocationText(facts.origin_text || '');
  let usTz =
    (facts.tz_confirmed && facts.pickup_tz_iana) ||
    originCityTz?.iana ||
    (!facts.tz_confirmed && facts.origin_market?.tz) ||
    facts.pickup_tz_iana ||
    facts.origin_market?.tz ||
    'America/Chicago';
  let usLabel =
    (facts.tz_confirmed && facts.pickup_tz_label) ||
    originCityTz?.label ||
    (!facts.tz_confirmed && facts.origin_market?.tz_label) ||
    facts.pickup_tz_label ||
    facts.origin_market?.tz_label ||
    'CT';
  if (facts.call_mode === 'PROBLEM' || facts.call_mode === 'EMERGENCY') {
    // Problem clock follows the spoken delivery timezone / destination,
    // never the unconfirmed CT default ("delivery 8 AM ET" is not 8 AM CT).
    const locTz = tzFromLocationText(facts.problem_location || '');
    const locCityTz = cityTzFromLocationText(facts.problem_location || '');
    // Explicit spoken delivery/pickup tz wins; then the problem city's
    // own zone (Knoxville ET, Pensacola CT, Gary ET, Rapid City MT,
    // Phoenix MST) over destination/origin market inference, which
    // mislabels split-zone cities by their dominant state zone.
    usTz =
      facts.delivery_tz_iana ||
      (facts.tz_confirmed ? facts.pickup_tz_iana : '') ||
      locCityTz?.iana ||
      facts.destination_market?.tz ||
      locTz?.iana ||
      facts.origin_market?.tz ||
      facts.pickup_tz_iana ||
      'America/Chicago';
    usLabel =
      facts.delivery_tz_label ||
      (facts.tz_confirmed ? facts.pickup_tz_label : '') ||
      locCityTz?.label ||
      facts.destination_market?.tz_label ||
      locTz?.label ||
      facts.origin_market?.tz_label ||
      facts.pickup_tz_label ||
      'CT';
  }
  const clocks = formatDualClock(startedAt, usTz, usLabel);

  if (facts.call_mode === 'CARRIER_SALES') {
    const ownerName = facts.carrier_lead_name || facts.broker_name || '';
    const companyName = facts.carrier_lead_company || facts.broker_company || '';
    // Never invent a company from the owner name ("<name> Trucking").
    const carrierDisplay = companyName;
    const homeBase = facts.carrier_home_base || '';
    const trucksCount = facts.carrier_trucks_count ?? null;
    // Fee is only reported when it was actually discussed.
    const feeDiscussed = facts.carrier_fee_discussed?.trim() || 'Not discussed';
    const objections = facts.carrier_objections || [];
    const preferences = facts.carrier_preferences || [];
    const nextStep =
      outcome === 'BOOKED'
        ? 'Send Gohar Dispatch 1-week trial agreement & onboard (MC, COI, W-9) for Monday start'
        : outcome === 'CALLBACK'
        ? facts.carrier_send_info_requested || facts.callback_requested_text
          ? `Send Gohar Dispatch $250/wk info & agreement via email and follow up (${facts.callback_requested_text || 'tomorrow'})`
          : facts.carrier_fee_discussed
          ? 'Send Gohar Dispatch $250/wk info & agreement via email and follow up tomorrow'
          : 'Follow up with carrier tomorrow (Day 1 outreach)'
        : outcome === 'NO_ANSWER'
        ? 'Try calling carrier again in 7-9 AM or 4-7 PM carrier local window'
        : 'Keep carrier warm on callback list (30-day check-in)';

    return {
      id,
      build_id: BUILD_ID,
      call_mode: 'CARRIER_SALES',
      broker_tone: facts.broker_tone,
      market_color: undefined,
      carrier_decision_flag: null,
      chips_secured: [],
      appointment_type: null,
      broker_name: ownerName,
      broker_company: companyName,
      started_at_iso: startedAt.toISOString(),
      started_at_pkt: clocks.pkt,
      started_at_us: clocks.us,
      us_timezone: usLabel,
      origin: 'N/A',
      destination: 'N/A',
      loaded_miles: null,
      deadhead_miles: null,
      rate_offered_initial: null,
      rate_agreed: null,
      rate_per_mile: null,
      equipment: facts.equipment,
      pickup_datetime_us: 'N/A',
      pickup_datetime_pkt: 'N/A',
      delivery_datetime_us: 'N/A',
      detention_lumper_tonu_notes: [],
      outcome,
      rate_con_received: false,
      next_action: nextStep,
      carrier_report: {
        carrier_name: carrierDisplay,
        owner_name: ownerName,
        trucks: trucksCount,
        equipment: facts.equipment,
        // Header must show the full fleet with counts ("1x reefer + 1x dry
        // van"), never just the single priority equipment enum.
        equipment_label: facts.equipment_list?.length
          ? facts.equipment_list
              .map((e) => `${e.count ? `${e.count}x ` : ''}${String(e.equipment) === 'rgn' ? 'RGN' : String(e.equipment).replace(/_/g, ' ')}`)
              .join(' + ')
          : 'Not specified',
        equipment_list: facts.equipment_list?.map((e) => ({ ...e })),
        home_base: homeBase,
        fee_discussed: feeDiscussed,
        objections,
        preferences,
        next_step: nextStep,
        send_info_requested: Boolean(facts.carrier_send_info_requested),
        ...(((facts as unknown as Record<string, unknown>).carrier_email)
          ? { email: (facts as unknown as Record<string, unknown>).carrier_email as string, carrier_email: (facts as unknown as Record<string, unknown>).carrier_email as string }
          : {}),
        ...(((facts as unknown as Record<string, unknown>).carrier_mc)
          ? { mc_number: (facts as unknown as Record<string, unknown>).carrier_mc as string, carrier_mc: (facts as unknown as Record<string, unknown>).carrier_mc as string }
          : {}),
        ...(((facts as unknown as Record<string, unknown>).closing_conditions)
          ? { closing_conditions: (facts as unknown as Record<string, unknown>).closing_conditions as string[] }
          : {}),
      } as import('./types.js').CarrierReportDetails,
      driver_email_draft: '',
      transcript_lines: transcriptLines,
      flux_triggers: fluxTriggers,
      turn_timeline: turnTimeline,
    };
  }

  if (facts.call_mode === 'PROBLEM' || facts.call_mode === 'EMERGENCY') {
    const isEmergency =
      facts.call_mode === 'EMERGENCY' || Boolean(facts.reefer_spoilage_risk);
    const safeOutcome: CallOutcome =
      isEmergency && outcome === 'BOOKED'
        ? 'EMERGENCY_911_DISPATCHED'
        : isEmergency && !EMERGENCY_OUTCOMES.has(outcome)
        ? 'EMERGENCY_911_DISPATCHED'
        : outcome;
    // Highest-priority kind seen all call (reefer spoilage over delay).
    const problemType = facts.reefer_spoilage_risk
      ? 'REEFER_FAILURE'
      : isEmergency
        ? facts.report_emergency_kind || facts.emergency_kind || 'EMERGENCY_INCIDENT'
        : facts.report_problem_kind ||
          facts.problem_kind ||
          facts.broker_problem_kind ||
          'CARRIER_PROBLEM';
    const loc = facts.problem_location || facts.origin_text || facts.destination_text || 'Not specified';
    const timeUs = facts.problem_time_us || clocks.us;
    const timePkt = facts.problem_time_pkt || clocks.pkt;
    const carrierDec = facts.carrier_decision || 'Pending carrier confirmation';
    const nextUpd = facts.next_update_time || 'Callback in 15-30 min';
    const brokerNotif = Boolean(facts.broker_notified);
    const writtenRem = Boolean(facts.written_notice_reminder || isEmergency);

    return {
      id,
      build_id: BUILD_ID,
      call_mode: facts.call_mode,
      broker_tone: facts.broker_tone,
      is_estimate: Boolean(facts.is_estimate),
      estimate_reasons: facts.estimate_reasons || [],
      broker_name: facts.broker_name || '',
      broker_company: facts.broker_company || '',
      started_at_iso: startedAt.toISOString(),
      started_at_pkt: clocks.pkt,
      started_at_us: clocks.us,
      us_timezone: usLabel,
      origin: loc,
      destination: facts.destination_text || 'N/A',
      loaded_miles: facts.loaded_miles,
      deadhead_miles: facts.deadhead_miles,
      rate_offered_initial: facts.initial_offer_total,
      rate_agreed: null,
      rate_per_mile: null,
      equipment: facts.equipment,
      equipment_label: equipmentLabelOf(facts),
      pickup_datetime_us: timeUs,
      pickup_datetime_pkt: timePkt,
      delivery_datetime_us: facts.delivery_time_us || 'N/A',
      detention_lumper_tonu_notes: facts.accessorial_notes,
      outcome: safeOutcome,
      rate_con_received: false,
      next_action: brokerNotif
        ? writtenRem
          ? `Send written email notice to broker + update carrier (${nextUpd})`
          : `Confirm carrier decision (${carrierDec}) & follow up (${nextUpd})`
        : `Notify broker (pending${writtenRem ? ', in writing' : ''}), confirm carrier decision (${carrierDec}) & follow up (${nextUpd})`,
      problem_report: {
        category: isEmergency ? 'EMERGENCY' : 'PROBLEM',
        problem_type: problemType,
        load_number: facts.load_number || 'Not provided',
        exact_location: loc,
        time_us: timeUs,
        time_pkt: timePkt,
        safety_911_checked: facts.safety_911_checked,
        broker_notified: brokerNotif,
        carrier_decision: carrierDec,
        next_update_time: nextUpd,
        written_notice_reminder: writtenRem,
        cargo_damage_noted: Boolean(facts.cargo_damage_noted),
      },
      driver_email_draft: '',
      transcript_lines: transcriptLines,
      flux_triggers: fluxTriggers,
      turn_timeline: turnTimeline,
    };
  }

  const finalRate =
    outcome === 'BOOKED'
      ? facts.agreed_rate_total ?? facts.broker_offer_total
      : facts.agreed_rate_total ?? facts.broker_offer_total;
  // Rate-per-mile follows the agreed figure (booked or conditional
  // pending paperwork); unaccepted offers/counters and walked-away
  // calls report no RPM.
  const agreedForRpm = facts.agreed_rate_total ?? (outcome === 'BOOKED' ? finalRate : null);
  const rpm =
    agreedForRpm && facts.loaded_miles
      ? Math.round((agreedForRpm / facts.loaded_miles) * 100) / 100
      : null;
  const brokerNotes = Array.from(
    new Set([
      ...facts.accessorial_notes,
      ...(facts.weight_lbs ? [`Weight: ${facts.weight_lbs.toLocaleString()} lbs`] : []),
      ...(facts.load_notes || []),
    ])
  );

  let nextAction = 'Log completed';
  if (outcome === 'BOOKED') {
    nextAction = rateConReceived
      ? 'Send driver details email, verify pickup reminder, collect POD after delivery'
      : 'Verify incoming Rate Confirmation email, then send driver details email';
  } else if (outcome === 'CALLBACK') {
    nextAction = facts.callback_requested_text
      ? `Follow up: ${facts.callback_requested_text}`
      : 'Call broker back at scheduled follow-up time';
  } else if (outcome === 'FELL_OFF') {
    nextAction = 'Load fell off / cancelled — keep broker warm for next load on this lane';
  } else if (outcome === 'WALKED_AWAY') {
    nextAction = 'No booking — keep broker warm for better lane rate';
  } else if (outcome === 'NO_ANSWER') {
    nextAction = 'Try again in 15-30 minutes or check next load';
  }

  return {
    id,
    build_id: BUILD_ID,
    call_mode: facts.call_mode,
    broker_tone: facts.broker_tone,
    market_color: marketColor,
    carrier_decision_flag: carrierDecisionFlag,
    is_estimate: Boolean(facts.is_estimate),
    estimate_reasons: facts.estimate_reasons || [],
    refused_reason_codes: facts.refused_reason_codes || [],
    chips_secured: facts.chips_traded || [],
    appointment_type: facts.appointment_type || null,
    broker_name: facts.broker_name || '',
    broker_company: facts.broker_company || '',
    started_at_iso: startedAt.toISOString(),
    started_at_pkt: clocks.pkt,
    started_at_us: clocks.us,
    us_timezone: usLabel,
    origin: facts.origin_text || (facts.origin_market ? `${facts.origin_market.city}, ${facts.origin_market.state}` : 'Unknown'),
    destination:
      facts.destination_text ||
      (facts.destination_market ? `${facts.destination_market.city}, ${facts.destination_market.state}` : 'Unknown'),
    loaded_miles: facts.loaded_miles,
    deadhead_miles: facts.deadhead_miles,
    rate_offered_initial: facts.initial_offer_total,
    rate_agreed: facts.agreed_rate_total ?? (outcome === 'BOOKED' ? finalRate : null),
    rate_per_mile: rpm,
    equipment: facts.equipment,
    equipment_label: equipmentLabelOf(facts),
    pickup_datetime_us: facts.pickup_time_us || facts.pickup_time_raw || 'Not specified',
    pickup_datetime_pkt: facts.pickup_time_pkt || 'Not specified',
    delivery_datetime_us: facts.delivery_time_us || facts.delivery_time_raw || 'Not specified',
    detention_lumper_tonu_notes: brokerNotes,
    outcome,
    rate_con_received: rateConReceived,
    next_action: nextAction,
    driver_email_draft: buildDriverDetailsEmail(
      { ...facts, broker_accepted: outcome === 'BOOKED' },
      profile
    ),
    transcript_lines: transcriptLines,
    flux_triggers: fluxTriggers,
    turn_timeline: turnTimeline,
  };
}

function equipmentLabelOf(facts: CallFacts): string | undefined {
  if (facts.equipment_list?.length) {
    return facts.equipment_list.map((e) => `${e.count ? `${e.count}x ` : ''}${String(e.equipment) === 'rgn' ? 'RGN' : String(e.equipment).replace(/_/g, ' ')}`).join(' + ');
  }
  return undefined;
}

function fmtMmSs(ms: number | null | undefined): string {
  if (ms === null || ms === undefined) return '--:--';
  const total = Math.max(0, Math.round(ms / 1000));
  return `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
}
function timelineSection(r: CallReport): string[] {
  // NEVER silently missing (Test 44): if turn_timeline is empty (old
  // build / old cache / bug), the section still prints from transcript
  // + flux triggers with TIME NOT RECORDED, so the gap is visible.
  if (!r.turn_timeline?.length) {
    const lines = (r.transcript_lines || []).filter(Boolean);
    return [
      '----------------------------------------------------',
      'SAWAL-JAWAB TIME LOG (broker bola -> copilot SAY THIS, delay):',
      'TIME NOT RECORDED — turn timeline empty (purana build/cache ho sakta hai: UPDATE.bat + Ctrl+Shift+R)',
      ...(lines.length
        ? lines.map((l) => `[--:--] ${l} -> NO REPLY RECORDED (TIME NOT RECORDED)`)
        : ['[--:--] (no transcript) -> NO REPLY RECORDED (TIME NOT RECORDED)']),
    ];
  }
  return [
    '----------------------------------------------------',
    'SAWAL-JAWAB TIME LOG (broker bola -> copilot SAY THIS, delay):',
    ...r.turn_timeline.map((t) =>
      t.status === 'ANSWERED'
        ? `[${fmtMmSs(t.speech_offset_ms)}] ${t.speaker}: ${t.transcript} -> [${fmtMmSs(t.say_offset_ms)}] SAY THIS: ${t.say_this} (delay ${((t.delay_ms ?? 0) / 1000).toFixed(1)}s)`
        : `[${fmtMmSs(t.speech_offset_ms)}] ${t.speaker}: ${t.transcript} -> NO REPLY (${t.status})`
    ),
  ];
}
export function formatReadableReportTxt(r: CallReport): string {
  if (r.call_mode === 'CARRIER_SALES') {
    const cr = r.carrier_report;
    const outcomeDisplay =
      r.outcome === 'CALLBACK' && cr?.send_info_requested
        ? 'CALLBACK / SEND INFO'
        : r.outcome;
    return [
      '====================================================',
      'GOHAR DISPATCH COPILOT — CARRIER SALES CALL REPORT',
      '====================================================',
      `Report ID:       ${r.id}`,
      `Build:           server ${r.build_id || 'OLD/UNKNOWN — UPDATE.bat + Ctrl+Shift+R'}`,
      `Outcome:         ${outcomeDisplay}`,
      `Mode / Tone:     CARRIER_SALES · ${r.broker_tone || 'NEUTRAL'}`,
      `Call Time (PKT): ${r.started_at_pkt}`,
      `Call Time (US):  ${r.started_at_us}`,
      '----------------------------------------------------',
      `Carrier / Owner: ${cr?.carrier_name || cr?.owner_name || r.broker_name || '(blank)'}${cr?.owner_name && cr?.carrier_name && cr.owner_name !== cr.carrier_name ? ` (Owner: ${cr.owner_name})` : ''}`,
      `Trucks:          ${cr?.trucks ?? 'Not specified'}`,
      `Equipment:       ${(cr?.equipment_label || (cr?.equipment || r.equipment || 'Not specified').replace('_', ' ')).toUpperCase()}`,
      `Home Base:       ${cr?.home_base || 'Not specified'}`,
      `Fee Discussed:   ${cr?.fee_discussed || 'Not discussed'}`,
      `Objections:      ${cr?.objections?.length ? cr.objections.join(', ') : 'None logged'}`,
      ...(cr?.preferences?.length ? [`Preferences:     ${cr.preferences.join('; ')}`] : []),
      ...(((cr as unknown as Record<string, unknown> | undefined)?.email) ? [`Email:           ${(cr as unknown as Record<string, unknown>).email}`] : []),
      ...(((cr as unknown as Record<string, unknown> | undefined)?.mc_number) ? [`MC Number:       ${(cr as unknown as Record<string, unknown>).mc_number}`] : []),
      ...(((cr as unknown as Record<string, unknown> | undefined)?.closing_conditions as string[] | undefined)?.length ? [`Conditions:      ${((cr as unknown as Record<string, unknown>).closing_conditions as string[]).join('; ')}`] : []),
      `Next Step:       ${cr?.next_step || r.next_action}`,
      '----------------------------------------------------',
      'FULL TRANSCRIPT:',
      ...(r.transcript_lines.length ? r.transcript_lines : ['(No transcript recorded)']),
      ...timelineSection(r),
      ...(r.flux_triggers && r.flux_triggers.length
        ? [
            '----------------------------------------------------',
            'TURN BOUNDARY LOG (Deepgram Flux):',
            ...r.flux_triggers.map(
              (t) =>
                `Turn #${t.turn_index} (seq ${t.sequence_id}) [${t.trigger} · conf ${t.confidence.toFixed(2)}]: ${t.transcript}`
            ),
          ]
        : []),
      '====================================================',
    ].join('\n');
  }

  if (r.call_mode === 'PROBLEM' || r.call_mode === 'EMERGENCY') {
    const pr = r.problem_report;
    return [
      '====================================================',
      `GOHAR DISPATCH COPILOT — ${r.call_mode} REPORT`,
      '====================================================',
      `Report ID:       ${r.id}`,
      `Build:           server ${r.build_id || 'OLD/UNKNOWN — UPDATE.bat + Ctrl+Shift+R'}`,
      `Outcome:         ${r.outcome}`,
      `Problem Type:    ${pr?.problem_type || 'PROBLEM'}`,
      `Load #:          ${pr?.load_number || 'Not provided'}`,
      `Exact Location:  ${pr?.exact_location || r.origin}`,
      `Time (US / PKT): ${pr?.time_us || r.started_at_us} / ${pr?.time_pkt || r.started_at_pkt}`,
      ...(r.delivery_datetime_us && r.delivery_datetime_us !== 'N/A'
        ? [`Delivery:        ${r.delivery_datetime_us}`]
        : []),
      `Broker / Co:     ${r.broker_name || '(blank)'} ${r.broker_company ? `(${r.broker_company})` : ''}`,
      `Broker Notified: ${pr?.broker_notified ? 'YES' : 'NO (pending)'}`,
      `Safety / 911:    ${pr?.safety_911_checked ? 'CHECKED / CALLED' : 'NOT CONFIRMED'}`,
      `Carrier Decision:  ${pr?.carrier_decision || 'Pending'}`,
      `Next Update:     ${pr?.next_update_time || 'TBD'}`,
      ...(pr?.written_notice_reminder ? ['Notice Action:   SEND WRITTEN EMAIL NOTICE TO BROKER'] : []),
      ...(pr?.cargo_damage_noted ? ['BOL Notation:    Note damages/shortage on BOL & photos taken'] : []),
      `Terms/Notes:     ${r.detention_lumper_tonu_notes.length ? r.detention_lumper_tonu_notes.join('; ') : 'None recorded'}`,
      `Next Action:     ${r.next_action}`,
      '----------------------------------------------------',
      'FULL TRANSCRIPT:',
      ...(r.transcript_lines.length ? r.transcript_lines : ['(No transcript recorded)']),
      ...timelineSection(r),
      '====================================================',
    ].join('\n');
  }

  return [
    '====================================================',
    'GOHAR DISPATCH COPILOT — DISPATCH CALL REPORT',
    '====================================================',
    `Report ID:       ${r.id}`,
      `Build:           server ${r.build_id || 'OLD/UNKNOWN — UPDATE.bat + Ctrl+Shift+R'}`,
    `Outcome:         ${r.outcome}`,
    ...(r.is_estimate ? [`Estimate Flag:   ESTIMATE (${(r.estimate_reasons || []).join('; ') || 'Default CPM/rate band used'})`] : []),
    ...(r.refused_reason_codes?.length ? [`Refused Reasons: ${r.refused_reason_codes.join('; ')}`] : []),
    ...(r.call_mode ? [`Mode / Tone:     ${r.call_mode} · ${r.broker_tone || 'NEUTRAL'}`] : []),
    ...(r.market_color ? [`Market Tier:     ${r.market_color}`] : []),
    ...(r.carrier_decision_flag ? [`Carrier Flag:    ${r.carrier_decision_flag}`] : []),
    `Rate Con Recvd:  ${r.rate_con_received ? 'YES' : 'NO'}`,
    `Call Time (PKT): ${r.started_at_pkt}`,
    `Call Time (US):  ${r.started_at_us}`,
    '----------------------------------------------------',
    `Broker Name:     ${r.broker_name || '(blank)'}`,
    `Broker Company:  ${r.broker_company || '(blank)'}`,
    `Lane:            ${r.origin} -> ${r.destination}`,
    `Equipment:       ${(r.equipment_label || (r.equipment || 'Not specified').replace(/_/g, ' ')).toUpperCase()}`,
    `Loaded Miles:    ${r.loaded_miles ?? 'N/A'}`,
    `Deadhead Miles:  ${r.deadhead_miles ?? 'N/A'}`,
    `Initial Offer:   ${r.rate_offered_initial !== null ? `$${r.rate_offered_initial.toLocaleString()}` : 'N/A'}`,
    `Rate Agreed:     ${r.rate_agreed !== null ? `$${r.rate_agreed.toLocaleString()}` : 'N/A'}`,
    `Rate Per Mile:   ${r.rate_per_mile !== null ? `$${r.rate_per_mile.toFixed(2)}/mi` : 'N/A'}`,
    `Pickup (US):     ${r.pickup_datetime_us}`,
    `Pickup (PKT):    ${r.pickup_datetime_pkt}`,
    `Delivery:        ${r.delivery_datetime_us}`,
    `Terms/Notes:     ${r.detention_lumper_tonu_notes.length ? r.detention_lumper_tonu_notes.join('; ') : 'None recorded'}`,
    `Next Action:     ${r.next_action}`,
    '----------------------------------------------------',
    'FULL TRANSCRIPT:',
    ...(r.transcript_lines.length ? r.transcript_lines : ['(No transcript recorded)']),
    ...timelineSection(r),
    ...(r.flux_triggers && r.flux_triggers.length
      ? [
          '----------------------------------------------------',
          'TURN BOUNDARY LOG (Deepgram Flux):',
          ...r.flux_triggers.map(
            (t) =>
              `Turn #${t.turn_index} (seq ${t.sequence_id}) [${t.trigger} · conf ${t.confidence.toFixed(2)}]: ${t.transcript}`
          ),
        ]
      : []),
    '====================================================',
  ].join('\n');
}

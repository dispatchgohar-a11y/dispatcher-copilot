import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type {
  CallbackReminder,
  CallReport,
  CarrierFollowUpRecord,
  CarrierProfile,
  CarrierProfilesStore,
  EffortLogEntry,
  LocationsData,
  RateConfig,
  RefusedLoadEntry,
  WeeklyScorecard,
} from './types.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const DATA_DIR = process.env.DISPATCHER_DATA_DIR ? path.resolve(process.env.DISPATCHER_DATA_DIR) : path.resolve(__dirname, '../../data');

function readJson<T>(filename: string): T {
  const filePath = path.join(DATA_DIR, filename);
  const raw = fs.readFileSync(filePath, 'utf-8');
  return JSON.parse(raw) as T;
}

function writeJson(filename: string, data: unknown): void {
  const filePath = path.join(DATA_DIR, filename);
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), 'utf-8');
  fs.renameSync(tmpPath, filePath);
}

const isFinitePositive = (v: unknown): v is number =>
  typeof v === 'number' && Number.isFinite(v) && v > 0;
const isFiniteNonNegative = (v: unknown): v is number =>
  typeof v === 'number' && Number.isFinite(v) && v >= 0;

/** Plausible FMCSA MC number: 5-8 digits, no leading zero, never a
 *  placeholder (0, 123, 111111, 123456). Implausible values are treated
 *  as missing everywhere — never spoken, never enough to book. */
export function isPlausibleMcNumber(raw: unknown): boolean {
  const digits = String(raw ?? '').replace(/[^0-9]/g, '');
  if (!/^[1-9]\d{4,7}$/.test(digits)) return false;
  if (/^(\d)\1+$/.test(digits)) return false;
  if ('12345678'.startsWith(digits)) return false;
  return true;
}

/** Blank-but-safe profile so a missing/empty profiles array never crashes
 *  the copilot or invents a carrier. */
export function blankCarrierProfile(): CarrierProfile {
  return {
    id: 'truck-1',
    label: 'Truck 1',
    carrier_name: '',
    mc_number: '',
    dot_number: '',
    driver_name: '',
    driver_phone: '',
    truck_number: '',
    trailer_number: '',
    equipment: 'dry_van',
    trailer_length_ft: 53,
    current_city: '',
    dispatch_email: 'dispatchgohar@gmail.com',
    dispatch_phone: '',
    signed_dispatch_agreement: false,
    tracking_capable: false,
    fmcsa_phone_verified: false,
    no_go_states: [],
  };
}

/** Normalize one profile: trim strings, drop impossible numbers, and never
 *  let capability flags claim more than the profile proves (live ELD
 *  tracking needs a named provider; FMCSA phone verification needs an MC). */
export function normalizeCarrierProfile(raw: Partial<CarrierProfile> | null | undefined): CarrierProfile {
  const base = blankCarrierProfile();
  const p: CarrierProfile = { ...base, ...(raw || {}) } as CarrierProfile;
  const str = (v: unknown) => (typeof v === 'string' ? v.trim() : '');
  p.id = str(p.id) || base.id;
  p.label = str(p.label) || base.label;
  p.carrier_name = str(p.carrier_name);
  p.w9_legal_name = str(p.w9_legal_name);
  // The dispatch brand / tools site can never be the motor carrier on a rate con.
  if (/^(?:gohar dispatch|toolify\s*hub)(?:\s*,?\s*llc)?$/i.test(p.carrier_name)) p.carrier_name = '';
  if (/^(?:gohar dispatch|toolify\s*hub)(?:\s*,?\s*llc)?$/i.test(p.w9_legal_name || '')) p.w9_legal_name = '';
  p.mc_number = isPlausibleMcNumber(p.mc_number) ? str(p.mc_number).replace(/[^0-9]/g, '') : '';
  p.dot_number = str(p.dot_number).replace(/[^0-9]/g, '');
  p.driver_name = str(p.driver_name);
  p.driver_phone = str(p.driver_phone);
  p.truck_number = str(p.truck_number);
  p.trailer_number = str(p.trailer_number);
  if (!['dry_van', 'reefer', 'flatbed'].includes(p.equipment)) p.equipment = 'dry_van';
  p.trailer_length_ft = isFinitePositive(p.trailer_length_ft) ? Math.min(60, p.trailer_length_ft) : 53;
  p.current_city = str(p.current_city);
  p.dispatch_email = str(p.dispatch_email).toLowerCase();
  if (p.dispatch_email === 'gohar' + 'dispatch@gmail.com') p.dispatch_email = 'dispatchgohar@gmail.com';
  p.dispatch_phone = str(p.dispatch_phone);
  p.eld_provider = str(p.eld_provider);
  p.tracking_capable = Boolean(p.tracking_capable && p.eld_provider);
  p.fmcsa_phone_verified = Boolean(p.fmcsa_phone_verified && p.mc_number);
  p.signed_dispatch_agreement = Boolean(p.signed_dispatch_agreement);
  const numOrNull = (v: unknown) => (isFinitePositive(v) ? v : null);
  p.short_haul_day_floor = numOrNull(p.short_haul_day_floor);
  p.cpm_override = numOrNull(p.cpm_override);
  p.variable_cpm = numOrNull(p.variable_cpm);
  p.day_rate_target = numOrNull(p.day_rate_target);
  p.max_payload_lbs = numOrNull(p.max_payload_lbs);
  p.authority_age_days = isFiniteNonNegative(p.authority_age_days) ? p.authority_age_days : null;
  p.max_deadhead_pct =
    isFinitePositive(p.max_deadhead_pct) && (p.max_deadhead_pct as number) <= 100 ? p.max_deadhead_pct : null;
  p.no_go_states = Array.isArray(p.no_go_states)
    ? Array.from(new Set(p.no_go_states.map((x) => String(x).trim().toUpperCase()).filter((x) => /^[A-Z]{2}$/.test(x))))
    : [];
  return p;
}

export function validateCarrierStore(next: CarrierProfilesStore): CarrierProfilesStore {
  if (!next || !Array.isArray(next.profiles) || next.profiles.length === 0) {
    throw new Error('Invalid carrier profiles: at least one profile is required');
  }
  const profiles = next.profiles.map((p) => normalizeCarrierProfile(p));
  const ids = new Set<string>();
  for (const p of profiles) {
    if (ids.has(p.id)) throw new Error(`Invalid carrier profiles: duplicate profile id ${p.id}`);
    ids.add(p.id);
    if (p.dispatch_email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(p.dispatch_email)) {
      throw new Error(`Invalid carrier profile ${p.id}: dispatch_email is not a valid email`);
    }
  }
  const active = profiles.some((p) => p.id === next.active_profile_id)
    ? next.active_profile_id
    : profiles[0].id;
  return { ...next, active_profile_id: active, profiles };
}

export function validateRateConfig(next: RateConfig): RateConfig {
  if (!next || typeof next !== 'object') throw new Error('Invalid rate config: object required');
  for (const key of ['dry_van', 'reefer', 'flatbed'] as const) {
    const rule = next.equipment?.[key];
    if (!rule) throw new Error(`Invalid rate config: equipment.${key} is required`);
    for (const field of ['market_low', 'market_high', 'default_walk_away_floor_rpm', 'target_counter_1_rpm'] as const) {
      if (!isFinitePositive(rule[field]) || rule[field] > 20) {
        throw new Error(`Invalid rate config: equipment.${key}.${field} must be a positive $/mi value`);
      }
    }
    if (rule.market_high < rule.market_low) {
      throw new Error(`Invalid rate config: equipment.${key}.market_high is below market_low`);
    }
    const bands = rule.verdict_bands;
    if (!bands || !isFinitePositive(bands.good_min) || !isFinitePositive(bands.fair_min) || bands.good_min < bands.fair_min) {
      throw new Error(`Invalid rate config: equipment.${key}.verdict_bands are inconsistent`);
    }
  }
  const rules = next.negotiation_rules;
  if (!rules) throw new Error('Invalid rate config: negotiation_rules are required');
  for (const field of ['win_win_cap_above_market_top_pct', 'max_above_posted_pct'] as const) {
    const v = rules[field];
    if (v !== undefined && (!isFiniteNonNegative(v) || v > 1)) {
      throw new Error(`Invalid rate config: negotiation_rules.${field} must be between 0 and 1`);
    }
  }
  const acc = next.accessorial_terms;
  if (acc) {
    if (acc.detention_rate_per_hour_max < acc.detention_rate_per_hour_min) {
      throw new Error('Invalid rate config: detention max is below detention min');
    }
    if (acc.tonu_max < acc.tonu_min) throw new Error('Invalid rate config: TONU max is below TONU min');
  }
  if (next.updated_at && !Number.isFinite(Date.parse(next.updated_at))) {
    throw new Error('Invalid rate config: updated_at is not a valid date');
  }
  return next;
}

const TEMPLATE_DEFAULTS: Record<string, any> = {
  greeting: {
    default: 'Hi, this is Ali Gohar with Gohar Dispatch.',
    why_ur: 'Broker ko apna naam aur Gohar Dispatch intro do',
  },
  honesty_location: {
    say: "I'm based in Pakistan and work US hours on a US number.",
    why_ur: 'Sach bolo: Pakistan mein hoon aur US hours mein US number par kaam karta hoon',
  },
  stall_out_of_scope: {
    say: 'Good question — let me check with my driver for the exact detail and call you right back in sixty seconds.',
    why_ur: 'Driver se exact detail confirm kar ke 60 second mein wapas call karne ka bolo',
  },
  repeat_broken_audio: {
    say: 'Sorry, the line broke up. Could you repeat the rate and pickup time?',
    why_ur: 'Audio saaf nahi aaya — rate aur pickup time dobara poochho',
  },
  ask_details: {
    need_lane_and_rate: 'Please share the pickup city, delivery city, miles, and rate.',
    need_rate: 'My {trailer_length}-foot {equipment_label} is ready now. What does it pay?',
    need_miles: 'Got it. How many loaded miles is that, and when is pickup?',
    why_lane: 'Origin, destination, miles aur rate poochho',
    why_rate: 'Truck ready bata kar rate poochho',
    why_miles: 'Loaded miles aur pickup time poochho',
  },
  carrier_sales: {
    opener: "Hi, I'm Ali Gohar with Gohar Dispatch — we find loads and handle the paperwork for carriers like you.",
    opener_why_ur: 'Carrier ko apna naam Ali Gohar aur Gohar Dispatch intro do — phir 7 second CHUP RAHO',
  },
  vetting_rules: {
    eld_policy: 'We send a live consented ELD tracking link right after booking — we never share ELD login passwords.',
    cdl_policy: 'The driver shows the physical CDL at the shipper dock at check-in; we do not email license copies pre-booking.',
    payment_policy: 'Standard broker settlement works fine for our first load together — let us lock the rate con first.',
    fmcsa_check: 'Please verify us through the FMCSA listing for our carrier before we share paperwork.',
  },
};

function mergeTemplateDefaults(raw: Record<string, any> | null | undefined): Record<string, any> {
  const out: Record<string, any> = { ...(raw || {}) };
  for (const [key, def] of Object.entries(TEMPLATE_DEFAULTS)) {
    out[key] = { ...def, ...(out[key] && typeof out[key] === 'object' ? out[key] : {}) };
  }
  return out;
}

export class ConfigStore {
  private rateConfig: RateConfig;
  private locations: LocationsData;
  private carrierStore: CarrierProfilesStore;
  private templates: Record<string, any>;
  private callsHistory: CallReport[];
  private callbacks: CallbackReminder[];
  private carrierLeads: CarrierFollowUpRecord[];
  private effortLog: EffortLogEntry[];
  private refusedLoads: RefusedLoadEntry[];

  constructor() {
    this.rateConfig = readJson<RateConfig>('rate-config.json');
    this.locations = readJson<LocationsData>('locations-reload.json');
    const rawCarrierStore = readJson<CarrierProfilesStore>('carrier-profiles.json');
    try {
      this.carrierStore = validateCarrierStore(rawCarrierStore);
    } catch {
      this.carrierStore = {
        active_profile_id: 'truck-1',
        dispatcher: rawCarrierStore?.dispatcher,
        profiles: [blankCarrierProfile()],
      };
    }
    this.templates = mergeTemplateDefaults(readJson<Record<string, any>>('templates.json'));
    this.callsHistory = this.safeReadArray<CallReport>('calls-history.json');
    this.callbacks = this.safeReadArray<CallbackReminder>('callbacks.json');
    this.carrierLeads = this.safeReadArray<CarrierFollowUpRecord>('carrier-leads.json');
    this.effortLog = this.safeReadArray<EffortLogEntry>('effort-log.json');
    this.refusedLoads = this.safeReadArray<RefusedLoadEntry>('refused-loads.json');
  }

  private safeReadArray<T>(filename: string): T[] {
    try {
      const data = readJson<T[]>(filename);
      return Array.isArray(data) ? data : [];
    } catch {
      return [];
    }
  }

  getRateConfig(): RateConfig {
    return this.rateConfig;
  }

  saveRateConfig(next: RateConfig): RateConfig {
    const validated = validateRateConfig(next);
    this.rateConfig = { ...validated, updated_at: new Date().toISOString().slice(0, 10) };
    writeJson('rate-config.json', this.rateConfig);
    return this.rateConfig;
  }

  getLocations(): LocationsData {
    return this.locations;
  }

  getTemplates(): Record<string, any> {
    return this.templates;
  }

  getCarrierStore(): CarrierProfilesStore {
    return this.carrierStore;
  }

  getActiveProfile(): CarrierProfile {
    const profiles = this.carrierStore?.profiles || [];
    const found = profiles.find((p) => p.id === this.carrierStore.active_profile_id);
    return found || profiles[0] || blankCarrierProfile();
  }

  saveCarrierStore(next: CarrierProfilesStore): CarrierProfilesStore {
    this.carrierStore = validateCarrierStore(next);
    writeJson('carrier-profiles.json', this.carrierStore);
    return this.carrierStore;
  }

  getCallsHistory(): CallReport[] {
    return this.callsHistory;
  }

  upsertCallReport(report: CallReport): CallReport {
    const idx = this.callsHistory.findIndex((c) => c.id === report.id);
    if (idx >= 0) {
      this.callsHistory[idx] = report;
    } else {
      this.callsHistory.unshift(report);
    }
    writeJson('calls-history.json', this.callsHistory);
    return report;
  }

  findLastDealForBroker(brokerName: string, brokerCompany: string): CallReport | null {
    const norm = (v: string) => (v || '').trim().toLowerCase().replace(/\s+/g, ' ');
    const nameQ = norm(brokerName);
    const compQ = norm(brokerCompany);
    if (!nameQ && !compQ) return null;
    // Whole-word / whole-name matching only: "Dan" must not recall
    // "Daniela", and a carrier-sales or problem call is never a broker deal.
    const words = (v: string) => norm(v).split(' ').filter(Boolean);
    const nameMatches = (candidate: string): boolean => {
      const c = norm(candidate);
      if (!nameQ || !c) return false;
      if (c === nameQ) return true;
      const qw = words(nameQ);
      const cw = words(c);
      // First-name-only recall is allowed for a distinctive first name
      // (>=3 chars) when it is the candidate's exact first word.
      if (qw.length === 1) return qw[0].length >= 3 && cw[0] === qw[0];
      return qw.every((w) => cw.includes(w));
    };
    const companyMatches = (candidate: string): boolean => {
      const c = norm(candidate);
      if (!compQ || !c) return false;
      if (c === compQ) return true;
      const qw = words(compQ).filter((w) => w.length >= 3);
      const cw = words(c);
      return qw.length > 0 && qw.every((w) => cw.includes(w));
    };
    const seen = new Set<string>();
    for (const c of this.callsHistory) {
      if (!c || seen.has(c.id)) continue;
      seen.add(c.id);
      if ((c.call_mode || 'BROKER') !== 'BROKER') continue;
      const hasRate =
        (typeof c.rate_agreed === 'number' && c.rate_agreed > 0) ||
        (typeof c.rate_offered_initial === 'number' && c.rate_offered_initial > 0);
      if (!hasRate) continue;
      // When both name and company are known, both must match; a same-name
      // broker at a different company is a different memory.
      const ok =
        nameQ && compQ
          ? nameMatches(c.broker_name || '') && companyMatches(c.broker_company || '')
          : nameQ
            ? nameMatches(c.broker_name || '')
            : companyMatches(c.broker_company || '');
      if (ok) return c;
    }
    return null;
  }
  getCallbacks(): CallbackReminder[] {
    return this.callbacks;
  }

  addCallback(reminder: CallbackReminder): CallbackReminder {
    const exists = this.callbacks.find(
      (r) => r.call_id === reminder.call_id && r.due_note === reminder.due_note
    );
    if (exists) {
      exists.due_us_time = reminder.due_us_time;
      exists.due_pkt_time = reminder.due_pkt_time;
      exists.status = 'PENDING';
      writeJson('callbacks.json', this.callbacks);
      return exists;
    }
    this.callbacks.unshift(reminder);
    writeJson('callbacks.json', this.callbacks);
    return reminder;
  }

  updateCallbackStatus(id: string, status: 'PENDING' | 'DONE'): CallbackReminder | null {
    const found = this.callbacks.find((r) => r.id === id);
    if (!found) return null;
    found.status = status;
    writeJson('callbacks.json', this.callbacks);
    return found;
  }

  getCarrierLeads(): CarrierFollowUpRecord[] {
    return this.carrierLeads;
  }

  upsertCarrierLead(lead: CarrierFollowUpRecord): CarrierFollowUpRecord {
    const idx = this.carrierLeads.findIndex((l) => l.call_id === lead.call_id || l.id === lead.id);
    if (idx >= 0) {
      const existing = this.carrierLeads[idx];
      // An opt-out is sticky: a later send-info/follow-up write for the
      // same call must never resurrect the lead into the call list.
      if ((existing.opted_out || existing.status === 'OPTED_OUT') && !lead.opted_out && lead.status !== 'OPTED_OUT') {
        return existing;
      }
      this.carrierLeads[idx] = lead;
    } else this.carrierLeads.unshift(lead);
    writeJson('carrier-leads.json', this.carrierLeads);
    return lead;
  }

  updateCarrierLead(
    id: string,
    patch: { status?: CarrierFollowUpRecord['status']; cadence_day?: CarrierFollowUpRecord['cadence_day']; opted_out?: boolean }
  ): CarrierFollowUpRecord | null {
    const found = this.carrierLeads.find((l) => l.id === id);
    if (!found) return null;
    if (patch.opted_out === true) {
      found.opted_out = true;
      found.status = 'OPTED_OUT';
    } else if (patch.opted_out === false) {
      found.opted_out = false;
      if (found.status === 'OPTED_OUT' && !patch.status) found.status = 'ACTIVE';
    }
    if (patch.status) {
      found.status = patch.status;
      if (patch.status === 'OPTED_OUT') found.opted_out = true;
    }
    if (patch.cadence_day !== undefined) found.cadence_day = patch.cadence_day;
    writeJson('carrier-leads.json', this.carrierLeads);
    return found;
  }

  getRefusedLoads(): RefusedLoadEntry[] {
    return this.refusedLoads;
  }

  addRefusedLoad(entry: Omit<RefusedLoadEntry, 'id' | 'timestamp_iso'>): RefusedLoadEntry {
    const existIdx = this.refusedLoads.findIndex((r) => r.call_id === entry.call_id);
    const item: RefusedLoadEntry = {
      id: existIdx >= 0 ? this.refusedLoads[existIdx].id : `ref-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      timestamp_iso: new Date().toISOString(),
      ...entry,
    };
    if (existIdx >= 0) this.refusedLoads[existIdx] = item;
    else this.refusedLoads.unshift(item);
    writeJson('refused-loads.json', this.refusedLoads.slice(0, 200));
    return item;
  }

  getEffortLog(): EffortLogEntry[] {
    return this.effortLog;
  }

  addEffortEntry(entry: Omit<EffortLogEntry, 'id' | 'timestamp_iso'>): EffortLogEntry {
    const dupe = this.effortLog.find(
      (e) =>
        e.category === entry.category &&
        e.note === entry.note &&
        Math.abs(Date.now() - Date.parse(e.timestamp_iso)) < 5 * 60 * 1000
    );
    if (dupe) return dupe;
    const item: EffortLogEntry = {
      id: `eff-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      timestamp_iso: new Date().toISOString(),
      ...entry,
    };
    this.effortLog.unshift(item);
    writeJson('effort-log.json', this.effortLog.slice(0, 200));
    return item;
  }

  computeWeeklyScorecard(): WeeklyScorecard {
    const now = Date.now();
    const weekAgo = now - 7 * 24 * 60 * 60 * 1000;
    const inWeek = (iso: string): boolean => {
      const ts = Date.parse(iso);
      // Invalid or future-dated records never inflate this week's numbers.
      return Number.isFinite(ts) && ts >= weekAgo && ts <= now + 60 * 1000;
    };
    const seenCalls = new Set<string>();
    const weekCalls = this.callsHistory.filter((c) => {
      if (!c || seenCalls.has(c.id) || !inWeek(c.started_at_iso)) return false;
      seenCalls.add(c.id);
      return true;
    });
    const brokerCalls = weekCalls.filter((c) => (c.call_mode || 'BROKER') === 'BROKER');
    const booked = brokerCalls.filter((c) => c.outcome === 'BOOKED');
    const positive = (v: number | null | undefined) =>
      typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0;
    const grossRevenue = booked.reduce((sum, c) => sum + positive(c.rate_agreed), 0);
    const totalLoadedMiles = booked.reduce((sum, c) => sum + positive(c.loaded_miles), 0);
    const totalDeadheadMiles = booked.reduce((sum, c) => sum + positive(c.deadhead_miles), 0);
    const allMiles = totalLoadedMiles + totalDeadheadMiles;
    const deadheadPct = allMiles > 0 ? Math.round((totalDeadheadMiles / allMiles) * 1000) / 10 : 0;
    const allInRpm = totalLoadedMiles > 0 ? Math.round((grossRevenue / totalLoadedMiles) * 100) / 100 : 0;
    const accessorialsWon = booked.filter((c) =>
      (c.detention_lumper_tonu_notes || []).some((n) => /\$\s*[0-9]/.test(n))
    ).length;
    // $250 per truck for a worked week; $0 only when zero loads booked.
    const feeUsd = booked.length > 0 ? 250 : 0;
    const netRevenue = Math.max(0, grossRevenue - feeUsd);
    const effectiveRpm = allMiles > 0 ? Math.round((grossRevenue / allMiles) * 100) / 100 : 0;
    const seenRefused = new Set<string>();
    const refusedWeekCount = this.refusedLoads.filter((r) => {
      if (!r || seenRefused.has(r.call_id) || !inWeek(r.timestamp_iso)) return false;
      seenRefused.add(r.call_id);
      return true;
    }).length;
    const feeStatus = booked.length > 0 ? '$250 due (truck worked)' : '$0 fee (0 loads booked)';
    const feePct = grossRevenue > 0 ? Math.round((feeUsd / grossRevenue) * 1000) / 10 : 0;
    const bidToBookPct = brokerCalls.length > 0 ? Math.round((booked.length / brokerCalls.length) * 100) : 0;
    const seenEffort = new Set<string>();
    const effortCount = this.effortLog.filter((e) => {
      if (!e || seenEffort.has(e.id) || !inWeek(e.timestamp_iso)) return false;
      seenEffort.add(e.id);
      return true;
    }).length;

    return {
      week_label: this.rateConfig.week_label || 'Current 7-Day Window',
      calls_total: brokerCalls.length,
      booked_count: booked.length,
      bid_to_book_pct: bidToBookPct,
      gross_revenue: grossRevenue,
      total_loaded_miles: totalLoadedMiles,
      total_deadhead_miles: totalDeadheadMiles,
      deadhead_pct: deadheadPct,
      all_in_rpm: allInRpm,
      accessorials_won_count: accessorialsWon,
      fee_usd: feeUsd,
      fee_pct_of_gross: feePct,
      effort_count: effortCount,
      net_revenue: netRevenue,
      effective_rpm: effectiveRpm,
      refused_loads_count: refusedWeekCount,
      fee_status: feeStatus,
    };
  }
}

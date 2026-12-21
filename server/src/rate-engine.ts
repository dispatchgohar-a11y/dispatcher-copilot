import type {
  CarrierProfile,
  EquipmentKey,
  MarketColor,
  MarketEntry,
  RateConfig,
  RateEvaluation,
  RateVerdict,
} from './types.js';
import type { ResolvedMarket } from './location-engine.js';
import { ONES, SPOKEN_MONEY_RE, TENS, parseSpokenMoneyPhrase } from './output-guard.js';

export function roundToNearest(value: number, step: number = 5): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  return Math.round(value / step) * step;
}

/**
 * Precise-round to nearest $5 while avoiding trailing `00` (e.g. $2,300 -> $2,305 or $2,295).
 */
export function preciseRound5No00(
  value: number,
  minVal: number = 0,
  maxVal?: number,
  avoidTrailing00: boolean = true
): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  let r = Math.round(value / 5) * 5;
  // The floor (minVal) always wins over a cap: a capped counter must never
  // be rounded back below the hard floor.
  if (maxVal && r > maxVal) r = Math.floor(maxVal / 5) * 5;
  if (minVal > 0 && r < minVal) r = Math.ceil(minVal / 5) * 5;

  if (avoidTrailing00 && r >= 100 && r % 100 === 0) {
    if (!maxVal || r + 5 <= maxVal) {
      r += 5;
    } else if (r - 5 >= minVal) {
      r -= 5;
    }
  }
  if (minVal > 0 && r < minVal) r = Math.ceil(minVal / 5) * 5;
  return r;
}

export function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

export function getRateConfigMeta(config: RateConfig, now: Date = new Date()): {
  week_label: string;
  updated_at: string;
  basis: 'all_in' | 'linehaul';
  is_stale: boolean;
  age_days: number;
} {
  const updatedMs = Date.parse(config.updated_at || '');
  const ageDays = Number.isFinite(updatedMs)
    ? Math.max(0, Math.floor((now.getTime() - updatedMs) / (1000 * 60 * 60 * 24)))
    : 999;
  const threshold = config.stale_after_days ?? 10;
  return {
    week_label: config.week_label || `DAT Spot (${config.updated_at || 'Unlabeled'})`,
    updated_at: config.updated_at || '',
    basis: config.basis || 'all_in',
    is_stale: ageDays > threshold,
    age_days: ageDays,
  };
}

const FALLBACK_EQ_RULE = {
  label: 'Dry Van',
  basis: 'all_in' as const,
  all_in_avg: 3.23,
  market_low: 2.85,
  market_high: 3.3,
  verdict_bands: { good_min: 3.23, fair_min: 2.85, low_below: 2.85 },
  default_walk_away_floor_rpm: 2.57,
  target_counter_1_rpm: 3.35,
};

export class RateEngine {
  constructor(private readonly config: RateConfig) {}

  private eqRuleFor(equipment: EquipmentKey) {
    const rule = this.config?.equipment?.[equipment] as typeof FALLBACK_EQ_RULE | undefined;
    if (!rule || !Number.isFinite(rule.default_walk_away_floor_rpm)) return FALLBACK_EQ_RULE;
    return {
      ...FALLBACK_EQ_RULE,
      ...rule,
      verdict_bands: { ...FALLBACK_EQ_RULE.verdict_bands, ...(rule.verdict_bands || {}) },
    };
  }

  getMeta(now: Date = new Date()) {
    return getRateConfigMeta(this.config, now);
  }

  resolveHardFloorRpm(params: {
    equipment: EquipmentKey;
    loadedMiles: number;
    deadheadToPickup?: number;
    originMarket: MarketEntry | null;
    destResolved: ResolvedMarket | null;
    truckInDeadZone?: boolean;
    cpmOverride?: number | null;
  }): { hardFloorRpm: number; loadedFloorRpm: number; isEscapeLoad: boolean } {
    const {
      equipment,
      loadedMiles,
      deadheadToPickup = 0,
      originMarket,
      destResolved,
      truckInDeadZone = false,
      cpmOverride = null,
    } = params;

    const eqRule = this.eqRuleFor(equipment);
    const atriModel = this.config.atri_cost_model;
    const baseOperatingCpm = cpmOverride ?? atriModel?.repriced_operating_cpm ?? eqRule.default_walk_away_floor_rpm;

    let floorRpm = Math.max(eqRule.default_walk_away_floor_rpm, baseOperatingCpm);
    let isEscapeLoad = truckInDeadZone || originMarket?.tier === 'DEAD';

    for (const ov of this.config.lane_floor_overrides || []) {
      if (ov.equipment !== equipment) continue;
      if (ov.dest_tier && destResolved && ov.dest_tier === destResolved.effective_tier) {
        floorRpm = Math.max(floorRpm, ov.walk_away_floor_rpm);
      }
      if (ov.origin_region && originMarket?.region === ov.origin_region) {
        isEscapeLoad = true;
        // An override may RAISE the floor, never lower it below the
        // equipment/CPM floor already resolved (escape-load discount
        // is the loadedFloorRpm branch below, not a cheaper floor).
        floorRpm = Math.max(floorRpm, ov.walk_away_floor_rpm);
      }
    }

    // Loaded-mile floor = CPM / (1 - deadhead%) unless escape contribution test applies
    const safeMiles = Math.max(1, loadedMiles);
    const dhPct =
      deadheadToPickup > 0
        ? Math.min(0.45, Math.max(0.05, deadheadToPickup / (safeMiles + deadheadToPickup)))
        : atriModel?.default_deadhead_pct ?? 0.1;

    const loadedFloorRpm = isEscapeLoad
      ? round2(floorRpm)
      : round2(Math.max(floorRpm, baseOperatingCpm / (1 - dhPct)));

    return {
      hardFloorRpm: round2(floorRpm),
      loadedFloorRpm,
      isEscapeLoad,
    };
  }

  evaluate(params: {
    totalRate: number;
    loadedMiles: number;
    equipment: EquipmentKey;
    deadheadToPickup?: number;
    originMarket?: MarketEntry | null;
    destResolved?: ResolvedMarket | null;
    postedHoursAgo?: number | null;
    truckInDeadZone?: boolean;
    shortHaulDayFloorOverride?: number | null;
    cpmOverride?: number | null;
    weightLbs?: number | null;
    extraStops?: number;
    needsTarp?: boolean;
    profile?: CarrierProfile | null;
    now?: Date;
  }): RateEvaluation {
    const {
      totalRate,
      loadedMiles,
      equipment,
      deadheadToPickup = 0,
      originMarket = null,
      destResolved = null,
      postedHoursAgo = null,
      truckInDeadZone = false,
      shortHaulDayFloorOverride = null,
      cpmOverride = null,
      weightLbs = null,
      extraStops = 0,
      needsTarp = false,
      profile = null,
      now = new Date(),
    } = params;

    const eqRule = this.eqRuleFor(equipment);
    const basis: 'all_in' | 'linehaul' = eqRule.basis || this.config.basis || 'all_in';
    const meta = this.getMeta(now);
    const avoid00 = this.config.negotiation_rules?.avoid_trailing_00 ?? true;
    const step = this.config.negotiation_rules?.round_to_nearest || 5;
    const safeMiles = Math.max(1, loadedMiles);

    const estimateReasons: string[] = [];
    if (meta.is_stale) {
      estimateReasons.push(`DAT spot config >10d old (${meta.age_days}d)`);
    }
    if (profile && !profile.cpm_override && !profile.variable_cpm) {
      estimateReasons.push('Carrier CPM unset (ATRI $2.57/mi estimate)');
    }

    const effectiveCpmOverride = cpmOverride ?? profile?.cpm_override ?? null;
    const shortHaulCfg = this.config.short_haul || {
      max_miles: 300,
      day_floor_usd: 950,
      day_target_usd: 1125,
      market_cap_pct: 1.2,
    };
    const isShortHaul = safeMiles < shortHaulCfg.max_miles;
    const dayFloorUsd = shortHaulDayFloorOverride ?? profile?.short_haul_day_floor ?? shortHaulCfg.day_floor_usd;
    const dayTargetUsd = profile?.day_rate_target ?? shortHaulCfg.day_target_usd;
    if (isShortHaul && profile && !profile.day_rate_target && !profile.short_haul_day_floor) {
      estimateReasons.push('Carrier day-rate target unset ($950/day estimate)');
    }

    const headlineRpm = round2(totalRate / safeMiles);

    const marketColor: MarketColor = destResolved?.market_color || (
      destResolved?.effective_tier === 'DEAD'
        ? 'RED'
        : destResolved?.effective_tier === 'STRONG'
        ? 'GREEN'
        : 'AMBER'
    );

    const exitDeadhead = destResolved ? destResolved.effective_exit_deadhead_miles : 0;
    const totalTripMiles = Math.max(1, safeMiles + deadheadToPickup + exitDeadhead);
    const effectiveRoundTripRpm = round2(totalRate / totalTripMiles);

    const { hardFloorRpm, loadedFloorRpm, isEscapeLoad } = this.resolveHardFloorRpm({
      equipment,
      loadedMiles: safeMiles,
      deadheadToPickup,
      originMarket,
      destResolved,
      truckInDeadZone,
      cpmOverride: effectiveCpmOverride,
    });

    const billablePickupDeadhead = Math.max(0, deadheadToPickup - 50);
    const weightFuelPremiumUsd =
      weightLbs && weightLbs >= 42000
        ? Math.max(35, roundToNearest(((weightLbs - 40000) / 1000) * 0.03 * safeMiles, step))
        : 0;
    const stopOffPremiumUsd = extraStops > 0 ? extraStops * 125 : 0;

    const operatingCpm = effectiveCpmOverride ?? this.config.atri_cost_model?.repriced_operating_cpm ?? 2.57;
    // Exit deadhead out of a RED/dead market is a real cost of this load:
    // price the empty-out miles (past the first 50) into the floor instead
    // of only flagging them after the fact.
    const exitDeadheadCostUsd =
      marketColor === 'RED' || exitDeadhead >= 150
        ? Math.max(0, exitDeadhead - 50) * operatingCpm * 0.5
        : 0;
    const baseFloorByMiles = preciseRound5No00(
      loadedFloorRpm * safeMiles +
        billablePickupDeadhead * operatingCpm * 0.5 +
        exitDeadheadCostUsd +
        weightFuelPremiumUsd +
        stopOffPremiumUsd,
      0,
      undefined,
      avoid00
    );

    const hardFloorTotal = isShortHaul
      ? Math.max(dayFloorUsd, baseFloorByMiles)
      : baseFloorByMiles;

    const allInMarketRpm = eqRule.all_in_avg || eqRule.market_high;
    const expectedReloadRev = destResolved?.expected_reload_rev ?? (marketColor === 'RED' ? 650 : 0);

    // RED destination round-trip formula: (loaded + expected empty-out) * target RPM - expected reload revenue
    let redRoundTripTarget: number | null = null;
    if (marketColor === 'RED') {
      const rtMiles = safeMiles + exitDeadhead + billablePickupDeadhead;
      const rawRedTarget = rtMiles * allInMarketRpm - expectedReloadRev + weightFuelPremiumUsd + stopOffPremiumUsd;
      redRoundTripTarget = preciseRound5No00(
        Math.max(hardFloorTotal + 25, rawRedTarget),
        hardFloorTotal,
        undefined,
        avoid00
      );
    }

    const belowRedRoundTripTarget =
      marketColor === 'RED' && redRoundTripTarget !== null && totalRate < redRoundTripTarget;

    // Cheap backhaul variable-cost test (fuels/tires/maint varCpm default $1.45/mi)
    const varCpm = profile?.variable_cpm ?? 1.45;
    const isCheapBackhaul =
      isEscapeLoad && totalRate / Math.max(1, safeMiles + billablePickupDeadhead) < varCpm;

    // Hard-Refuse Reason Codes (Load Judgement v2)
    const hardRefuseReasons: string[] = [];
    const defaultPayloadCap = equipment === 'flatbed' ? 48000 : equipment === 'reefer' ? 44000 : 45000;
    const effectiveMaxPayload = profile?.max_payload_lbs ?? defaultPayloadCap;
    if (weightLbs && weightLbs > effectiveMaxPayload) {
      hardRefuseReasons.push(`OVERWEIGHT_PAYLOAD (${weightLbs.toLocaleString()} > ${effectiveMaxPayload.toLocaleString()} lbs)`);
    }
    if (
      needsTarp &&
      equipment === 'flatbed' &&
      profile?.tarp_equipped === false &&
      Boolean(profile.carrier_name?.trim())
    ) {
      hardRefuseReasons.push('NO_TARP_EQUIPPED');
    }
    if (profile?.no_go_states?.length) {
      const noGo = new Set(profile.no_go_states.map((s) => s.trim().toUpperCase()).filter(Boolean));
      if (destResolved?.market.state && noGo.has(destResolved.market.state.toUpperCase())) {
        hardRefuseReasons.push(`NO_GO_STATE (${destResolved.market.state})`);
      }
      if (originMarket?.state && noGo.has(originMarket.state.toUpperCase())) {
        hardRefuseReasons.push(`NO_GO_ORIGIN (${originMarket.state})`);
      }
    }
    const dhPctTrip = ((deadheadToPickup + exitDeadhead) / totalTripMiles) * 100;
    if (profile?.max_deadhead_pct && profile.max_deadhead_pct > 0 && dhPctTrip > profile.max_deadhead_pct) {
      hardRefuseReasons.push(`EXCESS_DEADHEAD_PCT (${Math.round(dhPctTrip)}% > ${profile.max_deadhead_pct}%)`);
    }
    if (isCheapBackhaul) {
      hardRefuseReasons.push(`BELOW_VARIABLE_BACKHAUL_COST ($${varCpm.toFixed(2)}/mi var CPM)`);
    }

    const belowFloor =
      totalRate < hardFloorTotal ||
      belowRedRoundTripTarget ||
      (isEscapeLoad === false &&
        marketColor === 'RED' &&
        effectiveRoundTripRpm < hardFloorRpm - 0.15);

    // Verdict is floor-aware first: a rate under the hard floor (weight,
    // stops, exit deadhead and day-floor included) is LOW even when the
    // headline $/mi sits in the FAIR/GOOD market band.
    let verdict: RateVerdict = 'LOW';
    if (hardRefuseReasons.length > 0 || belowFloor) {
      verdict = 'LOW';
    } else if (isShortHaul) {
      if (totalRate >= dayTargetUsd && !belowRedRoundTripTarget) verdict = 'GOOD';
      else if (totalRate >= dayFloorUsd) verdict = 'FAIR';
      else verdict = 'LOW';
    } else {
      if (headlineRpm >= eqRule.verdict_bands.good_min && !belowRedRoundTripTarget) {
        verdict = 'GOOD';
      } else if (headlineRpm >= eqRule.verdict_bands.fair_min && !belowRedRoundTripTarget) {
        verdict = 'FAIR';
      } else {
        verdict = 'LOW';
      }
    }

    const postedOldLeverage =
      typeof postedHoursAgo === 'number' &&
      postedHoursAgo >= (this.config.negotiation_rules?.posted_old_hours_threshold ?? 12);

    const bumpPct = postedOldLeverage
      ? this.config.negotiation_rules?.counter1_max_bump_pct ?? 0.08
      : this.config.negotiation_rules?.counter1_default_bump_pct ?? 0.05;

    const marketTotal =
      (isShortHaul ? Math.max(dayTargetUsd, allInMarketRpm * safeMiles) : allInMarketRpm * safeMiles) +
      weightFuelPremiumUsd +
      stopOffPremiumUsd;
    const targetTotal = Math.max(
      eqRule.target_counter_1_rpm * safeMiles + weightFuelPremiumUsd + stopOffPremiumUsd,
      marketTotal,
      redRoundTripTarget ?? 0,
      isShortHaul ? dayTargetUsd : 0
    );

    const rawC1 = targetTotal * (1 + bumpPct);
    const maxAboveMarketPct = this.config.negotiation_rules?.win_win_cap_above_market_top_pct ?? 0.2;
    const maxAbovePostedPct = this.config.negotiation_rules?.max_above_posted_pct ?? 0.3;

    const marketCap = isShortHaul
      ? Math.max(marketTotal * (1 + maxAboveMarketPct), dayTargetUsd * 1.15)
      : marketTotal * (1 + maxAboveMarketPct);
    const postedCap = Math.max(1, totalRate) * (1 + maxAbovePostedPct);
    const combinedCap = Math.min(marketCap, postedCap);

    // If even +30% above posted cannot clear hard floor, flag gap (don't blurt a greedy >30% number)
    const belowCapFloorGap = postedCap < hardFloorTotal;

    const c1Upper = belowCapFloorGap ? marketCap : combinedCap;
    // A counter is never below the broker's own offer (asking less than
    // they already offered) and never below the hard floor. When the offer
    // already clears the target, the counter simply equals the offer.
    const counterLowerBound = Math.max(hardFloorTotal, totalRate >= hardFloorTotal ? totalRate : hardFloorTotal);
    const c1Desired = Math.min(Math.max(c1Upper, counterLowerBound), Math.max(counterLowerBound + (totalRate < counterLowerBound ? step : 0), rawC1));
    let counter1Total = preciseRound5No00(
      c1Desired,
      totalRate < hardFloorTotal ? hardFloorTotal + step : counterLowerBound,
      Math.max(c1Upper, counterLowerBound),
      avoid00
    );
    // preciseRound5No00 rounds to $5: an offer like $2,003 (already above
    // floor/target) must not become a $2,005 "counter" asking $2 more
    // than the broker offered, and a counter must never land below the
    // offer it is countering or below the hard floor.
    if (totalRate >= hardFloorTotal && counter1Total > totalRate && rawC1 <= totalRate) {
      counter1Total = totalRate;
    }
    if (counter1Total < counterLowerBound) counter1Total = counterLowerBound;
    const counter1Rpm = round2(counter1Total / safeMiles);

    // Conditional decreasing concessions: max 40% of gap -> max 25% of remaining gap -> max 15% of remaining gap.
    // Concessions also stop at the broker's offer: never concede past it.
    const concessionFloor = Math.max(hardFloorTotal, Math.min(totalRate, counter1Total));
    const gap1 = Math.max(0, counter1Total - totalRate);
    const c2Raw = Math.max(concessionFloor, counter1Total - gap1 * 0.4);
    const counter2Total = preciseRound5No00(c2Raw, concessionFloor, counter1Total, avoid00);
    const counter2Rpm = round2(counter2Total / safeMiles);

    const gap2 = Math.max(0, counter2Total - totalRate);
    const c3Raw = Math.max(concessionFloor, counter2Total - gap2 * 0.25);
    const counter3Total = preciseRound5No00(c3Raw, concessionFloor, counter2Total, avoid00);
    const counter3Rpm = round2(counter3Total / safeMiles);

    let carrierDecisionFlag: string | null = null;
    if (belowRedRoundTripTarget && redRoundTripTarget !== null) {
      const shortfall = redRoundTripTarget - totalRate;
      const destName = destResolved?.market.city || 'RED destination';
      carrierDecisionFlag = `CARRIER DECISION NEEDED: ${destName} (RED) offer $${totalRate.toLocaleString()} is $${shortfall.toLocaleString()} below $${redRoundTripTarget.toLocaleString()} round-trip target — get carrier OK before booking.`;
    } else if (isShortHaul && totalRate < dayFloorUsd) {
      carrierDecisionFlag = `CARRIER DECISION NEEDED: Short-haul (${safeMiles} mi) offer $${totalRate.toLocaleString()} is below $${dayFloorUsd.toLocaleString()} day-floor target.`;
    }

    return {
      headline_rpm: headlineRpm,
      effective_round_trip_rpm: effectiveRoundTripRpm,
      verdict,
      basis,
      market_color: marketColor,
      is_short_haul: isShortHaul,
      day_floor_usd: dayFloorUsd,
      red_round_trip_target: redRoundTripTarget,
      expected_reload_rev: expectedReloadRev,
      below_red_round_trip_target: belowRedRoundTripTarget,
      carrier_decision_flag: carrierDecisionFlag,
      loaded_floor_rpm: loadedFloorRpm,
      deadhead_to_pickup: deadheadToPickup,
      exit_deadhead_miles: exitDeadhead,
      total_trip_miles: totalTripMiles,
      hard_floor_rpm: hardFloorRpm,
      hard_floor_total: hardFloorTotal,
      counter_1_total: counter1Total,
      counter_1_rpm: counter1Rpm,
      counter_2_total: counter2Total,
      counter_2_rpm: counter2Rpm,
      counter_3_total: counter3Total,
      counter_3_rpm: counter3Rpm,
      below_floor: belowFloor,
      below_cap_floor_gap: belowCapFloorGap,
      is_escape_load: isEscapeLoad,
      posted_old_leverage: postedOldLeverage,
      extra_stops: extraStops,
      weight_fuel_premium_usd: weightFuelPremiumUsd,
      stop_off_premium_usd: stopOffPremiumUsd,
      is_cheap_backhaul: isCheapBackhaul,
      exit_deadhead_cost_usd: Math.round(exitDeadheadCostUsd),
      hard_refuse_reasons: hardRefuseReasons,
      is_estimate: estimateReasons.length > 0,
      estimate_reasons: estimateReasons,
    };
  }

  /**
   * CODE-ENFORCED FLOOR + >30% GREEDY COUNTER GUARD (see the standalone
   * enforceFloorOnText below; the Groq client calls it directly so a
   * below-floor AI line is rejected before it can reach SAY THIS).
   */
  enforceFloorOnText(params: FloorGuardParams): { safe: boolean; text: string; blockedAmount: number | null } {
    return enforceFloorOnText(params);
  }
}

export interface QuotedAmount {
  /** Total dollars for kind 'total'; dollars-per-mile for kind 'per_mile'. */
  value: number;
  index: number;
  end: number;
  raw: string;
  kind: 'total' | 'per_mile';
}

const RATE_CONTEXT_RE =
  /\b(?:rate|pay|price|offer|all[- ]in|total|best|meet|confirm|book|deal|can\s+do|do\s+it|works|cover|haul|gross|quote|counter|accept|lock|for\s+the\s+load|dollars)\b/i;

function sentenceAround(text: string, index: number): string {
  const start = Math.max(text.lastIndexOf('.', index - 1), text.lastIndexOf(';', index - 1), text.lastIndexOf('!', index - 1), text.lastIndexOf('?', index - 1)) + 1;
  const ends = [text.indexOf('.', index), text.indexOf(';', index), text.indexOf('!', index), text.indexOf('?', index)].filter((i) => i >= 0);
  const end = ends.length ? Math.min(...ends) : text.length;
  return text.slice(start, end);
}

/**
 * Every quoted load amount in a candidate SAY THIS line, however written:
 * $1,400 / 1,400 dollars / bare 1400 in a rate sentence / 1.4k / 2.7k /
 * fourteen hundred / fourteen-fifty / two thousand four fifty /
 * one point four k / $350 all-in / $2.50 a mile / 2.50 per mile (no $) /
 * two fifty a mile / two dollars fifty cents per mile / two point five
 * per mile. Distances, weights, times, MC/DOT/truck/load numbers are not
 * rates and are never returned.
 */
export function extractQuotedAmounts(text: string): QuotedAmount[] {
  type Cand = QuotedAmount & { priority: number };
  const cands: Cand[] = [];
  const push = (value: number, index: number, end: number, raw: string, kind: 'total' | 'per_mile', priority: number) => {
    if (Number.isFinite(value) && value > 0) cands.push({ value, index, end, raw, kind, priority });
  };
  const perMileTail = /^\s*(?:\/\s*mi\b|\/\s*mile\b|per\s+(?:loaded\s+)?mile\b|a\s+mile\b)/i;
  const nonRateTail = /^\s*(?:(?:empty|exit|loaded|deadhead)\s+)?(?:miles?\b|mi\b|pounds?\b|lbs?\b|kg\b|am\b|pm\b|o'clock|hours?\b|days?\b|trucks?\b|stops?\b|%|percent\b|exit\b)/i;
  const nonRateHead = /(?:\bmc|\bdot|\btruck|\bload|\bexit|\bhighway|\bi-|\broute|#|\bweight|\bphone)\s*(?:number|#)?\s*$/i;

  // $ amounts, optional k/grand/thousand/million, optional per-mile tail.
  for (const m of text.matchAll(/\$\s*([0-9]{1,3}(?:,[0-9]{3})+|[0-9]+(?:\.[0-9]+)?)\s*(k|grand|thousand|million|m)?\b/gi)) {
    let v = Number(m[1].replace(/,/g, ''));
    const unit = (m[2] || '').toLowerCase();
    if (unit === 'k' || unit === 'grand' || unit === 'thousand') v *= 1000;
    else if (unit === 'million' || unit === 'm') v *= 1_000_000;
    const tail = text.slice(m.index + m[0].length, m.index + m[0].length + 24);
    const pm = tail.match(perMileTail);
    if (pm) push(v, m.index, m.index + m[0].length + pm[0].length, m[0] + pm[0], 'per_mile', 1);
    else push(Math.round(v), m.index, m.index + m[0].length, m[0], 'total', 1);
  }
  // Bare decimal per-mile with no $: "2.50 per mile", "2.50/mi".
  for (const m of text.matchAll(/\b([0-9]+\.[0-9]{1,2})\s*(?:\/\s*mi\b|\/\s*mile\b|per\s+(?:loaded\s+)?mile\b|a\s+mile\b)/gi)) {
    push(Number(m[1]), m.index, m.index + m[0].length, m[0], 'per_mile', 1);
  }
  // Digit dollars+cents per mile: "2 dollars 50 per mile".
  for (const m of text.matchAll(/\b([0-9])\s+dollars?\s+(?:and\s+)?([0-9]{1,2})\s*(?:cents?\s*)?(?:per\s+mile|a\s+mile|\/\s*mi\b)/gi)) {
    push(Number(m[1]) + Number(m[2]) / 100, m.index, m.index + m[0].length, m[0], 'per_mile', 1);
  }
  // Bare k/grand: "1.4k", "2.7k all-in", "2.7 grand" (not a distance).
  for (const m of text.matchAll(/\b([0-9]+(?:\.[0-9]+)?)\s*(k|grand|thousand)\b/gi)) {
    const tail = text.slice(m.index + m[0].length, m.index + m[0].length + 16);
    if (/^\s*(?:miles?\b|mi\b)/i.test(tail)) continue;
    if (nonRateHead.test(text.slice(Math.max(0, m.index - 18), m.index))) continue;
    push(Math.round(Number(m[1]) * 1000), m.index, m.index + m[0].length, m[0], 'total', 2);
  }
  // Number + dollars/all-in/total: "1400 dollars", "350 all-in".
  for (const m of text.matchAll(/\b([0-9]{1,3}(?:,[0-9]{3})+|[0-9]{2,5})\s*(?:dollars|all[- ]in|total)\b/gi)) {
    if (nonRateHead.test(text.slice(Math.max(0, m.index - 18), m.index))) continue;
    push(Number(m[1].replace(/,/g, '')), m.index, m.index + m[0].length, m[0], 'total', 2);
  }
  // Spoken per-mile: "two fifty a mile", "three twenty five a mile",
  // "two dollars fifty cents per mile", "two point five per mile".
  const oneRe = Object.keys(ONES).join('|');
  const tenRe = Object.keys(TENS).join('|');
  const spokenPerMile = new RegExp(
    `\\b(${oneRe})\\s+dollars?\\s+(?:and\\s+)?(${tenRe})(?:[\\s-]+(${oneRe}))?\\s+cents?\\s+(?:per\\s+mile|a\\s+mile)` +
      `|\\b(${oneRe})\\s+dollars?\\s+(?:and\\s+)?(${tenRe}|${oneRe})(?:\\s+cents?)?\\s+(?:per\\s+mile|a\\s+mile)` +
      `|\\b(${oneRe})\\s+and\\s+(?:a\\s+)?(quarter|half)\\s+(?:per\\s+mile|a\\s+mile)` +
      `|\\b(${oneRe})\\s+and\\s+three\\s+quarters\\s+(?:per\\s+mile|a\\s+mile)` +
      `|\\b(${oneRe})\\s+point\\s+(${tenRe}|${oneRe})(?:\\s+(${oneRe}))?\\s+(?:per\\s+mile|a\\s+mile)` +
      `|\\b(${oneRe})[\\s-]+(${tenRe})(?:[\\s-]+(${oneRe}))?\\s+(?:per\\s+mile|a\\s+mile)`,
    'gi'
  );
  for (const m of text.matchAll(spokenPerMile)) {
    let rpm: number | null = null;
    if (m[1]) {
      // "two dollars seventy five cents per mile"
      const cents = TENS[m[2].toLowerCase()] + (m[3] ? ONES[m[3].toLowerCase()] : 0);
      rpm = ONES[m[1].toLowerCase()] + cents / 100;
    } else if (m[4]) {
      const cents = TENS[m[5].toLowerCase()] ?? ONES[m[5].toLowerCase()];
      if (cents !== undefined) rpm = ONES[m[4].toLowerCase()] + cents / 100;
    } else if (m[6]) {
      // "three and a quarter / half a mile"
      rpm = ONES[m[6].toLowerCase()] + (m[7].toLowerCase() === 'quarter' ? 0.25 : 0.5);
    } else if (m[8]) {
      rpm = ONES[m[8].toLowerCase()] + 0.75;
    } else if (m[9]) {
      const frac = TENS[m[10].toLowerCase()] ?? (ONES[m[10].toLowerCase()] !== undefined ? ONES[m[10].toLowerCase()] * 10 : undefined);
      const extra = m[11] ? ONES[m[11].toLowerCase()] : 0;
      if (frac !== undefined && extra !== undefined) rpm = ONES[m[9].toLowerCase()] + (frac + extra) / 100;
    } else if (m[12]) {
      const cents = TENS[m[13].toLowerCase()] + (m[14] ? ONES[m[14].toLowerCase()] : 0);
      rpm = ONES[m[12].toLowerCase()] + cents / 100;
    }
    if (rpm) push(Math.round(rpm * 100) / 100, m.index, m.index + m[0].length, m[0], 'per_mile', 1);
  }
  // Spoken totals: cardinal + pair form + thousand-pair + point-k.
  const spokenTotal = new RegExp(
    `\\b((?:${oneRe}|${tenRe})\\s+thousand[\\s-]+(?:${oneRe}|${tenRe})[\\s-]+(?:${tenRe})(?:[\\s-]+(?:${oneRe}))?|${SPOKEN_MONEY_RE})\\b`,
    'gi'
  );
  for (const m of text.matchAll(spokenTotal)) {
    const tail = text.slice(m.index + m[0].length, m.index + m[0].length + 20);
    if (nonRateTail.test(tail) || perMileTail.test(tail)) continue;
    if (nonRateHead.test(text.slice(Math.max(0, m.index - 18), m.index))) continue;
    const sentence = sentenceAround(text, m.index).trim();
    const amountOnly = sentence.replace(m[0], '').replace(/[^a-z]/gi, '').length <= 8;
    if (!RATE_CONTEXT_RE.test(sentence) && !amountOnly) continue;
    const v = parseSpokenMoneyPhrase(m[1]);
    if (v && v >= 100) push(v, m.index, m.index + m[0].length, m[0], 'total', 3);
  }
  for (const m of text.matchAll(new RegExp(`\\b(${oneRe})\\s+point\\s+(${oneRe})\\s+(?:k|grand|thousand)\\b`, 'gi'))) {
    push((ONES[m[1].toLowerCase()] + ONES[m[2].toLowerCase()] / 10) * 1000, m.index, m.index + m[0].length, m[0], 'total', 2);
  }
  // Bare digit total in a rate sentence: "Our best is 1400", "We can do
  // 1400", "1400 works for us", or a lone "1400. Confirm?".
  for (const m of text.matchAll(/\b([0-9]{1,3}(?:,[0-9]{3})+|[0-9]{3,5})\b/g)) {
    const tail = text.slice(m.index + m[0].length, m.index + m[0].length + 20);
    if (nonRateTail.test(tail) || perMileTail.test(tail)) continue;
    const head = text.slice(Math.max(0, m.index - 22), m.index);
    if (nonRateHead.test(head) || /\$\s*$/.test(head)) continue;
    const sentence = sentenceAround(text, m.index);
    // Military-time trap: "pickup tomorrow at 1400" is a clock, not a rate.
    if (/\bat\s*$/i.test(head) && /\b(?:pickup|delivery|call|tomorrow|today|time)\b/i.test(sentence) && !/\b(?:all[- ]in|total|rate|do|meet|best)\b/i.test(sentence)) continue;
    const amountOnly = sentence.replace(m[0], '').replace(/[^a-z]/gi, '').length <= 8;
    if (!RATE_CONTEXT_RE.test(sentence) && !amountOnly) continue;
    push(Number(m[1].replace(/,/g, '')), m.index, m.index + m[0].length, m[0], 'total', 4);
  }

  // Dedupe overlaps: earliest, then longest, then highest priority wins.
  cands.sort((a, b) => a.index - b.index || (b.end - b.index) - (a.end - a.index) || a.priority - b.priority);
  const out: QuotedAmount[] = [];
  for (const c of cands) {
    if (out.some((o) => c.index < o.end && c.end > o.index)) continue;
    out.push({ value: c.value, index: c.index, end: c.end, raw: c.raw, kind: c.kind });
  }
  return out.sort((a, b) => a.index - b.index);
}

export interface FloorGuardParams {
  text: string;
  hardFloorTotal: number;
  brokerOffer: number | null;
  destCity: string;
  loadedMiles?: number | null;
  hardFloorRpm?: number | null;
  /** Agreed/read-back amounts that may legitimately be restated. */
  allowedAmounts?: number[];
}

/**
 * CODE-ENFORCED FLOOR + >30% GREEDY COUNTER GUARD:
 * Scans any text (especially LLM output) for quoted load rates in every
 * spelling (see extractQuotedAmounts). Never lets a quoted rate drop
 * below hardFloorTotal or exceed posted * 1.30. Accessorial, dispatch-fee
 * and insurance amounts in their own clause are not load rates; refusing
 * or restating the broker's own number is not accepting it — but an
 * acceptance verb governing that same number ("we can do $900") blocks.
 */
export function enforceFloorOnText(params: FloorGuardParams): { safe: boolean; text: string; blockedAmount: number | null } {
  const { text, hardFloorTotal, brokerOffer, destCity } = params;
  const loadedMiles = params.loadedMiles && params.loadedMiles > 0 ? params.loadedMiles : null;
  const allowed = new Set((params.allowedAmounts || []).filter((v) => v > 0));

  const clauseAround = (index: number, amtEnd: number): string => {
    const before = text.slice(0, index);
    const start =
      Math.max(
        before.lastIndexOf('.'), before.lastIndexOf(';'), before.lastIndexOf(','),
        before.toLowerCase().lastIndexOf(' but '), before.toLowerCase().lastIndexOf(' however ')
      ) + 1;
    // Search for the clause end AFTER the amount itself: the comma in
    // "$1,500 will not work" is inside the amount, and ending the clause
    // there hid the refusal words and blocked a plain restatement.
    const rest = text.slice(amtEnd);
    const endMatch = rest.match(/[.;,]|\sbut\s|\showever\s/i);
    const end = endMatch && endMatch.index !== undefined ? amtEnd + endMatch.index : text.length;
    return text.slice(start, end);
  };

  for (const amt of extractQuotedAmounts(text)) {
    const totalEq =
      amt.kind === 'per_mile'
        ? loadedMiles
          ? Math.round(amt.value * loadedMiles)
          : null
        : amt.value;
    const clause = clauseAround(amt.index, amt.end);
    const tail = text.slice(amt.end, amt.end + 24);

    if (totalEq !== null && allowed.has(totalEq)) continue;
    // Hourly accessorial money is never a load rate.
    if (/^\s*(?:\/\s*hr|per\s+hour|an\s+hour)\b/i.test(tail)) continue;
    // Accessorial clause (detention/lumper/TONU), unless a load-rate verb
    // governs this same amount ("detention included, $350 all-in" splits
    // by comma; "detention included at $350 all-in" must still block).
    if (
      totalEq !== null &&
      totalEq < 400 &&
      /\b(?:detention|lumper|tonu|layover|accessorial)\b/i.test(clause) &&
      !/\b(?:all[- ]in|can\s+do|meet\s+me|book|deal\s+at|confirm\s+at)\b/i.test(clause)
    ) {
      continue;
    }
    // Dispatch-fee amount: fee word governing it or a weekly/per-truck tail.
    if (
      /\bfee\b[^.!?]{0,25}$/i.test(text.slice(Math.max(0, amt.index - 32), amt.index)) ||
      /^\s*(?:dollars\s*)?(?:a\s+week|per\s+week|weekly|per\s+truck)\b/i.test(tail)
    ) {
      continue;
    }
    // Insurance limit in its own clause is not a load quote.
    if (
      totalEq !== null &&
      totalEq >= 10000 &&
      /\b(?:insurance|liability|cargo|coverage|coi)\b/i.test(clause)
    ) {
      continue;
    }

    const acceptanceGoverns =
      /\b(?:can\s+do|we\s+can(?!')|accept|book(?:ed)?\s+at|confirm(?:ed)?\s+at|deal\s+at|meet\s+me|works\s+for\s+us|lock\s+it|take\s+it|do\s+it\s+for)\b/i.test(clause);
    const refusalGoverns =
      /\b(?:can't|cannot|can\s+not|won't|unable\s+to|not)\s+(?:\w+\s+){0,2}$/i.test(
        text.slice(Math.max(0, amt.index - 32), amt.index)
      ) || /\b(?:doesn't\s+cover|does\s+not\s+cover|doesn't\s+work|does\s+not\s+work|won't\s+work|will\s+not\s+work|is\s+too\s+low|below\s+(?:what|our|truck))\b/i.test(clause);
    const restatesOffer =
      totalEq !== null &&
      brokerOffer !== null &&
      totalEq === brokerOffer &&
      /\b(?:offer\s+is|you\s+offered|your\s+offer|your\s+\$?\s*[\d,]+\s+offer|offer\s+on|did\s+you\s+say|pickup\s+at|got\s+it|below|can't|cannot|won't|doesn't\s+cover|does\s+not\s+cover)\b/i.test(clause);
    // Restating the broker's own RANGE ("not a $700 to $800 range") is
    // not accepting either end; only an acceptance verb governing the
    // amount blocks. Without this the floor guard replaced the exact-
    // firm-rate ask with a generic walk-away line.
    const rangeRestate =
      /\brange\b/i.test(clause) &&
      /\$\s*[\d,]+\s*(?:to|-|–|through)\s*\$?\s*[\d,]+/i.test(clause);
    if (!acceptanceGoverns && (refusalGoverns || restatesOffer || rangeRestate)) continue;

    const belowFloor =
      amt.kind === 'per_mile'
        ? totalEq !== null
          ? totalEq < hardFloorTotal
          : params.hardFloorRpm
            ? amt.value < params.hardFloorRpm
            : false
        : amt.value < hardFloorTotal;
    if (belowFloor) {
      return {
        safe: false,
        blockedAmount: totalEq ?? Math.round(amt.value),
        text: `Thank you for your time — on our truck costs into ${destCity || 'that lane'} we can't cover it at that rate today. Please call us back if more budget opens up.`,
      };
    }
    if (brokerOffer && brokerOffer >= 400 && totalEq !== null && totalEq > brokerOffer * 1.305) {
      const capAmount = brokerOffer * 1.3;
      // If even +30% over broker's offer still falls below hardFloorTotal, never emit a below-floor counter!
      if (capAmount < hardFloorTotal) {
        return {
          safe: false,
          blockedAmount: totalEq,
          text: `With heavy deadhead and diesel right now we can't make $${brokerOffer.toLocaleString()} work — what is the best all-in rate your customer can approve?`,
        };
      }
      const capped = preciseRound5No00(capAmount, hardFloorTotal, capAmount);
      return {
        safe: false,
        blockedAmount: totalEq,
        text: `Thank you for checking — with deadhead and fuel right now, can we do $${capped.toLocaleString()} all-in? We can confirm right now and send our packet in five minutes.`,
      };
    }
  }

  return { safe: true, text, blockedAmount: null };
}

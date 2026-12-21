export type EquipmentKey = 'dry_van' | 'reefer' | 'flatbed';

export type ReloadTier = 'STRONG' | 'NEUTRAL' | 'DEAD';

export type MarketColor = 'RED' | 'AMBER' | 'GREEN';

export type RateVerdict = 'GOOD' | 'FAIR' | 'LOW';

export type BrokerTone = 'NEUTRAL' | 'RUSHED' | 'QUIET' | 'CHATTY' | 'FUNNY' | 'RUDE';

export type CallMode = 'BROKER' | 'CARRIER_SALES' | 'PROBLEM' | 'EMERGENCY';

export type ProblemKind =
  | 'BREAKDOWN'
  | 'LATE_DELAY'
  | 'HOS_LIMIT'
  | 'HOME_TIME'
  | 'DRIVER_QUIT_REFUSE'
  | 'GHOSTING'
  | 'TRUCK_IN_SHOP'
  | 'REEFER_ALARM';

export type EmergencyKind =
  | 'ACCIDENT'
  | 'THEFT_SEAL'
  | 'REEFER_FAILURE'
  | 'RECEIVER_REJECTION'
  | 'SHIPPER_CLOSED_TONU'
  | 'IMPOUNDED_TOWED'
  | 'MEDICAL'
  | 'SEVERE_WEATHER'
  | 'HAZMAT'
  | 'ABANDONED_LOAD';

export type BrokerProblemKind =
  | 'BAIT_AND_SWITCH'
  | 'RATE_CON_MISMATCH'
  | 'DOUBLE_BROKER_FRAUD'
  | 'APPOINTMENT_CHANGE'
  | 'DETENTION_CLAIM'
  | 'LUMPER_CLAIM'
  | 'TONU_CLAIM'
  | 'TRACKING_FAILURE';

export type PaperworkTopic =
  | 'FACTORING_NOA'
  | 'QUICK_PAY_COMPARE'
  | 'NON_PAYMENT_LADDER'
  | 'POD_CHASE'
  | 'LUMPER_RECEIPT'
  | 'ACCESSORIAL_PROOF'
  | 'CARGO_DAMAGE_NOTATION'
  | 'SETUP_PACKET_CHECKLIST'
  | 'INVOICE_CORRECTION'
  | 'FEE_COLLECTION_LADDER';

export type VettingTopic =
  | 'DISPATCHER_NAME'
  | 'DISPATCHER_COMPANY'
  | 'DISPATCH_EXPERIENCE'
  | 'MC'
  | 'DOT'
  | 'DRIVER'
  | 'TRUCK'
  | 'EMAIL'
  | 'INSURANCE'
  | 'FACTORING'
  | 'QUICK_PAY'
  | 'ELD_PASSWORD'
  | 'CDL_COPY'
  | 'SAFETY_RATING'
  | 'AUTHORITY_AGE'
  | 'FMCSA_VERIFY'
  | 'TRACKING'
  | 'ALL_DETAILS';

export type OperationalQuestionKind =
  | 'TRUCK_LOCATION'
  | 'DISPATCH_IDENTITY'
  | 'EQUIPMENT_SPECS'
  | 'APPOINTMENT_HOS'
  | 'RATE_CON_SENT';

export type CarrierObjectionTopic =
  | 'HAS_DISPATCHER'
  | 'FEE'
  | 'GUARANTEE'
  | 'PAKISTAN_TRUST'
  | 'CHEAPER_COMPETITOR'
  | 'WEEKENDS_HOME'
  | 'NO_CA_NY'
  | 'FACTORING_PAY'
  | 'CONTRACT'
  | 'SEND_INFO'
  | 'NEED_TO_THINK'
  | 'NOT_OWNER'
  | 'BAD_WINDOW';

export type CarrierSalesTopic =
  | 'WHAT_WE_DO'
  | 'FEE_FLAT_PCT'
  | 'GUARANTEE_SITTING'
  | 'PREVIOUS_DISPATCHER'
  | 'PAKISTAN_BASE'
  | 'ACCENT_ORIGIN'
  | 'DAT_AND_BROKERS'
  | 'NON_PAY_FACTORING'
  | 'PAY_METHOD_TIMING'
  | 'CONTRACT_CANCEL'
  | 'ONBOARDING_DOCS'
  | 'DRIVER_CELL'
  | 'WEEKENDS_NO_CA_NY'
  | 'RPM_PROMISE'
  | 'CHEAPER_COMPETITOR'
  | 'FIRST_LOAD_FREE'
  | 'START_MONDAY';

export interface PreConfirmChecklist {
  detention?: boolean;
  lumper?: boolean;
  tonu?: boolean;
  weight_commodity?: boolean;
  appointment_type?: string | null;
}

export type CallStage =
  | 'IDLE'
  | 'GREETING'
  | 'DISCOVERY'
  | 'NEGOTIATE_C1'
  | 'NEGOTIATE_C2'
  | 'MC_VERIFICATION'
  | 'TZ_CONFIRM'
  | 'NUMBER_READBACK'
  | 'CLOSING'
  | 'WALK_AWAY'
  | 'CALLBACK';

export type TurnTrigger = 'model' | 'manual' | 'timeout';

export interface TurnTimelineEntry {
  turn_index: number;
  sequence_id: number;
  speaker: string;
  transcript: string;
  speech_offset_ms: number;
  say_offset_ms: number | null;
  say_this: string | null;
  delay_ms: number | null;
  status: 'ANSWERED' | 'NO_REPLY' | 'BACKCHANNEL_NO_REPLY';
  decision_badge?: string;
}
export interface TriggerLogEntry {
  turn_index: number;
  sequence_id: number;
  trigger: TurnTrigger;
  confidence: number;
  transcript: string;
  timestamp_iso: string;
}

export interface NextMovePrediction {
  broker_likely: string;
  preloaded_reply: string;
  badge: string;
}

export type CallOutcome =
  | 'BOOKED'
  | 'CALLBACK'
  | 'SEND_INFO'
  | 'BACKUP'
  | 'NOT_FIT'
  | 'WALKED_AWAY'
  | 'FELL_OFF'
  | 'NO_ANSWER'
  | 'IN_PROGRESS'
  | 'PROBLEM_RESOLVED'
  | 'DELAY_UPDATED'
  | 'LOAD_RECOVERED'
  | 'EMERGENCY_911_DISPATCHED'
  | 'ACCIDENT_INCIDENT'
  | 'CARGO_THEFT_HOLD'
  | 'REEFER_SPOILAGE_RISK'
  | 'LOAD_REJECTED'
  | 'TONU_CLAIMED'
  | 'ABANDONED_TOWED'
  | 'MEDICAL_EMERGENCY'
  | 'HAZMAT_INCIDENT'
  | 'SEVERE_WEATHER_HOLD'
  | 'PAPERWORK_PENDING'
  | 'FALSE_ALARM_RESOLVED';

export const EMERGENCY_OUTCOMES: ReadonlySet<CallOutcome> = new Set([
  'EMERGENCY_911_DISPATCHED',
  'ACCIDENT_INCIDENT',
  'CARGO_THEFT_HOLD',
  'REEFER_SPOILAGE_RISK',
  'LOAD_REJECTED',
  'TONU_CLAIMED',
  'ABANDONED_TOWED',
  'MEDICAL_EMERGENCY',
  'HAZMAT_INCIDENT',
  'SEVERE_WEATHER_HOLD',
  'FALSE_ALARM_RESOLVED',
]);

export interface EquipmentRule {
  label: string;
  basis?: 'all_in' | 'linehaul';
  linehaul_avg?: number;
  all_in_avg?: number;
  market_low: number;
  market_high: number;
  verdict_bands: {
    good_min: number;
    fair_min: number;
    low_below: number;
  };
  default_walk_away_floor_rpm: number;
  target_counter_1_rpm: number;
}

export interface LaneFloorOverride {
  id: string;
  origin_region?: string;
  dest_tier?: ReloadTier;
  equipment: EquipmentKey;
  walk_away_floor_rpm: number;
  note: string;
}

export interface RateConfig {
  version: string;
  week_label?: string;
  basis?: 'all_in' | 'linehaul';
  updated_at: string;
  stale_after_days?: number;
  currency: string;
  atri_cost_model?: {
    atri_ex_fuel_cpm: number;
    diesel_price_per_gal: number;
    fleet_mpg: number;
    repriced_operating_cpm: number;
    default_deadhead_pct: number;
  };
  short_haul?: {
    max_miles: number;
    day_floor_usd: number;
    day_target_usd: number;
    market_cap_pct: number;
  };
  negotiation_rules: {
    max_counters: number;
    round_to_nearest: number;
    avoid_trailing_00?: boolean;
    win_win_cap_above_market_top_pct: number;
    max_above_posted_pct?: number;
    counter1_min_bump_pct?: number;
    counter1_default_bump_pct?: number;
    counter1_max_bump_pct?: number;
    concession_max_pcts?: number[];
    require_chip_for_concession?: boolean;
    posted_old_hours_threshold?: number;
    deadhead_cost_per_mile: number;
    dead_area_penalty_pct: number;
    dead_area_extra_exit_miles_default: number;
  };
  accessorial_terms: {
    detention_rate_per_hour_min: number;
    detention_rate_per_hour_max: number;
    detention_free_hours: number;
    tonu_min: number;
    tonu_max: number;
    layover_per_day_min: number;
    layover_per_day_max: number;
    lumper_policy: string;
  };
  equipment: Record<EquipmentKey, EquipmentRule>;
  lane_floor_overrides: LaneFloorOverride[];
}

export interface MarketEntry {
  id: string;
  city: string;
  state: string;
  region?: string;
  tz: string;
  tz_label: string;
  aliases: string[];
  lat: number;
  lon: number;
  reload_score: number;
  tier: ReloadTier;
  market_color?: MarketColor;
  avg_exit_deadhead_miles: number;
  expected_reload_rev?: number;
  seasonal_override?: {
    months: number[];
    equipment: EquipmentKey[];
    reload_score: number;
    tier: ReloadTier;
    avg_exit_deadhead_miles: number;
    note: string;
  };
  reason_ur: string;
}

export interface LocationsData {
  version: string;
  reload_tiers: Record<ReloadTier, { min_score: number; badge: string; extra_exit_deadhead_miles: number }>;
  markets: MarketEntry[];
  state_timezones: Record<string, string>;
}

export interface CarrierProfile {
  id: string;
  label: string;
  carrier_name: string;
  mc_number: string;
  dot_number: string;
  driver_name: string;
  driver_phone: string;
  truck_number: string;
  trailer_number: string;
  equipment: EquipmentKey;
  trailer_length_ft: number;
  current_city: string;
  dispatch_email: string;
  dispatch_phone: string;
  w9_legal_name?: string;
  safety_rating?: string;
  authority_age_days?: number | null;
  insurance_auto_liability?: string;
  insurance_cargo?: string;
  factoring_company?: string;
  eld_provider?: string;
  tracking_capable?: boolean;
  fmcsa_phone_verified?: boolean;
  short_haul_day_floor?: number | null;
  cpm_override?: number | null;
  signed_dispatch_agreement?: boolean;
  variable_cpm?: number | null;
  day_rate_target?: number | null;
  max_payload_lbs?: number | null;
  tarp_equipped?: boolean;
  home_base_city?: string;
  home_time_rule?: string;
  no_go_states?: string[];
  max_deadhead_pct?: number | null;
  min_detention_per_hr?: number | null;
  min_tonu?: number | null;
  min_layover_per_day?: number | null;
  factoring_noa_active?: boolean;
  factoring_remit_to?: string;
}

export interface DispatcherProfile {
  name: string;
  company: string;
  website: string;
  based_in: string;
  phone_service: string;
  working_hours: string;
  honesty_line: string;
  relationship_rule: string;
  english_note_internal_only: string;
  fee_rule: {
    flat_weekly_usd: number;
    billing_schedule: string;
    active_week_rule: string;
    zero_loads_rule: string;
  };
}

export interface CarrierProfilesStore {
  active_profile_id: string;
  dispatcher?: DispatcherProfile;
  profiles: CarrierProfile[];
}

export interface RateEvaluation {
  headline_rpm: number;
  effective_round_trip_rpm: number;
  verdict: RateVerdict;
  basis: 'all_in' | 'linehaul';
  market_color: MarketColor;
  is_short_haul: boolean;
  day_floor_usd: number;
  red_round_trip_target: number | null;
  expected_reload_rev: number;
  below_red_round_trip_target: boolean;
  carrier_decision_flag: string | null;
  loaded_floor_rpm: number;
  deadhead_to_pickup: number;
  exit_deadhead_miles: number;
  total_trip_miles: number;
  hard_floor_rpm: number;
  hard_floor_total: number;
  counter_1_total: number;
  counter_1_rpm: number;
  counter_2_total: number;
  counter_2_rpm: number;
  counter_3_total: number;
  counter_3_rpm: number;
  below_floor: boolean;
  below_cap_floor_gap: boolean;
  is_escape_load: boolean;
  posted_old_leverage: boolean;
  extra_stops?: number;
  weight_fuel_premium_usd?: number;
  stop_off_premium_usd?: number;
  is_cheap_backhaul?: boolean;
  exit_deadhead_cost_usd?: number;
  hard_refuse_reasons?: string[];
  is_estimate?: boolean;
  estimate_reasons?: string[];
}

export interface CallFacts {
  call_mode: CallMode;
  broker_tone: BrokerTone;
  broker_name: string;
  broker_company: string;
  origin_text: string;
  origin_market: MarketEntry | null;
  destination_text: string;
  destination_market: MarketEntry | null;
  equipment: EquipmentKey;
  loaded_miles: number | null;
  deadhead_miles: number | null;
  weight_lbs?: number | null;
  posted_hours_ago?: number | null;
  truck_in_dead_zone?: boolean;
  broker_offer_total: number | null;
  initial_offer_total: number | null;
  agreed_rate_total: number | null;
  target_counter_total: number | null;
  last_counter_sent?: number | null;
  broker_moved_since_counter?: boolean;
  counters_made: number;
  chips_traded?: string[];
  appointment_type?: string | null;
  pre_confirm?: PreConfirmChecklist;
  mc_asked_not_given?: boolean;
  email_requested?: boolean;
  goodbye_heard?: boolean;
  rate_jump_unconfirmed?: boolean;
  last_rate_jump_warning?: string | null;
  pickup_time_raw: string;
  pickup_time_us: string;
  pickup_time_pkt: string;
  pickup_tz_label: string;
  pickup_tz_iana: string;
  tz_confirmed: boolean;
  readback_sent: boolean;
  readback_confirmed: boolean;
  broker_accepted: boolean;
  delivery_time_raw: string;
  delivery_time_us: string;
  delivery_tz_iana?: string;
  delivery_tz_label?: string;
  accessorial_notes: string[];
  callback_requested_text: string;
  carrier_lead_name?: string;
  carrier_lead_company?: string;
  carrier_trucks_count?: number | null;
  carrier_home_base?: string;
  carrier_fee_discussed?: string;
  carrier_objections?: string[];
  carrier_preferences?: string[];
  equipment_list?: Array<{ equipment: string; count?: number | null }>;
  carrier_send_info_requested?: boolean;
  carrier_sms_permission?: boolean;
  carrier_trial_agreed?: boolean;
  problem_kind?: ProblemKind | null;
  emergency_kind?: EmergencyKind | null;
  /** Highest-priority kinds seen all call, for the final report outcome.
   *  Live problem_kind/emergency_kind track the latest turn so replies
   *  address the newest issue; these never downgrade (reefer spoilage
   *  stays the report outcome even if HOS/delay is mentioned later). */
  report_problem_kind?: ProblemKind | null;
  report_emergency_kind?: EmergencyKind | null;
  reefer_spoilage_risk?: boolean;
  broker_problem_kind?: BrokerProblemKind | null;
  load_number?: string;
  problem_location?: string;
  problem_time_us?: string;
  problem_time_pkt?: string;
  safety_911_checked?: boolean;
  broker_notified?: boolean;
  carrier_decision?: string;
  next_update_time?: string;
  written_notice_reminder?: boolean;
  cargo_damage_noted?: boolean;
  extra_stops?: number;
  needs_tarp?: boolean;
  load_notes?: string[];
  is_estimate?: boolean;
  estimate_reasons?: string[];
  refused_reason_codes?: string[];
  followup_opted_out?: boolean;
  /** Broker explicitly committed to a rate/deal (never inferred from an
   *  email request, setup-packet request, or goodbye alone). */
  explicit_acceptance?: boolean;
  /** Acceptance conditioned on paperwork/setup being clean: pending,
   *  never BOOKED until the condition is confirmed resolved. */
  conditional_acceptance?: boolean;
  load_covered?: boolean;
  paperwork_topic?: PaperworkTopic | null;
  paperwork_unresolved?: boolean;
  false_alarm_resolved?: boolean;
  accessorial_downgrade_flag?: string | null;
  callback_due_text?: string;
}

export interface ProblemReportDetails {
  category: 'PROBLEM' | 'EMERGENCY';
  problem_type: string;
  load_number: string;
  exact_location: string;
  time_us: string;
  time_pkt: string;
  safety_911_checked?: boolean;
  broker_notified: boolean;
  carrier_decision: string;
  next_update_time: string;
  written_notice_reminder?: boolean;
  cargo_damage_noted?: boolean;
}

export interface RefusedLoadEntry {
  id: string;
  timestamp_iso: string;
  call_id: string;
  lane: string;
  equipment: EquipmentKey;
  loaded_miles: number | null;
  offered_total: number | null;
  effective_rpm: number | null;
  reason_codes: string[];
  reason_summary: string;
  is_estimate: boolean;
}

export interface CarrierReportDetails {
  carrier_name: string;
  owner_name: string;
  trucks: number | null;
  equipment: EquipmentKey;
  equipment_label?: string;
  equipment_list?: Array<{ equipment: string; count?: number | null }>;
  home_base: string;
  fee_discussed: string;
  objections: string[];
  preferences?: string[];
  next_step: string;
  send_info_requested?: boolean;
}

export interface CallReport {
  id: string;
  build_id?: string;
  call_mode?: CallMode;
  broker_tone?: BrokerTone;
  market_color?: MarketColor;
  carrier_decision_flag?: string | null;
  chips_secured?: string[];
  appointment_type?: string | null;
  broker_name: string;
  broker_company: string;
  started_at_iso: string;
  started_at_pkt: string;
  started_at_us: string;
  us_timezone: string;
  origin: string;
  destination: string;
  loaded_miles: number | null;
  deadhead_miles: number | null;
  rate_offered_initial: number | null;
  rate_agreed: number | null;
  rate_per_mile: number | null;
  equipment: EquipmentKey;
  equipment_label?: string;
  pickup_datetime_us: string;
  pickup_datetime_pkt: string;
  delivery_datetime_us: string;
  detention_lumper_tonu_notes: string[];
  outcome: CallOutcome;
  rate_con_received: boolean;
  next_action: string;
  carrier_report?: CarrierReportDetails;
  problem_report?: ProblemReportDetails;
  is_estimate?: boolean;
  estimate_reasons?: string[];
  refused_reason_codes?: string[];
  driver_email_draft: string;
  transcript_lines: string[];
  flux_triggers?: TriggerLogEntry[];
  turn_timeline?: TurnTimelineEntry[];
}

export interface CallbackReminder {
  id: string;
  call_id: string;
  broker_name: string;
  broker_company: string;
  lane: string;
  due_note: string;
  due_us_time: string;
  due_pkt_time: string;
  status: 'PENDING' | 'DONE';
  created_at_iso: string;
}

export interface CarrierFollowUpRecord {
  id: string;
  call_id: string;
  carrier_name: string;
  owner_name: string;
  objection_topic?: string;
  sms_permission: boolean;
  trial_agreed: boolean;
  cadence_day: 0 | 1 | 2 | 3 | 4 | 7 | 14 | 30;
  next_touch_date: string;
  status: 'ACTIVE' | 'CONVERTED' | 'PAUSED' | 'OPTED_OUT';
  opted_out?: boolean;
  notes: string;
  created_at_iso: string;
}

export interface EffortLogEntry {
  id: string;
  timestamp_iso: string;
  category: 'CALL_MADE' | 'BID_PLACED' | 'RELOAD_PLANNED' | 'DETENTION_FOUGHT' | 'CHECKIN';
  note: string;
  carrier_id?: string;
}

export interface WeeklyScorecard {
  week_label: string;
  calls_total: number;
  booked_count: number;
  bid_to_book_pct: number;
  gross_revenue: number;
  total_loaded_miles: number;
  total_deadhead_miles: number;
  deadhead_pct: number;
  all_in_rpm: number;
  accessorials_won_count: number;
  fee_usd: number;
  fee_pct_of_gross: number;
  effort_count: number;
  net_revenue: number;
  effective_rpm: number;
  refused_loads_count: number;
  fee_status: string;
}

export interface CopilotDirective {
  session_id: string;
  call_mode?: CallMode;
  broker_tone?: BrokerTone;
  market_color?: MarketColor;
  silence_banner?: string | null;
  carrier_decision_flag?: string | null;
  is_estimate?: boolean;
  estimate_reasons?: string[];
  hard_refuse_reasons?: string[];
  written_notice_reminder?: string | null;
  bona_fide_stall_flag?: string | null;
  rate_config_meta?: {
    week_label: string;
    updated_at: string;
    basis: 'all_in' | 'linehaul';
    is_stale: boolean;
    age_days: number;
  };
  pre_confirm_checklist?: PreConfirmChecklist;
  turn_index: number;
  sequence_id: number;
  stage: CallStage;
  say_this: string;
  backup_line?: string;
  why_ur: string;
  decision_badge: string;
  next_predictions?: NextMovePrediction[];
  board_status?: {
    known_slots: string[];
    missing_slots: string[];
    mc_state: 'GIVEN' | 'EMPTY_ASKED' | 'PENDING';
    email_placeholder_warning: string | null;
    rate_jump_warning?: string | null;
    turn_trigger?: string;
  };
  rate_badge: {
    rpm: number;
    effective_rpm: number;
    verdict: RateVerdict;
    basis?: 'all_in' | 'linehaul';
    market_color?: MarketColor;
    is_short_haul?: boolean;
    round_trip_target?: number | null;
    offered_total: number;
    loaded_miles: number;
    deadhead_miles: number;
    floor_total: number;
  } | null;
  dead_area_warning: string | null;
  tz_display: {
    us: string;
    pkt: string;
    confirmed: boolean;
  } | null;
  broker_memory_banner: string | null;
  missing_profile_flag: string | null;
  accessorial_alert: string | null;
  callback_logged: CallbackReminder | null;
  facts: {
    origin: string;
    destination: string;
    equipment: EquipmentKey;
    loaded_miles: number | null;
    deadhead_miles: number;
    broker_offer: number | null;
    target_counter: number | null;
    floor_total: number | null;
    broker_name: string;
    broker_company: string;
    equipment_label?: string;
    carrier_trucks_count?: number | null;
    carrier_preferences?: string[];
  };
  path_type: 'FAST_PATH' | 'AI_PATH' | 'OFFLINE_FALLBACK';
  latency_ms: number;
  streaming: boolean;
  offline_mode: boolean;
  offline_reason: string | null;
  last_transcript: string;
}

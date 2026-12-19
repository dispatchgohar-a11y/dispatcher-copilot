import React, { useEffect, useState } from 'react';
import { Copy, FileText, Plus, Save, Truck, UserCheck } from 'lucide-react';
import type { CarrierProfile, CarrierProfilesStore, EquipmentKey, RateConfig } from '../types';

interface ProfileConfigScreenProps {
  profileStore: CarrierProfilesStore;
  rateConfig: RateConfig;
  onSaveProfiles: (next: CarrierProfilesStore) => Promise<void>;
  onSaveRates: (next: RateConfig) => Promise<void>;
}

export const ProfileConfigScreen: React.FC<ProfileConfigScreenProps> = ({
  profileStore,
  rateConfig,
  onSaveProfiles,
  onSaveRates,
}) => {
  const [profiles, setProfiles] = useState<CarrierProfilesStore>(profileStore);
  const [rates, setRates] = useState<RateConfig>(rateConfig);
  const [savedMsg, setSavedMsg] = useState<string | null>(null);
  const [agreementText, setAgreementText] = useState<string>('');
  const [copiedAgreement, setCopiedAgreement] = useState(false);

  useEffect(() => {
    fetch('/api/agreement')
      .then((r) => (r.ok ? r.text() : ''))
      .then((txt) => {
        if (txt) setAgreementText(txt);
      })
      .catch(() => {});
  }, []);

  const copyAgreement = async () => {
    try {
      await navigator.clipboard.writeText(agreementText);
      setCopiedAgreement(true);
      setTimeout(() => setCopiedAgreement(false), 2000);
    } catch {
      // ignore
    }
  };

  const active =
    profiles.profiles.find((p) => p.id === profiles.active_profile_id) || profiles.profiles[0];

  const updateActive = (patch: Partial<CarrierProfile>) => {
    setProfiles((prev) => ({
      ...prev,
      profiles: prev.profiles.map((p) => (p.id === active.id ? { ...p, ...patch } : p)),
    }));
  };

  const addTruckProfile = () => {
    const idx = profiles.profiles.length + 1;
    const newId = `truck-${Date.now()}`;
    const nextProf: CarrierProfile = {
      ...active,
      id: newId,
      label: `Truck ${idx}`,
      truck_number: '',
      trailer_number: '',
      driver_name: '',
      driver_phone: '',
    };
    setProfiles((prev) => ({
      ...prev,
      active_profile_id: newId,
      profiles: [...prev.profiles, nextProf],
    }));
  };

  const handleSaveAll = async (e: React.FormEvent) => {
    e.preventDefault();
    await onSaveProfiles(profiles);
    await onSaveRates(rates);
    setSavedMsg('Saved locally to data/*.json!');
    setTimeout(() => setSavedMsg(null), 2500);
  };

  return (
    <form onSubmit={handleSaveAll} className="mx-auto flex w-full max-w-4xl flex-col gap-6 px-4 py-5">
      {/* Carrier & Truck Profile Switcher */}
      <section className="rounded-2xl border border-slate-800 bg-slate-900/80 p-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h2 className="flex items-center gap-2 text-lg font-bold text-slate-100">
            <Truck className="h-5 w-5 text-emerald-400" />
            Carrier &amp; Truck Profile (Never Invents Empty Fields)
          </h2>
          <div className="flex flex-wrap items-center gap-2">
            <select
              value={profiles.active_profile_id}
              onChange={(e) =>
                setProfiles((p) => ({ ...p, active_profile_id: e.target.value }))
              }
              className="min-h-[44px] rounded-lg border border-slate-700 bg-slate-950 px-3 text-sm text-slate-100"
            >
              {profiles.profiles.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.label} ({p.carrier_name || 'No carrier set'})
                </option>
              ))}
            </select>
            <button
              type="button"
              onClick={addTruckProfile}
              className="flex min-h-[44px] cursor-pointer items-center gap-1 rounded-lg border border-slate-700 bg-slate-800 px-3 text-xs font-bold text-slate-200 hover:bg-slate-700"
            >
              <Plus className="h-4 w-4" />
              Add Truck
            </button>
          </div>
        </div>

        <div className="mt-4 grid grid-cols-1 gap-3 sm:grid-cols-2">
          {(
            [
              ['label', 'Profile Label'],
              ['carrier_name', 'Carrier / Company Name'],
              ['mc_number', 'MC Number'],
              ['dot_number', 'DOT Number'],
              ['driver_name', 'Driver Name'],
              ['driver_phone', 'Driver Phone'],
              ['truck_number', 'Truck #'],
              ['trailer_number', 'Trailer #'],
              ['current_city', 'Current Truck City (for Deadhead)'],
              ['dispatch_email', 'Dispatch / Rate Con Email'],
              ['dispatch_phone', 'Dispatch Phone'],
              ['w9_legal_name', 'W-9 / COI / FMCSA Exact Legal Name'],
              ['insurance_auto_liability', 'Auto Liability Limit (e.g. $1,000,000)'],
              ['insurance_cargo', 'Cargo Insurance Limit (e.g. $100,000)'],
              ['safety_rating', 'FMCSA Safety Rating (e.g. Satisfactory)'],
              ['authority_age_days', 'MC Authority Age (Days)'],
              ['factoring_company', 'Factoring Company (empty = stall)'],
              ['factoring_remit_to', 'Factoring Remit-To Name/Address'],
              ['eld_provider', 'ELD Provider (link only, no password)'],
              ['short_haul_day_floor', 'Short-Haul (<300 mi) Day Floor ($)'],
              ['day_rate_target', 'Day-Rate Target ($)'],
              ['cpm_override', 'Operating CPM Override ($/mi)'],
              ['variable_cpm', 'Variable CPM for Cheap Backhaul ($/mi)'],
              ['max_payload_lbs', 'Max Payload (lbs)'],
              ['max_deadhead_pct', 'Max Deadhead %'],
              ['home_base_city', 'Home Base City'],
              ['home_time_rule', 'Home-Time Rule'],
              ['min_detention_per_hr', 'Min Detention ($/hr)'],
              ['min_tonu', 'Min TONU ($)'],
              ['min_layover_per_day', 'Min Layover ($/day)'],
            ] as Array<[keyof CarrierProfile, string]>
          ).map(([field, label]) => {
            const isNum = [
              'authority_age_days',
              'short_haul_day_floor',
              'day_rate_target',
              'cpm_override',
              'variable_cpm',
              'max_payload_lbs',
              'max_deadhead_pct',
              'min_detention_per_hr',
              'min_tonu',
              'min_layover_per_day',
            ].includes(String(field));
            return (
              <label key={field} className="flex flex-col gap-1 text-xs font-semibold text-slate-300">
                {label}
                <input
                  type={isNum ? 'number' : 'text'}
                  step={field === 'cpm_override' || field === 'variable_cpm' ? '0.01' : undefined}
                  value={active[field] === null || active[field] === undefined ? '' : String(active[field])}
                  onChange={(e) => {
                    const val = e.target.value;
                    if (isNum) {
                      updateActive({ [field]: val === '' ? null : Number(val) });
                    } else {
                      updateActive({ [field]: val });
                    }
                  }}
                  className="min-h-[44px] rounded-lg border border-slate-700 bg-slate-950 px-3 text-sm font-normal text-slate-100 focus:border-emerald-400 focus:outline-none"
                />
              </label>
            );
          })}

          <label className="flex flex-col gap-1 text-xs font-semibold text-slate-300">
            No-Go States (comma-separated, e.g. CA,NY)
            <input
              type="text"
              value={(active.no_go_states || []).join(', ')}
              onChange={(e) =>
                updateActive({
                  no_go_states: e.target.value
                    .split(',')
                    .map((s) => s.trim().toUpperCase())
                    .filter(Boolean),
                })
              }
              className="min-h-[44px] rounded-lg border border-slate-700 bg-slate-950 px-3 text-sm font-normal text-slate-100 focus:border-emerald-400 focus:outline-none"
            />
          </label>

          <label className="flex min-h-[44px] cursor-pointer items-center gap-2 rounded-lg border border-slate-700 bg-slate-950 px-3 text-xs font-semibold text-slate-200">
            <input
              type="checkbox"
              checked={Boolean(active.signed_dispatch_agreement)}
              onChange={(e) => updateActive({ signed_dispatch_agreement: e.target.checked })}
              className="h-5 w-5 accent-emerald-500"
            />
            Signed Dispatch Agreement (Required to Book Loads)
          </label>

          <label className="flex min-h-[44px] cursor-pointer items-center gap-2 rounded-lg border border-slate-700 bg-slate-950 px-3 text-xs font-semibold text-slate-200">
            <input
              type="checkbox"
              checked={Boolean(active.tarp_equipped)}
              onChange={(e) => updateActive({ tarp_equipped: e.target.checked })}
              className="h-5 w-5 accent-emerald-500"
            />
            Tarp Equipped (Flatbed)
          </label>

          <label className="flex min-h-[44px] cursor-pointer items-center gap-2 rounded-lg border border-slate-700 bg-slate-950 px-3 text-xs font-semibold text-slate-200">
            <input
              type="checkbox"
              checked={Boolean(active.factoring_noa_active)}
              onChange={(e) => updateActive({ factoring_noa_active: e.target.checked })}
              className="h-5 w-5 accent-emerald-500"
            />
            Factoring NOA Active
          </label>

          <label className="flex flex-col gap-1 text-xs font-semibold text-slate-300">
            Default Equipment
            <select
              value={active.equipment}
              onChange={(e) => updateActive({ equipment: e.target.value as EquipmentKey })}
              className="min-h-[44px] rounded-lg border border-slate-700 bg-slate-950 px-3 text-sm font-normal text-slate-100"
            >
              <option value="dry_van">Dry Van</option>
              <option value="reefer">Reefer</option>
              <option value="flatbed">Flatbed</option>
            </select>
          </label>
        </div>
      </section>

      {/* Weekly Editable DAT Benchmark Rate Config */}
      <section className="rounded-2xl border border-slate-800 bg-slate-900/80 p-5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-lg font-bold text-slate-100">
            Weekly Benchmark Rates &amp; Hard Walk-Away Floors (DAT Local Config)
          </h2>
          <span className="rounded-full border border-emerald-500/40 bg-emerald-500/10 px-3 py-1 text-xs font-bold text-emerald-200">
            Basis: {(rates.basis || 'all_in').toUpperCase().replace('_', '-')} · Updated: {rates.updated_at}
          </span>
        </div>
        <p className="mt-1 text-xs text-slate-300">
          Update weekly outside calls from DAT spot ({rates.week_label || 'Weekly'}). Brokers quote ALL-IN — never compare to linehaul alone!
        </p>
        <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2">
          <label className="flex flex-col gap-1 text-xs font-semibold text-slate-300">
            DAT Week Label
            <input
              type="text"
              value={rates.week_label || ''}
              onChange={(e) => setRates((prev) => ({ ...prev, week_label: e.target.value }))}
              className="min-h-[44px] rounded-lg border border-slate-700 bg-slate-950 px-3 text-sm font-normal text-slate-100"
            />
          </label>
          <label className="flex flex-col gap-1 text-xs font-semibold text-slate-300">
            Diesel ($/gal · ATRI Reprice)
            <input
              type="number"
              step="0.01"
              value={rates.atri_cost_model?.diesel_price_per_gal ?? 5.29}
              onChange={(e) => {
                const diesel = Number(e.target.value);
                setRates((prev) => ({
                  ...prev,
                  atri_cost_model: {
                    atri_ex_fuel_cpm: prev.atri_cost_model?.atri_ex_fuel_cpm ?? 1.854,
                    diesel_price_per_gal: diesel,
                    fleet_mpg: prev.atri_cost_model?.fleet_mpg ?? 6.2,
                    repriced_operating_cpm: prev.atri_cost_model?.repriced_operating_cpm ?? 2.57,
                    default_deadhead_pct: prev.atri_cost_model?.default_deadhead_pct ?? 0.1,
                  },
                }));
              }}
              className="min-h-[44px] rounded-lg border border-slate-700 bg-slate-950 px-3 text-sm font-normal text-slate-100"
            />
          </label>
        </div>
        <div className="mt-4 grid grid-cols-1 gap-4 sm:grid-cols-3">
          {(['dry_van', 'reefer', 'flatbed'] as EquipmentKey[]).map((eq) => {
            const r = rates.equipment[eq];
            return (
              <div key={eq} className="rounded-xl border border-slate-800 bg-slate-950/60 p-3.5">
                <div className="mb-2 flex items-center justify-between">
                  <span className="font-bold text-emerald-300">{r.label}</span>
                  <span className="text-[11px] font-semibold text-slate-400">
                    LH ${r.linehaul_avg?.toFixed(2) ?? '—'} · All-In ${r.all_in_avg?.toFixed(2) ?? r.market_high.toFixed(2)}
                  </span>
                </div>
                <div className="space-y-2 text-xs">
                  <label className="flex flex-col gap-1 text-slate-300">
                    DAT All-In Avg ($/mi)
                    <input
                      type="number"
                      step="0.01"
                      value={r.all_in_avg ?? r.market_high}
                      onChange={(e) => {
                        const val = Number(e.target.value);
                        setRates((prev) => ({
                          ...prev,
                          equipment: {
                            ...prev.equipment,
                            [eq]: { ...prev.equipment[eq], all_in_avg: val },
                          },
                        }));
                      }}
                      className="min-h-[44px] rounded border border-slate-700 bg-slate-900 px-2.5 text-sm text-slate-100"
                    />
                  </label>
                  <label className="flex flex-col gap-1 text-slate-300">
                    Market Low ($/mi)
                    <input
                      type="number"
                      step="0.01"
                      value={r.market_low}
                      onChange={(e) => {
                        const val = Number(e.target.value);
                        setRates((prev) => ({
                          ...prev,
                          equipment: {
                            ...prev.equipment,
                            [eq]: {
                              ...prev.equipment[eq],
                              market_low: val,
                              verdict_bands: { ...prev.equipment[eq].verdict_bands, fair_min: val, low_below: val },
                            },
                          },
                        }));
                      }}
                      className="min-h-[44px] rounded border border-slate-700 bg-slate-900 px-2.5 text-sm text-slate-100"
                    />
                  </label>
                  <label className="flex flex-col gap-1 text-slate-300">
                    Market High ($/mi)
                    <input
                      type="number"
                      step="0.01"
                      value={r.market_high}
                      onChange={(e) => {
                        const val = Number(e.target.value);
                        setRates((prev) => ({
                          ...prev,
                          equipment: {
                            ...prev.equipment,
                            [eq]: {
                              ...prev.equipment[eq],
                              market_high: val,
                              verdict_bands: {
                                ...prev.equipment[eq].verdict_bands,
                                good_min: Math.round((val + 0.01) * 100) / 100,
                              },
                            },
                          },
                        }));
                      }}
                      className="min-h-[44px] rounded border border-slate-700 bg-slate-900 px-2.5 text-sm text-slate-100"
                    />
                  </label>
                  <label className="flex flex-col gap-1 text-rose-200">
                    Hard Walk-Away Floor ($/mi)
                    <input
                      type="number"
                      step="0.01"
                      value={r.default_walk_away_floor_rpm}
                      onChange={(e) => {
                        const val = Number(e.target.value);
                        setRates((prev) => ({
                          ...prev,
                          equipment: {
                            ...prev.equipment,
                            [eq]: { ...prev.equipment[eq], default_walk_away_floor_rpm: val },
                          },
                        }));
                      }}
                      className="min-h-[44px] rounded border border-rose-500/40 bg-slate-900 px-2.5 text-sm text-slate-100"
                    />
                  </label>
                </div>
              </div>
            );
          })}
        </div>
      </section>

      <div className="flex items-center justify-between gap-3">
        {savedMsg ? (
          <span className="text-sm font-bold text-emerald-300">{savedMsg}</span>
        ) : (
          <span className="text-xs text-slate-400">Stored locally only (Privacy Safe)</span>
        )}
        <button
          type="submit"
          className="flex min-h-[44px] cursor-pointer items-center gap-2 rounded-xl bg-emerald-500 px-6 py-2.5 text-sm font-extrabold text-slate-950 hover:bg-emerald-400"
        >
          <Save className="h-4 w-4" />
          Save Profiles &amp; Rates
        </button>
      </div>

      {/* Dispatcher Profile & Carrier Agreement */}
      {profiles.dispatcher && (
        <section className="rounded-2xl border border-slate-800 bg-slate-900/80 p-5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="flex items-center gap-2 text-lg font-bold text-emerald-300">
              <UserCheck className="h-5 w-5" />
              Dispatcher Profile: {profiles.dispatcher.name} · {profiles.dispatcher.company}
              {profiles.dispatcher.website ? ` (${profiles.dispatcher.website})` : ''}
            </h2>
            <span className="rounded-full border border-emerald-500/40 bg-emerald-500/10 px-3 py-1 text-xs font-semibold text-emerald-200">
              {profiles.dispatcher.based_in} · {profiles.dispatcher.working_hours}
            </span>
          </div>

          <div className="mt-3 grid grid-cols-1 gap-3 text-xs sm:grid-cols-2">
            <div className="rounded-xl border border-slate-800 bg-slate-950/60 p-3 text-slate-200">
              <div className="font-bold text-slate-100">Honesty &amp; Location Line</div>
              <p className="mt-1 text-emerald-300">&ldquo;{profiles.dispatcher.honesty_line}&rdquo;</p>
              <div className="mt-2 font-bold text-slate-100">Relationship &amp; Style Rule</div>
              <p className="mt-1 text-slate-300">{profiles.dispatcher.relationship_rule}</p>
            </div>

            <div className="rounded-xl border border-slate-800 bg-slate-950/60 p-3 text-slate-200">
              <div className="font-bold text-amber-300">
                Dispatch Fee Rule: ${profiles.dispatcher.fee_rule.flat_weekly_usd}/truck/week
              </div>
              <ul className="mt-1 list-inside list-disc space-y-1 text-slate-300">
                <li>{profiles.dispatcher.fee_rule.billing_schedule}</li>
                <li>{profiles.dispatcher.fee_rule.active_week_rule}</li>
                <li>{profiles.dispatcher.fee_rule.zero_loads_rule}</li>
              </ul>
            </div>
          </div>

          {agreementText && (
            <div className="mt-4">
              <div className="mb-1.5 flex items-center justify-between">
                <span className="flex items-center gap-1.5 text-xs font-bold uppercase text-slate-300">
                  <FileText className="h-4 w-4 text-emerald-400" />
                  Carrier Dispatch Agreement (Ready to Copy)
                </span>
                <button
                  type="button"
                  onClick={() => void copyAgreement()}
                  className="flex min-h-[44px] cursor-pointer items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-800 px-3 py-1.5 text-xs font-bold text-slate-100 hover:bg-slate-700"
                >
                  <Copy className="h-3.5 w-3.5" />
                  {copiedAgreement ? 'Agreement Copied!' : 'Copy Agreement'}
                </button>
              </div>
              <pre className="max-h-52 overflow-auto rounded-lg border border-slate-800 bg-slate-950 p-3 font-mono text-xs text-slate-200 whitespace-pre-wrap">
                {agreementText}
              </pre>
            </div>
          )}
        </section>
      )}
    </form>
  );
};

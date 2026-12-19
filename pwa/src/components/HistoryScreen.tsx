import React, { useState } from 'react';
import { BellRing, Check, Copy, Download, Search, TrendingUp, Users } from 'lucide-react';
import type {
  CallbackReminder,
  CallReport,
  CarrierFollowUpRecord,
  EffortLogEntry,
  RefusedLoadEntry,
  WeeklyScorecard,
} from '../types';
import { buildReadableText } from './PostCallModal';

interface HistoryScreenProps {
  calls: CallReport[];
  callbacks: CallbackReminder[];
  carrierLeads?: CarrierFollowUpRecord[];
  effortLog?: EffortLogEntry[];
  refusedLoads?: RefusedLoadEntry[];
  weeklyScorecard?: WeeklyScorecard | null;
  onAddEffort?: (entry: { category: EffortLogEntry['category']; note: string }) => Promise<void>;
  onOptOutLead?: (id: string) => Promise<void>;
  onSelectCall: (r: CallReport) => void;
  onToggleCallback: (id: string, status: 'PENDING' | 'DONE') => Promise<void>;
}

export const HistoryScreen: React.FC<HistoryScreenProps> = ({
  calls,
  callbacks,
  carrierLeads = [],
  effortLog = [],
  refusedLoads = [],
  weeklyScorecard = null,
  onAddEffort,
  onOptOutLead,
  onSelectCall,
  onToggleCallback,
}) => {
  const [query, setQuery] = useState('');
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [effortNote, setEffortNote] = useState('');

  const filtered = calls.filter((c) => {
    const q = query.trim().toLowerCase();
    if (!q) return true;
    return [
      c.broker_name,
      c.broker_company,
      c.origin,
      c.destination,
      c.outcome,
      c.carrier_report?.carrier_name,
      c.carrier_report?.owner_name,
      c.carrier_report?.home_base,
    ]
      .filter(Boolean)
      .join(' ')
      .toLowerCase()
      .includes(q);
  });

  const handleCopy = async (r: CallReport) => {
    try {
      await navigator.clipboard.writeText(buildReadableText(r));
      setCopiedId(r.id);
      setTimeout(() => setCopiedId(null), 1500);
    } catch {
      // ignore
    }
  };

  return (
    <div className="mx-auto flex w-full max-w-4xl flex-col gap-6 px-4 py-5">
      {/* Friday Weekly Scorecard (Auto-computed from Call History) */}
      {weeklyScorecard && (
        <section data-testid="weekly-scorecard" className="rounded-2xl border border-emerald-500/30 bg-slate-900/80 p-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="flex items-center gap-2 text-lg font-bold text-emerald-300">
              <TrendingUp className="h-5 w-5" />
              Friday Carrier Scorecard ({weeklyScorecard.week_label})
            </h2>
            <span className="text-xs font-semibold text-slate-300">
              &ldquo;What can we improve next week?&rdquo;
            </span>
          </div>
          <div className="mt-3 grid grid-cols-2 gap-2.5 text-xs sm:grid-cols-3">
            <div className="rounded-xl border border-slate-800 bg-slate-950/60 p-3">
              <div className="text-slate-400">Gross / Net Revenue</div>
              <div className="mt-0.5 text-base font-extrabold text-emerald-300 whitespace-nowrap">
                ${weeklyScorecard.gross_revenue.toLocaleString()} / ${(weeklyScorecard.net_revenue ?? weeklyScorecard.gross_revenue).toLocaleString()}
              </div>
            </div>
            <div className="rounded-xl border border-slate-800 bg-slate-950/60 p-3">
              <div className="text-slate-400">Effective $/mi · DH%</div>
              <div className="mt-0.5 text-base font-extrabold text-slate-100 whitespace-nowrap">
                ${(weeklyScorecard.effective_rpm ?? weeklyScorecard.all_in_rpm).toFixed(2)} · {weeklyScorecard.deadhead_pct}%
              </div>
            </div>
            <div className="rounded-xl border border-slate-800 bg-slate-950/60 p-3">
              <div className="text-slate-400">Fee Status ($250/wk)</div>
              <div className="mt-0.5 text-sm font-extrabold text-amber-200 whitespace-nowrap">
                {weeklyScorecard.fee_status || `$${weeklyScorecard.fee_usd} (${weeklyScorecard.fee_pct_of_gross}%)`}
              </div>
            </div>
            <div className="rounded-xl border border-slate-800 bg-slate-950/60 p-3">
              <div className="text-slate-400">Bid-to-Book · Effort</div>
              <div className="mt-0.5 text-base font-extrabold text-sky-200 whitespace-nowrap">
                {weeklyScorecard.booked_count}/{weeklyScorecard.calls_total} ({weeklyScorecard.bid_to_book_pct}%) · {weeklyScorecard.effort_count}
              </div>
            </div>
            <div className="rounded-xl border border-slate-800 bg-slate-950/60 p-3">
              <div className="text-slate-400">Refused Loads</div>
              <div className="mt-0.5 text-base font-extrabold text-rose-300 whitespace-nowrap">
                {weeklyScorecard.refused_loads_count ?? refusedLoads.length} logged
              </div>
            </div>
            <div className="rounded-xl border border-slate-800 bg-slate-950/60 p-3">
              <div className="text-slate-400">Post-Good-Week Referral</div>
              <div className="mt-0.5 text-xs font-bold text-slate-200">
                Ask after profitable Friday check-in!
              </div>
            </div>
          </div>
        </section>
      )}

      {/* Carrier Sales Follow-Up Cadence (Day 0/1/2/4/7/14/30) & Effort Log */}
      <section className="rounded-2xl border border-slate-800 bg-slate-900/80 p-4">
        <h2 className="flex items-center gap-2 text-lg font-bold text-sky-300">
          <Users className="h-5 w-5" />
          Carrier Follow-Up Cadence ({carrierLeads.length}) &amp; Effort Log ({effortLog.length})
        </h2>
        {carrierLeads.length > 0 && (
          <div className="mt-3 space-y-2">
            {carrierLeads.slice(0, 5).map((lead) => (
              <div key={lead.id} className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-slate-800 bg-slate-950/60 px-3 py-2 text-xs">
                <div>
                  <span className="font-bold text-slate-100">{lead.owner_name} ({lead.carrier_name})</span>
                  <span className="ml-2 rounded bg-sky-500/20 px-1.5 py-0.5 font-bold text-sky-200">
                    Day {lead.cadence_day} · Next {lead.next_touch_date}
                  </span>
                </div>
                <div className="flex items-center gap-2">
                  <span className="text-slate-300">{lead.opted_out ? 'OPTED_OUT' : lead.status} · {lead.objection_topic || 'Follow-up'}</span>
                  {onOptOutLead && !lead.opted_out && lead.status !== 'OPTED_OUT' && (
                    <button
                      type="button"
                      onClick={() => void onOptOutLead(lead.id)}
                      className="min-h-[44px] cursor-pointer rounded-lg border border-rose-500/40 bg-rose-500/15 px-3 py-1 text-xs font-bold text-rose-200 hover:bg-rose-500/25"
                    >
                      Opt-Out Stop
                    </button>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}
        {onAddEffort && (
          <form
            className="mt-3 flex flex-wrap gap-2"
            onSubmit={async (e) => {
              e.preventDefault();
              if (!effortNote.trim()) return;
              await onAddEffort({ category: 'RELOAD_PLANNED', note: effortNote.trim() });
              setEffortNote('');
            }}
          >
            <input
              type="text"
              value={effortNote}
              onChange={(e) => setEffortNote(e.target.value)}
              placeholder="Log retention action (e.g. Wednesday warning, reload check, detention claim)..."
              className="min-h-[44px] min-w-0 flex-1 rounded-lg border border-slate-700 bg-slate-950 px-3 text-xs text-slate-100 placeholder-slate-400"
            />
            <button
              type="submit"
              className="min-h-[44px] cursor-pointer rounded-lg bg-sky-500 px-4 text-xs font-bold text-slate-950 hover:bg-sky-400"
            >
              Log Effort
            </button>
          </form>
        )}
      </section>

      {/* Follow-up / Callback Reminders */}
      <section className="rounded-2xl border border-slate-800 bg-slate-900/80 p-4">
        <h2 className="flex items-center gap-2 text-lg font-bold text-amber-300">
          <BellRing className="h-5 w-5" />
          Callback &amp; Follow-up Reminders ({callbacks.filter((c) => c.status === 'PENDING').length} pending)
        </h2>
        {callbacks.length === 0 ? (
          <p className="mt-2 text-sm text-slate-300">No callbacks scheduled yet.</p>
        ) : (
          <div className="mt-3 space-y-2">
            {callbacks.map((cb) => (
              <div
                key={cb.id}
                className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-800 bg-slate-950/60 px-3.5 py-2.5 text-sm"
              >
                <div className="min-w-0">
                  <div className="font-bold text-slate-100">
                    {cb.broker_name} ({cb.broker_company}) · {cb.lane}
                  </div>
                  <div className="text-xs text-amber-200">
                    Note: {cb.due_note} · PKT: {cb.due_pkt_time}
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() =>
                    void onToggleCallback(cb.id, cb.status === 'PENDING' ? 'DONE' : 'PENDING')
                  }
                  className={`flex min-h-[44px] cursor-pointer items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-bold ${
                    cb.status === 'DONE'
                      ? 'border border-emerald-500/40 bg-emerald-500/15 text-emerald-300'
                      : 'bg-amber-500 text-slate-950 hover:bg-amber-400'
                  }`}
                >
                  <Check className="h-4 w-4" />
                  {cb.status === 'DONE' ? 'Done' : 'Mark Done'}
                </button>
              </div>
            ))}
          </div>
        )}
      </section>

      {/* Refused Loads Log */}
      {refusedLoads.length > 0 && (
        <section className="rounded-2xl border border-rose-500/30 bg-slate-900/80 p-4">
          <h2 className="text-lg font-bold text-rose-300">
            Refused Loads Log ({refusedLoads.length})
          </h2>
          <div className="mt-3 space-y-2 text-xs">
            {refusedLoads.slice(0, 10).map((rl) => (
              <div key={rl.id} className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-slate-800 bg-slate-950/60 px-3 py-2">
                <div>
                  <span className="font-bold text-slate-100">{rl.lane}</span>{' '}
                  <span className="text-slate-300">({rl.equipment.replace('_', ' ').toUpperCase()})</span>
                  {rl.is_estimate && (
                    <span className="ml-2 rounded bg-amber-500/20 px-1.5 py-0.5 font-bold text-amber-200">ESTIMATE</span>
                  )}
                </div>
                <span className="font-bold text-rose-300">{rl.reason_summary}</span>
              </div>
            ))}
          </div>
        </section>
      )}

      {/* Searchable Call History & Broker Memory */}
      <section className="rounded-2xl border border-slate-800 bg-slate-900/80 p-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h2 className="text-lg font-bold text-slate-100">
            Call History &amp; Broker Memory ({filtered.length})
          </h2>
          <div className="relative w-full sm:w-80">
            <Search className="pointer-events-none absolute top-3.5 left-3 h-4 w-4 text-slate-400" />
            <input
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search broker, company, or lane..."
              className="min-h-[44px] w-full rounded-lg border border-slate-700 bg-slate-950 pr-3 pl-9 text-sm text-slate-100 placeholder-slate-400 focus:border-emerald-400 focus:outline-none"
            />
          </div>
        </div>

        {filtered.length === 0 ? (
          <p className="mt-4 text-sm text-slate-300">No matching calls saved locally yet.</p>
        ) : (
          <div className="mt-4 space-y-3">
            {filtered.map((c) => (
              <div
                key={c.id}
                className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-800 bg-slate-950/60 p-3.5"
              >
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-bold text-slate-100">
                      {c.call_mode === 'CARRIER_SALES'
                        ? c.carrier_report?.carrier_name || c.carrier_report?.owner_name || c.broker_name || 'Carrier Prospect'
                        : `${c.broker_name || '—'} ${c.broker_company ? `(${c.broker_company})` : ''}`}
                    </span>
                    {c.call_mode === 'CARRIER_SALES' && (
                      <span className="rounded bg-sky-500/20 px-2 py-0.5 text-[11px] font-bold text-sky-200">
                        CARRIER
                      </span>
                    )}
                    <span
                      className={`rounded px-2 py-0.5 text-xs font-bold ${
                        c.outcome === 'BOOKED'
                          ? 'bg-emerald-500/20 text-emerald-300'
                          : c.outcome === 'CALLBACK'
                          ? 'bg-amber-500/20 text-amber-200'
                          : 'bg-slate-700 text-slate-200'
                      }`}
                    >
                      {c.call_mode === 'CARRIER_SALES' && c.outcome === 'CALLBACK' && c.carrier_report?.send_info_requested
                        ? 'CALLBACK / SEND INFO'
                        : c.outcome}
                    </span>
                  </div>
                  <div className="mt-1 text-sm text-slate-200">
                    {c.call_mode === 'CARRIER_SALES' ? (
                      <>
                        Home Base: {c.carrier_report?.home_base || 'N/A'} · Trucks:{' '}
                        {c.carrier_report?.trucks ?? 'N/A'} (
                        {(c.carrier_report?.equipment_label ||
                          (c.carrier_report?.equipment || c.equipment).replace('_', ' ')).toUpperCase()}) · Fee:{' '}
                        $250/wk
                      </>
                    ) : (
                      <>
                        {c.origin} → {c.destination} ·{' '}
                        {c.rate_agreed
                          ? `$${c.rate_agreed.toLocaleString()} agreed`
                          : c.rate_offered_initial
                          ? `$${c.rate_offered_initial.toLocaleString()} offered`
                          : 'No rate'}
                        {c.rate_per_mile ? ` ($${c.rate_per_mile.toFixed(2)}/mi)` : ''}
                      </>
                    )}
                  </div>
                  <div className="mt-0.5 text-xs text-slate-400">
                    PKT: {c.started_at_pkt} · US: {c.started_at_us}
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={() => void handleCopy(c)}
                    className="flex min-h-[44px] cursor-pointer items-center gap-1 rounded-lg border border-slate-700 bg-slate-800 px-3 py-1.5 text-xs font-semibold text-slate-200 hover:bg-slate-700"
                  >
                    <Copy className="h-3.5 w-3.5" />
                    {copiedId === c.id ? 'Copied' : 'Copy'}
                  </button>
                  <button
                    type="button"
                    onClick={() => onSelectCall(c)}
                    className="flex min-h-[44px] cursor-pointer items-center gap-1 rounded-lg bg-emerald-500 px-3 py-1.5 text-xs font-bold text-slate-950 hover:bg-emerald-400"
                  >
                    <Download className="h-3.5 w-3.5" />
                    Open / Export
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );
};

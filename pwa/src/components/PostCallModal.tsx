import React, { useEffect, useState } from 'react';
import { CheckCircle2, Copy, Download, FileText, Mail, Printer, X } from 'lucide-react';
import type { CallOutcome, CallReport } from '../types';
import { PWA_BUILD_ID } from '../build-info';

interface PostCallModalProps {
  report: CallReport;
  onUpdateReport: (
    id: string,
    patch: { outcome?: CallOutcome; rate_con_received?: boolean; next_action?: string }
  ) => Promise<void>;
  onClose: () => void;
}

function fmtMmSs(ms: number | null | undefined): string {
  if (ms === null || ms === undefined) return '--:--';
  const total = Math.max(0, Math.round(ms / 1000));
  return `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
}
function timelineSection(r: CallReport): string[] {
  // NEVER silently missing (Test 44): empty timeline still prints.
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
export function buildReadableText(r: CallReport): string {
  if (r.call_mode === 'PROBLEM' || r.call_mode === 'EMERGENCY') {
    const pr = r.problem_report;
    return [
      '====================================================',
      `GOHAR DISPATCH COPILOT — ${r.call_mode} REPORT`,
      '====================================================',
      `Report ID:       ${r.id}`,
      `Build:           server ${r.build_id || 'OLD/UNKNOWN'} / screen ${PWA_BUILD_ID}${r.build_id && r.build_id !== PWA_BUILD_ID ? ' — MISMATCH: UPDATE.bat + Ctrl+Shift+R' : ''}`,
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
      ...(r.transcript_lines?.length ? r.transcript_lines : ['(No transcript recorded)']),
      ...timelineSection(r),
      '====================================================',
    ].join('\n');
  }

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
      `Build:           server ${r.build_id || 'OLD/UNKNOWN'} / screen ${PWA_BUILD_ID}${r.build_id && r.build_id !== PWA_BUILD_ID ? ' — MISMATCH: UPDATE.bat + Ctrl+Shift+R' : ''}`,
      `Outcome:         ${outcomeDisplay}`,
      `Mode / Tone:     CARRIER_SALES · ${r.broker_tone || 'NEUTRAL'}`,
      `Call Time (PKT): ${r.started_at_pkt}`,
      `Call Time (US):  ${r.started_at_us}`,
      '----------------------------------------------------',
      `Carrier / Owner: ${cr?.carrier_name || cr?.owner_name || r.broker_name || '(blank)'}${cr?.owner_name && cr?.carrier_name && cr.owner_name !== cr.carrier_name ? ` (Owner: ${cr.owner_name})` : ''}`,
      `Trucks:          ${cr?.trucks ?? 'Not specified'}`,
      `Equipment:       ${(cr?.equipment_label || (cr?.equipment || r.equipment || 'Not specified').replace(/_/g, ' ')).toUpperCase()}`,
      `Home Base:       ${cr?.home_base || 'Not specified'}`,
      `Fee Discussed:   ${cr?.fee_discussed || 'Not discussed'}`,
      `Objections:      ${cr?.objections?.length ? cr.objections.join(', ') : 'None logged'}`,
      ...(cr?.preferences?.length ? [`Preferences:     ${cr.preferences.join('; ')}`] : []),
      `Next Step:       ${cr?.next_step || r.next_action}`,
      '----------------------------------------------------',
      'FULL TRANSCRIPT:',
      ...(r.transcript_lines?.length ? r.transcript_lines : ['(No transcript recorded)']),
      ...timelineSection(r),
      ...(r.flux_triggers?.length
        ? [
            '----------------------------------------------------',
            'TURN BOUNDARY LOG (Deepgram Flux):',
            ...r.flux_triggers.map(
              (t) => `Turn #${t.turn_index} (seq ${t.sequence_id}) [${t.trigger} · conf ${t.confidence.toFixed(2)}]: ${t.transcript}`
            ),
          ]
        : []),
      '====================================================',
    ].join('\n');
  }

  return [
    '====================================================',
    'GOHAR DISPATCH COPILOT — DISPATCH CALL REPORT',
    '====================================================',
    `Report ID:       ${r.id}`,
      `Build:           server ${r.build_id || 'OLD/UNKNOWN'} / screen ${PWA_BUILD_ID}${r.build_id && r.build_id !== PWA_BUILD_ID ? ' — MISMATCH: UPDATE.bat + Ctrl+Shift+R' : ''}`,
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
    `Equipment:       ${((r as any).equipment_label || (r.equipment || 'Not specified').replace(/_/g, ' ')).toUpperCase()}`,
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
    ...(r.transcript_lines?.length ? r.transcript_lines : ['(No transcript recorded)']),
      ...timelineSection(r),
    ...(r.flux_triggers?.length
      ? [
          '----------------------------------------------------',
          'TURN BOUNDARY LOG (Deepgram Flux):',
          ...r.flux_triggers.map(
            (t) => `Turn #${t.turn_index} (seq ${t.sequence_id}) [${t.trigger} · conf ${t.confidence.toFixed(2)}]: ${t.transcript}`
          ),
        ]
      : []),
    '====================================================',
  ].join('\n');
}

export function outcomeOptionsForMode(report: CallReport): CallOutcome[] {
  const base: CallOutcome[] =
    report.call_mode === 'CARRIER_SALES'
      ? ['CALLBACK', 'SEND_INFO', 'BACKUP', 'NOT_FIT', 'WALKED_AWAY', 'NO_ANSWER']
      : report.call_mode === 'PROBLEM'
      ? ['IN_PROGRESS', 'PROBLEM_RESOLVED', 'DELAY_UPDATED', 'LOAD_RECOVERED', 'PAPERWORK_PENDING']
      : report.call_mode === 'EMERGENCY'
      ? ['IN_PROGRESS', 'EMERGENCY_911_DISPATCHED', 'ACCIDENT_INCIDENT', 'CARGO_THEFT_HOLD', 'LOAD_REJECTED']
      : ['BOOKED', 'WALKED_AWAY', 'CALLBACK', 'FELL_OFF', 'NO_ANSWER'];
  return base.includes(report.outcome) ? base : [report.outcome, ...base];
}

export const PostCallModal: React.FC<PostCallModalProps> = ({
  report,
  onUpdateReport,
  onClose,
}) => {
  const [copiedReport, setCopiedReport] = useState(false);
  const [copiedEmail, setCopiedEmail] = useState(false);
  const [checklist, setChecklist] = useState({
    rateConChecked: report.rate_con_received,
    driverEmailSent: false,
    pickupReminderSet: false,
    podNoteReady: false,
  });
  useEffect(() => {
    setChecklist({
      rateConChecked: report.rate_con_received,
      driverEmailSent: false,
      pickupReminderSet: false,
      podNoteReady: false,
    });
    setCopiedReport(false);
    setCopiedEmail(false);
    // Reset per report only; rate_con toggles on the same report must
    // not wipe checklist progress.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [report.id]);

  const copyText = async (txt: string, which: 'report' | 'email') => {
    try {
      await navigator.clipboard.writeText(txt);
      if (which === 'report') {
        setCopiedReport(true);
        setTimeout(() => setCopiedReport(false), 2000);
      } else {
        setCopiedEmail(true);
        setTimeout(() => setCopiedEmail(false), 2000);
      }
    } catch {
      // ignore clipboard block
    }
  };

  const downloadBlob = (content: string, filename: string, mime: string) => {
    const blob = new Blob([content], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.click();
    URL.revokeObjectURL(url);
  };

  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto bg-slate-950/90 p-3 sm:p-6">
      <div className="print-only-card my-4 w-full max-w-3xl rounded-2xl border border-slate-700 bg-slate-900 p-5 shadow-2xl sm:p-6">
        <div className="flex items-start justify-between gap-3 border-b border-slate-800 pb-4">
          <div>
            <h2 className="text-xl font-bold text-slate-100 sm:text-2xl">
              Call Report &amp; Post-Call Checklist
            </h2>
            <p className="mt-1 text-xs text-slate-300 sm:text-sm">
              PKT: {report.started_at_pkt} · US: {report.started_at_us}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="no-print flex min-h-[44px] min-w-[44px] cursor-pointer items-center justify-center rounded-lg border border-slate-700 bg-slate-800 text-slate-200 hover:bg-slate-700"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        {/* Outcome & Rate Con Quick Controls */}
        <div className="no-print mt-4 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-800 bg-slate-950/60 p-3">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-xs font-semibold text-slate-300">Outcome:</span>
            {outcomeOptionsForMode(report).map((oc) => (
              <button
                key={oc}
                type="button"
                onClick={() => void onUpdateReport(report.id, { outcome: oc })}
                className={`min-h-[44px] cursor-pointer rounded-lg px-3 py-1.5 text-xs font-bold transition ${
                  report.outcome === oc
                    ? 'bg-emerald-500 text-slate-950'
                    : 'border border-slate-700 bg-slate-800 text-slate-200 hover:bg-slate-700'
                }`}
              >
                {oc.replace(/_/g, ' ')}
              </button>
            ))}
          </div>

          {report.call_mode === 'BROKER' && (
            <button
              type="button"
              onClick={() =>
                void onUpdateReport(report.id, { rate_con_received: !report.rate_con_received })
              }
              className={`min-h-[44px] cursor-pointer rounded-lg border px-3 py-1.5 text-xs font-bold ${
                report.rate_con_received
                  ? 'border-emerald-400 bg-emerald-500/20 text-emerald-200'
                  : 'border-slate-700 bg-slate-800 text-slate-300'
              }`}
            >
              Rate Con Received: {report.rate_con_received ? 'YES' : 'NO'}
            </button>
          )}
        </div>

        {/* Report Summary Grid */}
        {report.call_mode === 'PROBLEM' || report.call_mode === 'EMERGENCY' ? (
          <div
            data-testid="problem-report-grid"
            className="mt-4 grid grid-cols-1 gap-3 rounded-xl border border-rose-500/30 bg-slate-950/50 p-4 text-sm sm:grid-cols-2"
          >
            <div>
              <span className="text-slate-400">Problem / Emergency Type:</span>{' '}
              <strong className="text-rose-300">{report.problem_report?.problem_type || 'PROBLEM'}</strong>
            </div>
            <div>
              <span className="text-slate-400">Load #:</span>{' '}
              <strong className="text-slate-100">{report.problem_report?.load_number || 'Not provided'}</strong>
            </div>
            <div>
              <span className="text-slate-400">Exact Location:</span>{' '}
              <strong className="text-slate-100">{report.problem_report?.exact_location || report.origin}</strong>
            </div>
            <div>
              <span className="text-slate-400">Times (US / PKT):</span>{' '}
              <strong className="text-slate-100">
                {report.problem_report?.time_us || report.started_at_us} / {report.problem_report?.time_pkt || report.started_at_pkt}
              </strong>
            </div>
            {report.delivery_datetime_us && report.delivery_datetime_us !== 'N/A' && (
              <div>
                <span className="text-slate-400">Delivery:</span>{' '}
                <strong className="text-slate-100">{report.delivery_datetime_us}</strong>
              </div>
            )}
            <div>
              <span className="text-slate-400">Broker Notified:</span>{' '}
              <strong className="text-emerald-300">{report.problem_report?.broker_notified ? 'YES' : 'NO (pending)'}</strong>
            </div>
            <div>
              <span className="text-slate-400">Carrier Decision:</span>{' '}
              <strong className="text-slate-100">{report.problem_report?.carrier_decision || 'Pending'}</strong>
            </div>
            <div className="sm:col-span-2">
              <span className="text-slate-400">Next Update / Action:</span>{' '}
              <strong className="text-amber-200">{report.problem_report?.next_update_time || report.next_action}</strong>
            </div>
            {report.problem_report?.written_notice_reminder && (
              <div className="rounded-lg border border-rose-500/50 bg-rose-950/50 px-3 py-2 text-xs font-bold text-rose-200 sm:col-span-2">
                WRITTEN NOTICE REMINDER: Email factual notice &amp; photos to broker right after hanging up!
              </div>
            )}
          </div>
        ) : report.call_mode === 'CARRIER_SALES' ? (
          <div
            data-testid="carrier-report-grid"
            className="mt-4 grid grid-cols-1 gap-3 rounded-xl border border-sky-500/30 bg-slate-950/50 p-4 text-sm sm:grid-cols-2"
          >
            <div>
              <span className="text-slate-400">Carrier / Owner:</span>{' '}
              <strong className="text-slate-100">
                {report.carrier_report?.carrier_name || report.carrier_report?.owner_name || report.broker_name || '—'}
                {report.carrier_report?.owner_name &&
                report.carrier_report?.carrier_name &&
                report.carrier_report.owner_name !== report.carrier_report.carrier_name
                  ? ` (Owner: ${report.carrier_report.owner_name})`
                  : ''}
              </strong>
            </div>
            <div>
              <span className="text-slate-400">Outcome:</span>{' '}
              <strong className="text-amber-300">
                {report.outcome === 'CALLBACK' && report.carrier_report?.send_info_requested
                  ? 'CALLBACK / SEND INFO'
                  : report.outcome}
              </strong>
            </div>
            <div>
              <span className="text-slate-400">Trucks / Equipment:</span>{' '}
              <strong className="text-slate-100">
                {report.carrier_report?.trucks ?? 'Not specified'} ·{' '}
                {(report.carrier_report?.equipment_label ||
                  (report.carrier_report?.equipment || report.equipment).replace('_', ' ')).toUpperCase()}
              </strong>
            </div>
            <div>
              <span className="text-slate-400">Home Base:</span>{' '}
              <strong className="text-slate-100">
                {report.carrier_report?.home_base || 'Not specified'}
              </strong>
            </div>
            <div className="sm:col-span-2">
              <span className="text-slate-400">Fee Discussed:</span>{' '}
              <strong className="text-emerald-300">
                {report.carrier_report?.fee_discussed || 'Not discussed'}
              </strong>
            </div>
            <div className="sm:col-span-2">
              <span className="text-slate-400">Objections:</span>{' '}
              <strong className="text-slate-100">
                {report.carrier_report?.objections?.length
                  ? report.carrier_report.objections.join(', ')
                  : 'None logged'}
              </strong>
            </div>
            {report.carrier_report?.preferences?.length ? (
              <div className="sm:col-span-2">
                <span className="text-slate-400">Preferences:</span>{' '}
                <strong className="text-sky-200">
                  {report.carrier_report.preferences.join(', ')}
                </strong>
              </div>
            ) : null}
            <div className="sm:col-span-2">
              <span className="text-slate-400">Next Step:</span>{' '}
              <strong className="text-amber-200">
                {report.carrier_report?.next_step || report.next_action}
              </strong>
            </div>
          </div>
        ) : (
          <div
            data-testid="broker-report-grid"
            className="mt-4 grid grid-cols-1 gap-3 rounded-xl border border-slate-800 bg-slate-950/40 p-4 text-sm sm:grid-cols-2"
          >
            <div>
              <span className="text-slate-400">Broker / Company:</span>{' '}
              <strong className="text-slate-100">
                {report.broker_name || '—'} {report.broker_company ? `(${report.broker_company})` : ''}
              </strong>
            </div>
            <div>
              <span className="text-slate-400">Lane:</span>{' '}
              <strong className="text-slate-100">
                {report.origin} → {report.destination}
              </strong>
            </div>
            <div>
              <span className="text-slate-400">Miles / Equip:</span>{' '}
              <strong className="text-slate-100">
                {report.loaded_miles ?? 'N/A'} mi · {report.equipment.replace('_', ' ').toUpperCase()}
              </strong>
            </div>
            <div>
              <span className="text-slate-400">Initial / Agreed Rate:</span>{' '}
              <strong className="text-emerald-300">
                {report.rate_offered_initial ? `$${report.rate_offered_initial.toLocaleString()}` : 'N/A'} →{' '}
                {report.rate_agreed ? `$${report.rate_agreed.toLocaleString()}` : 'Not booked'}
                {report.rate_per_mile ? ` ($${report.rate_per_mile.toFixed(2)}/mi)` : ''}
              </strong>
            </div>
            <div>
              <span className="text-slate-400">Pickup (US / PKT):</span>{' '}
              <strong className="text-slate-100">
                {report.pickup_datetime_us} / {report.pickup_datetime_pkt}
              </strong>
            </div>
            <div>
              <span className="text-slate-400">Delivery:</span>{' '}
              <strong className="text-slate-100">{report.delivery_datetime_us}</strong>
            </div>
            <div className="sm:col-span-2">
              <span className="text-slate-400">Next Action:</span>{' '}
              <strong className="text-amber-200">{report.next_action}</strong>
            </div>
            {report.carrier_decision_flag && (
              <div className="rounded-lg border border-amber-500/50 bg-amber-950/50 px-3 py-2 text-xs font-bold text-amber-200 sm:col-span-2">
                {report.carrier_decision_flag}
              </div>
            )}
          </div>
        )}

        {/* FULL TRANSCRIPT ATTACHED TO EVERY REPORT */}
        <div className="mt-4 rounded-xl border border-slate-800 bg-slate-950/60 p-3.5">
          <div className="mb-1.5 text-xs font-bold uppercase tracking-wide text-slate-300">
            Full Call Transcript ({report.transcript_lines?.length ?? 0} lines)
          </div>
          <pre className="max-h-40 overflow-auto font-mono text-xs text-slate-200 whitespace-pre-wrap">
            {report.transcript_lines?.length
              ? report.transcript_lines.join('\n')
              : '(No transcript recorded)'}
          </pre>
        </div>

        {report.flux_triggers && report.flux_triggers.length > 0 && (
          <div className="mt-3 rounded-xl border border-slate-800 bg-slate-950/50 p-3.5">
            <div className="mb-1.5 text-xs font-bold uppercase tracking-wide text-sky-300">
              Turn Boundary Trigger Log ({report.flux_triggers.length} turns)
            </div>
            <pre className="max-h-28 overflow-auto font-mono text-xs text-slate-300 whitespace-pre-wrap">
              {report.flux_triggers
                .map(
                  (t) =>
                    `Turn #${t.turn_index} [${t.trigger} · conf ${t.confidence.toFixed(2)}]: ${t.transcript}`
                )
                .join('\n')}
            </pre>
          </div>
        )}

        {/* CARRIER FOLLOW-UP CHECKLIST (Carrier Sales calls — no broker Rate Con or Driver Email!) */}
        {report.call_mode === 'CARRIER_SALES' && (
          <div className="mt-5 space-y-2 rounded-xl border border-sky-500/40 bg-sky-950/20 p-4 text-sm text-slate-200">
            <h3 className="flex items-center gap-2 text-base font-bold text-sky-300">
              <CheckCircle2 className="h-5 w-5" />
              Carrier Outreach Next Steps
            </h3>
            <p>1. Send Gohar Dispatch $250/wk info &amp; 1-page agreement from <strong>dispatchgohar@gmail.com</strong> (0 loads = $0 fee, no guarantees).</p>
            <p>2. Follow up tomorrow during carrier window (7-9 AM or 4-7 PM local time).</p>
          </div>
        )}

        {/* POST-CALL CHECKLIST + DRIVER EMAIL DRAFT (shown when Broker call is BOOKED) */}
        {report.call_mode === 'BROKER' && report.outcome === 'BOOKED' && (
          <div className="mt-5 space-y-4 rounded-xl border border-emerald-500/40 bg-emerald-950/20 p-4">
            <h3 className="flex items-center gap-2 text-base font-bold text-emerald-300">
              <CheckCircle2 className="h-5 w-5" />
              Post-Booking Checklist
            </h3>
            <div className="space-y-2 text-sm text-slate-200">
              <label className="flex min-h-[44px] cursor-pointer items-center gap-3 rounded-lg bg-slate-900/70 px-3 py-2">
                <input
                  type="checkbox"
                  checked={checklist.rateConChecked}
                  onChange={(e) =>
                    setChecklist((s) => ({ ...s, rateConChecked: e.target.checked }))
                  }
                  className="h-5 w-5 accent-emerald-500"
                />
                <span>
                  <strong>(a) Rate Con Check (49 CFR 371.3):</strong> Verify Rate Con names the <strong>Motor Carrier verbatim (NEVER Gohar Dispatch)</strong>, rate (${report.rate_agreed?.toLocaleString() ?? '?'}), pickup ({report.pickup_datetime_us}), detention/lumper/TONU written terms, and addresses match.
                </span>
              </label>

              <label className="flex min-h-[44px] cursor-pointer items-center gap-3 rounded-lg bg-slate-900/70 px-3 py-2">
                <input
                  type="checkbox"
                  checked={checklist.driverEmailSent}
                  onChange={(e) =>
                    setChecklist((s) => ({ ...s, driverEmailSent: e.target.checked }))
                  }
                  className="h-5 w-5 accent-emerald-500"
                />
                <span>
                  <strong>(b) Send Driver Details Email:</strong> Copy drafted email below and reply to broker.
                </span>
              </label>

              <label className="flex min-h-[44px] cursor-pointer items-center gap-3 rounded-lg bg-slate-900/70 px-3 py-2">
                <input
                  type="checkbox"
                  checked={checklist.pickupReminderSet}
                  onChange={(e) =>
                    setChecklist((s) => ({ ...s, pickupReminderSet: e.target.checked }))
                  }
                  className="h-5 w-5 accent-emerald-500"
                />
                <span>
                  <strong>(c) Set Pickup Reminder:</strong> PKT {report.pickup_datetime_pkt} ({report.pickup_datetime_us}).
                </span>
              </label>

              <label className="flex min-h-[44px] cursor-pointer items-center gap-3 rounded-lg bg-slate-900/70 px-3 py-2">
                <input
                  type="checkbox"
                  checked={checklist.podNoteReady}
                  onChange={(e) =>
                    setChecklist((s) => ({ ...s, podNoteReady: e.target.checked }))
                  }
                  className="h-5 w-5 accent-emerald-500"
                />
                <span>
                  <strong>(d) After Delivery:</strong> Collect signed POD/BOL and send invoice.
                </span>
              </label>
            </div>

            {/* Auto-Drafted Driver Email */}
            <div className="no-print">
              <div className="mb-1.5 flex items-center justify-between">
                <span className="flex items-center gap-1.5 text-xs font-bold uppercase text-slate-300">
                  <Mail className="h-4 w-4 text-emerald-400" />
                  Auto-Drafted Driver Details Email
                </span>
                <button
                  type="button"
                  onClick={() => void copyText(report.driver_email_draft, 'email')}
                  className="flex min-h-[44px] cursor-pointer items-center gap-1.5 rounded-lg bg-emerald-500 px-3 py-1.5 text-xs font-bold text-slate-950 hover:bg-emerald-400"
                >
                  <Copy className="h-3.5 w-3.5" />
                  {copiedEmail ? 'Email Copied!' : 'Copy Email'}
                </button>
              </div>
              <pre className="max-h-48 overflow-auto rounded-lg border border-slate-700 bg-slate-950 p-3 font-mono text-xs text-slate-200 whitespace-pre-wrap">
                {report.driver_email_draft}
              </pre>
            </div>
          </div>
        )}

        {/* Export Actions (1-Click Copy / TXT / JSON / PDF) */}
        <div className="no-print mt-5 flex flex-wrap items-center gap-2 border-t border-slate-800 pt-4">
          <button
            type="button"
            onClick={() => void copyText(buildReadableText(report), 'report')}
            className="flex min-h-[44px] cursor-pointer items-center gap-1.5 rounded-lg bg-slate-700 px-4 py-2 text-xs font-bold text-slate-100 hover:bg-slate-600"
          >
            <Copy className="h-4 w-4" />
            {copiedReport ? 'Copied!' : 'Copy Report'}
          </button>
          <button
            type="button"
            onClick={() =>
              downloadBlob(buildReadableText(report), `call-report-${report.id}.txt`, 'text/plain')
            }
            className="flex min-h-[44px] cursor-pointer items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-800 px-4 py-2 text-xs font-bold text-slate-100 hover:bg-slate-700"
          >
            <FileText className="h-4 w-4" />
            Download TXT
          </button>
          <button
            type="button"
            onClick={() =>
              downloadBlob(
                JSON.stringify(report, null, 2),
                `call-report-${report.id}.json`,
                'application/json'
              )
            }
            className="flex min-h-[44px] cursor-pointer items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-800 px-4 py-2 text-xs font-bold text-slate-100 hover:bg-slate-700"
          >
            <Download className="h-4 w-4" />
            Download JSON
          </button>
          <button
            type="button"
            onClick={() => window.print()}
            className="flex min-h-[44px] cursor-pointer items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-800 px-4 py-2 text-xs font-bold text-slate-100 hover:bg-slate-700"
          >
            <Printer className="h-4 w-4" />
            Save / Print PDF
          </button>
        </div>
      </div>
    </div>
  );
};

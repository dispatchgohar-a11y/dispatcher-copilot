# AUDIT — PROBLEM mode + infra/report — 2026-12-21

Build audited: `2026-12-21-test45` (server + PWA build-info match; `server/dist` newer than `server/src`, so dist = src).
Method: code read only, NO code edited. 30 unseen PROBLEM/EMERGENCY scenarios + 6 extra (split turns, broker→problem flip, no-turns, questions, spoken numbers) run against `server/dist` with Groq OFF (offline/template path), temp copy of `data-defaults` (`DISPATCHER_DATA_DIR=/tmp/...`). Real `data/` untouched. Simulation only — not live proof. Live Groq enhancement may word some lines better; it cannot fix report/outcome/notes fields, which are template/regex-owned.

## Verdict

PROBLEM mode is **not ready**. The safety-first skeleton works (reefer, HOS, ghosting, TONU, false-alarm→relapse, backchannel), but four classes of failure repeat:

1. **Mode flips destroy the problem report** — a fee question or the words "in writing" inside a PROBLEM call flip it to CARRIER_SALES/SEND_INFO and wipe problem fields + notes.
2. **Keyword classification mislabels real events** — traffic "crash" → ACCIDENT/911; tow truck coming → IMPOUNDED_TOWED; receiver rejection, cargo damage, weather closure → generic BREAKDOWN/"repair plan".
3. **Notes are a phrase list, not extraction** — mechanic/tech/road-service ETAs, tow/storage money, police report #, relief driver, appointments are lost unless phrased exactly like past tests ("mechanic ETA is 3 hours" works; "mechanic says two hours to get there" does not).
4. **SAY THIS repeats instead of advancing** — identical line 3–4 turns in a row; new facts (ETA slip, 911 already called, ambulance gone, resolved) and direct questions get the same holding line. In a real call Ali would read the same sentence to a driver/broker who just gave new information.

## Exact failing turns (expected vs got)

### A. CRITICAL — problem report wiped by carrier-sales flip

**P21 fee-in-problem.** Turn 2: *"By the way how much do you charge per week and is the first load free?"* (after a Joplin breakdown, load 11993)
- Expected: deflect fee, stay PROBLEM (fee-deflect code exists at state-machine.ts:2310).
- Got: `[DISPATCH FEE: $250/WK] Your first load is free, then it is $250 per truck per week paid Monday in advance…`; turn 3 → `[CARRIER: SEND INFO + CALLBACK] Sure — I will email our one-page overview…`; final outcome **SEND_INFO, problem_report = NONE, lane N/A**. Root: `hasCarrierSalesSignal` (state-machine.ts:795) explicitly exempts `how much do you charge|first load free` from the PROBLEM guard, so the flip wins over the deflect.

**P26 storage/detention money.** Turn 3: *"Broker agreed to storage in writing but not the lumper. Next update is tomorrow 8 AM central."*
- Expected: PROBLEM report, notes Storage $75/day + Detention $65/hr + Lumper $90, next update tomorrow 8 AM CT.
- Got: SAY stayed HOLDING (looks fine live), but finalize flipped: outcome **SEND_INFO**, mode **CARRIER_SALES**, problem_report **undefined**, notes **[]** (detention/lumper notes that existed after turn 2 were wiped). Root chain: extractor reads "in writing" as carrier objection SEND_INFO → state-machine.ts:2734 sets `carrier_send_info_requested=true` with no mode guard → finalize `carrierEvidence` true; `protectedNonCarrier` false because storage never set `problem_kind` (generic CARRIER_PROBLEM is not stored) → `clearCarrierFreightFields()` wipes problem + notes. Also storage $75/day never captured even before the wipe (regex at :7143 requires a literal `$`; "75 dollars a day" missed).

### B. CRITICAL — wrong emergency classification

**P07 late/traffic.** Turn 1: *"Load 90210 will be late, I-285 in Atlanta Georgia is shut down after a crash, driver is stuck in traffic."*
- Expected: LATE_DELAY, new ETA 5:30 PM ET vs 2 PM appointment, broker-not-answering decision.
- Got: `[EMERGENCY: ACCIDENT] First: is the driver safe and has 911 been called?…` repeated all 3 turns; outcome **ACCIDENT_INCIDENT**, problem_type ACCIDENT. Extractor: `crash` → emergency ACCIDENT, outranks LATE_DELAY. ETA/appointment never in notes.

**P22 location correction + tow.** Turn 3: *"Tow truck is 45 minutes away, delivery will be late by about three hours."*
- Expected: BREAKDOWN, location Rolla, Missouri exit 184 (correction from turn 2), tow ETA 45 min.
- Got: `[EMERGENCY: IMPOUNDED TOWED] First: is the driver safe and has 911 been called?…`; outcome **ABANDONED_TOWED**; exact_location **"Exit 184"** (Rolla, Missouri lost). Extractor: `tow truck` → IMPOUNDED_TOWED.

**P16 receiver rejection.** Turn 1: *"Receiver in Columbus Ohio rejected the whole load 95812, says produce is too warm, pulp temp 47 degrees."*
- Expected: RECEIVER_REJECTION / LOAD_REJECTED, cold-storage/cross-dock decision, written notice.
- Got: `[PROBLEM: BREAKDOWN] Please confirm the driver is parked safely off the road… I am confirming the repair or recovery plan…`; problem_type **CARRIER_PROBLEM**, outcome DELAY_UPDATED, notes []. "rejected the whole load" matches no emergency kind.

**P08 cargo damage.** Turn 1: *"Receiver found wet boxes on load 12884 in Memphis Tennessee, roof leak, about 30 cases of paper towels are soaked."*
- Expected: cargo_damage_noted=true, damage note (30 cases, roof leak), partial-refusal/disposal decision.
- Got: BREAKDOWN/"repair or recovery plan"; final cargo_damage_noted **false**, notes [], problem_type CARRIER_PROBLEM, outcome DELAY_UPDATED. (Turn 2 BOL/photos line was correct.) Damage regex (:7146) needs literal "cargo damage/damaged boxes"; "wet boxes…soaked" missed.

**P19 weather.** Turn 1: *"I-80 is closed in Wyoming for blowing snow, load 71509, driver is parked safely in Rawlins Wyoming."*
- Expected: SEVERE_WEATHER hold, reopen tomorrow, delivery a day late.
- Got: BREAKDOWN/"repair or recovery plan", CARRIER_PROBLEM, DELAY_UPDATED, notes []. Weather regex (:2616) has blizzard/ice storm but not blowing snow/road closed.

**P17 theft/seal.** Turns 1–2 correctly THEFT_SEAL; turn 3 *"Police report number is 26-1184, driver is safe, broker and insurance need written notice today."*
- Got: badge flips to `[EMERGENCY: ACCIDENT]`, final problem_type **ACCIDENT**, outcome **ACCIDENT_INCIDENT**; police report # and 20 missing cases not in notes; cargo_damage_noted false. A police-report mention reclassifies theft as accident.

**P18 hazmat.** Turn 1 correct hazmat line. Turns 2–3 (*"he called 911, fire department is on the way" / "parked on shoulder of I-80 exit 370"*) → `[EMERGENCY: ACCIDENT] Thank you for confirming safety… Get the report number and photos…` Hazmat guidance dropped once safety is confirmed. Report time_us **12:00 PM CT** for Cheyenne, Wyoming (should be MT) — exit-only location defaults to CT. Outcome HAZMAT_INCIDENT correct.

**P10 impound/storage.** Driver safe at hotel, tow yard $850 + $125/day cash, closes 6 PM.
- Got: `[EMERGENCY: IMPOUNDED TOWED] First: is the driver safe and has 911 been called?…` ×3; notes [] (all money/close-time lost). Classification right, conversation wrong: 911 question never advances.

### C. HIGH — SAY THIS repeats / ignores new facts and questions

- **P02 reefer:** identical reefer line 4/4 turns. Tech ETA 90 min, "do not open doors", broker update every 30 min in writing never acknowledged; SAY promises "update in fifteen minutes" while report next_update = "In 30 minutes" (SAY/report disagree). Location "Flagstaff, Arizona" — I-17 lost. Cargo note "frozen chicken" captured.
- **P01 breakdown:** turn 2 "nobody is hurt… mechanic says two hours" → same "confirm parked safely" line as turn 1; turn 4 "turbo three days out, need tow and repower" → generic HOLDING. Notes [] (mechanic ETA, 3-day part, repower all lost); problem_type CARRIER_PROBLEM not BREAKDOWN; outcome DELAY_UPDATED.
- **P05 injury accident:** turn 2 says 911 called, ambulance coming → SAY *"Call 911 right now… do not move the driver"* (leg trapped — "do not move" is also wrong advice framing); fuel leak not noted; problem_type MEDICAL (accident lost).
- **P29 medical:** ambulance already took driver to hospital → SAY still *"Call 911 right now… Tell me the exact milepost"* ×3. Hospital/relief-driver/written-notice never acknowledged.
- **P04 minor accident:** police on scene, drivable, nobody hurt → outcome **EMERGENCY_911_DISPATCHED**; turn 3 repeats turn 2 verbatim.
- **P24 resolved:** turn 2 resolved line correct, outcome PROBLEM_RESOLVED correct; turn 3 ("broker updated, delivery on time") → `[PROBLEM: BREAKDOWN — HOLDING] I am still on it… Please tell me only if anything changes.` Contradicts resolved state.
- **Questions unanswered:** *"Should the driver stay with the truck or get a hotel tonight?"* and *"Who is paying for the tow, us or the broker?"* both → HOLDING line. No decision help at all.
- **P13 driver quit / P15 shipper closed / P27 next-update:** same line ×3. P27 explicit "next update is at 5 PM mountain" ignored — report next_update "In 20 minutes", parts 4 PM/ready 7 PM not noted. P15 deadhead 120 mi + 2 h detention + TONU amount path not noted. P13 keys at fuel desk/seal/reefer −10/relief driver tomorrow not noted.
- **P06 HOS:** SAY claims *"my driver is out of hours at Kansas City, Missouri"* — Kansas City is the destination 90 miles away; driver is not there. Reset/available time never computed; 7 AM appointment not noted. Location later corrects to I-70 exit 78.
- **P30 multi-problem:** final reefer priority correct, but turn 3 HOS SAY overrides the reefer emergency line; report carries only REEFER_FAILURE — HOS + late facts vanish from the report (single problem_type, no secondary list).

### D. HIGH — notes/ETA/money extraction is phrase-list shaped

Captured only when phrased like past tests; lost otherwise:
- Mechanic ETA: "mechanic ETA is 3 hours" ✓ (P09), "Mechanic ETA is two hours" ✓ (P28); "mechanic says two hours to get there" ✗ (P01), "tech is 90 minutes away" ✗ (P02), "road service says 75 minutes" ✗ (P12), ETA slip 1 h→4 h ✗ (P11, notes []), split-turn "Mechanic is coming in about / two hours" ✗.
- Money: detention/lumper with digits ✓ (P26 prefix); storage "75 dollars a day" ✗, tow "850 dollars…125 dollars a day storage, cash only" ✗ (P10) — spoken "dollars" without `$` missed.
- Police: "highway patrol" → note **"Police: highway patrol on scene"** invented in P14 (carrier was only *calling* patrol/hospitals; nobody on scene). Conversely real police report # 26-1184 (P17) and DOT out-of-service/brake violation (P09) not noted.
- Load number correction P23: *"it is 42009 not 42000"* → load_number **"Not provided"** (both numbers lost; weight 42,000 correctly not used as load #). Spoken load number "eight eight four one two" ✗, and "near Amarillo" without state → exact_location "Not specified".
- P14 ghosting: problem time_us = last GPS ping 3:00 PM CT presented as problem time; electronics cargo + claim threat not noted; turn 2 derails to TRACKING RESTART/ELD-password line.
- No-turns / backchannel-only PROBLEM call finalizes as **DELAY_UPDATED** with invented carrier_decision/next_update — should be NO_ANSWER/IN_PROGRESS with blank fields. First "Okay." in PROBLEM gets a full BREAKDOWN safety line (backchannel gate needs a prior directive).

### E. What passed (keep)

P03 false-alarm → relapse correctly re-escalates to REEFER_FAILURE with new location. P14 ghosting SAY (last-known area, escalate, written update) is right. P15 TONU outcome + gate-photo line right. P28 backchannel NO_REPLY + broker_notified YES + ETA note right. Broker→breakdown flip mid-call (extra) correctly goes EMERGENCY reefer and keeps load #. P25 broker "reefer breakdown coverage" does **not** flip to problem (but see infra note: counter $3,120 then SAY accepts "$2,400 pending" when broker offered $2,550 — wrong agreed number in SAY/next_action).

## Infra / report / time log / build line

- **Time log delay is not the real delay.** speech_offset = when the final turn reached the server (`turnReceivedMs`, index.ts passes `Date.now()` at final-turn receipt); say_offset = `Date.now()` in `done()` (state-machine.ts:3374). So "delay" = server processing only — Deepgram EOT wait (2.5–3.5 s thresholds) + speech duration are excluded. A report can show delay 0.0–0.5 s while Ali waited 4 s. Also the two clocks are mixed (param vs Date.now): any caller passing a non-now timestamp (tests, replay, test_now_iso) produces say `[00:00]`, delay 0.0 s on every line — exactly what this audit's simulated clock produced. Opener line is not in the timeline. Groq enhancement: timeline records only the final `done()` line/time; the fast streaming line Ali may already have read aloud is not logged. Backchannel NO_REPLY entries are correct.
- **Transcript speaker always "Broker:"** in PROBLEM/EMERGENCY reports (transcriptLines hard-coded, state-machine.ts:2390/2401), while timeline speaker = "Speaker". A driver/carrier problem call reads as if the broker said everything.
- **Problem report txt omits safety_911_checked** (field exists, never printed in either formatter) and lane/equipment. "Carrier Decisn" typo in both formatters.
- **Two report formatters drift:** server `formatReadableReportTxt` vs PWA `buildReadableText` (PostCallModal.tsx). Server carrier txt has Email/MC/Conditions lines the screen copy lacks; screen copy has server/screen build + MISMATCH warning the server txt lacks. HistoryScreen uses the PWA one; `/api/...txt` uses server one — same call, two different reports depending on copy path.
- **Build line:** present in all three report types + `/api/health`; mismatch warning only in PWA copy. If Ali pastes the server txt, a stale screen is invisible. Build ids currently match (test45).
- **Outcome override is unguarded:** `finalizeReport('BOOKED', true)` on a PROBLEM session returns outcome BOOKED (rate_con_received still false). PWA outcome options are mode-scoped, but the WS `end_call` message accepts any outcome from the client; server never validates override against mode/profile gate.
- **Finalize reconciliation can flip mode at the end** (P26): live SAYs looked like PROBLEM, report came out CARRIER_SALES. Any finalize-time flip that clears fields is a data-loss path; protectedNonCarrier depends on problem_kind being set, which generic problems never set.

## Audio reconnect — code review (not live-tested)

Good: DG connect watchdog 3.5 s, half-open ping/pong 7 s, stepped backoff 0.25/2/3/5 s never gives up, stage thresholds reapplied on reconnect, duplicate-socket guards both sides, session resume by session_id with 10-min TTL, WebM header restart on reconnect, end_call flush+settle before finalize, AUDIO LOST banner priority server > capture > STT.

Risks found by reading:
1. **45 s stale-audio replay** (deepgram-client.ts STALE_AUDIO_MS, App.tsx pendingChunks): linear16 audio buffered during an outage is flushed whole on reconnect and transcribed as if just spoken — copilot can answer a 40-second-old question as new, with timeline time = receipt time. Comment at deepgram-client.ts:112 still says ">3s" — intent and constant disagree.
2. **Auth failure loops forever:** 401/403 flips flux→nova3 once, then reconnects every 5 s indefinitely with banner "retrying in 5s" — never tells Ali the key is invalid. No max attempts, no jitter.
3. **offline flag lags:** `offlineFallbackActive` only from attempt ≥3, so first two drops report offline=false; SAY path labelling/offline engine switch trails the banner.
4. **Flux→nova3 is permanent per session** and silently drops stage thresholds/keyterm configure, ForceEndTurn and flush (all no-op on nova3) — end-of-call last-turn flush does nothing on the fallback engine.
5. Countdown banner says "retrying in 1s" for the 250 ms first retry (ceil) — minor.

## Root causes (one line each)

1. Carrier-sales detection has no hard "initial mode PROBLEM/EMERGENCY wins" lock; fee exception + SEND_INFO objection + finalize reconciliation each can flip and wipe.
2. Emergency/problem classification is single-keyword → kind, with emergency always outranking context (crash/tow/police words), and no kinds for rejection/damage/weather phrasings outside the list.
3. Notes/next-update/ETA are regex phrase lists tuned to burned tests; unseen phrasing = lost fact.
4. Problem SAY generation is state-template only: no "what changed this turn / what was asked" step, so repeats and unanswered questions.
5. Report has one problem_type slot; secondary problems (HOS+reefer+late) cannot coexist.

## Suggested fix order (for parent/Chief decision — no code changed here)

1. Lock initial PROBLEM/EMERGENCY mode: no carrier flip, no finalize flip, fee deflect always; guard carrier_send_info_requested by mode. (P21/P26 data loss)
2. Classification context guards: crash/tow/police only emergency when driver involved; add rejection/damage/weather kinds. (P07/P22/P16/P08/P19/P17)
3. Generic notes extraction: ETA (mechanic/tech/road service/tow + duration any phrasing), money with "dollars", police report #, relief/repower, appointment/next-update absolute times with TZ. (P01/P02/P10/P11/P12/P17/P27)
4. SAY advancement: acknowledge new fact/question each turn; never repeat identical line 3×; resolved/911-done states change the line. (P02/P05/P24/P29, questions)
5. Report: secondary problems list, safety_911 line, correct transcript speaker, one shared formatter, time-log delay measured from speech end (or label it processing delay). 
6. Audio: cap stale replay to ~5 s or mark replayed turns; stop/banner on auth error.

## Pass/fail summary

30 scenarios: clean pass ≈ P03, P15, P28 (+ broker→problem flip extra). Partial (right outcome, wrong/repeated SAY or lost notes): P01 P02 P04 P06 P09 P11 P12 P13 P14 P18 P20 P24 P29 P30. Fail (wrong outcome/type/report): P05 P07 P08 P10 P16 P17 P19 P21 P22 P23 P26 P27, no-turns, questions. P25 broker-mode number error noted separately.

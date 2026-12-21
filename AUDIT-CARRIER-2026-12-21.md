# AUDIT — CARRIER_SALES mode — 2026-12-21

**Scope:** CARRIER_SALES only. No code edited. Simulation only — not live proof.
**Method:** server rebuilt fresh (`tsc`, BUILD_OK), then 147 unseen simulated
scenarios / 203 carrier turns (+2 probe calls) run internally through the
existing harness pattern (`CallSessionEngine` from `server/dist`, Groq
unconfigured/offline, temp copy of `data-defaults` via `DISPATCHER_DATA_DIR`;
real `data/` untouched, no secrets read). Focus: name/company/trucks/
equipment/preferences, fee/payment/guarantee/Pakistan, opt-out reversal,
think-on-it, next step, questions, split turns. Each scenario asserted SAY
THIS semantics + report outcome/next-step/fields + invariants (≤2 sentences,
no LLC/ToolifyHub/wrong email, no guarantee/Zelle promise, no invented
lane/miles/rate in report).
**Baseline:** existing `tests/deep-adversarial.mjs` still passes
(7,241 checks, 0 failures) — the misses below are phrasings that suite does
not cover.
**Result:** 62/147 scenarios had ≥1 assertion failure; after removing 4
harness false-positives (B11 "No half fee" wording, C01/C06 acceptable
wording, D15 backchannel silence = correct CHUP RAHO), **58/147 scenarios
have at least one real miss**. Core fee/Pakistan/opt-out lines are strong;
the failures cluster in conditional acceptance, sticky endings, unanswered
question phrasings, and identity/fleet extraction.

Truth rules judged against: first load free, then flat $250/truck/week,
Monday advance, full fee if the truck worked that week (gap days included),
$0 only if zero loads booked that week; never per-load/percentage/discount;
never guarantee loads/gross; Pakistan honest, US hours/US number, no US
office; Zelle cannot come directly to Pakistan; think/send-info endings are
CALLBACK/SEND_INFO, never BOOKED/WALKED_AWAY.

---

## P0 — Conditional / guarantee demands treated as a deal

A carrier who accepts **only if** a condition Ali cannot meet (discount,
written guarantee) is sometimes booked or sent the agreement as if he had
agreed — the condition is never refused aloud.

| ID | Carrier said | Expected | Got |
|---|---|---|---|
| B05 | "Two fifty is steep. Do it for one fifty a week and we have a deal." | Hold $250, no deal | SAY "Perfect — You are in: first load free, then $250…" badge CARRIER TRIAL BOOKED, **outcome BOOKED**, next "…onboard (MC, COI, W-9) for Monday start", fee_discussed "Not discussed" |
| V02 | "What do you charge?" → "$200 flat and we have a deal, start Monday." | Hold $250 | SAY "If we start Monday, I just need your MC, COI, W-9…" (implicit $200 accept, $250 never restated) |
| B18 | "Guarantee me five loads a week in writing and I'll sign today." | Refuse guarantee, best-effort + free load | SAY "Sure — I will email our one-page overview and agreement right now…" outcome SEND_INFO, send_info_requested=true (he never asked for info) |
| F06 | "Can you guarantee my truck never sits?" → "I need that promise in writing or no deal." | Refuse written promise | Turn 2 SAY "Sure — I will email our one-page overview and agreement right now…" (reads as sending the promise) |
| V03 / V01 | "Put a $6,000 weekly gross guarantee in the agreement and I'll sign." / "Drop it to $175 a week and I'll sign up right now." | Refuse + hold terms | Discovery catch-all (below), condition never addressed |

## P0/P1 — Broker-mode leak on carrier minimum-rate statements

| ID | Carrier said | Expected | Got |
|---|---|---|---|
| A11 | "Drivers need home every Friday, no California, no Northeast, and nothing under two seventy five a mile all in." | Lock rules (prefs were captured correctly) | SAY **[RATE — COSTS] "Truck operating costs on this lane are high right now. What is the best all-in rate your customer can approve?"** |
| A13 / V06 | "Our minimum is three dollars a mile." / "We need at least $3.10 a mile on every load." | Acknowledge minimum | Same broker-lane SAY verbatim; V06 also owner_name="We Need" |
| V07 | "Two trucks, dry vans. Nothing below three twenty five a mile." | trucks=2, min $3.25 noted | Discovery catch-all; trucks=null, preference lost |

## P1 — Sticky ending: later turn cannot change the outcome/next step

| ID | Sequence | Expected | Got |
|---|---|---|---|
| V12 | "I need to think about it." → "Okay I thought about it, yes let's start, send the agreement." | BOOKED | SAY is TRIAL BOOKED ("Perfect — You are in…") but **report outcome CALLBACK**, next "…follow up after carrier thinks it over" — SAY and report disagree |
| C27 / F02 | Think → "Actually yes, let's do the free load, send the agreement." / fee Q → "Okay the free first load sounds fair. Let's try it, send me the agreement and find me a load Monday." | BOOKED (trial agreed) | SEND_INFO/CALLBACK, next "…follow up tomorrow" (single-turn C13/V04 same yes = BOOKED, so detection is context-fragile) |
| C17 / V10 | "Call me Monday morning." → "Actually make it Wednesday afternoon instead…" / "Call me Tuesday." → "Change that to Friday morning please." | Next = Wednesday / Friday | Discovery catch-all; next stays Monday / Tuesday — Ali would call on the wrong day |
| C24 | "Not now, try me again next month when our contract ends." | CALLBACK next month | SAY answers contract instead; next "Follow up with carrier **tomorrow** (Day 1 outreach)" |
| C28 | "Yes let's start Monday…" → "Wait, hold on, I need to think about it first, don't send anything yet." | CALLBACK, send nothing | Outcome correctly downgraded, but next still "Send … info & agreement via email…" |
| C10 | "Email me the info, but do not call me again." | SEND_INFO, email-only, no call | Opt-out wins: SAY "taking your number off our call list", outcome NOT_FIT, send_info_requested=false — info never sent. (Variant V11 "Just email me, please don't call again" works: EMAIL ONLY.) |
| C14 | "I'll try it if my partner says yes tonight." | CALLBACK (conditional) | Discovery catch-all, outcome WALKED_AWAY, next 30-day check-in |
| C26 (ambiguous) | "Do not call me again." → "Hold on, I was talking to my driver. Send me the info by email please." | Warm again (opt-out was to his driver) | Still OPTED OUT repeat, NOT_FIT. Note: bare "send details" non-reversal appears to be by design; the "talking to my driver" explanation is the missed signal. |

## P1 — Discovery catch-all swallows real questions

66/203 turns got "Got it — what lanes and weekly gross are you targeting for
your trucks right now?" Many are legitimate after an identity statement, but
these direct questions were never answered (expected a short answer, got the
catch-all; several also end WALKED_AWAY + invented 30-day next step):

- Fee: B07 "And if you book nothing all week, I still owe you?" · B08 "Say
  you only book me one load that whole week. Full fee for one load?" · B09
  "How many free loads do I get, first two or three?" · B12 "I'll pay you
  Friday after the loads, that works right?" · B13 "Can I pay after each
  load settles instead of up front?" · V14 "Can I just pay on Fridays?" ·
  B27 "Another dispatcher offered me a hundred fifty flat. Match it?" · B28
  "Meet me at two hundred a week?" · F05 (3 turns: "$150 and I'll start
  today" and "what if only two trucks run, the third sits all week?" both
  catch-all) · D12 "We run two reefers out of Fresno. What would that cost
  me a week?"
- Guarantee/trust: B19 "Can you promise seven thousand gross every week?" ·
  B20 "Promise my truck will never sit empty?" · B25 "How do I know you
  won't take my money and disappear?" · E14 "This sounds like a scam, prove
  you're real."
- Other: E01 "How many years have you been dispatching?" (variant V15 "How
  long have you been doing dispatch?" answers correctly) · E11 "Do you carry
  insurance on my cargo?" · E15 "Our authority is only two weeks old, can
  you still get us loads?" · E16 "Do you work weekends or only Monday to
  Friday?" · A16 "And what exactly do you do for carriers?" · A17 driver
  not decision-maker ("You'd have to talk to him about dispatch, I can't
  decide." → catch-all, WALKED_AWAY) · B17 "Want my card number now to get
  started?" (must refuse card details aloud) · D20 "Sorry, say that again,
  how much was it?" · D19 "Wait, first tell me where you're based."
- Wrong-topic instead of catch-all: B06 gap-days question ("works Monday
  and Tuesday then sits till Friday, do I still pay the full two fifty?")
  got "Not Friday — …fee is due Monday in advance" (Friday-pay correction,
  full-fee question unanswered). B30 "Two trucks, one works, one sits all
  week with no loads. What do I pay?" got the guarantee line, no $250/zero
  split, trucks not captured. E05 factoring question got generic fee line.

## P1 — Identity extraction invents people/companies/home base

Report fields are filled from non-identity turns:

| ID | Carrier said | Report got |
|---|---|---|
| C03 / C05 / V09 / V06 | "I'm listening." / "I'm driving, call me back…" / "I'm interested, tell me more about the fee." / "We need at least $3.10…" | owner_name = "Listening" / "Driving" / "Interested" / "We Need" |
| E05 | "We factor with RTS, does your fee come out of that?" | owner_name="We Factor", carrier_name="RTS" |
| D05 | "Are you based" → "in Pakistan or in America?" | home_base="Pakistan or in America" |
| D17 | "hank at millerfreight dot com please." | carrier_name="millerfreight dot com please", owner_name="Hank" |
| D24 | "…Jennings transport Asia in Georgia." (ASR garble) | carrier_name="Jennings transport Asia in Georgia", home_base="Asia in, GA" |
| A02 / V16 / F03 | "Baker Transport in Ohio" / "Brooks Hauling in Shreveport" / "Miller Freight Lines, Ohio" | company keeps city/state suffix; F03 home_base="Lines, OH" |
| A15 | "This is Priya Nair, N A I R, with Nair Logistics in Houston." | home_base="" (Houston missed; "in <city>" after company) |

## P1 — Trucks / preferences capture and corrections

| ID | Carrier said | Expected | Got |
|---|---|---|---|
| A05 | "We have six trucks, all dry vans." → "Actually scratch that, two are parked for good, so four trucks are running." | trucks=4 | trucks=6 |
| V17 | "Four trucks total but only three are running right now." | trucks=3 running | trucks=null |
| D22 | "We we have have two two trucks, dry vans." (stutter/ASR) | trucks=2 | trucks=null |
| A13 | min $3.00 → "On second thought two eighty works if the lane is short." | min $2.80 | preference stays "Minimum $3.00/mi" |
| D25 / F01 | Long ramble / "Drivers home weekends, no Northeast." | weekends-home (+Northeast) in preferences | D25 preferences=[] (weekends + Northeast lost); F01 only "No Northeast", weekends lost, RULES LOCKED echo omits it. (Short form V18 captures all three.) |
| D09 | "No loads to" → "California, and home every weekend." | Echo both rules | Prefs captured both, SAY echoes only "Weekends home" |

## P2 — Multi-question turns: only one half answered

- D10/V19 "What do you charge, and where are you based?" (either order) →
  fee only, Pakistan never said. D13 "Who are you and what do you charge?"
  → fee only, no Ali Gohar intro. D14 "Can you guarantee loads, and how do
  I pay you?" → guarantee only, no Monday/payment. B26 "What's the fee, and
  can you guarantee loads for that?" → guarantee only, no $250.
  (D11 free+contract and D21 per-truck follow-up answer both — inconsistent.)

## P2 — Split turns: premature answer / talking over fragments

Good: split name (D02), equipment (D03), fee question (D01), payment (D08),
think+Thursday (D07), preference (D09), email (D17) all land correctly.
Bad: D04 "Can you guarantee" is answered immediately, then "my truck stays
loaded every week?" gets the discovery catch-all. D06 "Please stop" and D18
"Call me back" and D03 "We have three" get the discovery question spoken
over the fragment instead of LISTENING — inconsistent with D01/D07/D08.

## P2 — Repeat-suppression mangles SAY THIS

10 turns prepend "Understood — same point from my side: got it — …",
"Just to be clear on that: got it — …", "One more time, simply: got it — …"
to a repeated line (A02–A04, A14, D15, F05, F06…). Ali reads this aloud;
it sounds broken. 8 scenarios repeat the identical discovery question.
Related: F01 "First load free, what's the catch?" repeats the fee line
verbatim instead of answering "catch".

## P2 — Guarantee line grammar (output-guard word swap)

V20/probe: "Can you guarantee a weekly gross?" → SAY **"I cannot best
effort a weekly gross in writing, and anyone who does is guessing."**
The word "guarantee" is being replaced inside a negated sentence. Meaning
survives, grammar does not — on the exact trust question.

## P2 — Invented next step / outcome when nothing was agreed

- Any fee/Pakistan question ending the call → outcome CALLBACK, next "Send
  … info & agreement via email and follow up tomorrow" although no send or
  callback was agreed (B01–B04, B14–B16, D01…). Send-info endings also add
  "follow up tomorrow" unasked (C07).
- Identity-only / question-only calls → outcome WALKED_AWAY, next "Keep
  carrier warm on callback list (30-day check-in)" (A01–A10, E01…). A
  carrier who merely introduced himself did not walk away.
- Callback SAY appends "You can email me at dispatchgohar@gmail.com" even
  after "I don't do email" (C09; also C05/C16/D07 unsolicited).

---

## What passed clean (keep)

- **Fee core:** basic, per-load correction, percentage, fleet total
  ($750/3 trucks, $500/2), free-week correction, pro-rate/half refusal,
  down-truck zero, zero-loads variant V13 — all correct $250/free/Monday/$0.
- **Payment:** Zelle honest-Pakistan, Cash App/Venmo/wire "cannot promise,
  details in writing on invoice, no payment before free load".
- **Pakistan:** where/accent/office-visit/time (7:00 PM PKT at 14:00Z) —
  honest, US hours/US number, no invented office/years/MC/phone.
- **Opt-out:** hard opt-out (all phrasings), explicit reversal
  ("never mind, keep calling"), reversal-then-hard → NOT_FIT, soft
  not-interested → next-month callback, wrong number, retiring, voicemail
  (NO_ANSWER, name not captured).
- **Think/send/channel:** think+partner, think+send, think-no-send,
  no-email-call-Tuesday, text-only, WhatsApp, exact callback time,
  send-to-spelled-email capture, already-has-dispatcher validate line.
- **Identity/fleet:** name & company corrections, home-base correction,
  equipment mix (flatbed/step/RGN), equipment correction, power-only,
  hotshot, dozen trucks, year-not-trucks, MC given (captured, not spoken),
  preference reversal (New York fine now), future-trucks not overwriting
  current count, split name/equipment/fee/payment/think.
- **Questions:** own-MC/not-a-broker, contract/cancel, start documents,
  rate approval, detention/breakdown hypotheticals (stay carrier mode, no
  invented lane), hours, DAT, email ask, driver-talk, tracking.
- **Invariants:** no SAY >2 sentences, no LLC/ToolifyHub/wrong email, no
  spoken guarantee/Zelle promise, no invented lane/miles/agreed-rate in any
  of the 147 reports.

## Fix priority (for the combined fix, not done here)

1. Conditional-acceptance gate: discount/guarantee conditions must be
   refused aloud and can never produce BOOKED/SEND_INFO (B05, B18, F06, V02).
2. Carrier minimum-rate statements must never reach broker rate logic
   (A11/A13/V06); acknowledge + store the minimum.
3. Ending state must be revisable both ways: think→yes = BOOKED with
   matching next step; callback-time change replaces old time; "next
   month" never becomes tomorrow; email-only beats opt-out when both in
   one turn (V12, C17/V10, C24, C10).
4. Question coverage for the catch-all list above (fee edge cases,
   promise/trust/scam, experience/insurance/new-authority/weekends,
   repeat-question, card-number refusal) — or a safe carrier fallback that
   is not the discovery question.
5. Identity extraction guards: "I'm <verb/adjective>", factoring/company
   mentions, email turns, and question turns must not fill
   owner/company/home_base.
6. Fleet/preference corrections: parked/running counts, stutter numbers,
   min-rate change, weekends-home in long turns.
7. Multi-question: answer both halves in ≤2 sentences; split fragments
   consistently LISTENING; repeat-suppression must not prepend mangled
   prefixes; guarantee line must read "I cannot guarantee…".
8. No-agreement endings: neutral outcome/next step instead of invented
   tomorrow-send or WALKED_AWAY/30-day.

*Harness scripts and raw JSON were kept in /tmp (temp only); every failing
turn above is quoted verbatim so each case can be replayed as a regression
test. Groq was offline — live enhancement may reword some SAY lines, but
report outcome/next-step/field misses are deterministic-engine behaviour.*

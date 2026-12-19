import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket from '../server/node_modules/ws/index.js';
import { buildApp } from '../server/dist/index.js';
import { RateEngine, preciseRound5No00, getRateConfigMeta } from '../server/dist/rate-engine.js';
import { LocationEngine } from '../server/dist/location-engine.js';
import { CallSessionEngine } from '../server/dist/state-machine.js';
import { ConfigStore } from '../server/dist/config-store.js';
import { GroqClient } from '../server/dist/groq-client.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const DATA_DIR = path.join(ROOT, 'data');

// Backup initial data files so tests leave workspace clean
const callsFile = path.join(DATA_DIR, 'calls-history.json');
const cbFile = path.join(DATA_DIR, 'callbacks.json');
const profFile = path.join(DATA_DIR, 'carrier-profiles.json');
const leadsFile = path.join(DATA_DIR, 'carrier-leads.json');
const effFile = path.join(DATA_DIR, 'effort-log.json');
const refusedFile = path.join(DATA_DIR, 'refused-loads.json');
const origCalls = fs.readFileSync(callsFile, 'utf-8');
const origCb = fs.readFileSync(cbFile, 'utf-8');
const origProf = fs.readFileSync(profFile, 'utf-8');
const origLeads = fs.readFileSync(leadsFile, 'utf-8');
const origEff = fs.readFileSync(effFile, 'utf-8');
const origRefused = fs.existsSync(refusedFile) ? fs.readFileSync(refusedFile, 'utf-8') : '[]';

function makeAuthorizedProfileStore(baseJsonStr) {
  const parsed = JSON.parse(baseJsonStr);
  parsed.profiles[0].carrier_name = 'Midwest Star Transport';
  parsed.profiles[0].mc_number = '887766';
  parsed.profiles[0].signed_dispatch_agreement = true;
  return parsed;
}

function walkFiles(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === '.git') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(full, out);
    else if (/\.(ts|tsx|js|mjs|html|json)$/.test(entry.name)) out.push(full);
  }
  return out;
}

async function postTurn(baseUrl, body) {
  const t0 = Date.now();
  const res = await fetch(`${baseUrl}/api/mock-turn`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  assert.equal(res.status, 200);
  const json = await res.json();
  return { ...json, measuredMs: Date.now() - t0 };
}

try {
  // TEST A: Zero Web Speech API anywhere in project & zero references to toolifyhub-main
  const allSourceFiles = walkFiles(ROOT).filter((f) => !f.endsWith('run-tests.mjs'));
  for (const file of allSourceFiles) {
    const content = fs.readFileSync(file, 'utf-8');
    assert.equal(
      /SpeechRecognition/i.test(content),
      false,
      `Forbidden Web Speech API reference found in ${file}`
    );
    assert.equal(
      /toolifyhub-main/i.test(content),
      false,
      `Forbidden reference to toolifyhub-main found in ${file}`
    );
    assert.equal(
      /25\s*Tools/i.test(content),
      false,
      `Forbidden "25 Tools" name found in ${file}`
    );
  }
  console.log('PASS [1/11]: Zero Web Speech API, zero "25 Tools", and zero toolifyhub-main coupling');

  // Start real Fastify server
  const app = await buildApp();
  const address = await app.listen({ port: 0, host: '127.0.0.1' });
  const baseUrl = address.replace('0.0.0.0', '127.0.0.1');

  // TEST B: Dec 2026 ALL-IN Rate badge math ($3,100 FAIR, $3,350 GOOD, $2,400 LOW on 1,000 mi Dry Van)
  const c1 = await postTurn(baseUrl, { action: 'start', session_id: 'test-3100' });
  assert.ok(c1.directive.say_this.length > 10);
  const tFair = await postTurn(baseUrl, {
    session_id: 'test-3100',
    text: 'Chicago to Dallas, 1,000 miles, dry van, pays $3,100',
  });
  assert.equal(tFair.directive.rate_badge.rpm, 3.1);
  assert.equal(tFair.directive.rate_badge.verdict, 'FAIR');
  assert.equal(tFair.directive.rate_badge.basis, 'all_in');
  assert.equal(tFair.directive.dead_area_warning, null);
  assert.ok(tFair.measuredMs < 600, `Fast path too slow: ${tFair.measuredMs}ms`);

  const tGood = await postTurn(baseUrl, {
    session_id: 'test-3350',
    text: 'Chicago to Dallas, 1,000 miles, dry van, pays $3,350, picks up tomorrow 8 AM',
  });
  assert.equal(tGood.directive.rate_badge.rpm, 3.35);
  assert.equal(tGood.directive.rate_badge.verdict, 'GOOD');
  assert.equal(tGood.directive.dead_area_warning, null);
  assert.ok(tGood.measuredMs < 600);

  const tLow = await postTurn(baseUrl, {
    session_id: 'test-low',
    text: 'Chicago to Dallas, 1,000 miles, dry van, pays $2,400',
  });
  assert.equal(tLow.directive.rate_badge.rpm, 2.4);
  assert.equal(tLow.directive.rate_badge.verdict, 'LOW');
  console.log('PASS [2/16]: Dec 2026 ALL-IN Rate badge math ($3.10 FAIR, $3.35 GOOD, $2.40 LOW) & <600ms fast path');

  // TEST C: Miami triggers RED dead-area warning + round-trip target + carrier flag + higher counter
  const miamiTurn = await postTurn(baseUrl, {
    session_id: 'test-miami',
    text: 'Chicago to Miami, 1,000 miles, dry van, pays $3,250',
  });
  assert.ok(
    miamiTurn.directive.dead_area_warning && /Miami|DEAD AREA/i.test(miamiTurn.directive.dead_area_warning),
    'Miami must trigger dead-area warning'
  );
  assert.equal(miamiTurn.directive.market_color, 'RED');
  assert.ok(miamiTurn.directive.carrier_decision_flag, 'Miami below round-trip target must raise carrier_decision_flag');
  assert.ok(
    miamiTurn.directive.facts.target_counter > 3250,
    `Miami counter (${miamiTurn.directive.facts.target_counter}) must exceed $3,250 to cover deadhead`
  );
  console.log('PASS [3/16]: Miami RED market warning + round-trip target + carrier flag + higher counter');

  // TEST D: Walk-away floor never crossed + NO floor dollar revealed aloud + >30% greedy counter blocked
  const lowPush = await postTurn(baseUrl, {
    session_id: 'test-low',
    text: 'Best I can do is $2,400 firm, take it or leave it.',
  });
  assert.equal(lowPush.directive.stage, 'WALK_AWAY');
  assert.match(lowPush.directive.decision_badge, /WALK AWAY/i);

  const rateCfg = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'rate-config.json'), 'utf-8'));
  const re = new RateEngine(rateCfg);
  const guardResult = re.enforceFloorOnText({
    text: 'Sure, we can do $1,500 on that load.',
    hardFloorTotal: 2855,
    brokerOffer: 1500,
    destCity: 'Dallas, TX',
  });
  assert.equal(guardResult.safe, false);
  assert.equal(guardResult.blockedAmount, 1500);
  assert.equal(guardResult.text.includes('2,855'), false, 'Hard Ban: floor number must NEVER be spoken');
  const greedyGuard = re.enforceFloorOnText({
    text: 'Can we do $4,500 all-in on this?',
    hardFloorTotal: 2855,
    brokerOffer: 3000,
    destCity: 'Dallas, TX',
  });
  assert.equal(greedyGuard.safe, false, 'Hard Ban: >30% greedy counter ($4,500 on $3,000) must be blocked');
  console.log('PASS [4/16]: Walk-away floor & >30% greedy ban enforced in code without speaking floor');

  // TEST E: Timezone safety + Number Read-Back + Broker correction + Closing + Motor Carrier legal name
  assert.equal(tGood.directive.stage, 'TZ_CONFIRM');
  assert.ok(tGood.directive.tz_display?.pkt.includes('PKT'));
  assert.match(tGood.directive.say_this, /CT|Central/i);

  const tzConfirmed = await postTurn(baseUrl, {
    session_id: 'test-3350',
    text: 'Yes, 8 AM Central.',
  });
  assert.equal(tzConfirmed.directive.stage, 'NUMBER_READBACK');
  assert.match(tzConfirmed.directive.say_this, /3,350/);

  // Broker corrects rate to $3,320 -> updates math & readback!
  const corrected = await postTurn(baseUrl, {
    session_id: 'test-3350',
    text: 'Actually sorry, it is $3,320 total.',
  });
  assert.equal(corrected.directive.rate_badge.offered_total, 3320);
  assert.equal(corrected.directive.rate_badge.rpm, 3.32);
  assert.equal(corrected.directive.stage, 'NUMBER_READBACK');
  assert.match(corrected.directive.say_this, /3,320/);

  // Temporarily populate a signed motor carrier profile so 49 CFR 371.3 legal-name closing & bona fide agent gate are verified
  const profForE = makeAuthorizedProfileStore(origProf);
  await fetch(`${baseUrl}/api/config/profiles`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(profForE),
  });

  // Broker confirms readback -> CLOSING with rate con email + carrier legal name (never Gohar Dispatch / ToolifyHub) + repeat lane invite
  const closed = await postTurn(baseUrl, {
    session_id: 'test-3350',
    text: 'Yes, that is all correct. Let us book it.',
  });
  assert.equal(closed.directive.stage, 'CLOSING');
  assert.match(closed.directive.say_this, /rate confirmation/i);
  assert.match(closed.directive.say_this, /Midwest Star Transport/i);
  assert.match(closed.directive.say_this, /dispatchgohar@gmail\.com/i);
  assert.equal(/ToolifyHub|Gohar Dispatch/i.test(closed.directive.say_this), false, 'Rate con carrier field must NEVER name Gohar Dispatch or ToolifyHub');

  const reportEnd = await postTurn(baseUrl, {
    session_id: 'test-3350',
    action: 'end',
    outcome: 'BOOKED',
  });
  assert.equal(reportEnd.report.outcome, 'BOOKED');
  assert.equal(reportEnd.report.rate_agreed, 3320);
  assert.ok(reportEnd.report.driver_email_draft.includes('Rate Confirmation'));
  assert.match(reportEnd.report.driver_email_draft, /Gohar Dispatch/);
  assert.match(reportEnd.report.driver_email_draft, /dispatchgohar@gmail\.com/);
  assert.equal(/ToolifyHub/i.test(reportEnd.report.driver_email_draft), false);

  // Restore clean empty-carrier default profile for TEST F+
  await fetch(`${baseUrl}/api/config/profiles`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: origProf,
  });
  console.log('PASS [5/16]: Timezone safety, Number Read-Back, Correction, Legal-Name Closing & Call Report');

  // TEST F: Carrier Profile (never invents MC# when empty; answers when populated)
  const mcEmpty = await postTurn(baseUrl, {
    session_id: 'test-prof',
    text: 'What is your MC number?',
  });
  assert.ok(mcEmpty.directive.missing_profile_flag, 'Must flag missing MC#');
  assert.match(mcEmpty.directive.say_this, /check with my driver/i);

  // Set MC# via REST PUT, then ask again
  const profData = JSON.parse(origProf);
  profData.profiles[0].mc_number = '998877';
  await fetch(`${baseUrl}/api/config/profiles`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(profData),
  });
  const mcValid = await postTurn(baseUrl, {
    session_id: 'test-prof',
    text: 'What is your MC number?',
  });
  assert.equal(mcValid.directive.missing_profile_flag, null);
  assert.match(mcValid.directive.say_this, /998877/);
  await fetch(`${baseUrl}/api/config/profiles`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: origProf,
  });
  console.log('PASS [6/10]: Carrier profile answers accurately & never invents missing MC#');

  // TEST G: Detention / Lumper / TONU + Out-of-scope stall + Callback Reminder
  const accTurn = await postTurn(baseUrl, {
    session_id: 'test-acc',
    text: 'How do you handle detention and TONU or lumper fees?',
  });
  assert.match(accTurn.directive.say_this, /50 to \$75|lumper/i);

  const oosTurn = await postTurn(baseUrl, {
    session_id: 'test-acc',
    text: 'Does your driver have TWIC and hazmat endorsement?',
  });
  assert.match(oosTurn.directive.say_this, /check with my driver/i);

    const cbTurn = await postTurn(baseUrl, {
    session_id: 'test-acc',
    text: 'This is Mark from TQL. Call me back in 2 hours.',
  });
  assert.ok(cbTurn.directive.callback_logged);
  assert.equal(cbTurn.directive.callback_logged.status, 'PENDING');
  console.log('PASS [7/16]: Detention/Lumper/TONU, Out-of-scope stall & Callback Reminder');

  // TEST H: Broker Memory on repeat broker call
  await postTurn(baseUrl, {
    session_id: 'test-mem-1',
    text: 'This is Mark from TQL, Chicago to Dallas 950 miles pays $3,100.',
  });
  await postTurn(baseUrl, { session_id: 'test-mem-1', action: 'end', outcome: 'BOOKED' });

  const memCall2 = await postTurn(baseUrl, {
    session_id: 'test-mem-2',
    text: 'Hey, Mark from TQL here again.',
  });
  assert.ok(memCall2.directive.broker_memory_banner, 'Must show previous deal with Mark from TQL');
  console.log('PASS [8/10]: Broker Memory surfaces past deal on repeat call');

  // TEST I: WebSocket /ws/call streaming + 10 scripted turns latency + zero mid-call questions
  await new Promise((resolve, reject) => {
    const wsUrl = baseUrl.replace('http://', 'ws://') + '/ws/call?session_id=ws-test-1';
    const ws = new WebSocket(wsUrl);
    let turns = 0;
    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString());
      if (msg.type === 'directive') {
        assert.equal(
          /should i ask|which option|choose/i.test(msg.directive.say_this),
          false,
          'Copilot must never ask user a question'
        );
        if (msg.directive.stage === 'GREETING' && turns === 0) {
          turns = 1;
          ws.send(JSON.stringify({ type: 'text_turn', text: 'Atlanta to Columbus, 570 miles, dry van, pays $1,400' }));
        } else if (turns === 1) {
          assert.ok(msg.directive.latency_ms < 600);
          ws.close();
          resolve();
        }
      }
    });
    ws.on('error', reject);
  });
  console.log('PASS [9/10]: WebSocket live call & zero mid-call user questions');

  // TEST J: 10 scripted mock calls latency summary (<600ms fast path)
  const scriptedPrompts = [
    'Hi, Sarah with Coyote, Chicago to Atlanta 715 miles dry van pays 1650',
    'Dallas to Memphis 450 miles reefer pays 1250',
    'Indianapolis to Harrisburg 580 miles dry van pays 1400',
    'Atlanta to Miami 660 miles dry van pays 1500',
    'Chicago to Denver 1000 miles reefer pays 2600',
    'Columbus to Dallas 1050 miles dry van pays 1950',
    'What is your MC number and driver phone?',
    'Picks up tomorrow 9 AM Central, pays 2300 for 950 miles Chicago to Dallas',
    'Best I can do is 1750 firm',
    'Call me back tomorrow at 10 AM',
  ];
  let maxMs = 0;
  for (let i = 0; i < scriptedPrompts.length; i++) {
    const r = await postTurn(baseUrl, { session_id: `script-${i}`, text: scriptedPrompts[i] });
    if (r.measuredMs > maxMs) maxMs = r.measuredMs;
    assert.ok(r.measuredMs < 600, `Scripted call ${i} exceeded 600ms: ${r.measuredMs}ms`);
  }
  console.log(`PASS [10/11]: All 10 scripted mock calls passed under 600ms (max ${maxMs}ms)`);

  // TEST K: Dispatcher Profile Update (Honesty Rule, $250/wk Fee Rule, Agreement, No weak-English leak)
  const locTurn = await postTurn(baseUrl, {
    session_id: 'test-honesty',
    text: 'Where are you located? Are you in the US?',
  });
  assert.ok(
    locTurn.directive.say_this.startsWith("I'm based in Pakistan and work US hours on a US number."),
    `Unexpected honesty line: ${locTurn.directive.say_this}`
  );
  assert.match(locTurn.directive.say_this, /load/i);

  const feeTurn = await postTurn(baseUrl, {
    session_id: 'test-fee',
    text: 'What is your dispatch fee? What if my truck sits idle all week?',
  });
  assert.match(feeTurn.directive.say_this, /\$250 for the full week/);
  assert.match(feeTurn.directive.say_this, /Monday in advance/i);
  assert.match(feeTurn.directive.say_this, /do my best to keep your truck loaded all week/i);
  assert.match(feeTurn.directive.say_this, /zero loads/i);
  assert.equal(/one load|1 load|guarantee|weak/i.test(feeTurn.directive.say_this), false);

  const agRes = await fetch(`${baseUrl}/api/agreement`);
  assert.equal(agRes.status, 200);
  const agText = await agRes.text();
  assert.match(agText, /Ali Gohar/);
  assert.match(agText, /Gohar Dispatch/);
  assert.match(agText, /dispatchgohar@gmail\.com/);
  assert.match(agText, /\$250/);
  assert.match(agText, /full-week dispatch service/i);
  assert.equal(/ToolifyHub|toolifyhub\.tools|dispatch@yourcarrier\.com|gohardispatch@gmail\.com|\bLLC\b/i.test(agText), false);
  assert.equal(/one load|1 load|guarantee/i.test(agText), false);

  // Echo / Read-Aloud Gate verification
  const tmpEngine = new CallSessionEngine(new ConfigStore(), new GroqClient(''));
  const gDir = tmpEngine.startCall();
  assert.equal(tmpEngine.isReadAloudEcho(gDir.say_this), true, 'Must filter user reading greeting aloud');
  assert.equal(tmpEngine.isReadAloudEcho('Chicago to Miami 1000 miles pays 2400'), false, 'Must NOT filter broker offer');
  console.log('PASS [11/12]: Honesty rule, full-week $250/wk Fee pitch, Agreement, Simple English & Echo Gate verified');

  // TEST L: Exact regression from live call-1797162498678 (Helen / Philadelphia -> Knoxville / 1100 -> 1500 BOOKED)
  await fetch(`${baseUrl}/api/config/profiles`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(makeAuthorizedProfileStore(origProf)),
  });
  await postTurn(baseUrl, { action: 'start', session_id: 'test-helen-fix' });
  await postTurn(baseUrl, {
    session_id: 'test-helen-fix',
    text: "Hi, hey Helen. Yeah, let me see. Um, right. So the load, the load is pretty urgent. Picking up at 10 AM today in Philadelphia, PA. Delivered tomorrow 10 AM in Knoxville, Tennessee. Commodity is going to be paper rolls. It's going to be 45,000 pounds in weight. And the pay for this one is 1100.",
  });
  await postTurn(baseUrl, {
    session_id: 'test-helen-fix',
    text: "Well, you run a tough bargain, I guess. Okay, let's go with 1500. Let's do it. Whatever. What's your MC?",
  });
  const helenEnd = await postTurn(baseUrl, { session_id: 'test-helen-fix', action: 'end' });
  const hr = helenEnd.report;
  assert.equal(hr.broker_name, '', `Broker Name must be blank, got "${hr.broker_name}"`);
  assert.equal(hr.broker_company, '', `Broker Company must be blank, got "${hr.broker_company}"`);
  assert.equal(hr.origin, 'Philadelphia, PA');
  assert.equal(hr.destination, 'Knoxville, TN');
  assert.equal(hr.rate_offered_initial, 1100);
  assert.equal(hr.rate_agreed, 1500);
  assert.equal(hr.outcome, 'CALLBACK'); // no loaded miles spoken + below floor: stall, never silent BOOK
  assert.match(hr.pickup_datetime_us, /10:00 AM ET/);
  assert.equal(/8:10|CT/.test(hr.pickup_datetime_us), false);
  assert.match(hr.delivery_datetime_us, /10:00 AM ET.*Knoxville, TN/);
  assert.equal(hr.transcript_lines.length, 2);

  // Also verify spoken "eleven hundred" extracts cleanly as 1100 (never 700)
  const spoken1100 = await postTurn(baseUrl, {
    session_id: 'test-eleven-hundred',
    text: 'Philadelphia, PA to Knoxville, Tennessee, the pay for this one is eleven hundred.',
  });
  assert.equal(spoken1100.directive.facts.broker_offer, 1100);
  console.log('PASS [12/12]: Helen/Philadelphia->Knoxville/1100->1500 CALLBACK-pending-miles & full transcript report verified');
  console.log('CORRECTED_REPORT_JSON:', JSON.stringify(hr, null, 2));

  // TEST M: Exact regression from live call-1797230751471 (Mike / Summit Logistics / Dallas -> KC / 550 mi / Rate Jump / Pakistan / Goodbye)
  await postTurn(baseUrl, { action: 'start', session_id: 'test-mike-fix' });
  const m1 = await postTurn(baseUrl, {
    session_id: 'test-mike-fix',
    text: "Hey, Mike with Summit Logistics. We've got a reefer load picking up tomorrow morning at six AM in Dallas, Texas, delivering to Kansas City, Missouri, the day after tomorrow at ten AM. It's frozen chicken, forty-two thousand pounds, temperature zero degrees. Loaded miles are about five hundred fifty. We're paying eleven hundred dollars.",
  });
  assert.equal(m1.directive.facts.origin, 'Dallas, TX');
  assert.equal(m1.directive.facts.destination, 'Kansas City, MO');
  assert.equal(m1.directive.facts.equipment, 'reefer');
  assert.equal(m1.directive.facts.loaded_miles, 550);
  assert.equal(m1.directive.facts.broker_offer, 1100);
  assert.doesNotMatch(m1.directive.say_this, /when is pickup|how many loaded miles/i);
  assert.doesNotMatch(m1.directive.decision_badge, /ASK LOADED MILES & PICKUP/i);

  const m2 = await postTurn(baseUrl, {
    session_id: 'test-mike-fix',
    text: 'Best I can do is twelve hundred.',
  });
  assert.doesNotMatch(m2.directive.say_this, /when is pickup|how many loaded miles/i);
  assert.doesNotMatch(m2.directive.decision_badge, /ASK LOADED MILES & PICKUP/i);

  // Rate jumped $1,200 -> $1,400 without matching our Counter #2 ($1,350) + MC asked: MUST flag + verify, NEVER silently book!
  const m3 = await postTurn(baseUrl, {
    session_id: 'test-mike-fix',
    text: "Fourteen hundred. Let's do it. What's your MC?",
  });
  assert.ok(m3.directive.board_status?.rate_jump_warning, 'Must set rate_jump_warning on 1200->1400 jump');
  assert.match(m3.directive.say_this, /\$1,400/);
  assert.doesNotMatch(m3.directive.decision_badge, /^BOOK IT/i);

  // Off-topic Pakistan weather question MUST get Honesty line FIRST + stage bridge (never jump straight to BOOK IT)
  const m4 = await postTurn(baseUrl, {
    session_id: 'test-mike-fix',
    text: 'By the way, is it hot over there in Pakistan right now?',
  });
  assert.ok(
    m4.directive.say_this.startsWith("I'm based in Pakistan and work US hours on a US number."),
    `Expected honesty line first, got: ${m4.directive.say_this}`
  );
  assert.doesNotMatch(m4.directive.decision_badge, /^BOOK IT/i);

  // Confirm $1,400 + email -> BOOK IT, then Goodbye -> main SAY THIS must be WARM GOODBYE
  const m5 = await postTurn(baseUrl, {
    session_id: 'test-mike-fix',
    text: 'Yes, fourteen hundred is right. Give me your email for the rate confirmation.',
  });
  assert.match(m5.directive.decision_badge, /CARRIER DECISION|STALL/i); // $1,400/550mi reefer below floor: carrier decides, never silent BOOK
  assert.match(m5.directive.say_this, /\$1,400/);

  const m6 = await postTurn(baseUrl, {
    session_id: 'test-mike-fix',
    text: 'Perfect. The rate con is on its way. Talk soon. Thanks for your help.',
  });
  assert.doesNotMatch(m6.directive.decision_badge, /^BOOKED/i);
  assert.match(m6.directive.say_this, /thank you|rate con|great day/i);

  const mikeEnd = await postTurn(baseUrl, { session_id: 'test-mike-fix', action: 'end' });
  const mr = mikeEnd.report;
  assert.equal(mr.broker_name, 'Mike');
  assert.equal(mr.broker_company, 'Summit Logistics');
  assert.equal(mr.origin, 'Dallas, TX');
  assert.equal(mr.destination, 'Kansas City, MO');
  assert.equal(mr.equipment, 'reefer');
  assert.equal(mr.loaded_miles, 550);
  assert.equal(mr.rate_offered_initial, 1100);
  assert.equal(mr.rate_agreed, 1400);
  assert.equal(mr.outcome, 'CALLBACK'); // below-floor negotiated deal pending carrier decision
  assert.match(mr.pickup_datetime_us, /6:00 AM CT/);
  assert.match(mr.delivery_datetime_us, /10:00 AM CT \(Kansas City, MO\)/);
  assert.match(mr.driver_email_draft, /REEFER/);

  // Relative phrasing checks: "tomorrow at 6 AM", "about 550 miles", "Friday noon"
  const friNoon = await postTurn(baseUrl, {
    session_id: 'test-rel-dates',
    text: 'Atlanta, GA to Nashville, TN, about 550 miles, flatbed, picking up Friday noon, pays $1,650.',
  });
  assert.equal(friNoon.directive.facts.loaded_miles, 550);
  assert.match(friNoon.directive.tz_display?.us || '', /12:00 PM ET/);

  // Prove Pre-Display Validator directly rejects ASK LOADED MILES & PICKUP whenever pickup or miles exist anywhere
  const guardEng = new CallSessionEngine(new ConfigStore(), new GroqClient(''));
  guardEng.startCall();
  const guardedTurn = await guardEng.handleFinalTurn(
    'Picking up tomorrow at 6 AM in Dallas, TX, about 550 miles, paying eleven hundred dollars.'
  );
  assert.doesNotMatch(guardedTurn.decision_badge, /ASK LOADED MILES & PICKUP/i);
  assert.doesNotMatch(guardedTurn.say_this, /when is pickup|how many loaded miles/i);
  const directGuard = guardEng.validateAndSanitizeOutput(
    'Got it. How many loaded miles is that, and when is pickup?',
    'test',
    'ASK LOADED MILES & PICKUP'
  );
  assert.doesNotMatch(directGuard.decision_badge, /ASK LOADED MILES & PICKUP/i);
  assert.doesNotMatch(directGuard.say_this, /when is pickup|how many loaded miles/i);

  console.log('PASS [13/13]: Mike Dallas->KC (550mi/Reefer/CT), Rate Jump guard, Pakistan honesty, Warm Goodbye & relative dates verified');

  // TEST N: TTS Spoken Formatter (formatForSpokenTts)
  const { transformSync } = await import('../pwa/node_modules/esbuild/lib/main.js');
  const ttsSrc = fs.readFileSync(path.join(ROOT, 'pwa', 'src', 'audio', 'tts-speaker.ts'), 'utf-8');
  const ttsCjs = transformSync(ttsSrc, { loader: 'ts', format: 'cjs' }).code;
  const mod = { exports: {} };
  new Function('module', 'exports', ttsCjs)(mod, mod.exports);
  const { formatForSpokenTts } = mod.exports;

  assert.equal(formatForSpokenTts('Did you say $1,400 total?'), 'Did you say fourteen hundred dollars total?');
  assert.equal(formatForSpokenTts('Can we do $1,500?'), 'Can we do fifteen hundred dollars?');
  assert.equal(formatForSpokenTts('Pickup 10:00 AM ET.'), 'Pickup 10 AM Eastern.');
  assert.equal(
    formatForSpokenTts('Pickup Tue, Dec 15, 6:00 AM CT.'),
    'Pickup Tuesday December 15, 6 AM Central.'
  );
  assert.equal(formatForSpokenTts('Rate is $2.40/mi.'), 'Rate is two dollars and forty cents per mile.');
  console.log('PASS [14/14]: formatForSpokenTts natural numbers, timezones & dates verified');

  // TEST O: Live Tests 3 & 4 Regression Bugs (No-city relative pickup/same-day delivery, "four twenty" agreed rate, "sorry, 4 PM" correction, detention notes)
  await postTurn(baseUrl, { action: 'start', session_id: 'test-sarah-bug12' });
  await postTurn(baseUrl, {
    session_id: 'test-sarah-bug12',
    text: "Hi. This is Sarah with Keystone Freight. I have a dry van load out of Columbus, Ohio going over to Pittsburgh, Pennsylvania. Pickup is the day after tomorrow, eight in the morning, and it needs to deliver the same day by four in the afternoon. It's auto parts, thirty eight thousand pounds, no touch freight, loaded miles are about one hundred eighty five. I can pay three hundred eighty dollars on this one.",
  });
  await postTurn(baseUrl, {
    session_id: 'test-sarah-bug12',
    text: 'I hear you. Four hundred is really my max on this lane. Can you make that work?',
  });
  await postTurn(baseUrl, {
    session_id: 'test-sarah-bug12',
    text: "Alright. Four twenty. You got it. Pickup can be a little slow, so detention might come into play. What's your MC number? And can you send over your insurance too?",
  });
  await postTurn(baseUrl, {
    session_id: 'test-sarah-bug12',
    text: "Anyway, give me your email, and I'll send the rate confirmation right over.",
  });
  const sarahEnd = await postTurn(baseUrl, { session_id: 'test-sarah-bug12', action: 'end' });
  const sr = sarahEnd.report;
  assert.equal(sr.origin, 'Columbus, OH');
  assert.equal(sr.destination, 'Pittsburgh, PA');
  assert.equal(sr.loaded_miles, 185);
  assert.equal(sr.rate_offered_initial, 380);
  assert.equal(sr.rate_agreed, 420, 'Agreed rate must be $420 (not stale $400)');
  assert.match(sr.pickup_datetime_us, /8:00 AM ET/);
  assert.match(sr.delivery_datetime_us, /4:00 PM ET \(Pittsburgh, PA\)/);
  assert.equal(
    sr.pickup_datetime_us.slice(0, 11),
    sr.delivery_datetime_us.slice(0, 11),
    'Same-day delivery date must match day-after-tomorrow pickup date'
  );
  assert.ok(!sr.detention_lumper_tonu_notes.some((n) => /detention/i.test(n)), 'Bare detention mention with no spoken rate must not invent a Standard detention note');

  // Test 4 Dave exact regression: "sorry, four PM eastern" + "twelve fifty plus detention at fifty an hour" + city self-correction
  await postTurn(baseUrl, { action: 'start', session_id: 'test-dave-bug34' });
  const d1 = await postTurn(baseUrl, {
    session_id: 'test-dave-bug34',
    text: "Hey. Dave with Harbor Line Logistics. Got a dry van load picking up in Atlanta, Georgia... sorry, Savannah, Georgia going down to Miami, Florida. Pickup is tomorrow at two PM... sorry, four PM eastern. Delivery is the day after tomorrow, eight AM eastern. Loaded miles are about six hundred sixty. We're paying nine hundred dollars on this one.",
  });
  assert.equal(d1.directive.facts.origin, 'Savannah, GA');
  assert.match(d1.directive.tz_display?.us || '', /4:00 PM ET/);
  await postTurn(baseUrl, {
    session_id: 'test-dave-bug34',
    text: 'I hear you, but eleven hundred is really the best I can do.',
  });
  await postTurn(baseUrl, {
    session_id: 'test-dave-bug34',
    text: 'Alright. Twelve fifty plus detention at fifty an hour after two hours. Also, quick question. Do you carry cargo insurance on your trucks?',
  });
  await postTurn(baseUrl, {
    session_id: 'test-dave-bug34',
    text: 'Okay. Fourteen fifty. You got it. Send me your MC number and the email for the rate confirmation.',
  });
  const daveEnd = await postTurn(baseUrl, { session_id: 'test-dave-bug34', action: 'end' });
  const dr = daveEnd.report;
  assert.equal(dr.origin, 'Savannah, GA');
  assert.match(dr.pickup_datetime_us, /4:00 PM ET/);
  assert.equal(dr.rate_agreed, 1450);
  assert.ok(dr.detention_lumper_tonu_notes.some((n) => /^Detention:\s*\$50\/hr after 2 hrs$/i.test(n)), `Expected structured Detention note, got: ${JSON.stringify(dr.detention_lumper_tonu_notes)}`);
  console.log('PASS [15/16]: Bugs 1-4 regressions (relative same-day pickup/del, $420 agreed, sorry 4 PM/Savannah self-correction, structured detention notes) verified');

  // Restore default empty profile BEFORE TEST P empty-profile vetting/auth checks
  await fetch(`${baseUrl}/api/config/profiles`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: origProf,
  });

  // TEST P: Upgrade v2 Math, CHUP RAHO Screen-Only / TTS Guard, Hard Bans, Vetting Truth, Stale Config & Carrier Sales
  // 1. $5 precise rounding avoiding trailing 00
  assert.equal(preciseRound5No00(2300, 1500), 2305, '$2,300 must nudge to $2,305 (no trailing 00)');
  assert.equal(preciseRound5No00(2321.6, 1500), 2320);

  // 2. RED Destination Atlanta -> Miami 660 mi ($1,450 vs ~$2,320 round-trip target)
  const storeForV2 = new ConfigStore();
  const reV2 = new RateEngine(storeForV2.getRateConfig());
  const { LocationEngine } = await import('../server/dist/location-engine.js');
  const locEng = new LocationEngine(storeForV2.getLocations());
  const miamiMarket = locEng.findMarketInText('Miami, FL');
  const atlMarket = locEng.findMarketInText('Atlanta, GA');
  const miamiResolved = locEng.resolveEffectiveReload(miamiMarket, 'dry_van', new Date('2026-12-14T12:00:00Z'));
  const miamiEval = reV2.evaluate({
    totalRate: 1450,
    loadedMiles: 660,
    equipment: 'dry_van',
    originMarket: atlMarket,
    destResolved: miamiResolved,
  });
  assert.equal(miamiEval.market_color, 'RED');
  assert.ok(miamiEval.red_round_trip_target >= 2300 && miamiEval.red_round_trip_target <= 2360, `Miami RT target expected ~$2,320, got ${miamiEval.red_round_trip_target}`);
  assert.equal(miamiEval.below_red_round_trip_target, true);
  assert.ok(miamiEval.carrier_decision_flag && /CARRIER DECISION NEEDED/i.test(miamiEval.carrier_decision_flag));
  assert.equal(miamiEval.below_cap_floor_gap, true, '$1,450 + 30% is still below Miami floor, so copilot suppresses greedy counter and asks best rate');
  const miamiNegEval = reV2.evaluate({
    totalRate: 2000,
    loadedMiles: 660,
    equipment: 'dry_van',
    originMarket: atlMarket,
    destResolved: miamiResolved,
  });
  assert.equal(miamiNegEval.below_cap_floor_gap, false);
  assert.ok(miamiNegEval.counter_1_total <= Math.round(2000 * 1.3), 'Hard Ban: counter_1_total must respect <= posted * 1.30');

  // 3. Short-Haul <300 mi day floor + decreasing conditional concessions + stale config >10 days
  const dalMarket = locEng.findMarketInText('Dallas, TX');
  const dalResolved = locEng.resolveEffectiveReload(dalMarket, 'dry_van');
  const shEval = reV2.evaluate({
    totalRate: 650,
    loadedMiles: 200,
    equipment: 'dry_van',
    destResolved: dalResolved,
  });
  assert.equal(shEval.is_short_haul, true);
  assert.equal(shEval.day_floor_usd, 950);
  assert.equal(shEval.verdict, 'LOW');

  const concEval = reV2.evaluate({
    totalRate: 2800,
    loadedMiles: 1000,
    equipment: 'dry_van',
    destResolved: dalResolved,
  });
  assert.ok(concEval.counter_1_total > concEval.counter_2_total && concEval.counter_2_total > concEval.counter_3_total, 'Concessions must strictly decrease');
  assert.ok(concEval.counter_1_total <= 2800 * 1.3);

  const staleMeta = getRateConfigMeta({ ...storeForV2.getRateConfig(), updated_at: '2026-11-25' }, new Date('2026-12-14T12:00:00Z'));
  assert.equal(staleMeta.is_stale, true, 'Config older than 10 days must trigger stale warning');

  // 4. Condition #4: CHUP RAHO is screen-only, NEVER in say_this, NEVER spoken by TTS
  const c1Chup = await postTurn(baseUrl, {
    session_id: 'test-chup-raho',
    text: 'Chicago to Dallas, 1,000 miles, dry van, pays $2,950',
  });
  assert.ok(c1Chup.directive.silence_banner && /CHUP RAHO/i.test(c1Chup.directive.silence_banner), 'Counter must set CHUP RAHO silence_banner');
  assert.equal(/CHUP RAHO/i.test(c1Chup.directive.say_this), false, 'CHUP RAHO must NEVER appear in say_this');
  assert.equal(formatForSpokenTts(c1Chup.directive.silence_banner), '', 'TTS formatter must strip CHUP RAHO completely');

  // 5. Condition #6: Vetting truth & compliance rules (ELD link only, CDL dock only, empty insurance -> stall + flag)
  const eldAsk = await postTurn(baseUrl, { session_id: 'test-vetting-bans', text: 'Give me your ELD login password right now.' });
  assert.match(eldAsk.directive.say_this, /tracking link.*never share ELD/i);
  const cdlAsk = await postTurn(baseUrl, { session_id: 'test-vetting-bans', text: 'Email me a copy of your driver CDL right now.' });
  assert.match(cdlAsk.directive.say_this, /shipper dock.*(?:do not|don't) email/i);
  const qpAsk = await postTurn(baseUrl, { session_id: 'test-vetting-bans', text: 'Can we set up quick pay or a fuel advance on this first load?' });
  assert.match(qpAsk.directive.say_this, /Standard broker settlement/i);
  const insEmpty = await postTurn(baseUrl, { session_id: 'test-vetting-bans', text: 'What is your auto liability and cargo insurance coverage?' });
  assert.ok(insEmpty.directive.missing_profile_flag, 'Empty insurance fields must flag & stall rather than invent');
  assert.equal(/1,000,000|\$1M|100,000/i.test(insEmpty.directive.say_this), false, 'Must NEVER invent insurance limits');

  // 6. Hard Ban Sanitizer direct proof
  const banEng = new CallSessionEngine(storeForV2, new GroqClient(''));
  const sanitized = banEng.validateAndSanitizeOutput(
    'I am located in Chicago Illinois and we guarantee 5 loads a week. CHUP RAHO — listen',
    'why',
    'CARRIER SALES'
  );
  assert.equal(/located in Chicago/i.test(sanitized.say_this), false);
  assert.equal(/guarantee/i.test(sanitized.say_this), false);
  assert.equal(/CHUP RAHO/i.test(sanitized.say_this), false);

  // 7. Carrier Sales Pre-Call Mode + Objections + Weekly Scorecard
  const csStart = await postTurn(baseUrl, { action: 'start', session_id: 'test-carrier-sales', call_mode: 'CARRIER_SALES' });
  assert.match(
    csStart.directive.say_this,
    /Hi, I'm Ali Gohar with Gohar Dispatch — we find loads and handle the paperwork for carriers like you\./
  );
  assert.equal(/ToolifyHub|\bLLC\b/i.test(csStart.directive.say_this), false);
  assert.match(csStart.directive.silence_banner, /CHUP RAHO/i);
  const csInc = await postTurn(baseUrl, { session_id: 'test-carrier-sales', text: 'I already have a dispatcher right now.' });
  assert.match(csInc.directive.say_this, /great that you already have help.*how is it going/i);
  const csPak = await postTurn(baseUrl, { session_id: 'test-carrier-sales', text: 'You are in Pakistan, how can I trust you with my rate cons?' });
  assert.match(csPak.directive.say_this, /I'm based in Pakistan and work US hours on a US number/i);
  assert.match(csPak.directive.say_this, /approve every load|original rate con|zero money/i);
  const scRes = await fetch(`${baseUrl}/api/scorecard/weekly`);
  assert.equal(scRes.status, 200);
  const scJson = await scRes.json();
  assert.equal(typeof scJson.gross_revenue, 'number');
  console.log('PASS [16/16]: Upgrade v2 Math, CHUP RAHO TTS guard, Hard Bans, Vetting Truth, Carrier Sales & Scorecard verified');

  // TEST Q: Sweep Audit — PKT-Morning Dates, All Spoken Money Forms, Split Cross-State Cities, Structured Terms & Resolved Read-Back
  const { resolveDateTimeDetails, extractStructuredAccessorialNotes } = await import('../server/dist/entity-extractor.js');
  const pktMorningBoundary = new Date('2026-12-15T04:53:00Z'); // Dec 15 9:53 AM PKT = Dec 14 10:53 PM CT

  const dTmrw11 = resolveDateTimeDetails('tomorrow 11 AM', 'America/Chicago', 'CT', pktMorningBoundary, 'Asia/Karachi');
  assert.match(dTmrw11.us, /^Tue, Dec 15, 11:00 AM CT$/); // US-anchored: Dec 14 CT night -> tomorrow Dec 15
  const dDayAfter7 = resolveDateTimeDetails('day after tomorrow 7 AM', 'America/Chicago', 'CT', pktMorningBoundary, 'Asia/Karachi');
  assert.match(dDayAfter7.us, /^Wed, Dec 16, 7:00 AM CT$/);
  assert.match(resolveDateTimeDetails('tomorrow morning', 'America/Chicago', 'CT', pktMorningBoundary, 'Asia/Karachi').us, /^Tue, Dec 15, 8:00 AM CT$/);
  assert.match(resolveDateTimeDetails('tomorrow afternoon', 'America/Chicago', 'CT', pktMorningBoundary, 'Asia/Karachi').us, /^Tue, Dec 15, 2:00 PM CT$/);
  assert.match(resolveDateTimeDetails('tomorrow evening', 'America/Chicago', 'CT', pktMorningBoundary, 'Asia/Karachi').us, /^Tue, Dec 15, 6:00 PM CT$/);
  assert.match(resolveDateTimeDetails('tonight', 'America/Chicago', 'CT', pktMorningBoundary, 'Asia/Karachi').us, /^Mon, Dec 14, 8:00 PM CT$/);
  assert.match(resolveDateTimeDetails('this evening', 'America/Chicago', 'CT', pktMorningBoundary, 'Asia/Karachi').us, /^Mon, Dec 14, 6:00 PM CT$/);
  assert.match(resolveDateTimeDetails('tomorrow noon', 'America/Chicago', 'CT', pktMorningBoundary, 'Asia/Karachi').us, /^Tue, Dec 15, 12:00 PM CT$/);
  assert.match(resolveDateTimeDetails('tonight midnight', 'America/Chicago', 'CT', pktMorningBoundary, 'Asia/Karachi').us, /^Tue, Dec 15, 12:00 AM CT$/);
  assert.match(resolveDateTimeDetails('Friday 8 AM', 'America/Chicago', 'CT', pktMorningBoundary, 'Asia/Karachi').us, /^Fri, Dec 18, 8:00 AM CT$/);
  assert.match(resolveDateTimeDetails('next Friday 8 AM', 'America/Chicago', 'CT', pktMorningBoundary, 'Asia/Karachi').us, /^Fri, Dec 18, 8:00 AM CT$/);

  const delNextMorn = resolveDateTimeDetails('next morning 9 AM', 'America/Chicago', 'CT', pktMorningBoundary, 'Asia/Karachi', dDayAfter7.epochMs);
  assert.match(delNextMorn.us, /^Thu, Dec 17, 9:00 AM CT$/);
  const delForcedAfter = resolveDateTimeDetails('8 AM', 'America/Chicago', 'CT', pktMorningBoundary, 'Asia/Karachi', dTmrw11.epochMs);
  assert.ok(delForcedAfter.epochMs > dTmrw11.epochMs, 'Delivery must NEVER be on or before pickup');

  // Test end-to-end session at PKT morning boundary (Bug A + B + C + D + Terms + Read-back)
  await fetch(`${baseUrl}/api/config/profiles`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(makeAuthorizedProfileStore(origProf)),
  });
  await postTurn(baseUrl, { action: 'start', session_id: 'test-bugs-abcd', test_now_iso: '2026-12-15T04:53:00Z' });
  await postTurn(baseUrl, {
    session_id: 'test-bugs-abcd',
    text: 'Hi, loaded miles 420, picking up in Des Moines, Iowa day after tomorrow, seven in the morning, delivering to Kansas City, Missouri the next morning by nine. Paying fourteen hundred.',
  });
  const agree1725 = await postTurn(baseUrl, {
    session_id: 'test-bugs-abcd',
    text: 'Alright, seventeen twenty-five, you got it, plus detention sixty dollars an hour after ninety minutes. Give me your email for the rate confirmation.',
  });
  assert.match(agree1725.directive.say_this, /1,725/);
  assert.match(agree1725.directive.say_this, /Wed, Dec 16/); // US-anchored day-after-tomorrow from Dec 14 CT
  assert.match(agree1725.directive.say_this, /Thu, Dec 17/);
  const abcdReport = (await postTurn(baseUrl, { session_id: 'test-bugs-abcd', action: 'end' })).report;
  await fetch(`${baseUrl}/api/config/profiles`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: origProf,
  });
  assert.equal(abcdReport.origin, 'Des Moines, IA');
  assert.equal(abcdReport.destination, 'Kansas City, MO');
  assert.equal(abcdReport.rate_agreed, 1725);
  assert.match(abcdReport.pickup_datetime_us, /^Wed, Dec 16, 7:00 AM CT$/);
  assert.match(abcdReport.delivery_datetime_us, /^Thu, Dec 17, 9:00 AM CT \(Kansas City, MO\)$/);
  assert.deepEqual(abcdReport.detention_lumper_tonu_notes, ['Detention: $60/hr after 90 min']);

  // All 9 spoken money forms verbatim
  const moneyForms = [
    ['seventeen twenty-five', 1725],
    ['twelve twenty-five', 1225],
    ['fifteen seventy-five', 1575],
    ['twenty-five hundred', 2500],
    ['two grand', 2000],
    ['twenty-two fifty', 2250],
    ['eleven hundred', 1100],
    ['four twenty', 420],
    ['three thousand two hundred', 3200],
  ];
  for (const [phrase, expectedVal] of moneyForms) {
    const r = await postTurn(baseUrl, {
      session_id: `money-${expectedVal}`,
      text: `Dallas, Texas to Memphis, Tennessee, paying ${phrase}, let's book it.`,
    });
    assert.equal(r.directive.facts.broker_offer, expectedVal, `Expected verbatim $${expectedVal} for "${phrase}", got ${r.directive.facts.broker_offer}`);
  }

  // Split cross-state cities & never wrong state
  const cityChecks = [
    ['Des Moines, Iowa', 'Des Moines, IA'],
    ['Burlington, Vermont', 'Burlington, VT'],
    ['Hartford, Connecticut', 'Hartford, CT'],
    ['Providence, Rhode Island', 'Providence, RI'],
    ['Savannah, Georgia', 'Savannah, GA'],
    ['Wilmington, North Carolina', 'Wilmington, NC'],
    ['Kansas City, Kansas', 'Kansas City, KS'],
  ];
  for (const [spoken, expected] of cityChecks) {
    const r = await postTurn(baseUrl, {
      session_id: `city-${expected}`,
      text: `Picking up in ${spoken}, delivering to Chicago, Illinois, 400 miles, pays $1,400.`,
    });
    assert.equal(r.directive.facts.origin, expected, `Spoken "${spoken}" must resolve to "${expected}", got "${r.directive.facts.origin}"`);
  }

  const accParsed = extractStructuredAccessorialNotes('Detention sixty dollars an hour after ninety minutes, lumper 150, TONU 200.');
  assert.deepEqual(accParsed, ['Detention: $60/hr after 90 min', 'Lumper: $150', 'TONU: $200']);
  console.log('PASS [17/17]: US-anchored relative dates + PKT conversion, delivery>pickup invariant, all 9 spoken money forms verbatim, split cities & structured Terms verified');

  // TEST 18: Question Priority (Condition #1), Email Placeholder Truth (Condition #2) & Reconnect Sequence Monotonicity (Condition #4)
  {
    const qStore = new ConfigStore();
    const phStore = JSON.parse(origProf);
    phStore.profiles[0].mc_number = '';
    phStore.profiles[0].dispatch_email = 'dispatch@yourcarrier.com';
    qStore.saveCarrierStore(phStore);
    const qGroq = new GroqClient('');
    const qSess = new CallSessionEngine(qStore, qGroq, 'test-q-priority', 'BROKER', new Date('2026-12-15T06:04:58Z'));
    qSess.startCall();
    const d0 = await qSess.handleFinalTurn(
      'Hi, Megan with Carolina Freight Group. Got a dry van load out of Columbus, Ohio going down to Charlotte, North Carolina. Pickup is tomorrow at ten AM eastern, sorry noon eastern. Delivery next morning by nine AM eastern. Four hundred seventy miles, paying thirteen fifty.',
      Date.now(),
      undefined,
      { turnIndex: 0, sequenceId: 100, trigger: 'model', confidence: 0.9 }
    );
    assert.ok(d0 && d0.say_this.length > 10);

    // Multi-question + agreement with placeholder email & empty MC -> MUST NOT say dispatch@yourcarrier.com, MUST flag & stall MC+Email!
    const d1 = await qSess.handleFinalTurn(
      'Okay, fifteen twenty five, you got it. Detention is fifty five an hour after two hours, and TONU is two hundred. Send me your MC number and the email for the rate confirmation.',
      Date.now(),
      undefined,
      { turnIndex: 1, sequenceId: 160, trigger: 'model', confidence: 0.91 }
    );
    assert.ok(d1);
    assert.equal(/yourcarrier\.com/i.test(d1.say_this), false, `Placeholder email leaked into SAY THIS: ${d1.say_this}`);
    assert.match(d1.missing_profile_flag || '', /Real email set karo|MC missing/i);
    assert.equal(/MC|email|confirm/i.test(d1.say_this), true);

    // "based here in the states?" AFTER deal agreed -> Pakistan honesty line (never stuck on closing!)
    const d2 = await qSess.handleFinalTurn(
      'By the way, are you based here in the states?',
      Date.now(),
      undefined,
      { turnIndex: 2, sequenceId: 210, trigger: 'model', confidence: 0.94 }
    );
    assert.ok(d2);
    assert.match(d2.say_this, /based in Pakistan/i);
    assert.notEqual(d2.say_this, d1.say_this);

    // Dispatch identity / double-broker question -> carrier identity answer
    const d3 = await qSess.handleFinalTurn(
      'Are you a dispatch service or double brokering? Who goes on the rate con?',
      Date.now(),
      undefined,
      { turnIndex: 3, sequenceId: 250, trigger: 'model', confidence: 0.9 }
    );
    assert.ok(d3);
    assert.match(d3.say_this, /dispatch directly|rate confirmation/i);
    assert.notEqual(d3.say_this, d2.say_this);

    // Simulate Deepgram reconnect where Flux resets turnIndex=0, sequenceId=5 -> MUST remain strictly monotone!
    const d4 = await qSess.handleFinalTurn(
      'Do you carry cargo insurance?',
      Date.now(),
      undefined,
      { turnIndex: 0, sequenceId: 5, trigger: 'model', confidence: 0.89 }
    );
    assert.ok(d4);
    assert.ok(d4.turn_index > d3.turn_index, `turn_index regressed on reconnect: ${d4.turn_index} <= ${d3.turn_index}`);
    assert.ok(d4.sequence_id > d3.sequence_id, `sequence_id regressed on reconnect: ${d4.sequence_id} <= ${d3.sequence_id}`);

    // Restore original profile (dispatchgohar@gmail.com) and ask for email -> MUST read dispatchgohar@gmail.com clearly!
    const realStore = JSON.parse(origProf);
    realStore.profiles[0].dispatch_email = 'dispatchgohar@gmail.com';
    realStore.profiles[0].mc_number = '998877';
    qStore.saveCarrierStore(realStore);

    const d5 = await qSess.handleFinalTurn(
      'What is the email for the rate confirmation and your MC number?',
      Date.now(),
      undefined,
      { turnIndex: 1, sequenceId: 25, trigger: 'model', confidence: 0.9 }
    );
    assert.ok(d5);
    assert.match(d5.say_this, /dispatchgohar@gmail\.com/i);
    assert.match(d5.say_this, /998877/);

    // Restore original profile immediately
    qStore.saveCarrierStore(JSON.parse(origProf));
    console.log('PASS [18/18]: Question Priority, Placeholder vs Real Email Truth, Multi-Question & Reconnect Monotonicity verified');
  }

  // TEST 19: Non-City Lowercase English Tokens (", or", ", in", ", ok"...) & Lane Preservation Lock on Questions
  {
    const t19Store = new ConfigStore();
    const locEng = new LocationEngine(t19Store.getLocations());
    for (const trap of [
      'Are you set up with a factoring company, or do you need quick pay?',
      'Do you carry cargo insurance, in case of damage?',
      'Can you send the COI, ok thanks.',
      'Who is the driver, me and the dispatcher need to know.',
      'Calling from our office, oh by the way.',
      'Rate con is on the way, de?',
    ]) {
      const m = locEng.findAllMarketsInText(trap);
      assert.equal(m.length, 0, `Trap phrase "${trap}" falsely matched market: ${JSON.stringify(m)}`);
    }

    const t19Groq = new GroqClient('');
    const t19Sess = new CallSessionEngine(t19Store, t19Groq, 'test-lane-lock', 'BROKER', new Date('2026-12-15T07:01:39Z'));
    t19Sess.startCall();
    await t19Sess.handleFinalTurn(
      "Hi. I'm Chris with Ironbridge Logistics. Got a flatbed load out of Houston, Texas going to Little Rock, Arkansas. Pickup is tomorrow at eight AM central. Delivery is the next morning by nine AM central. Loaded miles four hundred forty, paying fourteen fifty.",
      Date.now()
    );
    await t19Sess.handleFinalTurn(
      'Before we go further, do you have insurance on file, and can you send me your COI?',
      Date.now()
    );
    await t19Sess.handleFinalTurn(
      'And are you set up with a factoring company, or do you need quick pay?',
      Date.now()
    );
    await t19Sess.handleFinalTurn(
      'Okay, fifteen seventy five, you got it. Send me your MC number and email.',
      Date.now()
    );
    const rep = t19Sess.finalizeReport();
    assert.equal(rep.origin, 'Houston, TX');
    assert.equal(rep.destination, 'Little Rock, AR', `Expected Little Rock, AR, got ${rep.destination}`);
    assert.match(rep.delivery_datetime_us, /^Thu, Dec 17, 9:00 AM CT \(Little Rock, AR\)$/);

    // Explicit lane correction MUST still be allowed to update destination!
    const corrSess = new CallSessionEngine(t19Store, t19Groq, 'test-lane-corr', 'BROKER', new Date('2026-12-15T07:01:39Z'));
    corrSess.startCall();
    await corrSess.handleFinalTurn('Flatbed load out of Houston, Texas going to Little Rock, Arkansas, 440 miles, paying $1,450.', Date.now());
    await corrSess.handleFinalTurn('Sorry, delivery is actually to Memphis, Tennessee.', Date.now());
    const corrRep = corrSess.finalizeReport();
    assert.equal(corrRep.destination, 'Memphis, TN');
    console.log('PASS [19/19]: Lowercase 2-letter guard (", or" / "factoring company") & Lane Preservation Lock verified');
  }

  // TEST 20: Gohar Dispatch Identity, dispatchgohar@gmail.com, Zero ToolifyHub/LLC/Placeholder & Profile-Truth Stall
  {
    const t20Store = new ConfigStore();
    const profJson = t20Store.getCarrierStore();
    assert.equal(profJson.dispatcher?.company, 'Gohar Dispatch');
    assert.equal(profJson.profiles[0].carrier_name, '', 'Default carrier_name must stay empty until a real carrier signs');
    assert.equal(profJson.profiles[0].dispatch_email, 'dispatchgohar@gmail.com');

    // Scan data/, server/src/, and pwa/src/ ensuring zero ToolifyHub dispatch branding & zero Your Carrier LLC defaults remain
    const checkDirs = ['data', 'server/src', 'pwa/src'];
    for (const d of checkDirs) {
      for (const f of fs.readdirSync(d, { recursive: true })) {
        const p = path.join(ROOT, d, f);
        if (fs.statSync(p).isDirectory()) continue;
        if (f.includes('calls-history') || f.includes('effort-log')) continue;
        const txt = fs.readFileSync(p, 'utf8');
        if (f !== 'state-machine.ts' && f !== 'offline-engine.ts') {
          assert.equal(/ToolifyHub|toolifyhub\.tools|Your Carrier LLC|gohardispatch@gmail\.com|dispatch@yourcarrier\.com/i.test(txt), false, `Stale dispatch brand/placeholder found in ${p}`);
        }
      }
    }

    const t20Groq = new GroqClient('');
    const t20Sess = new CallSessionEngine(t20Store, t20Groq, 'test-gohar-identity', 'BROKER', new Date('2026-12-15T07:45:00Z'));
    const introBroker = t20Sess.startCall();
    assert.equal(introBroker.say_this, 'Hi, this is Ali Gohar with Gohar Dispatch.');

    const qCombined = await t20Sess.handleFinalTurn(
      'What is your name, what dispatch company are you with, where are you based, and what is your email for the rate confirmation?',
      Date.now()
    );
    assert.ok(qCombined);
    assert.match(qCombined.say_this, /I'm Ali Gohar with Gohar Dispatch/);
    assert.match(qCombined.say_this, /I'm based in Pakistan and work US hours on a US number\./);
    assert.match(qCombined.say_this, /You can send the rate confirmation to dispatchgohar@gmail\.com\./);
    assert.equal(/ToolifyHub|\bLLC\b|yourcarrier\.com|gohardispatch/i.test(qCombined.say_this), false);

    // Email-only question
    const qEmailOnly = await t20Sess.handleFinalTurn('Where can I send the rate confirmation?', Date.now());
    assert.ok(qEmailOnly);
    assert.equal(qEmailOnly.say_this, 'You can send the rate confirmation to dispatchgohar@gmail.com.');

    // Carrier identity question with empty carrier_name -> stalls without inventing carrier or LLC
    const qDoubleBroker = await t20Sess.handleFinalTurn('Are you a dispatch service or double brokering? Who goes on the rate con?', Date.now());
    assert.ok(qDoubleBroker);
    assert.match(qDoubleBroker.say_this, /Gohar Dispatch/);
    assert.match(qDoubleBroker.missing_profile_flag || '', /Carrier legal name/i);
    assert.equal(/\bLLC\b|Your Carrier|ToolifyHub/i.test(qDoubleBroker.say_this), false);

    // Empty MC & empty insurance must NEVER invent values
    const qMcEmpty = await t20Sess.handleFinalTurn('What is your MC number and cargo insurance limit?', Date.now());
    assert.ok(qMcEmpty);
    assert.match(qMcEmpty.missing_profile_flag || '', /MC missing/i);
    assert.match(qMcEmpty.missing_profile_flag || '', /Auto Liability|Cargo/i);
    assert.equal(/\bLLC\b|Your Carrier|ToolifyHub|\$1,000,000|\$1M/i.test(qMcEmpty.say_this), false);

    // Gate 4E hard-ban sanitizer blocks ToolifyHub, Gohar Dispatch LLC, gohardispatch@gmail.com, dispatch@yourcarrier.com
    const leakSan = t20Sess.validateAndSanitizeOutput(
      'Hi, this is Ali Gohar with ToolifyHub / Gohar Dispatch LLC. Send it to gohardispatch@gmail.com or dispatch@yourcarrier.com.',
      'ToolifyHub why',
      'TOOLIFYHUB BADGE'
    );
    assert.equal(/ToolifyHub|Gohar Dispatch LLC|gohardispatch@gmail\.com|yourcarrier\.com|\bLLC\b/i.test(leakSan.say_this), false, `Sanitizer leaked banned string: ${leakSan.say_this}`);
    assert.match(leakSan.say_this, /Gohar Dispatch/);
    assert.match(leakSan.say_this, /dispatchgohar@gmail\.com/);

    // Verify call report & readable report text contain zero ToolifyHub and zero invented carrier LLC
    const rep20 = t20Sess.finalizeReport();
    assert.equal(/ToolifyHub|Your Carrier LLC|gohardispatch@gmail\.com|dispatch@yourcarrier\.com/i.test(rep20.driver_email_draft), false);
    assert.match(rep20.driver_email_draft, /Gohar Dispatch/);
    assert.match(rep20.driver_email_draft, /dispatchgohar@gmail\.com/);

    console.log('PASS [20/20]: Gohar Dispatch rebrand, dispatchgohar@gmail.com, Intro lines, Name/Company/Email/Based Q&A, Zero LLC & Zero ToolifyHub verified');
  }

  // TEST 21: Full 9-Category Hardening Audit (Intros, Mixed Q&A, Haggling, Rate Floor Safety, Weather+Rate, Empty Turn Guard, Broker Memory, Carrier Mode Q&A)
  {
    const { EntityExtractor } = await import('../server/dist/entity-extractor.js');
    const t21Store = new ConfigStore();
    t21Store.saveCarrierStore(makeAuthorizedProfileStore(origProf));
    const locEng21 = new LocationEngine(t21Store.getLocations());
    const ext21 = new EntityExtractor(locEng21);
    const re21 = new RateEngine(t21Store.getRateConfig());

    // Cat 1: Every short/long intro form + non-intro place guard
    const introCases = [
      ['Hey. Hey. Jake here with Redline Freight. Dry van load...', 'Jake', 'Redline Freight'],
      ['Karen, Apex Transport. Referral load Indianapolis, Indiana to Columbus, Ohio.', 'Karen', 'Apex Transport'],
      ['Sara, Ironbridge Logistics. Got a load out of Dallas, TX.', 'Sara', 'Ironbridge Logistics'],
      ['Mike here with Summit Express, 500 miles paying $1,700.', 'Mike', 'Summit Express'],
      ['Hi, this is Mark from TQL, reefer load Chicago to Dallas.', 'Mark', 'TQL'],
      ['Picking up in Dallas, Texas going to Memphis, Tennessee.', undefined, undefined],
      ['Hi, hey Helen. The load is urgent.', undefined, undefined],
    ];
    for (const [phrase, expName, expCo] of introCases) {
      const ex = ext21.extract(phrase);
      assert.equal(ex.broker_name, expName, `Intro "${phrase}" expected broker_name=${expName}, got=${ex.broker_name}`);
      if (expCo) assert.equal(ex.broker_company, expCo, `Intro "${phrase}" expected broker_company=${expCo}, got=${ex.broker_company}`);
      else assert.equal(ex.broker_company, undefined, `Non-intro "${phrase}" falsely matched company=${ex.broker_company}`);
    }

    // Cat 3: Spoken haggling forms + EnforceFloorOnText cap-below-floor invariant
    assert.equal(ext21.extract('Nine fifty?').total_rate, 950);
    assert.equal(ext21.extract('I can stretch to eight fifty, what do you say?').total_rate, 850);
    assert.equal(ext21.extract('Nine fifty? Are you out of your mind? Now it is four twenty five.').total_rate, 425);
    assert.equal(ext21.extract('I can come up to twelve seventy five all in.').total_rate, 1275);
    const belowCapGuard = re21.enforceFloorOnText({
      text: 'Meet me at $1,005 all-in.',
      hardFloorTotal: 950,
      brokerOffer: 600,
      destCity: 'Columbus, OH',
    });
    assert.equal(belowCapGuard.safe, false);
    assert.equal(/\$780|\$600 all-in/i.test(belowCapGuard.text), false, `enforceFloorOnText clipped below floor: ${belowCapGuard.text}`);
    assert.match(belowCapGuard.text, /best all-in rate/i);

    // Replay Jake (1:21 PM) end-to-end: empty-turn no-reset, weather+rate mixed turn, short intro, non-blank memory, warm goodbye
    const jakeSess = new CallSessionEngine(t21Store, new GroqClient(''), 'test-jake-replay', 'BROKER', new Date('2026-12-15T08:21:24Z'));
    jakeSess.startCall();
    const j1 = await jakeSess.handleFinalTurn(
      'Hey. Hey. Jake here with Redline Freight. I got a dry van load out of Memphis, Tennessee going up to Saint Louis, Missouri. Pickup is tomorrow at nine AM central, and it delivers the same day by six PM central. It is bottled drinks, forty thousand pounds. Loaded miles are about two hundred eighty. Now I can pay eight hundred on this one. That is barely my coffee budget for the week.',
      Date.now()
    );
    assert.ok(j1 && !/READY — GREET BROKER/i.test(j1.decision_badge));
    // Empty transcript turn must NEVER reset back to GREETING!
    const emptyRes = await jakeSess.handleFinalTurn('   ', Date.now());
    assert.equal(emptyRes, null);
    assert.notEqual(jakeSess.getStage(), 'GREETING');
    assert.equal(jakeSess.startCall().say_this, j1.say_this, 'startCall after Turn 1 must never revert to GREETING');

    const j3 = await jakeSess.handleFinalTurn(
      'Man, you drive a harder bargain than my mother-in-law at a yard sale. Tell you what, I can stretch to eight fifty, and I will throw in a virtual high five. What do you say?',
      Date.now()
    );
    assert.ok(j3 && !/OFF-TOPIC/i.test(j3.decision_badge), 'Mixed joke + $850 must not fall into generic off-topic ignoring $850');
    assert.match(j3.say_this, /Haha/i);

    const j4 = await jakeSess.handleFinalTurn(
      'By the way, is it raining where you are? It is pouring here and my lunch is getting soggy. Anyway, look. Nine hundred is my final number. Nine hundred, we got a deal?',
      Date.now()
    );
    assert.ok(j4);
    assert.match(j4.say_this, /dry and clear|clear and dry/i, 'Weather question paired with $900 rate MUST be answered');
    assert.match(j4.say_this, /900/);

    await jakeSess.handleFinalTurn('Alright. Alright. You win. Nine twenty five. You got it.', Date.now());
    await jakeSess.handleFinalTurn('Okay. Send me your MC number and the email for the rate confirmation.', Date.now());
    const j7 = await jakeSess.handleFinalTurn('Perfect. Rate con is coming over now. Pleasure doing business with you. Catch you on the next one, and stay dry out there.', Date.now());
    assert.ok(j7);
    assert.match(j7.decision_badge, /GOODBYE/i);
    const jRep = jakeSess.finalizeReport();
    assert.equal(jRep.broker_name, 'Jake');
    assert.equal(jRep.broker_company, 'Redline Freight');
    assert.equal(jRep.rate_agreed, 925);
    assert.equal(jRep.outcome, 'CALLBACK'); // $925 below $950 day floor: carrier decision

    // Replay Karen (1:24 PM): short comma intro, accent question, detention, rude->deal recovery, broker memory
    const karenSess = new CallSessionEngine(t21Store, new GroqClient(''), 'test-karen-replay', 'BROKER', new Date('2026-12-15T08:24:27Z'));
    karenSess.startCall();
    await karenSess.handleFinalTurn(
      'Karen, Apex Transport. Referral load Indianapolis, Indiana to Columbus, Ohio. Pickup is the day after tomorrow at five AM eastern. Delivery, the same day by noon eastern. Frozen meat, thirty eight thousand pounds. Keep it at minus ten degrees. Loaded miles are one hundred seventy five. I am paying four fifty.',
      Date.now()
    );
    const k4 = await karenSess.handleFinalTurn(
      'Seven fifty, and do not start with me about detention. Nobody pays detention on a short run like this. And where is that accent from anyway?',
      Date.now()
    );
    assert.ok(k4);
    assert.match(k4.say_this, /based in Pakistan and work US hours/i, '"where is that accent from" MUST answer Pakistan honesty line');
    const k6 = await karenSess.handleFinalTurn(
      'Eight twenty five deal and fine. Detention at fifty dollars an hour after two hours, but only because I need this truck. Happy now?',
      Date.now()
    );
    assert.ok(k6);
    const kRep = karenSess.finalizeReport();
    assert.equal(kRep.broker_name, 'Karen');
    assert.equal(kRep.broker_company, 'Apex Transport');
    assert.equal(kRep.broker_tone, 'RUDE');
    assert.equal(kRep.rate_agreed, 825);
    assert.equal(kRep.outcome, 'CALLBACK'); // $825 below day floor

    // Replay Rachel short-haul WALK_AWAY -> rate jump verify -> email -> SAME-RATE WARM GOODBYE recovery
    const rachelSess = new CallSessionEngine(t21Store, new GroqClient(''), 'test-rachel-replay', 'BROKER', new Date('2026-12-15T16:35:00Z'));
    rachelSess.startCall();
    await rachelSess.handleFinalTurn(
      'Hi. Rachel calling from Blue Ridge Freight. I have a flatbed load with tarps, lumber, thirty eight thousand pounds, picking up Friday at noon in Atlanta, Georgia, delivering Saturday at nine AM in Nashville, Tennessee. Loaded miles are around two hundred fifty, paying five hundred dollars.',
      Date.now()
    );
    await rachelSess.handleFinalTurn('Okay. I can come up to six hundred dollars plus detention after two hours. Does that work?', Date.now());
    await rachelSess.handleFinalTurn('Alright. Six hundred fifty is fine.', Date.now());
    await rachelSess.handleFinalTurn('Give me your email for the rate confirmation.', Date.now());
    const r5 = await rachelSess.handleFinalTurn(
      'Yes. Six hundred fifty total picking up Friday at noon eastern is correct. Awesome. Sending it over now. Have a great rest of your day. Bye now.',
      Date.now()
    );
    assert.ok(r5);
    assert.doesNotMatch(r5.decision_badge, /^BOOKED/i); // $650 below day floor: carrier decision
    const rRep = rachelSess.finalizeReport();
    assert.equal(rRep.outcome, 'CALLBACK');
    assert.equal(rRep.rate_agreed, 650);

    // Guard against pickScopeRe regex crossing period into Delivery sentence after ". Sorry, eleven AM eastern."
    const clEx = ext21.extract(
      'Hey. Claire calling from Echo Global. Got a reefer load from Burlington, Vermont to Hartford, Connecticut. Picking up tomorrow at nine AM. Sorry, eleven AM eastern. Delivery is the next morning by eight AM. Two hundred thirty miles, paying twelve hundred.'
    );
    assert.equal(clEx.pickup_time_raw, 'tomorrow 11 AM');
    assert.equal(clEx.delivery_time_raw, 'next morning 8 AM');
    assert.ok(kRep.detention_lumper_tonu_notes.includes('Detention: $50/hr after 2 hrs'));

    // Cat 8: Repeat call broker memory must show Karen / Apex Transport cleanly (never blank!)
    const karenAgain = new CallSessionEngine(t21Store, new GroqClient(''), 'test-karen-memory', 'BROKER');
    const kMemDir = await karenAgain.handleFinalTurn('Karen, Apex Transport. Got a load Indianapolis to Columbus.', Date.now());
    assert.match(kMemDir?.broker_memory_banner || '', /Karen \/ Apex Transport.*\$825/);

    // Cat 2 + Cat 9: Experience Q & Carrier Mode identity/email Q&A
    const expAsk = await karenAgain.handleFinalTurn('How long have you been dispatching? Do you have tarps for flatbed?', Date.now());
    assert.ok(expAsk);
    assert.match(expAsk.say_this, /Gohar Dispatch/i);
    assert.equal(/fleet of \d+|10 years/i.test(expAsk.say_this), false, 'Must NEVER invent experience years or fleet size');

    const csSess = new CallSessionEngine(t21Store, new GroqClient(''), 'test-cs-qa', 'CARRIER_SALES');
    csSess.startCall();
    const csIdQ = await csSess.handleFinalTurn('What is your name, company, and email?', Date.now());
    assert.ok(csIdQ);
    assert.match(csIdQ.say_this, /Ali Gohar with Gohar Dispatch/i);
    assert.match(csIdQ.say_this, /dispatchgohar@gmail\.com/i);

    t21Store.saveCarrierStore(JSON.parse(origProf));
    console.log('PASS [21/21]: Full 9-Category Hardening Audit (Intros, Mixed Q&A, Haggling, Floor Gap, Tones, Non-Reset, Report/Memory & Carrier Q&A) verified');
  }

  // TEST 22: Tonight's Hold-Out Fixes — "Dana over at..." ("Over" banned), Carrier Report + CALLBACK/SEND INFO, Split Turn & Offline Carrier
  {
    const { EntityExtractor } = await import('../server/dist/entity-extractor.js');
    const { formatReadableReportTxt } = await import('../server/dist/report-generator.js');
    const t22Store = new ConfigStore();
    const locEng22 = new LocationEngine(t22Store.getLocations());
    const ext22 = new EntityExtractor(locEng22);

    // 1) "Dana over at Blue Peak Logistics" -> Dana (never "Over") + Blue Peak Logistics
    const danaEx = ext22.extract(
      "Hi. Dana over at Blue Peak Logistics. I've got a flatbed load out of Birmingham, Alabama going to Charlotte, North Carolina. Pickup is tomorrow at six AM central... sorry, seven thirty AM central. Loaded miles are about three hundred ninety five. I can pay eleven fifty on this one."
    );
    assert.equal(danaEx.broker_name, 'Dana');
    assert.equal(danaEx.broker_company, 'Blue Peak Logistics');
    assert.equal(ext22.extract('Sam over here at Summit Freight, flatbed 400 miles paying 1500').broker_name, 'Sam');
    assert.equal(ext22.extract('Over at Coyote Logistics, dry van 500 miles paying 1500').broker_name, undefined);
    const rayIntroEx = ext22.extract('Yet, this is Ray. I own two dry vans out of Fort Worth.');
    assert.equal(rayIntroEx.broker_name, 'Ray');
    assert.equal(rayIntroEx.broker_company, undefined);

    // 2) Exact replay of tonight's Ray 10:20 PM Carrier call (started even in BROKER mode -> auto-detects CARRIER_SALES, no invented lane, CALLBACK outcome)
    const raySess = new CallSessionEngine(t22Store, new GroqClient(''), 'test-ray-carrier-replay', 'BROKER', new Date('2026-12-15T17:20:21Z'));
    raySess.startCall();
    await raySess.handleFinalTurn('Yeah. This is Ray. I own two dry vans out of Fort Worth. Who is this, and what do you do exactly?', Date.now());
    await raySess.handleFinalTurn('I already got my cousin dispatching one truck, and, honestly, he sits a lot. How much do you charge?', Date.now());
    await raySess.handleFinalTurn('Two fifty a week is real money. Can you guarantee my truck never sits?', Date.now());
    const r4 = await raySess.handleFinalTurn('And where are you calling from?', Date.now());
    assert.match(r4?.say_this || '', /I'm based in Pakistan and work US hours on a US number\./i);
    const r5 = await raySess.handleFinalTurn('that accent.', Date.now());
    assert.ok(r5);
    const r6 = await raySess.handleFinalTurn("Alright. Send me something in writing. What's your email, and when would we start?", Date.now());
    assert.match(r6?.say_this || '', /dispatchgohar@gmail\.com/i);
    const r7 = await raySess.handleFinalTurn("Okay. Send it over. I need to think on it. I'll call you back tomorrow.", Date.now());
    assert.match(r7?.decision_badge || '', /CALLBACK/i);
    const rayRep = raySess.finalizeReport();
    assert.equal(rayRep.call_mode, 'CARRIER_SALES');
    assert.equal(rayRep.outcome, 'CALLBACK');
    assert.equal(rayRep.origin, 'N/A', 'Carrier call must NEVER force Fort Worth into Broker origin');
    assert.equal(rayRep.destination, 'N/A');
    assert.ok(rayRep.carrier_report);
    assert.equal(rayRep.carrier_report.owner_name, 'Ray');
    assert.equal(rayRep.carrier_report.trucks, 2);
    assert.equal(rayRep.carrier_report.equipment, 'dry_van');
    assert.equal(rayRep.carrier_report.home_base, 'Fort Worth, TX');
    assert.match(rayRep.carrier_report.fee_discussed, /\$250/);
    assert.ok(rayRep.carrier_report.objections.some((o) => /HAS_DISPATCHER|Already Has Dispatcher/i.test(o)));
    assert.ok(rayRep.carrier_report.objections.some((o) => /SEND_INFO|Send Info/i.test(o)));
    assert.equal(rayRep.carrier_report.send_info_requested, true);
    const rayTxt = formatReadableReportTxt(rayRep);
    assert.match(rayTxt, /CARRIER SALES CALL REPORT/);
    assert.match(rayTxt, /Outcome:\s+CALLBACK \/ SEND INFO/);
    assert.match(rayTxt, /Trucks:\s+2/);
    assert.match(rayTxt, /Home Base:\s+Fort Worth, TX/);
    assert.equal(/\bLane:\s+Dallas|Rate Con Recvd:/i.test(rayTxt), false, 'Carrier TXT report must NEVER include Broker Lane or Rate Con Recvd');

    const savedLeads = t22Store.getCarrierLeads();
    assert.ok(savedLeads.some((l) => l.call_id === 'test-ray-carrier-replay' && l.status === 'ACTIVE'));

    console.log('PASS [22/23]: Dana over at Blue Peak ("Over" banned), Ray Carrier Report + CALLBACK / SEND INFO & follow-up verified');
  }

  // TEST 23: Combined Carrier-Mode Hardening (Dale 19-turn payment-word ban, Tony 3-flatbed equipment lock, all 13 answers <=2 sentences, first-load-free exact script, soft-yes vs hard-commit)
  {
    const { EntityExtractor } = await import('../server/dist/entity-extractor.js');
    const { formatReadableReportTxt } = await import('../server/dist/report-generator.js');
    const t23Store = new ConfigStore(DATA_DIR);
    const t23Loc = new LocationEngine(t23Store.getLocations());
    const t23Ext = new EntityExtractor(t23Loc);
    const countSentences = (s) =>
      s
        .replace(/dispatchgohar@gmail\.com/g, 'EMAIL')
        .replace(/\$\d+\.\d+/g, 'NUM')
        .replace(/W-9/g, 'W9')
        .split(/[.!?]+/)
        .map((p) => p.trim())
        .filter(Boolean).length;

    // 1) Payment words must NEVER become person/company names
    for (const badTxt of ['Zale, wise, by transfer.', 'Zelle, Wise, bank transfer', 'Pay via Venmo or CashApp']) {
      const exBad = t23Ext.extract(badTxt);
      assert.equal(exBad.broker_name, undefined, `Payment word misparsed as name in: ${badTxt}`);
      assert.equal(exBad.broker_company, undefined, `Payment word misparsed as company in: ${badTxt}`);
    }

    // 2) Full Dale 19-turn Carrier Call Replay (intro locks, every turn <=2 sentences, zero trial_close leak, CALLBACK / SEND INFO)
    const daleSess = new CallSessionEngine(t23Store, new GroqClient(''), 'test-dale-carrier-19', 'CARRIER_SALES', new Date('2026-12-16T02:50:00Z'));
    daleSess.startCall();
    const daleTurns = [
      "This is Dale with Harper Ridge Transport. Who's calling?",
      'The last dispatcher promised huge money and left me sitting.',
      'Why a flat two fifty instead of a percentage?',
      'Other dispatchers charge 150 a week. Why pay more?',
      'If my truck sits idle do I still pay?',
      'Is the first load really free?',
      'Where are you based?',
      'Where is that accent from?',
      'Do you use DAT and call brokers directly?',
      "What if a broker doesn't pay — do you work with my factoring?",
      'Zale, wise, by transfer.',
      'Is there a long contract to cancel?',
      'What do you need from me to start Monday?',
      'Why do you need my driver cell number?',
      'I want weekends home and no California or New York.',
      'What rate per mile can you guarantee me?',
      "What's your email address?",
      'Can you send me the agreement in writing?',
      "I'll think on it and call you back tomorrow.",
    ];
    let prevDaleSay = '';
    const daleSays = [];
    for (let i = 0; i < daleTurns.length; i++) {
      const dir = await daleSess.handleFinalTurn(daleTurns[i], Date.now());
      assert.ok(dir && dir.say_this.trim().length > 10, `Turn ${i + 1} missing SAY THIS`);
      assert.notEqual(dir.say_this, prevDaleSay, `Turn ${i + 1} repeated previous SAY THIS`);
      assert.equal(dir.decision_badge === 'CARRIER: TRIAL CLOSE', false, `Turn ${i + 1} fell into stale trial_close catch-all`);
      const sCount = countSentences(dir.say_this);
      assert.ok(sCount <= 2, `Turn ${i + 1} exceeded 2 short sentences (${sCount}): ${dir.say_this}`);
      prevDaleSay = dir.say_this;
      daleSays.push(dir.say_this);
    }
    // Check approved exact FIRST_LOAD_FREE script (Turn 6 index 5) & standalone email sentence (Turn 17 index 16)
    assert.equal(
      daleSays[5],
      'Yes, the first load is free so you can see how I work. After that it is $250 per truck per week, paid Monday in advance, and zero loads booked means zero fee.'
    );
    assert.match(daleSays[16], /You can email me at dispatchgohar@gmail\.com\./);
    assert.notEqual(daleSays[6], daleSays[7], 'Split accent follow-up must differ from first Pakistan answer');
    const daleRep = daleSess.finalizeReport();
    assert.equal(daleRep.call_mode, 'CARRIER_SALES');
    assert.equal(daleRep.outcome, 'CALLBACK', 'Think-on-it + agreement in writing MUST be CALLBACK, never BOOKED');
    assert.equal(daleRep.carrier_report?.owner_name, 'Dale', 'Intro name Dale must lock through Zale/Wise');
    assert.equal(daleRep.carrier_report?.carrier_name, 'Harper Ridge Transport');
    assert.ok(daleRep.carrier_report?.objections.includes('Previous Dispatcher'));
    assert.ok(daleRep.carrier_report?.objections.includes('Cheaper Competitor ($150/wk)'));
    assert.ok(daleRep.carrier_report?.objections.includes('Factoring / Broker Non-Pay'));
    assert.ok(daleRep.carrier_report?.objections.includes('Send Info / Agreement in Writing'));
    assert.ok(daleRep.carrier_report?.preferences?.includes('Weekends home'));
    assert.ok(daleRep.carrier_report?.preferences?.includes('No California'));
    assert.ok(daleRep.carrier_report?.preferences?.includes('No New York'));
    const daleTxt = formatReadableReportTxt(daleRep);
    assert.match(daleTxt, /Outcome:\s+CALLBACK \/ SEND INFO/);
    assert.match(daleTxt, /Next Step:\s+Send Gohar Dispatch.*follow up/);

    // 3) Tony 3-flatbed replay (plural equipment MUST override default dry_van + Tulsa home base + CALLBACK)
    const tonySess = new CallSessionEngine(t23Store, new GroqClient(''), 'test-tony-3-flatbeds', 'CARRIER_SALES');
    tonySess.startCall();
    await tonySess.handleFinalTurn('This is Tony with Prairie Line Trucking. I run three flatbeds out of Tulsa.', Date.now());
    await tonySess.handleFinalTurn('Do you use DAT and call brokers directly? Also what about weekends home and no California?', Date.now());
    await tonySess.handleFinalTurn('Send me the agreement in writing, I will review it and call you back tomorrow.', Date.now());
    const tonyRep = tonySess.finalizeReport();
    assert.equal(tonyRep.outcome, 'CALLBACK');
    assert.equal(tonyRep.equipment, 'flatbed', '"three flatbeds" MUST set equipment=flatbed');
    assert.equal(tonyRep.carrier_report?.equipment, 'flatbed');
    assert.equal(tonyRep.carrier_report?.trucks, 3);
    assert.match(tonyRep.carrier_report?.home_base || '', /Tulsa/i);
    assert.ok(tonyRep.carrier_report?.preferences?.includes('Weekends home'));
    assert.ok(tonyRep.carrier_report?.preferences?.includes('No California'));

    // 4) Soft-yes Monday question vs Confirmed Monday Start -> BOOKED only on hard commit
    const monSess = new CallSessionEngine(t23Store, new GroqClient(''), 'test-monday-soft-vs-hard', 'CARRIER_SALES');
    monSess.startCall();
    const softDir = await monSess.handleFinalTurn('If I say yes, Monday, what do you need from me?', Date.now());
    assert.notEqual(softDir?.decision_badge, 'CARRIER TRIAL BOOKED', 'Soft-yes Monday question must NOT prematurely book');
    const hardDir = await monSess.handleFinalTurn("Yes, let's start Monday — send the agreement so I can sign up.", Date.now());
    assert.equal(hardDir?.decision_badge, 'CARRIER TRIAL BOOKED');
    const monRep = monSess.finalizeReport();
    assert.equal(monRep.outcome, 'BOOKED');

    console.log('PASS [23/23]: Carrier Hardening (Dale/Tony replays, payment-word ban, plural flatbeds, first-load-free, max 2 sentences, soft-yes vs commit) verified');
  }

  // TEST 24: Dispatcher Problems Playbook — Bona Fide Agent Gate, Hard Bans, Problem/Emergency/Broker-Problem/Paperwork, Load Judgement v2, Opt-Out & Scorecard
  {
    const t24Store = new ConfigStore(DATA_DIR);
    t24Store.saveCarrierStore(JSON.parse(origProf));
    const countSentences24 = (s) =>
      s
        .replace(/dispatchgohar@gmail\.com/g, 'EMAIL')
        .replace(/\$\d[\d,]*\.\d+/g, 'NUM')
        .replace(/\bW-9\b/g, 'W9')
        .split(/[.!?]+/)
        .map((p) => p.trim())
        .filter(Boolean).length;

    // 1) Bona Fide Agent Gate: default empty carrier_name / mc_number / signed_dispatch_agreement MUST stall & NEVER emit BOOK IT / BOOKED!
    const emptyAuth = JSON.parse(origProf);
    assert.equal(emptyAuth.profiles[0].carrier_name, '');
    assert.equal(emptyAuth.profiles[0].mc_number, '');
    assert.equal(emptyAuth.profiles[0].signed_dispatch_agreement, false);
    const gateSess = new CallSessionEngine(t24Store, new GroqClient(''), 'test-bona-fide-gate', 'BROKER');
    gateSess.startCall();
    const g1 = await gateSess.handleFinalTurn(
      'Chicago, Illinois to Dallas, Texas, dry van, 1,000 miles, picking up tomorrow at 8 AM central, paying $3,500.',
      Date.now()
    );
    assert.ok(g1);
    const g2 = await gateSess.handleFinalTurn('Okay $3,500 yes 8 AM Central, send your info and let us book it right now.', Date.now());
    assert.ok(g2);
    assert.equal(g2.decision_badge, 'STALL — NEED CARRIER/MC/AGREEMENT');
    assert.match(g2.missing_profile_flag || '', /BONA FIDE AGENT STALL.*Carrier name/i);
    assert.ok(countSentences24(g2.say_this) <= 2, `Empty gate stall exceeded 2 sentences: ${g2.say_this}`);
    assert.notEqual(gateSess.finalizeReport().outcome, 'BOOKED');

    // 2) Gate 4E Hard Bans & <=2 sentence cap
    const ban24 = new CallSessionEngine(t24Store, new GroqClient(''), 'test-pb-bans', 'PROBLEM');
    const hosSan = ban24.validateAndSanitizeOutput(
      'Tell the driver to push past his HOS eleven-hour limit and blame the shipper. Send the load money to Gohar Dispatch LLC at gohardispatch@gmail.com. We also have many trucks and can assign one.',
      'why',
      'BAD'
    );
    assert.equal(/push past|Gohar Dispatch LLC|many trucks|it was our/i.test(hosSan.say_this), false, `Hard ban leaked: ${hosSan.say_this}`);
    assert.ok(countSentences24(hosSan.say_this) <= 2, `Sanitizer output exceeded 2 sentences: ${hosSan.say_this}`);

    // 3) PROBLEM mode: Breakdown + HOS/Delay
    const bdSess = new CallSessionEngine(t24Store, new GroqClient(''), 'test-pb-breakdown', 'PROBLEM');
    const bdIntro = bdSess.startCall();
    assert.match(bdIntro.say_this, /driver parked safely|driver safe/i);
    const bd1 = await bdSess.handleFinalTurn(
      'Our driver had a breakdown with a blown tire near Exit 42 on I-40, load AB-4821.',
      Date.now()
    );
    assert.ok(bd1);
    assert.equal(bd1.decision_badge, 'PROBLEM: BREAKDOWN');
    assert.ok(countSentences24(bd1.say_this) <= 2);
    assert.match(bd1.say_this, /safe|roadside|broker/i);
    const bdRep = bdSess.finalizeReport();
    assert.equal(bdRep.call_mode, 'PROBLEM');
    assert.equal(bdRep.outcome, 'DELAY_UPDATED'); // breakdown unresolved, never resolved
    assert.equal(bdRep.problem_report?.load_number, 'AB-4821');
    assert.equal(bdRep.problem_report?.problem_type, 'BREAKDOWN');

    const hosSess = new CallSessionEngine(t24Store, new GroqClient(''), 'test-pb-hos', 'PROBLEM');
    hosSess.startCall();
    const hos1 = await hosSess.handleFinalTurn(
      'Driver is out of HOS hours near Nashville, Tennessee on load LB-9910 and will be 2 hours late. Tell him to push through?',
      Date.now()
    );
    assert.ok(hos1);
    assert.equal(/DOT hours|out of hours|HOS|reset time/i.test(hos1.say_this), true);
    assert.ok(countSentences24(hos1.say_this) <= 2);
    const hosRep = hosSess.finalizeReport();
    assert.equal(hosRep.outcome, 'DELAY_UPDATED');

    // 4) EMERGENCY mode (Reefer failure, Receiver rejection, Accident, Shipper Closed TONU -> NEVER BOOKED!)
    const emCases = [
      ['REEFER_FAILURE', 'Reefer unit stopped cooling and temperature is rising on load RF-101.', 'REEFER_SPOILAGE_RISK', /doors closed/i],
      ['RECEIVER_REJECTION', 'Receiver rejected three pallets at the dock for damage on load RJ-7712.', 'LOAD_REJECTED', /dock|BOL/i],
      ['ACCIDENT', 'Our truck was in an accident near Memphis, Tennessee on I-55.', 'EMERGENCY_911_DISPATCHED', /911|safe/i],
      ['SHIPPER_CLOSED_TONU', 'Shipper gate is locked and closed after we arrived on time for load SC-22.', 'TONU_CLAIMED', /gate|TONU/i],
    ];
    for (const [tag, prompt, expectedOutcome, regex] of emCases) {
      const emSess = new CallSessionEngine(t24Store, new GroqClient(''), `test-em-${tag}`, 'EMERGENCY');
      emSess.startCall();
      const d = await emSess.handleFinalTurn(prompt, Date.now());
      assert.ok(d, `Empty directive on EMERGENCY ${tag}`);
      assert.match(d.say_this, regex);
      assert.ok(d.written_notice_reminder, `Missing written_notice_reminder on ${tag}`);
      assert.ok(countSentences24(d.say_this) <= 2, `Emergency ${tag} >2 sentences: ${d.say_this}`);
      const er = emSess.finalizeReport();
      assert.notEqual(er.outcome, 'BOOKED');
      if (tag !== 'ACCIDENT') {
        assert.equal(er.outcome, expectedOutcome);
      } else {
        assert.ok(['ACCIDENT_INCIDENT', 'EMERGENCY_911_DISPATCHED'].includes(er.outcome));
      }
    }

    // 5) Broker Problem Flows: RATE_CON_MISMATCH after booking, DOUBLE_BROKER_FRAUD, DETENTION_CLAIM, BAIT_AND_SWITCH
    t24Store.saveCarrierStore(makeAuthorizedProfileStore(origProf));
    const rcSess = new CallSessionEngine(t24Store, new GroqClient(''), 'test-pb-ratecon-mismatch', 'BROKER');
    rcSess.startCall();
    await rcSess.handleFinalTurn('Columbus, Ohio to Indianapolis, Indiana, 175 miles, dry van, paying $1,500.', Date.now());
    await rcSess.handleFinalTurn('Okay $1,500 is confirmed, send me your MC and email.', Date.now());
    const rcMismatch = await rcSess.handleFinalTurn('Wait, the revised rate con shows twelve hundred instead of fifteen hundred.', Date.now());
    assert.ok(rcMismatch);
    assert.equal(rcMismatch.decision_badge, 'PROBLEM: RATE CON MISMATCH');
    assert.match(rcMismatch.say_this, /1,500|corrected rate con/i);
    assert.ok(countSentences24(rcMismatch.say_this) <= 2);

    const detSess = new CallSessionEngine(t24Store, new GroqClient(''), 'test-pb-detention', 'BROKER');
    detSess.startCall();
    const detDir = await detSess.handleFinalTurn('Driver checked in at 8 AM and has been waiting four hours at the dock — we need detention.', Date.now());
    assert.ok(detDir);
    assert.equal(detDir.decision_badge, 'CLAIM: DETENTION LIVE');
    assert.match(detDir.say_this, /\$50 to \$75|written approval/i);
    assert.ok(countSentences24(detDir.say_this) <= 2);

    const fraudDir = await detSess.handleFinalTurn('We are re-brokering this load and need a different MC on the BOL.', Date.now());
    assert.ok(fraudDir);
    assert.equal(fraudDir.decision_badge, 'FRAUD CHECK STOP');

    // 6) Paperwork / Fee Ladder flows
    for (const [pText, expBadge] of [
      ['Can you clarify your factoring notice of assignment and remit-to match?', 'PAPERWORK: FACTORING NOA'],
      ['Your customer did not pay after 35 days, how does non-payment collection work?', 'PAPERWORK: NON-PAYMENT'],
      ['The $250 Monday weekly dispatch invoice is overdue.', 'BILLING: $250 LADDER'],
    ]) {
      const pwSess = new CallSessionEngine(t24Store, new GroqClient(''), 'test-pb-pw', 'BROKER');
      pwSess.startCall();
      const pwDir = await pwSess.handleFinalTurn(pText, Date.now());
      assert.ok(pwDir);
      assert.equal(pwDir.decision_badge, expBadge);
      assert.ok(countSentences24(pwDir.say_this) <= 2);
    }

    // 7) Load Judgement v2: Weight Fuel Premium (>=42k), Multi-Stop (+125/stop), Hard-Refuse OVERWEIGHT_PAYLOAD / NO_TARP / NO_GO_STATE & Refused Log, ESTIMATE Flag
    const ljProfileStore = makeAuthorizedProfileStore(origProf);
    ljProfileStore.profiles[0].max_payload_lbs = 44000;
    ljProfileStore.profiles[0].tarp_equipped = false;
    ljProfileStore.profiles[0].no_go_states = ['CA', 'NY'];
    ljProfileStore.profiles[0].cpm_override = 2.57;
    ljProfileStore.profiles[0].variable_cpm = 1.65;
    await fetch(`${baseUrl}/api/config/profiles`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(ljProfileStore),
    });

    const locLj = new LocationEngine(t24Store.getLocations());
    const reLj = new RateEngine(t24Store.getRateConfig());
    const dalM = locLj.findMarketInText('Dallas, TX');
    const atlRes = locLj.resolveEffectiveReload(locLj.findMarketInText('Atlanta, GA'), 'dry_van');
    const ljEvalHeavy = reLj.evaluate({
      totalRate: 2800,
      loadedMiles: 800,
      equipment: 'dry_van',
      originMarket: dalM,
      destResolved: atlRes,
      profile: ljProfileStore.profiles[0],
      weightLbs: 43000,
      extraStops: 2,
    });
    assert.ok(ljEvalHeavy.weight_fuel_premium_usd > 0, 'Weight >=42,000 lbs must add fuel premium');
    assert.equal(ljEvalHeavy.stop_off_premium_usd, 250, '2 extra stops must add $250');

    await postTurn(baseUrl, { action: 'start', session_id: 'test-pb-hard-refuse', call_mode: 'BROKER' });
    const refTurn = await postTurn(baseUrl, {
      session_id: 'test-pb-hard-refuse',
      text: 'Flatbed load with tarps from Chicago, Illinois to Los Angeles, California, 2,000 miles, 46,000 pounds, paying $3,200.',
    });
    const refDir = refTurn.directive;
    assert.ok(refDir);
    assert.match(refDir.decision_badge, /^HARD REFUSE/i);
    assert.ok((refDir.hard_refuse_reasons || []).some((r) => r.startsWith('OVERWEIGHT_PAYLOAD')));
    assert.ok((refDir.hard_refuse_reasons || []).some((r) => r.startsWith('NO_TARP_EQUIPPED')));
    assert.ok((refDir.hard_refuse_reasons || []).some((r) => r.startsWith('NO_GO_STATE')));
    const refRes = await fetch(`${baseUrl}/api/refused-loads`);
    assert.equal(refRes.status, 200);
    const refList = await refRes.json();
    assert.ok(refList.some((r) => r.call_id === 'test-pb-hard-refuse' && r.reason_codes.some((c) => c.startsWith('OVERWEIGHT_PAYLOAD'))));

    // 8) Carrier Sales Opt-Out Stop + PATCH /api/carrier-leads/:id + Weekly Scorecard fields
    await postTurn(baseUrl, { action: 'start', session_id: 'test-pb-optout', call_mode: 'CARRIER_SALES' });
    const optTurn = await postTurn(baseUrl, {
      session_id: 'test-pb-optout',
      text: 'Take me off your list and stop calling me.',
    });
    const optDir = optTurn.directive;
    assert.ok(optDir);
    assert.equal(optDir.decision_badge, 'CARRIER: OPTED OUT (STOP)');
    assert.ok(countSentences24(optDir.say_this) <= 2);
    const optEnd = await postTurn(baseUrl, { session_id: 'test-pb-optout', action: 'end' });
    assert.equal(optEnd.report.outcome, 'NOT_FIT');
    const allLeads24 = await (await fetch(`${baseUrl}/api/carrier-leads`)).json();
    const optLead = allLeads24.find((l) => l.call_id === 'test-pb-optout');
    assert.equal(optLead?.opted_out, true);
    const patchRes = await fetch(`${baseUrl}/api/carrier-leads/${optLead.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ opted_out: false }),
    });
    assert.equal(patchRes.status, 200);
    const sc24 = await (await fetch(`${baseUrl}/api/scorecard/weekly`)).json();
    assert.equal(typeof sc24.net_revenue, 'number');
    assert.equal(typeof sc24.effective_rpm, 'number');
    assert.ok(sc24.refused_loads_count >= 1);
    assert.ok(typeof sc24.fee_status === 'string');

    await fetch(`${baseUrl}/api/config/profiles`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: origProf,
    });
    t24Store.saveCarrierStore(JSON.parse(origProf));
    console.log('PASS [24/24]: Dispatcher Problems Playbook (Bona Fide Gate, Hard Bans, Problem/Emergency/Broker-Problem/Paperwork, Load Judgement v2, Opt-Out & Scorecard) verified');
  }

  // TEST 25: Carla Mendez Real-Call Regression ("Blue Mesa Freight" -> NOT Phoenix/Mesa, hypothetical breakdown/HOS -> stays CARRIER_SALES, no "late, do" / "month, my", structured logging + /api/health errors field)
  {
    const t25Store = new ConfigStore(DATA_DIR);
    t25Store.saveCarrierStore(JSON.parse(origProf));
    const t25Sess = new CallSessionEngine(t25Store, new GroqClient(''), 'test-carla-replay', 'BROKER');
    t25Sess.startCall();
    await t25Sess.handleFinalTurn('Hi. This is Carla Mendez with Blue Mesa Freight out of Amarillo, Texas. Who am I speaking with?', Date.now());
    const t25_3 = await t25Sess.handleFinalTurn('We run four reefers and one dry van, mostly Texas to the Midwest. My drivers need to be home every other weekend. No New York City, no California.', Date.now());
    assert.equal(t25_3?.call_mode, 'CARRIER_SALES', '"We run four reefers" + "Blue Mesa Freight" MUST auto-switch to CARRIER_SALES (company "Mesa" must NOT pollute destination)');
    const t25_12 = await t25Sess.handleFinalTurn('Quick question. Last month, my reefer broke down on I-40 near Tucumcari with a frozen load. What would you have done in the first twenty minutes?', Date.now());
    assert.equal(t25_12?.call_mode, 'CARRIER_SALES', 'Hypothetical breakdown screening question must stay in CARRIER_SALES');
    assert.doesNotMatch(t25_12?.say_this || '', /month, my/i);
    const t25_13 = await t25Sess.handleFinalTurn('And if my driver runs out of hours and the delivery will be late, do you call the broker or do I?', Date.now());
    assert.equal(t25_13?.call_mode, 'CARRIER_SALES', 'Hypothetical HOS question must stay in CARRIER_SALES');
    assert.doesNotMatch(t25_13?.say_this || '', /late, do/i);
    const t25_20 = await t25Sess.handleFinalTurn('Send me the details by email so I can look tonight. What email will it come from?', Date.now());
    assert.match(t25_20?.say_this || '', /dispatchgohar@gmail\.com/i);
    const t25_21 = await t25Sess.handleFinalTurn('I need to think about it and talk to my husband who drives truck two. Call me back tomorrow afternoon. Okay?', Date.now());
    assert.match(t25_21?.decision_badge || '', /CALLBACK/i);
    const carlaRep = t25Sess.finalizeReport();
    assert.equal(carlaRep.call_mode, 'CARRIER_SALES');
    assert.equal(carlaRep.outcome, 'CALLBACK');
    assert.equal(carlaRep.origin, 'N/A');
    assert.equal(carlaRep.destination, 'N/A');

    // Verify /api/health returns pid, uptime_sec, recent_errors array & Cache-Control: no-store
    const hRes = await fetch(`${baseUrl}/api/health`);
    assert.equal(hRes.status, 200);
    assert.match(hRes.headers.get('cache-control') || '', /no-store/i);
    const hJson = await hRes.json();
    assert.equal(typeof hJson.pid, 'number');
    assert.ok(Array.isArray(hJson.recent_errors));
    console.log('PASS [25/25]: Carla Carrier-Sales Replay (Mesa/Company lock, hypothetical Breakdown/HOS gate, no "late, do", /api/health no-store) verified');
  }

  await app.close();
} finally {
  // Restore clean initial data files
  fs.writeFileSync(callsFile, origCalls, 'utf-8');
  fs.writeFileSync(cbFile, origCb, 'utf-8');
  fs.writeFileSync(profFile, origProf, 'utf-8');
  fs.writeFileSync(leadsFile, origLeads, 'utf-8');
  fs.writeFileSync(effFile, origEff, 'utf-8');
  fs.writeFileSync(refusedFile, origRefused, 'utf-8');
}
process.exit(0);

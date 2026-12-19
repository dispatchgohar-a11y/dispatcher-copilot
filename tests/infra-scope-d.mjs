// SCOPE D infra/high regression tests (simulation, not live proof).
// Run after `npm run build`: node tests/infra-scope-d.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { CallSessionEngine } from '../server/dist/state-machine.js';
import { ConfigStore } from '../server/dist/config-store.js';
import { GroqClient, GROQ_TOTAL_BUDGET_MS } from '../server/dist/groq-client.js';
import { DeepgramStreamClient } from '../server/dist/deepgram-client.js';
import { buildApp, HOST } from '../server/dist/index.js';
import {
  OFFLINE_SEQ_BASE,
  acceptServerSequence,
  isBrokerStillSpeaking,
  mergeCallReports,
  shouldArchivePrevious,
  shouldDropAudioChunk,
} from '../pwa/src/call-infra.ts';
import { evaluateOfflineBrowserTurn, resetOfflineSeqForSession } from '../pwa/src/offline-engine.ts';
import { RateEngine } from '../server/dist/rate-engine.js';
import { LocationEngine } from '../server/dist/location-engine.js';
import { detectHardBan } from '../server/dist/output-guard.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const store = new ConfigStore();
const NOW = new Date('2026-12-19T14:00:00Z');
let n = 0;
const ok = (label, cond, detail = '') => {
  n += 1;
  assert.ok(cond, `${label} ${detail}`);
  console.log(`PASS ${label}`);
};

// 1) PEHLE WALA: fast (streaming) line archived on Groq final swap, same turn
ok('pehle: groq swap archives fast line',
  shouldArchivePrevious({ say_this: 'Fast line.', turn_index: 3, streaming: true }, 'AI line.', false, 3));
ok('pehle: fragment churn does not archive',
  !shouldArchivePrevious({ say_this: 'Fast', turn_index: 3, streaming: true }, 'Fast line', true, 3));
ok('pehle: new turn archives streaming prev',
  shouldArchivePrevious({ say_this: 'Fast line.', turn_index: 3, streaming: true }, 'Next.', true, 4));
ok('pehle: same text not archived',
  !shouldArchivePrevious({ say_this: 'Same.', turn_index: 3, streaming: false }, 'Same.', false, 4));

// 6) Offline report merge: local-only survives, server wins same id
{
  const merged = mergeCallReports(
    [{ id: 'a', started_at_iso: '2026-12-19T10:00:00Z', outcome: 'BOOKED' }],
    [
      { id: 'a', started_at_iso: '2026-12-19T10:00:00Z', outcome: 'CALLBACK' },
      { id: 'offline-1', started_at_iso: '2026-12-19T11:00:00Z', outcome: 'CALLBACK' },
    ]
  );
  ok('offline merge keeps local-only report', merged.some((r) => r.id === 'offline-1'));
  ok('offline merge server wins same id', merged.find((r) => r.id === 'a').outcome === 'BOOKED');
  ok('offline merge newest first', merged[0].id === 'offline-1');
}

// 7/13/14) bufferedAmount guard, TTS gate, offline seq range
ok('bufferedAmount guard drops past cap', shouldDropAudioChunk(300 * 1024) && !shouldDropAudioChunk(1024));
ok('tts gate: broker speaking blocks', isBrokerStillSpeaking({ now: 1000, brokerSpeaking: true, lastBrokerInterimAt: 800 }));
ok('tts gate: quiet opens', !isBrokerStillSpeaking({ now: 5000, brokerSpeaking: true, lastBrokerInterimAt: 800 }));
ok('tts gate: final turn opens', !isBrokerStillSpeaking({ now: 1000, brokerSpeaking: false, lastBrokerInterimAt: 990 }));
ok('offline seq offset above server range', OFFLINE_SEQ_BASE >= 1000000);

// 2) Groq deadline aligned: total budget < enhancement deadline (2600)
ok('groq total budget aligned under 2600ms deadline', GROQ_TOTAL_BUDGET_MS < 2600, String(GROQ_TOTAL_BUDGET_MS));

// 3) Repeat suppression: no delta callback => repeat is NOT kept, retry wins.
//    With a real delta callback the shown repeat is kept (no mid-read swap).
{
  const sse = (text) =>
    new Response(`data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\ndata: [DONE]\n`, {
      status: 200,
      headers: { 'Content-Type': 'text/event-stream' },
    });
  const origFetch = globalThis.fetch;
  try {
    let calls = 0;
    globalThis.fetch = async () => {
      calls += 1;
      // Turn 1 answer, then turn 2 first attempt repeats it, retry differs.
      return sse(calls === 3 ? 'A completely different answer about detention terms.' : 'We keep it simple and flat every week.');
    };
    const groq = new GroqClient('test-key');
    const base = { stateSummary: 'x', hardFloorTotal: null, targetCounterTotal: null, destCity: 'Dallas', brokerMemoryHint: null };
    const r1 = await groq.generateHardTurn({ ...base, brokerText: 'How does pricing work exactly?' });
    ok('groq first answer ok', r1.fallback === false);
    const r2 = await groq.generateHardTurn({ ...base, brokerText: 'And what about detention pay?' });
    ok('repeat suppressed without delta callback (retry answer used)',
      r2.fallback === false && /different answer/.test(r2.text), JSON.stringify(r2));

    // Deadline: a hanging fetch must fall back inside the budget, no retry storm.
    let hangCalls = 0;
    globalThis.fetch = async (_url, opts) => {
      hangCalls += 1;
      await new Promise((_resolve, reject) => {
        opts.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
      });
    };
    const groq2 = new GroqClient('test-key');
    const t0 = Date.now();
    const r3 = await groq2.generateHardTurn({ ...base, brokerText: 'Slow question?', deadlineMs: 400 });
    const elapsed = Date.now() - t0;
    ok('groq deadline fallback inside budget', r3.fallback === true && elapsed < 1200, `${elapsed}ms ${JSON.stringify(r3)}`);
    ok('groq no retry past deadline', hangCalls === 1, `calls=${hangCalls}`);
  } finally {
    globalThis.fetch = origFetch;
  }
}

// 4/12) groqEnhance tracked settle + cancel; repeat vs enhancement race
{
  const fakeGroq = (delay, text) => ({
    isConfigured: () => true,
    abortPending() {},
    generateHardTurn: async () => { await sleep(delay); return { text, model: 'fake', fallback: false }; },
  });
  // settle waits for enhancement (end_call race)
  const eng = new CallSessionEngine(store, fakeGroq(250, 'Personal attention for your truck every single day.'), 'infra-settle', 'CARRIER_SALES', NOW);
  eng.startCall();
  const seen = [];
  await eng.handleFinalTurn('What makes you different from the big dispatch companies out there?', Date.now(), (d) => seen.push(d));
  ok('enhancement tracked as pending', eng.hasPendingEnhancement());
  await eng.settlePendingEnhancements(2000);
  ok('settle waits for final line', seen.length === 2 && seen[1].streaming === false && /Personal attention/.test(seen[1].say_this), JSON.stringify(seen.map((d) => d.say_this)));
  ok('pending cleared after settle', !eng.hasPendingEnhancement());

  // repeat cancels enhancement and bumps sequence; late final never lands
  const eng2 = new CallSessionEngine(store, fakeGroq(250, 'STALE ENHANCEMENT MUST NOT SHOW.'), 'infra-repeat', 'CARRIER_SALES', NOW);
  eng2.startCall();
  const seen2 = [];
  await eng2.handleFinalTurn('What makes you different from the big dispatch companies out there?', Date.now(), (d) => seen2.push(d));
  const seqBefore = eng2.getCurrentSequenceId();
  const repeatDir = eng2.repeatPrompt();
  ok('repeat bumps sequence', repeatDir.sequence_id > seqBefore && eng2.getCurrentSequenceId() === repeatDir.sequence_id);
  await sleep(400);
  ok('repeat wins over late enhancement', !seen2.some((d) => /STALE ENHANCEMENT/.test(d.say_this)), JSON.stringify(seen2.map((d) => d.say_this)));

  // cancel (end_call gate) drops enhancement
  const eng3 = new CallSessionEngine(store, fakeGroq(250, 'AFTER REPORT LINE MUST NOT SHOW.'), 'infra-cancel', 'CARRIER_SALES', NOW);
  eng3.startCall();
  const seen3 = [];
  await eng3.handleFinalTurn('What makes you different from the big dispatch companies out there?', Date.now(), (d) => seen3.push(d));
  eng3.cancelPendingEnhancements();
  eng3.finalizeReport();
  await sleep(400);
  ok('cancel+finalize drops enhancement', !seen3.some((d) => /AFTER REPORT/.test(d.say_this)));
}

// 8) Bind localhost default + CORS restricted to local origins
ok('default HOST is 127.0.0.1', HOST === '127.0.0.1' || process.env.HOST === HOST, HOST);
{
  const app = await buildApp();
  try {
    const evil = await app.inject({ method: 'GET', url: '/api/health', headers: { origin: 'https://evil.example.com' } });
    ok('CORS does not reflect foreign origin', !evil.headers['access-control-allow-origin'], JSON.stringify(evil.headers));
    const local = await app.inject({ method: 'GET', url: '/api/health', headers: { origin: 'http://localhost:5173' } });
    ok('CORS allows localhost origin', local.headers['access-control-allow-origin'] === 'http://localhost:5173', JSON.stringify(local.headers));
    // repeat via mock-turn bumps sequence (repeat vs enhancement, HTTP path)
    const start = await app.inject({ method: 'POST', url: '/api/mock-turn', payload: { session_id: 'infra-mock-repeat', action: 'start', call_mode: 'BROKER' } });
    const rep = await app.inject({ method: 'POST', url: '/api/mock-turn', payload: { session_id: 'infra-mock-repeat', action: 'repeat' } });
    ok('mock repeat sequence increases',
      JSON.parse(rep.body).directive.sequence_id > JSON.parse(start.body).directive.sequence_id,
      `${start.body} vs ${rep.body}`);
    await app.inject({ method: 'POST', url: '/api/mock-turn', payload: { session_id: 'infra-mock-repeat', action: 'end' } });
  } finally {
    await app.close();
  }
}

// 10) Stale DG turn state reset on drop
{
  const dg = new DeepgramStreamClient('key', 'wss://api.eu.deepgram.com/v1/listen', 'linear16', {
    onTranscript() {}, onUtteranceEnd() {}, onStatus() {},
  });
  dg.activeTurnInFlight = true;
  dg.simulateMidCallDrop('test drop');
  ok('DG drop resets active turn state', dg.activeTurnInFlight === false);
  dg.close();
  ok('DG close keeps turn state reset', dg.activeTurnInFlight === false);
}

// Source-level regressions for browser-only paths (no live browser here)
{
  const appTsx = fs.readFileSync(new URL('../pwa/src/App.tsx', import.meta.url), 'utf8');
  const capture = fs.readFileSync(new URL('../pwa/src/audio/capture-manager.ts', import.meta.url), 'utf8');
  const index = fs.readFileSync(new URL('../server/src/index.ts', import.meta.url), 'utf8');
  const sm = fs.readFileSync(new URL('../server/src/state-machine.ts', import.meta.url), 'utf8');
  ok('client WS ping + watchdog present', /type: 'ping'/.test(appTsx) && /lastWsMessageAt > 12000/.test(appTsx));
  ok('WS open does not clear stt banner', !/ws\.onopen[\s\S]{0,400}setBannerSource\('stt', null\)/.test(appTsx));
  ok('offline status without reconnecting banners', /offline_mode \|\| msg\.offline_reason/.test(appTsx));
  ok('webm restart on WS + DG reconnect', (appTsx.match(/restartWebmRecorder/g) || []).length >= 2);
  ok('webm recorder pause/resume silence handling', /recorder\.pause\(\)/.test(capture) && /recorder\.resume\(\)/.test(capture));
  ok('webm recorder error/stop recovery', /recorder\.onerror/.test(capture) && /recorder\.onstop/.test(capture));
  ok('stuck flux + nova turn timers present', /armFluxTurnTimer/.test(index) && /armNovaPendingTimer/.test(index));
  ok('stale DG state reset on status transition', /resetDgTurnState/.test(index));
  ok('end_call settles enhancements before finalize',
    index.indexOf('settlePendingEnhancements') < index.indexOf('finalizeReport(msg.outcome'));
  ok('no no-op delta callback to Groq', !/onTokenDelta/.test(sm));
}


// ---- P0/P1 infra round (UPDATE/Stop/Start, health, offline seq, END
// CALL, capture-fail, WebM suppression, mute/repeat/barge gates,
// PostCallModal, offline rate/counter/mode, rate floor/counter,
// Salt Lake City, fee multiples / spelled MC) ----

// Offline seq watermark freeze + server restart
{
  const a = acceptServerSequence({ watermark: 5, seq: OFFLINE_SEQ_BASE + 1, turnIndex: OFFLINE_SEQ_BASE + 1 });
  ok('offline seq never raises server watermark', a.accept && a.watermark === 5);
  const b = acceptServerSequence({ watermark: OFFLINE_SEQ_BASE + 9, seq: 6, turnIndex: 3 });
  ok('watermark stuck in offline range resets (no freeze)', b.accept && b.watermark === 6);
  const c = acceptServerSequence({ watermark: 9, seq: 0, turnIndex: 0 });
  ok('server restart seq0 accepted + watermark reset', c.accept && c.serverRestart && c.watermark === 0);
  const d = acceptServerSequence({ watermark: 9, seq: 4, turnIndex: 2 });
  ok('stale server seq still dropped', !d.accept && d.watermark === 9);
}

// Offline engine: mode trust, rate parsing, counter cap/floor
{
  const profile = {
    id: 't', label: 'T', carrier_name: '', mc_number: '', dot_number: '',
    driver_name: '', driver_phone: '', truck_number: '', trailer_number: '',
    equipment: 'dry_van', trailer_length_ft: 53, current_city: 'Chicago, IL',
    dispatch_email: 'dispatchgohar@gmail.com', dispatch_phone: '',
  };
  const turn = (text, callMode = 'BROKER', sessionId = 'infra-offline') =>
    evaluateOfflineBrowserTurn({ sessionId, text, profile, rateConfig: null, callMode });
  const hijack = turn('Is the first load free? Dallas to Houston, 240 miles, $900');
  ok('offline broker mode not hijacked by carrier text', hijack.call_mode === 'BROKER', hijack.call_mode);
  const carrier = turn('What is your fee?', 'CARRIER_SALES');
  ok('offline carrier mode pitch', carrier.call_mode === 'CARRIER_SALES' && /\$250/.test(carrier.say_this));
  const short = turn('Dallas to Houston 200 miles pays $1,000');
  ok('offline short-haul counter above offer (day target)',
    short.facts.target_counter > 1000 && short.facts.target_counter <= 1300,
    JSON.stringify(short.facts));
  const perMile = turn('It pays $3.25 a mile for 800 miles');
  ok('offline per-mile total not miles-as-rate',
    perMile.facts.broker_offer === 2600 && perMile.facts.loaded_miles === 800,
    JSON.stringify(perMile.facts));
  const capped = turn('Chicago to Dallas 800 miles, rate is $2,400 all-in, weight 45000 lbs');
  ok('offline counter capped at +30% of offer',
    capped.facts.target_counter <= 3120 && capped.facts.target_counter >= capped.facts.floor_total,
    JSON.stringify(capped.facts));
  const gap = turn('Chicago to Dallas 800 miles, rate is $1,200 all-in');
  ok('offline below-floor counter stays at floor+25 with carrier flag',
    gap.facts.target_counter === gap.facts.floor_total + 25 && /CARRIER DECISION/.test(gap.carrier_decision_flag || ''),
    JSON.stringify({ f: gap.facts, flag: gap.carrier_decision_flag }));
  resetOfflineSeqForSession('infra-offline');
  const afterReset = turn('hello');
  ok('offline seq resettable per session', afterReset.sequence_id === OFFLINE_SEQ_BASE + 1);
}

// Rate engine: origin override never lowers floor; counter never asks
// $5 over an already-good odd offer.
{
  const cfg = {
    updated_at: '2026-12-19', basis: 'all_in',
    equipment: { dry_van: { basis: 'all_in', all_in_avg: 3.23, market_low: 2.85, market_high: 3.3,
      verdict_bands: { good_min: 3.23, fair_min: 2.85, low_below: 2.85 },
      default_walk_away_floor_rpm: 2.57, target_counter_1_rpm: 3.35 } },
    short_haul: { max_miles: 300, day_floor_usd: 950, day_target_usd: 1125, market_cap_pct: 1.2 },
    negotiation_rules: { avoid_trailing_00: true, round_to_nearest: 5 },
    lane_floor_overrides: [{ equipment: 'dry_van', origin_region: 'TX', walk_away_floor_rpm: 1.5 }],
  };
  const engine = new RateEngine(cfg);
  const floor = engine.resolveHardFloorRpm({
    equipment: 'dry_van', loadedMiles: 800,
    originMarket: { region: 'TX', tier: 'NEUTRAL' }, destResolved: null,
  });
  ok('rate origin override never lowers floor', floor.hardFloorRpm >= 2.57, JSON.stringify(floor));
  const good = engine.evaluate({ totalRate: 3000, loadedMiles: 800, equipment: 'dry_van' });
  ok('rate counter does not ask above good offer', good.counter_1_total === 3000, String(good.counter_1_total));
  const low = engine.evaluate({ totalRate: 1200, loadedMiles: 800, equipment: 'dry_van' });
  ok('rate counter clears hard floor', low.counter_1_total > low.hard_floor_total,
    `${low.counter_1_total} vs floor ${low.hard_floor_total}`);
  ok('rate concessions monotonic + floored',
    low.counter_1_total >= low.counter_2_total && low.counter_2_total >= low.counter_3_total &&
    low.counter_3_total >= low.hard_floor_total);
}

// Location: Salt Lake City (3-word generic + wrong-state guard)
{
  const data = JSON.parse(fs.readFileSync(new URL('../data-defaults/locations-reload.json', import.meta.url), 'utf8'));
  const loc = new LocationEngine(data);
  const slc = loc.findAllMarketsInText('Deliver to Salt Lake City, UT tomorrow');
  ok('Salt Lake City, UT resolves', slc[0]?.market.city === 'Salt Lake City' && slc[0]?.market.state === 'UT');
  const wrong = loc.findAllMarketsInText('Salt Lake City, NV');
  ok('Salt Lake City, NV not substituted with UT market', wrong[0]?.market.state === 'NV',
    JSON.stringify(wrong.map((x) => x.market.city + ',' + x.market.state)));
  const generic = new LocationEngine({ markets: [], state_timezones: data.state_timezones });
  const g = generic.findAllMarketsInText('going to Salt Lake City, Utah');
  ok('generic 3-word city not truncated to Lake City',
    g[0]?.market.city === 'Salt Lake City' && g[0]?.market.state === 'UT', JSON.stringify(g));
  const abilene = loc.findAllMarketsInText('pickup Abilene, TX delivery Lubbock, TX');
  ok('generic city after pickup word kept', abilene.some((x) => x.market.city === 'Abilene'));
}

// Output guard: fee multiples + spelled MC
{
  const C = { callMode: 'CARRIER_SALES' };
  ok('fee $500/week is a lie (multiple of 250)', detectHardBan('The fee is $500 a week.', C) === 'FEE_LIE');
  ok('fee $500 per truck is a lie', detectHardBan('It is $500 per truck per week.', C) === 'FEE_LIE');
  ok('fee $500 for two trucks total is truth', detectHardBan('For two trucks it is $500 a week total.', C) === null);
  ok('fee $250 per truck with fleet size is truth',
    detectHardBan('For your three trucks, my fee is $250 per truck per week.', C) === null);
  ok('fee line with load price is not a fee lie',
    detectHardBan('Our fee is $250 a week and that load pays $1,400.', C) === null);
  ok('spelled spaced M C invented', detectHardBan('Our M C number is one two three four five six.', {}) === 'MC_INVENTED');
  ok('cardinal MC invented', detectHardBan('Our MC is one million two hundred thousand.', {}) === 'MC_INVENTED');
  ok('comma digit-word MC invented', detectHardBan('MC number: one, two, three, four.', {}) === 'MC_INVENTED');
  ok('spelled MC matching profile allowed',
    detectHardBan('MC number is one two three four five six.', { mcNumber: '123456' }) === null);
}

// Health flags: ok = process up, ready/warnings carry key truth
{
  const app = await buildApp();
  try {
    const res = await app.inject({ method: 'GET', url: '/api/health' });
    const body = JSON.parse(res.body);
    ok('health ok + pid + uptime', body.ok === true && typeof body.pid === 'number' && typeof body.uptime_sec === 'number');
    ok('health ready/warnings flags present',
      typeof body.ready === 'boolean' && Array.isArray(body.warnings) &&
      body.ready === (body.deepgram_configured && body.groq_configured),
      JSON.stringify(body));
  } finally {
    await app.close();
  }
}

// Source-level regressions: bats + browser-only paths
{
  const read = (rel) => fs.readFileSync(new URL(rel, import.meta.url), 'utf8');
  const update = read('../UPDATE.bat');
  const start = read('../Start-Copilot.bat');
  const stop = read('../Stop-Copilot.bat');
  const appTsx = read('../pwa/src/App.tsx');
  const capture = read('../pwa/src/audio/capture-manager.ts');
  const live = read('../pwa/src/components/LiveScreen.tsx');
  const post = read('../pwa/src/components/PostCallModal.tsx');
  const index = read('../server/src/index.ts');
  for (const [name, bat] of [['UPDATE', update], ['Start', start], ['Stop', stop]]) {
    ok(`${name}.bat kills by port 3001 PID`, /Get-NetTCPConnection -LocalPort 3001 -State Listen/.test(bat) && /OwningProcess/.test(bat));
    ok(`${name}.bat waits for port free`, /Port 3001 free/.test(bat) || /port 3001 free/i.test(bat));
    ok(`${name}.bat no command-line node kill`, !/CommandLine -match 'dispatcher-copilot'/.test(bat));
  }
  ok('UPDATE health 127.0.0.1 + new pid/uptime verify',
    /127\.0\.0\.1:3001\/api\/health/.test(update) && /OLD_PID/.test(update) && /uptime_sec/.test(update));
  ok('UPDATE always npm install root/server/pwa',
    /call npm install/.test(update) && /call npm --prefix server install/.test(update) &&
    /call npm --prefix pwa install/.test(update) && !/if not exist "node_modules"/.test(update));
  ok('UPDATE copies data-defaults txt', /data-defaults\\\*\.txt/.test(update));
  ok('UPDATE/Start absolute server path', /node "%~dp0server\\dist\\index\.js"/.test(update) && /node "%~dp0server\\dist\\index\.js"/.test(start));
  ok('Start relative path, no fixed F drive', /cd \/d "%~dp0"/.test(start) && !/F:\\\\dispatcher-copilot/.test(start));
  ok('Start health wait 127.0.0.1', /127\.0\.0\.1:3001\/api\/health/.test(start));
  ok('END CALL timeout longer than settle (15s)', /setTimeout\(\(\) => finish\(false\), 15000\)/.test(appTsx));
  ok('END CALL no offline guess while server report pending',
    /endCallSent/.test(appTsx) && /Offline guess report nahi banaya/.test(appTsx) && /end_call_ack/.test(appTsx) && /end_call_ack/.test(index));
  ok('capture fail does not go LIVE', /captureError/.test(appTsx) && /call is NOT live/.test(appTsx));
  ok('WebM TTS suppression mic_fallback only',
    /suppress && this\.activeMode === 'mic_fallback' && recorder\.state === 'recording'/.test(capture));
  ok('mute replay gate', /handleReplayTts = \(\) => \{\s*\n\s*\/\/ Mute is mute/.test(appTsx) && /ttsMutedRef\.current\) return;/.test(appTsx));
  ok('repeat force does not bypass broker gate', !/!force &&\s*\n?\s*\(isBrokerStillSpeaking/.test(appTsx));
  ok('TTS barge-in immediate (no 150ms grace)', !/lastDirectiveAtRef\.current > 150/.test(appTsx));
  ok('server restart resets spokenTurns + history',
    /serverRestart/.test(appTsx) && /spokenTurnsRef\.current = new Set\(\)/.test(appTsx));
  ok('LIVE label only when capture active', /'NOT LIVE'/.test(live) && /'AUDIO LOST'/.test(live));
  ok('PostCall outcome buttons per mode', /outcomeOptionsForMode/.test(post) && /'SEND_INFO', 'BACKUP', 'NOT_FIT'/.test(post));
  ok('PostCall fee discussed truth', /fee_discussed \|\| 'Not discussed'/.test(post) && !/fee_discussed \|\| 'First load free/.test(post));
  ok('PostCall checklist reset + modal key', /\[report\.id\]/.test(post) && /key=\{activeReport\.id\}/.test(appTsx));
  ok('PostCall copy parity flux log', /TURN BOUNDARY LOG/.test(post));
}

console.log(`\nINFRA SCOPE D: ${n}/${n} checks passed`);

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
  isBrokerStillSpeaking,
  mergeCallReports,
  shouldArchivePrevious,
  shouldDropAudioChunk,
} from '../pwa/src/call-infra.ts';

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

console.log(`\nINFRA SCOPE D: ${n}/${n} checks passed`);

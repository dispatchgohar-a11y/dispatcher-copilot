import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket from '../server/node_modules/ws/index.js';
import { buildApp } from '../server/dist/index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const FIXTURES = path.join(__dirname, 'audio_fixtures');
const DATA_DIR = path.join(ROOT, 'data');

const callsFile = path.join(DATA_DIR, 'calls-history.json');
const cbFile = path.join(DATA_DIR, 'callbacks.json');
const profFile = path.join(DATA_DIR, 'carrier-profiles.json');
const origCalls = fs.readFileSync(callsFile, 'utf-8');
const origCb = fs.readFileSync(cbFile, 'utf-8');
const origProf = fs.readFileSync(profFile, 'utf-8');

function readWavPcm16(filePath) {
  const buf = fs.readFileSync(filePath);
  let offset = 12;
  while (offset + 8 < buf.length) {
    const id = buf.toString('ascii', offset, offset + 4);
    const size = buf.readUInt32LE(offset + 4);
    if (id === 'data') return buf.subarray(offset + 8, offset + 8 + size);
    offset += 8 + size;
  }
  return buf.subarray(44);
}

async function openCallWs(baseUrl, sessionId, mode = 'tab_audio') {
  const wsUrl = baseUrl.replace('http://', 'ws://') + `/ws/call?session_id=${sessionId}&mode=${mode}&encoding=linear16`;
  const ws = new WebSocket(wsUrl);
  ws.binaryType = 'arraybuffer';

  const state = {
    connected: false,
    transcripts: [],
    directives: [],
    echoFiltered: [],
    reconnects: 0,
    skippedInitialGreeting: false,
    lastTranscriptAt: 0,
    lastFinalAt: 0,
  };

  await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`Timeout connecting Deepgram for ${sessionId}`)), 10000);
    ws.on('message', (raw) => {
      const m = JSON.parse(raw.toString());
      if (m.type === 'status') {
        if (m.reconnecting) state.reconnects += 1;
        if (m.deepgram_connected && !state.connected) {
          state.connected = true;
          clearTimeout(t);
          resolve();
        }
      } else if (m.type === 'transcript') {
        state.lastTranscriptAt = Date.now();
        if (m.is_final) {
          state.lastFinalAt = Date.now();
          state.transcripts.push(m.text);
        }
      } else if (m.type === 'directive' && m.directive) {
        if (!state.skippedInitialGreeting && m.directive.stage === 'GREETING' && m.directive.last_transcript === '') {
          state.skippedInitialGreeting = true;
        } else {
          state.directives.push(m.directive);
        }
      } else if (m.type === 'echo_filtered') {
        state.echoFiltered.push(m.text);
      }
    });
    ws.on('error', reject);
  });

  async function sendWavTurn(wavName) {
    const startIdx = state.directives.length;
    const startTrIdx = state.transcripts.length;
    const pcm = readWavPcm16(path.join(FIXTURES, wavName));
    const durationMs = Math.round((pcm.length / 2 / 16000) * 1000);

    await new Promise((resolve) => {
      let pos = 0;
      const iv = setInterval(() => {
        if (ws.readyState !== 1) {
          clearInterval(iv);
          resolve();
          return;
        }
        if (pos >= pcm.length) {
          clearInterval(iv);
          // 1.3s silence to let endpointing finalize clean turn
          let sc = 0;
          const siv = setInterval(() => {
            if (ws.readyState === 1 && sc < 13) {
              ws.send(Buffer.alloc(3200));
              sc++;
            } else {
              clearInterval(siv);
              // Wait for final endpointed transcript + directive after all audio+silence finished
              const afterSilenceAt = Date.now();
              const deadline = afterSilenceAt + 5000;
              const waitFinal = setInterval(() => {
                const now = Date.now();
                const gotTr = state.transcripts.length > startTrIdx;
                const gotDir = state.directives.length > startIdx;
                const quietSinceEnd =
                  now - afterSilenceAt >= 1800 &&
                  now - state.lastTranscriptAt >= 1200 &&
                  now - state.lastFinalAt >= 500;
                if ((gotTr && gotDir && quietSinceEnd) || now >= deadline) {
                  clearInterval(waitFinal);
                  resolve();
                }
              }, 50);
            }
          }, 100);
          return;
        }
        ws.send(pcm.subarray(pos, Math.min(pos + 3200, pcm.length)));
        pos += 3200;
      }, 100);
    });

    const newDirs = state.directives.slice(startIdx);
    const lastDir = newDirs[newDirs.length - 1] || state.directives[state.directives.length - 1] || null;
    const maxLatencyMs = newDirs.reduce((m, d) => Math.max(m, d.latency_ms ?? 0), lastDir?.latency_ms ?? 0);
    const turnTranscript = state.transcripts.slice(startTrIdx).join(' ').trim();
    return {
      audioUsed: `${wavName} (${durationMs}ms)`,
      fullTranscript: turnTranscript,
      sayThis: lastDir?.say_this || '',
      whyUr: lastDir?.why_ur || '',
      badge: lastDir?.decision_badge || '',
      deadWarning: lastDir?.dead_area_warning || null,
      missingProfileFlag: lastDir?.missing_profile_flag || null,
      rateBadge: lastDir?.rate_badge || null,
      latencyMs: lastDir?.latency_ms ?? null,
      maxLatencyMs,
      stalled: !lastDir || maxLatencyMs >= 1000,
    };
  }

  return { ws, state, sendWavTurn };
}

const app = await buildApp();
const address = await app.listen({ port: 0, host: '127.0.0.1' });
const baseUrl = address.replace('0.0.0.0', '127.0.0.1');

try {
  // Ensure MC is EMPTY first to prove missing MC never freezes the call!
  const p0 = JSON.parse(origProf);
  p0.profiles[0].mc_number = '';
  fs.writeFileSync(profFile, JSON.stringify(p0, null, 2));

  console.log('=== STRESS TEST EVIDENCE LOG ===');

  // 1. Monster 1-breath complex turn (Chicago -> Miami, 1000mi, $2400, 44k lbs, tracking, lumper, detention, MC, 6 AM)
  const call1 = await openCallWs(baseUrl, 'stress-monster-1');
  const rMonster = await call1.sendWavTurn('stress_monster.wav');
  call1.ws.close();
  console.log('CASE_1_MONSTER:', JSON.stringify(rMonster));
  assert.equal(rMonster.stalled, false);
  assert.match(rMonster.fullTranscript, /miami/i);
  assert.match(rMonster.deadWarning || '', /DEAD AREA WARNING.*Miami/i);
  assert.equal(rMonster.rateBadge?.offered_total, 2400);
  assert.match(rMonster.sayThis, /3,150|3,425/);
  assert.ok(rMonster.latencyMs < 1000);

  // 2. Mid-sentence number change ("make it 2100, no wait, 2200")
  const call2 = await openCallWs(baseUrl, 'stress-midchange-2');
  const rMid = await call2.sendWavTurn('stress_midchange.wav');
  call2.ws.close();
  console.log('CASE_2_MIDCHANGE:', JSON.stringify(rMid));
  assert.equal(rMid.stalled, false);
  assert.equal(rMid.rateBadge?.offered_total, 2200);
  assert.ok(rMid.latencyMs < 1000);

  // 3. Requirement 3: Missing MC -> Flags & Stalls politely, NEVER stops call; Insurance -> stall; Next Load -> works!
  const call3 = await openCallWs(baseUrl, 'stress-mc-nonstop-3');
  const rMcEmpty = await call3.sendWavTurn('stress_mc.wav');
  const rIns = await call3.sendWavTurn('stress_insurance.wav');
  const rNextAfterMc = await call3.sendWavTurn('stress_next_after_mc.wav');
  call3.ws.close();
  console.log('CASE_3A_MC_EMPTY:', JSON.stringify(rMcEmpty));
  console.log('CASE_3B_INSURANCE:', JSON.stringify(rIns));
  console.log('CASE_3C_NEXT_TURN_AFTER_MC:', JSON.stringify(rNextAfterMc));
  assert.equal(rMcEmpty.stalled, false);
  assert.match(rMcEmpty.missingProfileFlag || '', /MC missing/i);
  assert.match(rMcEmpty.sayThis, /driver/i);
  assert.equal(rIns.stalled, false);
  assert.match(rIns.sayThis, /driver/i);
  assert.equal(rNextAfterMc.stalled, false);
  assert.equal(rNextAfterMc.rateBadge?.offered_total, 2400);

  // 4. Requirement 4: 6 Off-Topic Questions (Weather, Location, Politics, Another Truck, $1.50 Lowball, Personal)
  const offTopicWavs = [
    ['CASE_4A_WEATHER', 'stress_weather.wav', /weather|load/i],
    ['CASE_4B_LOCATION', 'stress_location.wav', /Pakistan/i],
    ['CASE_4C_POLITICS', 'stress_politics.wav', /trucks moving|load/i],
    ['CASE_4D_ANOTHER_TRUCK', 'stress_another_truck.wav', /other trucks|this truck/i],
    ['CASE_4E_LOWBALL_150', 'stress_lowball.wav', /1\.50|2\.32/i],
    ['CASE_4F_PERSONAL', 'stress_personal.wav', /trucks moving|load/i],
  ];
  for (const [label, wav, rx] of offTopicWavs) {
    const c = await openCallWs(baseUrl, `stress-${label}`);
    const res = await c.sendWavTurn(wav);
    c.ws.close();
    await new Promise((r) => setTimeout(r, 250));
    console.log(`${label}:`, JSON.stringify(res));
    assert.equal(res.stalled, false, `${label} stalled!`);
    assert.match(res.sayThis, rx, `${label} bad reply: ${res.sayThis}`);
    assert.ok(res.latencyMs < 1000);
  }

  // 5. Double lower-rate pushback with live Groq AI_PATH (<1000ms)
  const call5 = await openCallWs(baseUrl, 'stress-double-pushback');
  const t1 = await (await fetch(`${baseUrl}/api/mock-turn`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ session_id: 'stress-double-pushback', text: 'Chicago to Dallas, 1000 miles, dry van, pays 1950' }),
  })).json();
  const t2Start = Date.now();
  const t2 = await (await fetch(`${baseUrl}/api/mock-turn`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ session_id: 'stress-double-pushback', text: 'Best I can do is 2000, can you go lower?' }),
  })).json();
  const t2Ms = Date.now() - t2Start;
  const t3 = await (await fetch(`${baseUrl}/api/mock-turn`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ session_id: 'stress-double-pushback', text: 'Lower, 1750 is all I have.' }),
  })).json();
  call5.ws.close();
  console.log('CASE_5_PUSHBACK_1:', JSON.stringify({ say: t1.directive.say_this, ms: t1.directive.latency_ms }));
  console.log('CASE_5_PUSHBACK_2_AI:', JSON.stringify({ path: t2.directive.path_type, say: t2.directive.say_this, ms: t2Ms }));
  console.log('CASE_5_FLOOR_WALKAWAY:', JSON.stringify({ stage: t3.directive.stage, say: t3.directive.say_this, ms: t3.directive.latency_ms }));
  assert.ok(t2Ms < 1000, `Groq AI turn exceeded 1000ms: ${t2Ms}`);
  assert.equal(t3.directive.stage, 'WALK_AWAY');

  console.log('ALL STRESS TESTS PASSED WITH ZERO STALLS');
} finally {
  await app.close();
  fs.writeFileSync(callsFile, origCalls, 'utf-8');
  fs.writeFileSync(cbFile, origCb, 'utf-8');
  fs.writeFileSync(profFile, origProf, 'utf-8');
}

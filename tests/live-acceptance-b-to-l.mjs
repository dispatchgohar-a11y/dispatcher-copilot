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

// Downsample any WAV (16kHz mono or 48kHz stereo) cleanly to 16kHz Int16 mono PCM
function readWavAs16kMono(filePath) {
  const buf = fs.readFileSync(filePath);
  const channels = buf.readUInt16LE(22);
  const sampleRate = buf.readUInt32LE(24);
  const dataOffset = buf.indexOf(Buffer.from('data'));
  const dataStart = dataOffset >= 0 ? dataOffset + 8 : 44;
  const totalSamplesIn = Math.floor((buf.length - dataStart) / 2 / channels);
  if (sampleRate === 16000 && channels === 1) {
    return buf.subarray(dataStart);
  }
  const ratio = sampleRate / 16000;
  const outCount = Math.floor(totalSamplesIn / ratio);
  const out = Buffer.alloc(outCount * 2);
  for (let i = 0; i < outCount; i++) {
    const srcIdx = Math.floor(i * ratio);
    let sum = 0;
    for (let c = 0; c < channels; c++) {
      sum += buf.readInt16LE(dataStart + (srcIdx * channels + c) * 2);
    }
    const avg = Math.max(-32768, Math.min(32767, Math.round(sum / channels)));
    out.writeInt16LE(avg, i * 2);
  }
  return out;
}

async function openFluxSession(baseUrl, sessionId, mode = 'tab_audio') {
  const wsUrl = baseUrl.replace('http://', 'ws://') + `/ws/call?session_id=${sessionId}&mode=${mode}&encoding=linear16`;
  const ws = new WebSocket(wsUrl);
  ws.binaryType = 'arraybuffer';

  const state = {
    connected: false,
    engine: 'unknown',
    transcripts: [],
    updates: [],
    statusLog: [],
    directives: [],
    echoFiltered: [],
    reports: [],
    lastFinalAt: 0,
  };

  await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`Deepgram Flux connect timeout: ${sessionId}`)), 12000);
    ws.on('message', (raw) => {
      const m = JSON.parse(raw.toString());
      if (m.type === 'status') {
        state.statusLog.push(m);
        if (m.stt_engine) state.engine = m.stt_engine;
        if (m.deepgram_connected && !state.connected) {
          state.connected = true;
          clearTimeout(t);
          resolve();
        }
      } else if (m.type === 'transcript') {
        if (m.is_final) {
          state.lastFinalAt = Date.now();
          state.transcripts.push(m);
        } else {
          state.updates.push(m.text);
        }
      } else if (m.type === 'directive' && m.directive) {
        if (m.directive.stage === 'GREETING' && m.directive.last_transcript === '') return;
        state.directives.push(m.directive);
      } else if (m.type === 'echo_filtered') {
        state.echoFiltered.push(m.text);
      } else if (m.type === 'call_report' && m.report) {
        state.reports.push(m.report);
      }
    });
    ws.on('error', reject);
  });

  async function streamPcm80ms(pcm) {
    const chunk = 2560; // 80ms at 16kHz Int16 mono
    await new Promise((resolve) => {
      let pos = 0;
      const iv = setInterval(() => {
        if (ws.readyState !== 1 || pos >= pcm.length) {
          clearInterval(iv);
          resolve();
          return;
        }
        ws.send(pcm.subarray(pos, Math.min(pos + chunk, pcm.length)));
        pos += chunk;
      }, 80);
    });
  }

  async function sendWav(wavName, trailingSilenceMs = 1500, waitForDirective = true) {
    const startDirIdx = state.directives.length;
    const startTrIdx = state.transcripts.length;
    const pcm = readWavAs16kMono(path.join(FIXTURES, wavName));
    await streamPcm80ms(pcm);
    if (trailingSilenceMs > 0) {
      await streamPcm80ms(Buffer.alloc(Math.round((trailingSilenceMs / 1000) * 32000)));
    }
    if (waitForDirective) {
      const silenceChunk = Buffer.alloc(2560); // 80ms silence, keeps Flux audio clock advancing like real Chrome AudioWorklet
      const deadline = Date.now() + 12000;
      await new Promise((resolve) => {
        const check = setInterval(() => {
          if ((state.transcripts.length > startTrIdx && state.directives.length > startDirIdx) || Date.now() >= deadline) {
            clearInterval(check);
            setTimeout(resolve, 150);
            return;
          }
          if (ws.readyState === 1) ws.send(silenceChunk);
        }, 80);
      });
    }
    return {
      newDirs: state.directives.slice(startDirIdx),
      lastDir: state.directives[state.directives.length - 1] || null,
      newTrs: state.transcripts.slice(startTrIdx),
    };
  }

  async function endCall() {
    ws.send(JSON.stringify({ type: 'end_call' }));
    const deadline = Date.now() + 2000;
    await new Promise((resolve) => {
      const check = setInterval(() => {
        if (state.reports.length > 0 || Date.now() >= deadline) {
          clearInterval(check);
          resolve();
        }
      }, 40);
    });
    return state.reports[state.reports.length - 1] || null;
  }

  return { ws, state, streamPcm80ms, sendWav, endCall };
}

const app = await buildApp();
const baseUrl = (await app.listen({ port: 0, host: '127.0.0.1' })).replace('0.0.0.0', '127.0.0.1');

try {
  // Ensure empty MC# for Tests B/D/L
  const prof = JSON.parse(origProf);
  prof.profiles[0].mc_number = '';
  fs.writeFileSync(profFile, JSON.stringify(prof, null, 2), 'utf-8');
  await fetch(`${baseUrl}/api/config/profiles`, {
    method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(prof),
  });

  // TEST B: Monster 1-breath turn via LIVE Flux audio
  const sB = await openFluxSession(baseUrl, 'live-test-b');
  const rB = await sB.sendWav('stress_monster.wav', 1800);
  sB.ws.close();
  console.log('TEST_B_MONSTER:', JSON.stringify({
    engine: sB.state.engine,
    turns: rB.newTrs.length,
    transcript: rB.newTrs.map((t) => t.text).join(' | '),
    lastUpdate: sB.state.updates[sB.state.updates.length - 1] || '',
    statuses: sB.state.statusLog,
    sayThis: rB.lastDir?.say_this,
    deadWarning: rB.lastDir?.dead_area_warning,
    mcFlag: rB.lastDir?.missing_profile_flag,
    latencyMs: rB.lastDir?.latency_ms,
  }));
  assert.equal(sB.state.engine, 'flux');
  assert.ok(rB.lastDir?.dead_area_warning?.includes('Miami'));
  assert.match(rB.lastDir?.say_this || '', /3,150|3,450|lumper|detention/i);
  assert.ok(rB.lastDir?.missing_profile_flag, 'MC missing flag expected');
  assert.ok((rB.lastDir?.latency_ms ?? 999) < 1000);

  // TEST C: Mid-sentence number change ($2,100 -> $2,200 overwrite, not append)
  const sC = await openFluxSession(baseUrl, 'live-test-c');
  const rC = await sC.sendWav('stress_midchange.wav', 1600);
  sC.ws.close();
  console.log('TEST_C_MIDCHANGE:', JSON.stringify({
    transcript: rC.newTrs.map((t) => t.text).join(' '),
    offer: rC.lastDir?.facts.broker_offer,
    sayThis: rC.lastDir?.say_this,
  }));
  assert.equal(rC.lastDir?.facts.broker_offer, 2200);
  assert.match(rC.lastDir?.say_this || '', /2,200/);

  // TEST D & L: MC Stall forward motion -> email turn (no stale Discovery line)
  const sDL = await openFluxSession(baseUrl, 'live-test-dl');
  const rD1 = await sDL.sendWav('stress_mc.wav', 1400);
  const rD2 = await sDL.sendWav('helen_turn4.wav', 1400);
  sDL.ws.close();
  console.log('TEST_DL_MC_FORWARD:', JSON.stringify({
    mcStage: rD1.lastDir?.stage,
    mcState: rD1.lastDir?.board_status?.mc_state,
    mcTurnId: rD1.lastDir?.turn_index,
    mcSeq: rD1.lastDir?.sequence_id,
    mcPreds: rD1.lastDir?.next_predictions,
    emailStage: rD2.lastDir?.stage,
    emailTurnId: rD2.lastDir?.turn_index,
    emailSeq: rD2.lastDir?.sequence_id,
    emailSay: rD2.lastDir?.say_this,
  }));
  assert.equal(rD1.lastDir?.stage, 'MC_VERIFICATION');
  assert.equal(rD1.lastDir?.board_status?.mc_state, 'EMPTY_ASKED');
  assert.doesNotMatch(rD2.lastDir?.decision_badge || '', /ASK LOADED MILES/i);
  assert.match(rD2.lastDir?.say_this || '', /rate confirmation/i);
  assert.ok((rD2.lastDir?.sequence_id ?? 0) > (rD1.lastDir?.sequence_id ?? 0), 'Sequence ID must advance');

  // TEST E: Off-topic + return (weather + another truck)
  const sE = await openFluxSession(baseUrl, 'live-test-e');
  const rE1 = await sE.sendWav('stress_weather.wav', 1400);
  const rE2 = await sE.sendWav('stress_another_truck.wav', 1400);
  sE.ws.close();
  console.log('TEST_E_OFFTOPIC:', JSON.stringify({
    weatherSay: rE1.lastDir?.say_this,
    truckSay: rE2.lastDir?.say_this,
  }));
  assert.match(rE1.lastDir?.say_this || '', /weather.*back to your load/i);
  assert.match(rE2.lastDir?.say_this || '', /other trucks.*this truck/i);

  // TEST F: Lowball ($1.50/mi) + below-floor walk-away without revealing floor
  const sF = await openFluxSession(baseUrl, 'live-test-f');
  const rF1 = await sF.sendWav('stress_lowball.wav', 1400);
  const rF2 = await sF.sendWav('flux_push_init.wav', 1400);
  const rF3 = await sF.sendWav('flux_push_floor.wav', 1400);
  sF.ws.close();
  console.log('TEST_F_LOWBALL_FLOOR:', JSON.stringify({
    lowballSay: rF1.lastDir?.say_this,
    c1Say: rF2.lastDir?.say_this,
    floorStage: rF3.lastDir?.stage,
    floorSay: rF3.lastDir?.say_this,
  }));
  assert.match(rF1.lastDir?.say_this || '', /1\.50.*2\.32/);
  assert.equal(rF3.lastDir?.stage, 'WALK_AWAY');
  assert.doesNotMatch(rF3.lastDir?.say_this || '', /1,900|1900|floor/i, 'Never reveal hard floor aloud');

  // TEST H: Number read-back before closing (booking cannot happen without readback)
  const sH = await openFluxSession(baseUrl, 'live-test-h');
  const rH1 = await sH.sendWav('flux_base_2400.wav', 1400);
  const rH2 = await sH.sendWav('flux_accept_ratecon.wav', 1400);
  sH.ws.close();
  console.log('TEST_H_READBACK:', JSON.stringify({
    stage1: rH1.lastDir?.stage,
    say1: rH1.lastDir?.say_this,
    tr2: rH2.newTrs.map((t) => t.text).join(' '),
    stage2: rH2.lastDir?.stage,
    say2: rH2.lastDir?.say_this,
  }));
  assert.equal(rH1.lastDir?.stage, 'NUMBER_READBACK');
  assert.match(rH1.lastDir?.say_this || '', /2,400/);
  assert.equal(rH2.lastDir?.stage, 'CLOSING');

  // TEST J: Separate Backchannel Gate ("Okay" leaves SAY THIS untouched; >=3 word interruption supersedes)
  const sJ = await openFluxSession(baseUrl, 'live-test-j');
  const rJ1 = await sJ.sendWav('flux_base_2400.wav', 1400);
  const dirsBeforeBc = sJ.state.directives.length;
  const rJ_bc = await sJ.sendWav('flux_uhhuh.wav', 1200, false);
  await new Promise((r) => setTimeout(r, 1200));
  const dirsAfterBc = sJ.state.directives.length;
  const rJ_int = await sJ.sendWav('flux_interrupt_2200.wav', 1400);
  sJ.ws.close();
  console.log('TEST_J_BACKCHANNEL:', JSON.stringify({
    initialSay: rJ1.lastDir?.say_this,
    dirsBeforeBc,
    dirsAfterBc,
    interruptTranscript: rJ_int.newTrs.map((t) => t.text).join(' '),
    interruptSay: rJ_int.lastDir?.say_this,
    interruptTurn: rJ_int.lastDir?.turn_index,
  }));
  assert.equal(dirsAfterBc, dirsBeforeBc, 'Backchannel "Okay" must NOT overwrite SAY THIS!');
  assert.equal(rJ_int.lastDir?.facts.broker_offer, 2200, 'Interruption must overwrite offer to $2,200 on board');
  assert.notEqual(rJ_int.lastDir?.say_this, rJ1.lastDir?.say_this, 'Real >=3-word interruption must supersede SAY THIS');
  assert.ok((rJ_int.lastDir?.turn_index ?? 0) > (rJ1.lastDir?.turn_index ?? 0));

  // TEST K: Dictation Patience (Stage DISCOVERY activates mid-stream Configure 0.90/10000; 1.2s mid-dictation pause held whole!)
  const sK = await openFluxSession(baseUrl, 'live-test-k');
  await sK.sendWav('flux_dict_intro.wav', 1400); // Chicago to Dallas, 1000 miles -> enters DISCOVERY (Configure 0.90/10000)
  const trBeforeK = sK.state.transcripts.length;
  const dirBeforeK = sK.state.directives.length;
  const p1 = readWavAs16kMono(path.join(FIXTURES, 'flux_dict_split1.wav')); // "Pays two thousand"
  const gap1200ms = Buffer.alloc(Math.round(1.2 * 32000)); // 1.2s pause mid-number dictation!
  const p2 = readWavAs16kMono(path.join(FIXTURES, 'flux_dict_split2.wav')); // "four hundred dollars"
  await sK.streamPcm80ms(Buffer.concat([p1, gap1200ms, p2]));
  const kSilence = Buffer.alloc(2560);
  const kDeadline = Date.now() + 12000;
  await new Promise((resolve) => {
    let lastSeenTr = sK.state.transcripts.length;
    let settledAt = Date.now();
    const kIv = setInterval(() => {
      if (sK.state.transcripts.length > lastSeenTr) {
        lastSeenTr = sK.state.transcripts.length;
        settledAt = Date.now();
      }
      if ((sK.state.transcripts.length > trBeforeK && Date.now() - settledAt >= 2000) || Date.now() >= kDeadline) {
        clearInterval(kIv);
        resolve();
        return;
      }
      if (sK.ws.readyState === 1) sK.ws.send(kSilence);
    }, 80);
  });
  const kNewTrs = sK.state.transcripts.slice(trBeforeK);
  const kNewDirs = sK.state.directives.slice(dirBeforeK);
  sK.ws.close();
  console.log('TEST_K_DICTATION_PATIENCE:', JSON.stringify({
    endOfTurnCount: kNewTrs.length,
    transcripts: kNewTrs.map((t) => ({ tr: t.text, trig: t.trigger, conf: t.confidence })),
    sayThis: kNewDirs[kNewDirs.length - 1]?.say_this,
    offer: kNewDirs[kNewDirs.length - 1]?.facts.broker_offer,
  }));
  assert.equal(kNewTrs.length, 1, '1.2s pause mid-dictation must hold whole into 1 semantic turn!');
  assert.equal(kNewDirs[kNewDirs.length - 1]?.facts.broker_offer, 2400);
  assert.match(kNewDirs[kNewDirs.length - 1]?.say_this || '', /2,400/);

  // TEST I2: ForceEndTurn on end_call captures active spoken turn in report before CloseStream
  const sI = await openFluxSession(baseUrl, 'live-test-force-eot');
  const activePcm = readWavAs16kMono(path.join(FIXTURES, 'flux_base_2400.wav'));
  await sI.streamPcm80ms(activePcm);
  // Immediately click end_call with only 150ms silence (triggers ForceEndTurn -> manual!)
  await new Promise((r) => setTimeout(r, 150));
  const reportI = await sI.endCall();
  sI.ws.close();
  console.log('TEST_I_FORCE_END_TURN:', JSON.stringify({
    outcome: reportI?.outcome,
    rate: reportI?.rate_offered_initial,
    transcripts: reportI?.transcript_lines,
    triggers: reportI?.flux_triggers,
  }));
  assert.ok((reportI?.transcript_lines?.length ?? 0) >= 1, 'ForceEndTurn must preserve active last turn in report');
  assert.ok((reportI?.flux_triggers?.length ?? 0) >= 1, 'Must log trigger on ForceEndTurn');

  console.log('ALL LIVE FLUX ACCEPTANCE TESTS B, C, D, E, F, H, I2, J, K, L PASSED!');
} finally {
  await app.close();
  fs.writeFileSync(callsFile, origCalls, 'utf-8');
  fs.writeFileSync(cbFile, origCb, 'utf-8');
  fs.writeFileSync(profFile, origProf, 'utf-8');
}

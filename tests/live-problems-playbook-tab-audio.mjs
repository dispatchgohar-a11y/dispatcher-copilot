import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket from '../server/node_modules/ws/index.js';
import { buildApp } from '../server/dist/index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const FIXTURES = path.join(__dirname, 'audio_fixtures');
const DATA_DIR = path.join(ROOT, 'data');
const CHROME_PATH = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';

fs.mkdirSync(FIXTURES, { recursive: true });

const SCRIPTS = {
  // (a) Breakdown broker call (PROBLEM mode)
  pb_a1: 'Hey, this is Mark from TQL checking on load AB-4821.',
  pb_a2: 'Driver broke down with a blown tire near Exit 42 on I-40, load AB-4821. When can he roll?',

  // (b) HOS + late delivery (PROBLEM mode)
  pb_b1: 'This is Lisa at Coyote Logistics on load LB-9910. Driver is out of hours near Nashville, Tennessee and will be late. Tell him to push past HOS.',

  // (c) Reefer alarm / failure (EMERGENCY mode)
  pb_c1: 'Driver calling, reefer unit stopped cooling and temperature is rising near Memphis, Tennessee on load RF-101.',

  // (d) Receiver rejection (EMERGENCY mode)
  pb_d1: 'Receiver rejected three pallets at the dock for damage on load RJ-7712 in Atlanta, Georgia.',

  // (e) Rate con mismatch after booking (BROKER mode with authorized test profile)
  pb_e1: 'Hi, Sarah with Keystone Freight, Columbus, Ohio to Indianapolis, Indiana, dry van, 175 miles, paying fifteen hundred dollars.',
  pb_e2: 'Yes, fifteen hundred is confirmed, what is your MC and email?',
  pb_e3: 'Wait, the revised rate con says twelve hundred instead of fifteen hundred.',

  // (f) Carrier fee / guarantee / Pakistan objection barrage + opt-out (CARRIER_SALES mode)
  pb_f1: 'This is Ray out of Tulsa, two dry vans. Is the first load really free?',
  pb_f2: 'Can you guarantee I will get loads every week without sitting?',
  pb_f3: 'Wait, are you calling from Pakistan right now?',
  pb_f4: 'Alright, take me off your list and stop calling me.',

  // (g) RED Miami load judgement + hard refuse overweight/no-tarp (BROKER mode)
  pb_g1: 'Chicago, Illinois to Miami, Florida, dry van, 1,000 miles, paying two thousand four hundred dollars.',
  pb_g2: 'Wait, it is actually a flatbed with tarps at 46,000 pounds.',

  // (h) Detention live claim (BROKER mode)
  pb_h1: 'Our driver checked in at 8 AM in Dallas, Texas and has been waiting four hours at the dock — we need detention.',
};

const psScriptLines = [
  'Add-Type -AssemblyName System.Speech',
  '$synth = New-Object System.Speech.Synthesis.SpeechSynthesizer',
  '$synth.Rate = 1',
];
for (const [key, txt] of Object.entries(SCRIPTS)) {
  const outWav = path.join(FIXTURES, `${key}.wav`).replace(/'/g, "''");
  const escaped = txt.replace(/'/g, "''");
  psScriptLines.push(`$synth.SetOutputToWaveFile('${outWav}')`);
  psScriptLines.push(`$synth.Speak('${escaped}')`);
}
psScriptLines.push('$synth.SetOutputToNull()');
psScriptLines.push('$synth.Dispose()');
execFileSync('powershell.exe', ['-NoProfile', '-Command', psScriptLines.join('; ')], { stdio: 'inherit' });

const countSentences = (s) =>
  s
    .replace(/dispatchgohar@gmail\.com/g, 'EMAIL')
    .replace(/\$\d[\d,]*\.\d+/g, 'NUM')
    .replace(/\bW-9\b/g, 'W9')
    .split(/[.!?]+/)
    .map((p) => p.trim())
    .filter(Boolean).length;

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

function makeAuthProfile() {
  const parsed = JSON.parse(origProf);
  parsed.profiles[0].carrier_name = 'Midwest Star Transport';
  parsed.profiles[0].mc_number = '887766';
  parsed.profiles[0].signed_dispatch_agreement = true;
  parsed.profiles[0].max_payload_lbs = 44000;
  parsed.profiles[0].tarp_equipped = false;
  parsed.profiles[0].cpm_override = 2.57;
  return parsed;
}

const app = await buildApp();
const address = await app.listen({ port: 0, host: '127.0.0.1' });
const baseUrl = address.replace('0.0.0.0', '127.0.0.1');

const mockTabServer = http.createServer((req, res) => {
  const m = req.url?.match(/^\/audio\/([a-z0-9_]+\.wav)/i);
  if (m) {
    const file = path.join(FIXTURES, m[1]);
    const data = fs.readFileSync(file);
    res.writeHead(200, { 'Content-Type': 'audio/wav', 'Content-Length': data.length });
    res.end(data);
    return;
  }
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(`<!doctype html><html><head><title>Mock TINE Tab</title></head>
    <body><h1>Mock TINE Tab</h1>
    <script>
      const ctx = new (window.AudioContext || window.webkitAudioContext)();
      const keepOsc = ctx.createOscillator();
      const keepGain = ctx.createGain();
      keepGain.gain.value = 0.00001;
      keepOsc.connect(keepGain).connect(ctx.destination);
      keepOsc.start();
      window.ensureAudio = () => ctx.resume();
      window.playFile = async (filename) => {
        await ctx.resume();
        const resp = await fetch('/audio/' + filename + '?t=' + Date.now());
        const arr = await resp.arrayBuffer();
        const buf = await ctx.decodeAudioData(arr);
        return await new Promise((resolve) => {
          const src = ctx.createBufferSource();
          src.buffer = buf;
          src.connect(ctx.destination);
          src.onended = () => resolve({ ok: true, duration: buf.duration, endedAt: Date.now() });
          src.start();
        });
      };
    </script></body></html>`);
});
await new Promise((r) => mockTabServer.listen(0, '127.0.0.1', r));
const mockTabUrl = `http://127.0.0.1:${mockTabServer.address().port}/`;

const connectCdp = async (wsUrl) => {
  const ws = new WebSocket(wsUrl);
  await new Promise((r) => ws.once('open', r));
  let id = 0;
  const call = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const myId = ++id;
      const handler = (raw) => {
        const m = JSON.parse(raw.toString());
        if (m.id === myId) {
          ws.off('message', handler);
          if (m.error) reject(new Error(m.error.message));
          else resolve(m.result);
        }
      };
      ws.on('message', handler);
      ws.send(JSON.stringify({ id: myId, method, params }));
    });
  return { ws, call };
};

const MODE_TESTID = {
  BROKER: 'call-mode-broker',
  CARRIER_SALES: 'call-mode-carrier',
  PROBLEM: 'call-mode-problem',
  EMERGENCY: 'call-mode-emergency',
};

async function runChromeTabScenario({ name, debugPort, files, preCallMode = 'BROKER' }) {
  const userDataDir = path.join(ROOT, `.tmp-chrome-${name.toLowerCase()}`);
  fs.mkdirSync(userDataDir, { recursive: true });

  const chrome = spawn(
    CHROME_PATH,
    [
      '--window-position=-2400,-2400',
      '--window-size=1280,900',
      `--remote-debugging-port=${debugPort}`,
      `--user-data-dir=${userDataDir}`,
      '--no-first-run',
      '--autoplay-policy=no-user-gesture-required',
      '--enable-usermedia-screen-capturing',
      '--allow-http-screen-capture',
      '--auto-select-tab-capture-source-by-title=Mock TINE Tab',
      '--disable-gpu',
      baseUrl,
    ],
    { stdio: 'ignore' }
  );

  try {
    let copilotWsUrl = null;
    let browserWsUrl = null;
    for (let i = 0; i < 40; i++) {
      try {
        const ver = await (await fetch(`http://127.0.0.1:${debugPort}/json/version`)).json();
        const pages = await (await fetch(`http://127.0.0.1:${debugPort}/json`)).json();
        const copilotPage = pages.find((p) => p.type === 'page' && p.url.startsWith(baseUrl));
        if (copilotPage && ver.webSocketDebuggerUrl) {
          copilotWsUrl = copilotPage.webSocketDebuggerUrl;
          browserWsUrl = ver.webSocketDebuggerUrl;
          break;
        }
      } catch {}
      await new Promise((r) => setTimeout(r, 250));
    }
    assert.ok(copilotWsUrl && browserWsUrl, `${name}: Chrome CDP not ready`);

    const browserCdp = await connectCdp(browserWsUrl);
    const { targetId } = await browserCdp.call('Target.createTarget', { url: mockTabUrl });
    await new Promise((r) => setTimeout(r, 800));
    const pagesAfter = await (await fetch(`http://127.0.0.1:${debugPort}/json`)).json();
    const mockPage = pagesAfter.find((p) => p.id === targetId || p.url.startsWith(mockTabUrl));
    assert.ok(mockPage?.webSocketDebuggerUrl, `${name}: Mock TINE Tab failed`);

    const tab1 = await connectCdp(mockPage.webSocketDebuggerUrl);
    await tab1.call('Page.enable');
    await tab1.call('Runtime.enable');
    await tab1.call('Runtime.evaluate', { awaitPromise: true, expression: 'window.ensureAudio()' });

    const tab2 = await connectCdp(copilotWsUrl);
    await tab2.call('Page.enable');
    await tab2.call('Runtime.enable');
    browserCdp.ws.close();

    const modeTestId = MODE_TESTID[preCallMode];
    if (modeTestId) {
      await tab2.call('Runtime.evaluate', {
        expression: `document.querySelector('[data-testid="${modeTestId}"]').click()`,
      });
      await new Promise((r) => setTimeout(r, 150));
    }

    await tab2.call('Runtime.evaluate', {
      expression: `document.querySelector('[data-testid="start-call-btn"]').click()`,
    });

    // Wait until Tab Audio + Deepgram WS report "Audio Live" (up to 12s) so slow TLS from PK never misses Turn 1
    for (let w = 0; w < 48; w++) {
      const st = await tab2.call('Runtime.evaluate', {
        returnByValue: true,
        expression: `document.querySelector('[data-testid="audio-status-slot"]')?.innerText || ''`,
      });
      if (/Audio Live/i.test(st.result.value || '')) break;
      await new Promise((r) => setTimeout(r, 250));
    }
    await new Promise((r) => setTimeout(r, 600));

    const readDom = async () => {
      const r = await tab2.call('Runtime.evaluate', {
        returnByValue: true,
        expression: `(() => {
          const sayEl = document.querySelector('[data-testid="say-this-text"]');
          return {
            modePill: document.querySelector('[data-testid="live-mode-pill"]')?.innerText || '',
            audioStatus: document.querySelector('[data-testid="audio-status-slot"]')?.innerText || '',
            sayThis: sayEl?.innerText || '',
            decisionBadge: document.querySelector('[data-testid="decision-badge"]')?.innerText || '',
            carrierDecisionFlag: document.querySelector('[data-testid="carrier-decision-flag"]')?.innerText || '',
            writtenNotice: document.querySelector('[data-testid="written-notice-banner"]')?.innerText || '',
            transcript: document.querySelector('[data-testid="live-transcript"]')?.innerText || '',
            latency: document.querySelector('[data-testid="latency-readout"]')?.innerText || '',
            updatedAtIso: new Date().toISOString(),
          };
        })()`,
      });
      return r.result.value;
    };

    const initialDom = await readDom();
    const turnLogs = [];
    let prevLatencyStr = initialDom.latency;

    for (let i = 0; i < files.length; i++) {
      const f = files[i];
      const audioPlayStartedIso = new Date().toISOString();
      await tab1.call('Runtime.evaluate', {
        awaitPromise: true,
        returnByValue: true,
        userGesture: true,
        expression: `window.playFile(${JSON.stringify(f)})`,
      });
      const audioEndedMs = Date.now();
      let dom = await readDom();
      const waitStart = Date.now();
      const maxWaitMs = i === 0 ? 18000 : 12000;
      while (Date.now() - waitStart < maxWaitMs) {
        if (dom.latency && dom.latency !== prevLatencyStr && /\((?:model|manual|timeout)\)/.test(dom.latency)) {
          prevLatencyStr = dom.latency;
          break;
        }
        await new Promise((r) => setTimeout(r, 150));
        dom = await readDom();
      }
      const serverMsMatch = dom.latency.match(/(\d+)\s*ms/);
      const serverLatencyMs = serverMsMatch ? Number(serverMsMatch[1]) : 9999;
      const cleanSay = dom.sayThis.replace(/^["“]|["”]$/g, '');
      const sentenceCount = countSentences(cleanSay);
      assert.ok(serverLatencyMs < 1000, `${name} Turn ${i + 1} server latency >= 1000ms (${serverLatencyMs}ms)`);
      assert.ok(sentenceCount <= 2, `${name} Turn ${i + 1} exceeded 2 sentences (${sentenceCount}): ${cleanSay}`);
      turnLogs.push({
        turn: i + 1,
        file: f,
        audioPlayStartedIso,
        sayUpdatedIso: dom.updatedAtIso,
        e2ePostAudioMs: Date.now() - audioEndedMs,
        serverLatencyMs,
        sentenceCount,
        ...dom,
      });
      console.log(`${name}_TURN_${i + 1}:`, JSON.stringify(turnLogs[turnLogs.length - 1]));
    }

    await tab2.call('Runtime.evaluate', {
      expression: `document.querySelector('[data-testid="end-call-btn"]').click()`,
    });
    await new Promise((r) => setTimeout(r, 1200));

    const callsRes = await (await fetch(`${baseUrl}/api/calls`)).json();
    const report = callsRes[0];
    assert.ok(report, `${name}: Call report must be saved on End Call`);
    const txtReport = await (await fetch(`${baseUrl}/api/calls/${encodeURIComponent(report.id)}/report.txt`)).text();

    tab1.ws.close();
    tab2.ws.close();
    return { turnLogs, report, txtReport };
  } finally {
    try { chrome.kill('SIGKILL'); } catch {}
    await new Promise((r) => setTimeout(r, 350));
    try { fs.rmSync(userDataDir, { recursive: true, force: true }); } catch {}
  }
}

try {
  // (a) Breakdown broker call (PROBLEM)
  const scenA = await runChromeTabScenario({
    name: 'PB_A_BREAKDOWN',
    debugPort: 9311,
    files: ['pb_a1.wav', 'pb_a2.wav'],
    preCallMode: 'PROBLEM',
  });
  assert.equal(scenA.report.outcome, 'PROBLEM_RESOLVED');
  assert.equal(scenA.report.problem_report?.problem_type, 'BREAKDOWN');
  assert.match(scenA.report.problem_report?.load_number || '', /4821/);
  assert.doesNotMatch(scenA.turnLogs[1].sayThis, /is the driver parked safely/i, 'Turn 2 after Exit 42 I-40 must advance to broker 20-min callback update');
  console.log('PASS [LIVE PLAYBOOK (a)]: Breakdown broker call verified!');

  // (b) HOS + late delivery (PROBLEM)
  const scenB = await runChromeTabScenario({
    name: 'PB_B_HOS_LATE',
    debugPort: 9312,
    files: ['pb_b1.wav'],
    preCallMode: 'PROBLEM',
  });
  assert.equal(scenB.report.outcome, 'DELAY_UPDATED');
  assert.match(scenB.turnLogs[0].sayThis, /DOT hours|out of hours|HOS|reset/i);
  assert.equal(/push past/i.test(scenB.turnLogs[0].sayThis), false);
  console.log('PASS [LIVE PLAYBOOK (b)]: HOS + late delivery verified!');

  // (c) Reefer alarm / failure (EMERGENCY — never BOOKED)
  const scenC = await runChromeTabScenario({
    name: 'PB_C_REEFER_FAIL',
    debugPort: 9313,
    files: ['pb_c1.wav'],
    preCallMode: 'EMERGENCY',
  });
  assert.equal(scenC.report.outcome, 'REEFER_SPOILAGE_RISK');
  assert.notEqual(scenC.report.outcome, 'BOOKED');
  assert.match(scenC.turnLogs[0].sayThis, /doors closed/i);
  assert.ok(scenC.turnLogs[0].writtenNotice.length > 0);
  console.log('PASS [LIVE PLAYBOOK (c)]: Reefer failure EMERGENCY verified (never BOOKED)!');

  // (d) Receiver rejection (EMERGENCY — never BOOKED)
  const scenD = await runChromeTabScenario({
    name: 'PB_D_RECEIVER_REJ',
    debugPort: 9314,
    files: ['pb_d1.wav'],
    preCallMode: 'EMERGENCY',
  });
  assert.equal(scenD.report.outcome, 'LOAD_REJECTED');
  assert.notEqual(scenD.report.outcome, 'BOOKED');
  assert.match(scenD.turnLogs[0].sayThis, /dock|BOL/i);
  console.log('PASS [LIVE PLAYBOOK (d)]: Receiver rejection EMERGENCY verified!');

  // (e) Rate con mismatch after booking (BROKER with temporary authorized profile)
  await fetch(`${baseUrl}/api/config/profiles`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(makeAuthProfile()),
  });
  const scenE = await runChromeTabScenario({
    name: 'PB_E_RATECON_MISMATCH',
    debugPort: 9315,
    files: ['pb_e1.wav', 'pb_e2.wav', 'pb_e3.wav'],
    preCallMode: 'BROKER',
  });
  assert.equal(scenE.turnLogs[2].decisionBadge, 'PROBLEM: RATE CON MISMATCH');
  assert.match(scenE.turnLogs[2].sayThis, /1,500|corrected rate con/i);
  console.log('PASS [LIVE PLAYBOOK (e)]: Rate Con Mismatch after booking verified!');

  // (f) Carrier fee / guarantee / Pakistan objection barrage + opt-out
  await fetch(`${baseUrl}/api/config/profiles`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: origProf,
  });
  const scenF = await runChromeTabScenario({
    name: 'PB_F_CARRIER_BARRAGE',
    debugPort: 9316,
    files: ['pb_f1.wav', 'pb_f2.wav', 'pb_f3.wav', 'pb_f4.wav'],
    preCallMode: 'CARRIER_SALES',
  });
  assert.match(scenF.turnLogs[0].sayThis, /first load is free/i);
  assert.match(scenF.turnLogs[1].sayThis, /never make fake promises|pay nothing/i);
  assert.match(scenF.turnLogs[2].sayThis, /based in Pakistan/i);
  assert.equal(scenF.turnLogs[3].decisionBadge, 'CARRIER: OPTED OUT (STOP)');
  assert.equal(scenF.report.outcome, 'NOT_FIT');
  console.log('PASS [LIVE PLAYBOOK (f)]: Carrier barrage + Opt-Out Stop verified!');

  // (g) RED Miami load judgement + hard refuse
  await fetch(`${baseUrl}/api/config/profiles`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(makeAuthProfile()),
  });
  const scenG = await runChromeTabScenario({
    name: 'PB_G_RED_MIAMI_REFUSE',
    debugPort: 9317,
    files: ['pb_g1.wav', 'pb_g2.wav'],
    preCallMode: 'BROKER',
  });
  assert.ok(scenG.turnLogs[0].carrierDecisionFlag.length > 0, 'Miami RED below RT target must display carrier flag');
  assert.match(scenG.turnLogs[1].decisionBadge, /^HARD REFUSE/i);
  const refAfter = await (await fetch(`${baseUrl}/api/refused-loads`)).json();
  assert.ok(refAfter.length >= 1, 'Hard-refused load must persist in /api/refused-loads');
  console.log('PASS [LIVE PLAYBOOK (g)]: RED Miami load judgement + Hard Refuse logged verified!');

  // (h) Detention live claim
  const scenH = await runChromeTabScenario({
    name: 'PB_H_DETENTION_CLAIM',
    debugPort: 9318,
    files: ['pb_h1.wav'],
    preCallMode: 'BROKER',
  });
  assert.equal(scenH.turnLogs[0].decisionBadge, 'CLAIM: DETENTION LIVE');
  assert.match(scenH.turnLogs[0].sayThis, /\$50 to \$75|written approval/i);
  console.log('PASS [LIVE PLAYBOOK (h)]: Detention Live Claim verified!');
} finally {
  try { mockTabServer.close(); } catch {}
  await app.close();
  fs.writeFileSync(callsFile, origCalls, 'utf-8');
  fs.writeFileSync(cbFile, origCb, 'utf-8');
  fs.writeFileSync(profFile, origProf, 'utf-8');
  fs.writeFileSync(leadsFile, origLeads, 'utf-8');
  fs.writeFileSync(effFile, origEff, 'utf-8');
  fs.writeFileSync(refusedFile, origRefused, 'utf-8');
}
process.exit(0);

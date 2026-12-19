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

// Generate clean real spoken WAV fixtures using Windows SAPI SpeechSynthesizer
const SCRIPTS = {
  // Scenario A: Carrier think-on-it + payment words ("Zelle, Wise, bank transfer")
  ch_a1: 'This is Dale with Harper Ridge Transport. I run two reefers out of Kansas City.',
  ch_a2: 'How do I pay you, Zelle, Wise, or bank transfer?',
  ch_a3: 'Alright, send me the agreement in writing. I will think on it and call you back tomorrow.',

  // Scenario B: Carrier double-question barrage + split accent turns + 3 flatbeds out of Tulsa
  ch_b1: 'This is Tony with Prairie Line Trucking. I run three flatbeds out of Tulsa.',
  ch_b2: 'Wait, where are you based?',
  ch_b3: 'That accent, where is that from?',
  ch_b4: 'Do you use DAT and call brokers directly, and what if a broker does not pay with my factoring?',
  ch_b5: 'Is the first load really free, and is there a contract to cancel?',
  ch_b6: 'I want weekends home and no California or New York. Other dispatchers charge one fifty a week.',
  ch_b7: 'What is your email address? Send it in writing and I will think on it.',

  // Scenario C: Carrier soft-yes question vs confirmed Monday start -> BOOKED
  ch_c1: 'Hey, this is Marcus with Crestline Hauling out of Columbus. I run two dry vans.',
  ch_c2: 'If I say yes, Monday, what do you need from me?',
  ch_c3: 'Yes, let us start Monday, send the agreement so I can sign up.',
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
    .replace(/\$\d+\.\d+/g, 'NUM')
    .replace(/W-9/g, 'W9')
    .split(/[.!?]+/)
    .map((p) => p.trim())
    .filter(Boolean).length;

const callsFile = path.join(DATA_DIR, 'calls-history.json');
const cbFile = path.join(DATA_DIR, 'callbacks.json');
const profFile = path.join(DATA_DIR, 'carrier-profiles.json');
const leadsFile = path.join(DATA_DIR, 'carrier-leads.json');
const effFile = path.join(DATA_DIR, 'effort-log.json');
const origCalls = fs.readFileSync(callsFile, 'utf-8');
const origCb = fs.readFileSync(cbFile, 'utf-8');
const origProf = fs.readFileSync(profFile, 'utf-8');
const origLeads = fs.readFileSync(leadsFile, 'utf-8');
const origEff = fs.readFileSync(effFile, 'utf-8');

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

async function runChromeTabScenario({ name, debugPort, files, preCallMode = 'CARRIER_SALES' }) {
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

    if (preCallMode === 'CARRIER_SALES') {
      await tab2.call('Runtime.evaluate', {
        expression: `document.querySelector('[data-testid="call-mode-carrier"]').click()`,
      });
      await new Promise((r) => setTimeout(r, 150));
    }

    await tab2.call('Runtime.evaluate', {
      expression: `document.querySelector('[data-testid="start-call-btn"]').click()`,
    });
    await new Promise((r) => setTimeout(r, 2600));

    const readDom = async () => {
      const r = await tab2.call('Runtime.evaluate', {
        returnByValue: true,
        expression: `(() => {
          const sayEl = document.querySelector('[data-testid="say-this-text"]');
          return {
            modePill: document.querySelector('[data-testid="live-mode-pill"]')?.innerText || '',
            speakerLabel: document.querySelector('[data-testid="transcript-speaker-label"]')?.innerText || '',
            sayThis: sayEl?.innerText || '',
            sayTopPx: sayEl ? Math.round(sayEl.getBoundingClientRect().top) : -1,
            decisionBadge: document.querySelector('[data-testid="decision-badge"]')?.innerText || '',
            carrierSummary: document.querySelector('[data-testid="carrier-mode-summary"]')?.innerText || '',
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
      const playRes = await tab1.call('Runtime.evaluate', {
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
      turnLogs.push({
        turn: i + 1,
        file: f,
        audioPlayStartedIso,
        sayUpdatedIso: dom.updatedAtIso,
        e2ePostAudioMs: Date.now() - audioEndedMs,
        serverLatencyMs,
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
  // Scenario A: Carrier think-on-it + payment words ("Zelle, Wise, bank transfer")
  const scenA = await runChromeTabScenario({
    name: 'CARRIER_THINK_PAYMENT',
    debugPort: 9281,
    files: ['ch_a1.wav', 'ch_a2.wav', 'ch_a3.wav'],
    preCallMode: 'CARRIER_SALES',
  });
  assert.match(scenA.turnLogs[0].modePill, /CARRIER SALES/i);
  assert.match(scenA.turnLogs[0].speakerLabel, /Carrier said:/i);
  assert.equal(scenA.report.outcome, 'CALLBACK', 'Think-on-it + payment words MUST end as CALLBACK, never BOOKED');
  assert.equal(scenA.report.carrier_report?.owner_name, 'Dale', 'Intro owner Dale must NOT be overwritten by Zelle/Wise');
  assert.match(scenA.report.carrier_report?.carrier_name || '', /Har(?:per|bor) Ridge Transport/i);
  assert.equal(scenA.report.carrier_report?.equipment, 'reefer', 'Plural reefers MUST override dry_van default');
  assert.equal(scenA.report.carrier_report?.trucks, 2);
  for (const t of scenA.turnLogs) {
    assert.ok(t.serverLatencyMs < 1000, `Scenario A Turn ${t.turn} server latency >= 1000ms (${t.serverLatencyMs}ms)`);
    const sc = countSentences(t.sayThis.replace(/^["“]|["”]$/g, ''));
    assert.ok(sc <= 2, `Scenario A Turn ${t.turn} exceeded 2 sentences (${sc}): ${t.sayThis}`);
  }
  console.log('SCEN_A_REPORT:\n' + scenA.txtReport);
  console.log('PASS [LIVE CARRIER (a)]: Think-on-it + payment-word name lock + 2 reefers + CALLBACK verified!');

  // Scenario B: Carrier double-question barrage + split accent turns + 3 flatbeds out of Tulsa
  const scenB = await runChromeTabScenario({
    name: 'CARRIER_BARRAGE_SPLIT',
    debugPort: 9282,
    files: ['ch_b1.wav', 'ch_b2.wav', 'ch_b3.wav', 'ch_b4.wav', 'ch_b5.wav', 'ch_b6.wav', 'ch_b7.wav'],
    preCallMode: 'CARRIER_SALES',
  });
  let prevB = '';
  for (const t of scenB.turnLogs) {
    assert.ok(t.serverLatencyMs < 1000, `Scenario B Turn ${t.turn} server latency >= 1000ms (${t.serverLatencyMs}ms)`);
    assert.notEqual(t.sayThis, prevB, `Scenario B Turn ${t.turn} repeated previous SAY THIS`);
    assert.equal(t.decisionBadge === 'CARRIER: TRIAL CLOSE', false, `Scenario B Turn ${t.turn} stuck on trial_close`);
    const cleanSay = t.sayThis.replace(/^["“]|["”]$/g, '');
    const sc = countSentences(cleanSay);
    assert.ok(sc <= 2, `Scenario B Turn ${t.turn} exceeded 2 sentences (${sc}): ${cleanSay}`);
    prevB = t.sayThis;
  }
  assert.match(scenB.turnLogs[4].sayThis, /first load is free/i, 'Turn 5 must state approved First Load Free answer');
  assert.match(scenB.turnLogs[6].sayThis, /dispatchgohar@gmail\.com/i, 'Turn 7 must give clean email address');
  assert.equal(scenB.report.outcome, 'CALLBACK');
  assert.equal(scenB.report.carrier_report?.owner_name, 'Tony');
  assert.equal(scenB.report.carrier_report?.trucks, 3);
  assert.equal(scenB.report.carrier_report?.equipment, 'flatbed', '"three flatbeds" MUST persist cleanly to final report');
  assert.match(scenB.report.carrier_report?.home_base || '', /Tulsa/i);
  assert.ok(scenB.report.carrier_report?.preferences?.includes('Weekends home'));
  console.log('SCEN_B_REPORT:\n' + scenB.txtReport);
  console.log('PASS [LIVE CARRIER (b)]: 7-turn double-question barrage + split accent + 3 flatbeds (<1s per turn, <=2 sentences) verified!');

  // Scenario C: Carrier soft-yes Monday question -> confirmed Monday start -> BOOKED
  const scenC = await runChromeTabScenario({
    name: 'CARRIER_MONDAY_COMMIT',
    debugPort: 9283,
    files: ['ch_c1.wav', 'ch_c2.wav', 'ch_c3.wav'],
    preCallMode: 'CARRIER_SALES',
  });
  assert.notEqual(scenC.turnLogs[1].decisionBadge, 'CARRIER TRIAL BOOKED', 'Soft-yes Monday question must NOT prematurely book');
  assert.equal(scenC.turnLogs[2].decisionBadge, 'CARRIER TRIAL BOOKED', 'Confirmed Monday start MUST show CARRIER TRIAL BOOKED');
  assert.equal(scenC.report.outcome, 'BOOKED');
  assert.equal(scenC.report.carrier_report?.owner_name, 'Marcus');
  assert.match(scenC.report.carrier_report?.carrier_name || '', /Crestline Hauling/i);
  console.log('SCEN_C_REPORT:\n' + scenC.txtReport);
  console.log('PASS [LIVE CARRIER (c)]: Soft-yes Monday Q&A vs confirmed Monday start BOOKED verified!');
} finally {
  try { mockTabServer.close(); } catch {}
  await app.close();
  fs.writeFileSync(callsFile, origCalls, 'utf-8');
  fs.writeFileSync(cbFile, origCb, 'utf-8');
  fs.writeFileSync(profFile, origProf, 'utf-8');
  fs.writeFileSync(leadsFile, origLeads, 'utf-8');
  fs.writeFileSync(effFile, origEff, 'utf-8');
}
process.exit(0);

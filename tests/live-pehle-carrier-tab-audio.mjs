import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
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
          src.onended = () => resolve({ ok: true, duration: buf.duration });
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

async function runChromeTabScenario({ name, debugPort, files, preCallMode = 'BROKER', hookTtsSpy = false }) {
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

    if (hookTtsSpy) {
      await tab2.call('Page.addScriptToEvaluateOnNewDocument', {
        source: `(() => {
          window.__ttsSpoken = [];
          const proto = window.SpeechSynthesis && window.SpeechSynthesis.prototype;
          const synth = window.speechSynthesis;
          const origSpeak = (proto?.speak || synth.speak).bind(synth);
          const wrapped = function(u) {
            window.__ttsSpoken.push({ text: u.text, ts: Date.now() });
            return origSpeak(u);
          };
          try { if (proto) proto.speak = wrapped; } catch {}
          try { synth.speak = wrapped; } catch {}
        })()`,
      });
      await tab2.call('Page.reload', { ignoreCache: true });
      await new Promise((r) => setTimeout(r, 800));
    }

    if (preCallMode === 'CARRIER_SALES') {
      await tab2.call('Runtime.evaluate', {
        expression: `document.querySelector('[data-testid="call-mode-carrier"]').click()`,
      });
      await new Promise((r) => setTimeout(r, 150));
    }

    await tab2.call('Runtime.evaluate', {
      expression: `document.querySelector('[data-testid="start-call-btn"]').click()`,
    });
    await new Promise((r) => setTimeout(r, 2800));

    const readDom = async () => {
      const r = await tab2.call('Runtime.evaluate', {
        returnByValue: true,
        expression: `(() => {
          const sayEl = document.querySelector('[data-testid="say-this-text"]');
          const pehleItems = [...document.querySelectorAll('[data-testid="pehle-wala-item"]')];
          return {
            sayThis: sayEl?.innerText || '',
            sayTopPx: sayEl ? Math.round(sayEl.getBoundingClientRect().top) : -1,
            decisionBadge: document.querySelector('[data-testid="decision-badge"]')?.innerText || '',
            pehleCount: pehleItems.length,
            pehleTexts: pehleItems.map((el) => el.innerText),
            carrierSummary: document.querySelector('[data-testid="carrier-mode-summary"]')?.innerText || '',
            transcript: document.querySelector('[data-testid="live-transcript"]')?.innerText || '',
            latency: document.querySelector('[data-testid="latency-readout"]')?.innerText || '',
          };
        })()`,
      });
      return r.result.value;
    };

    const initialDom = await readDom();
    const initialSayTopPx = initialDom.sayTopPx;
    const turnLogs = [];
    let prevLatencyStr = initialDom.latency;
    for (let i = 0; i < files.length; i++) {
      const f = files[i];
      const playRes = await tab1.call('Runtime.evaluate', {
        awaitPromise: true,
        returnByValue: true,
        userGesture: true,
        expression: `window.playFile(${JSON.stringify(f)})`,
      });
      let dom = await readDom();
      const waitStart = Date.now();
      const maxWaitMs = i === 0 ? 18000 : 12000;
      while (Date.now() - waitStart < maxWaitMs) {
        if (dom.latency && dom.latency !== prevLatencyStr && /\((?:model|manual|timeout)\)/.test(dom.latency)) {
          prevLatencyStr = dom.latency;
          break;
        }
        await new Promise((r) => setTimeout(r, 200));
        dom = await readDom();
      }
      turnLogs.push({ turn: i + 1, file: f, duration: playRes.result.value?.duration, ...dom });
      console.log(`${name}_TURN_${i + 1}:`, JSON.stringify(turnLogs[turnLogs.length - 1]));
    }

    // If TTS spy is hooked, verify Replay button on PEHLE WALA #1 triggers ear-only speech
    let replaySpoken = null;
    if (hookTtsSpy) {
      const beforeLen = await tab2.call('Runtime.evaluate', { returnByValue: true, expression: `window.__ttsSpoken.length` });
      await tab2.call('Runtime.evaluate', {
        userGesture: true,
        expression: `document.querySelector('[data-testid="pehle-wala-replay-0"]')?.click()`,
      });
      await new Promise((r) => setTimeout(r, 350));
      const afterSpy = await tab2.call('Runtime.evaluate', { returnByValue: true, expression: `window.__ttsSpoken` });
      replaySpoken = { beforeLen: beforeLen.result.value, after: afterSpy.result.value };
      console.log('REPLAY_SPOKEN:', JSON.stringify(replaySpoken));
    }

    await tab2.call('Runtime.evaluate', {
      expression: `document.querySelector('[data-testid="end-call-btn"]').click()`,
    });
    await new Promise((r) => setTimeout(r, 1400));

    const modalCheck = await tab2.call('Runtime.evaluate', {
      returnByValue: true,
      expression: `({
        hasCarrierGrid: Boolean(document.querySelector('[data-testid="carrier-report-grid"]')),
        hasBrokerGrid: Boolean(document.querySelector('[data-testid="broker-report-grid"]')),
        modalText: document.body.innerText.slice(0, 1500),
      })`,
    });

    const callsRes = await (await fetch(`${baseUrl}/api/calls`)).json();
    const report = callsRes[0];
    assert.ok(report, `${name}: Call report must be saved on End Call`);
    const txtReport = await (await fetch(`${baseUrl}/api/calls/${encodeURIComponent(report.id)}/report.txt`)).text();

    tab1.ws.close();
    tab2.ws.close();
    return { initialSayTopPx, turnLogs, replaySpoken, modal: modalCheck.result.value, report, txtReport };
  } finally {
    try { chrome.kill('SIGKILL'); } catch {}
    await new Promise((r) => setTimeout(r, 350));
    try { fs.rmSync(userDataDir, { recursive: true, force: true }); } catch {}
  }
}

try {
  // Temporary authorized profile for Broker booking (restored before Carrier scenB & in finally)
  const pcAuth = JSON.parse(origProf);
  pcAuth.profiles[0].carrier_name = 'Midwest Star Transport';
  pcAuth.profiles[0].mc_number = '887766';
  pcAuth.profiles[0].signed_dispatch_agreement = true;
  await fetch(`${baseUrl}/api/config/profiles`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(pcAuth),
  });

  // Scenario A: "Dana over at Blue Peak Logistics" + fast back-to-back split turns proving PEHLE WALA + Replay + 0px shift
  const scenA = await runChromeTabScenario({
    name: 'PEHLE_DANA',
    debugPort: 9271,
    files: ['pc_a1.wav', 'pc_a2.wav', 'pc_a3.wav', 'pc_a4.wav'],
    preCallMode: 'BROKER',
    hookTtsSpy: true,
  });
  assert.equal(scenA.report.broker_name, 'Dana', 'Intro "Dana over at Blue Peak Logistics" must extract Dana, never Over');
  assert.equal(scenA.report.broker_company, 'Blue Peak Logistics');
  assert.equal(scenA.report.outcome, 'BOOKED');
  assert.equal(scenA.report.rate_agreed, 1425);
  assert.ok(scenA.turnLogs[2].pehleCount >= 2, 'PEHLE WALA must hold previous 2 lines after rapid split turns');
  assert.match(scenA.turnLogs[2].pehleTexts.join(' | '), /Pakistan and work US hours/i, 'PEHLE WALA must preserve Pakistan honesty line when split turn overwrote top SAY THIS');
  assert.equal(
    Math.abs(scenA.turnLogs[1].sayTopPx - scenA.turnLogs[0].sayTopPx),
    0,
    `Top SAY THIS must stay 0px steady when PEHLE WALA grows (1->2 items: ${scenA.turnLogs[0].sayTopPx} -> ${scenA.turnLogs[1].sayTopPx})`
  );
  assert.ok(
    scenA.replaySpoken && scenA.replaySpoken.after.length > scenA.replaySpoken.beforeLen,
    'Clicking PEHLE WALA Replay button must speak that previous line in ear'
  );
  console.log('SCENA_REPORT_TXT:\n' + scenA.txtReport);
  console.log('PASS [LIVE NEW A]: "Dana over at..." + split turn PEHLE WALA (Last 2 Lines) + Replay + 0px shift verified!');

  // Scenario B: Carrier call (restore empty default profile)
  await fetch(`${baseUrl}/api/config/profiles`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: origProf,
  });
  const scenB = await runChromeTabScenario({
    name: 'CARRIER_CALLBACK',
    debugPort: 9272,
    files: ['pc_b1.wav', 'pc_b2.wav', 'pc_b3.wav', 'pc_b4.wav'],
    preCallMode: 'CARRIER_SALES',
  });
  assert.match(scenB.turnLogs[0].carrierSummary, /Carrier Sales Call/i, 'Live screen must render Carrier Sales header in CARRIER_SALES mode');
  assert.equal(/this is Ray/i.test(scenB.turnLogs[0].carrierSummary), false, 'False comma company must NOT pollute Carrier name');
  assert.equal(scenB.report.call_mode, 'CARRIER_SALES');
  assert.equal(scenB.report.outcome, 'CALLBACK');
  assert.equal(scenB.report.origin, 'N/A', 'Carrier report must NOT force home base into Broker lane');
  assert.equal(scenB.report.destination, 'N/A');
  assert.ok(scenB.report.carrier_report);
  assert.equal(scenB.report.carrier_report.owner_name, 'Ray');
  assert.equal(scenB.report.carrier_report.trucks, 2);
  assert.match(scenB.report.carrier_report.home_base, /Fort Worth/i);
  assert.equal(scenB.modal.hasCarrierGrid, true, 'PostCallModal must render Carrier Sales grid');
  assert.equal(scenB.modal.hasBrokerGrid, false, 'PostCallModal must NOT render Broker Load grid on carrier call');
  assert.match(scenB.txtReport, /CARRIER SALES CALL REPORT/);
  assert.match(scenB.txtReport, /CALLBACK \/ SEND INFO/);
  assert.equal(/\bLane:\s+Dallas|Rate Con Recvd:/i.test(scenB.txtReport), false);

  const leadsRes = await (await fetch(`${baseUrl}/api/carrier-leads`)).json();
  assert.ok(leadsRes.some((l) => l.call_id === scenB.report.id && l.status === 'ACTIVE'), 'Carrier follow-up record must be created');
  console.log('SCENB_REPORT_TXT:\n' + scenB.txtReport);
  console.log('PASS [LIVE NEW B]: Carrier Call Report (CALLBACK / SEND INFO, Trucks, Home Base, Objections, Follow-Up Lead, No Fake Lane) verified!');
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

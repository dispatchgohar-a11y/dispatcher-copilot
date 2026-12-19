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
const refusedFile = path.join(DATA_DIR, 'refused-loads.json');
const origCalls = fs.readFileSync(callsFile, 'utf-8');
const origCb = fs.readFileSync(cbFile, 'utf-8');
const origProf = fs.readFileSync(profFile, 'utf-8');
const origRefused = fs.existsSync(refusedFile) ? fs.readFileSync(refusedFile, 'utf-8') : '[]';

const app = await buildApp();
const address = await app.listen({ port: 0, host: '127.0.0.1' });
const baseUrl = address.replace('0.0.0.0', '127.0.0.1');

const authProf = JSON.parse(origProf);
authProf.profiles[0].carrier_name = 'Midwest Star Transport';
authProf.profiles[0].mc_number = '887766';
authProf.profiles[0].signed_dispatch_agreement = true;
await fetch(`${baseUrl}/api/config/profiles`, {
  method: 'PUT',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(authProf),
});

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

async function runChromeTabScenario({ name, debugPort, files }) {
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
    assert.ok(copilotWsUrl && browserWsUrl, `${name}: Copilot Chrome tab did not open`);

    const browserCdp = await connectCdp(browserWsUrl);
    const { targetId } = await browserCdp.call('Target.createTarget', { url: mockTabUrl });
    await new Promise((r) => setTimeout(r, 800));
    const pagesAfter = await (await fetch(`http://127.0.0.1:${debugPort}/json`)).json();
    const mockPage = pagesAfter.find((p) => p.id === targetId || p.url.startsWith(mockTabUrl));
    assert.ok(mockPage?.webSocketDebuggerUrl, `${name}: Mock TINE Tab did not open`);

    const tab1 = await connectCdp(mockPage.webSocketDebuggerUrl);
    await tab1.call('Page.enable');
    await tab1.call('Runtime.enable');
    const tab2 = await connectCdp(copilotWsUrl);
    await tab2.call('Page.enable');
    await tab2.call('Runtime.enable');
    browserCdp.ws.close();

    await tab1.call('Runtime.evaluate', { awaitPromise: true, expression: `window.ensureAudio()` });
    await new Promise((r) => setTimeout(r, 400));

    await tab2.call('Runtime.evaluate', {
      userGesture: true,
      expression: `document.querySelector('[data-testid="start-call-btn"]').click()`,
    });
    await new Promise((r) => setTimeout(r, 1500));

    const readDom = async () => {
      const r = await tab2.call('Runtime.evaluate', {
        returnByValue: true,
        expression: `(() => {
          const body = document.body.innerText;
          const laneLine = body.split('\\n').find((l) => l.includes('→')) || '';
          return {
            sayThis: document.querySelector('[data-testid="say-this-text"]')?.innerText || '',
            decisionBadge: document.querySelector('[data-testid="decision-badge"]')?.innerText || '',
            rateJumpWarning: document.querySelector('[data-testid="rate-jump-warning"]')?.innerText || '',
            transcript: document.querySelector('[data-testid="live-transcript"]')?.innerText || '',
            lane: laneLine,
            bodySnippet: body.slice(0, 750),
            latency: document.querySelector('[data-testid="latency-readout"]')?.innerText || '',
          };
        })()`,
      });
      return r.result.value;
    };

    const turnLogs = [];
    let prevLatencyStr = (await readDom()).latency;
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
      const maxWaitMs = i === 0 ? 22000 : 12500;
      while (Date.now() - waitStart < maxWaitMs) {
        if (dom.latency && dom.latency !== prevLatencyStr && /\((?:model|manual|timeout)\)/.test(dom.latency)) {
          prevLatencyStr = dom.latency;
          if (i === files.length - 1 && !/WARM GOODBYE/i.test(dom.decisionBadge)) {
            await new Promise((r) => setTimeout(r, 1800));
            dom = await readDom();
            continue;
          }
          break;
        }
        await new Promise((r) => setTimeout(r, 250));
        dom = await readDom();
      }
      turnLogs.push({ turn: i + 1, file: f, playRes: playRes.result.value, ...dom });
      console.log(`${name}_TURN_${i + 1}:`, JSON.stringify(turnLogs[turnLogs.length - 1]));
    }

    await tab2.call('Runtime.evaluate', {
      expression: `document.querySelector('[data-testid="end-call-btn"]').click()`,
    });
    await new Promise((r) => setTimeout(r, 1500));

    const callsRes = await (await fetch(`${baseUrl}/api/calls`)).json();
    const report = callsRes[0];
    assert.ok(report, `${name}: Call report must be created on End Call`);
    const txtReport = await (await fetch(`${baseUrl}/api/calls/${encodeURIComponent(report.id)}/report.txt`)).text();

    tab1.ws.close();
    tab2.ws.close();
    return { turnLogs, report, txtReport };
  } finally {
    try {
      chrome.kill('SIGKILL');
    } catch {}
    await new Promise((r) => setTimeout(r, 400));
    try {
      fs.rmSync(userDataDir, { recursive: true, force: true });
    } catch {}
  }
}

try {
  // ================= SCENARIO 1: MIKE TEST 2 (LIVE CHROME TAB AUDIO) =================
  const mike = await runChromeTabScenario({
    name: 'MIKE_LIVE',
    debugPort: 9241,
    files: [
      'mike_turn1.wav',
      'mike_turn2.wav',
      'mike_turn3.wav',
      'mike_turn4.wav',
      'mike_turn5.wav',
      'mike_turn6.wav',
    ],
  });

  console.log('MIKE_LIVE_CALL_REPORT_JSON:', JSON.stringify(mike.report, null, 2));
  console.log('MIKE_LIVE_CALL_REPORT_TXT:\n' + mike.txtReport);

  assert.doesNotMatch(mike.turnLogs[0].sayThis, /when is pickup|how many loaded miles/i);
  assert.doesNotMatch(mike.turnLogs[1].sayThis, /when is pickup|how many loaded miles/i);
  assert.doesNotMatch(mike.turnLogs[0].decisionBadge + ' ' + mike.turnLogs[1].decisionBadge, /ASK LOADED MILES & PICKUP/i);
  assert.match(mike.turnLogs[0].lane, /Dallas, TX\s*→\s*Kansas City, MO/i);

  assert.ok(mike.turnLogs[2].rateJumpWarning, 'Turn 3 must display Rate Jump Warning on $1,200 -> $1,400');
  assert.match(mike.turnLogs[2].sayThis, /\$1,400/);
  assert.doesNotMatch(mike.turnLogs[2].decisionBadge, /^BOOK IT/i);

  assert.match(mike.turnLogs[3].sayThis, /I'm based in Pakistan and work US hours on a US number\./i);
  assert.doesNotMatch(mike.turnLogs[3].decisionBadge, /^BOOK IT/i);

  assert.match(mike.turnLogs[4].sayThis, /\$1,400/);
  assert.match(mike.turnLogs[4].decisionBadge, /BOOK IT/i);

  assert.equal(mike.turnLogs[5].decisionBadge, 'BOOKED — WARM GOODBYE');
  assert.match(mike.turnLogs[5].sayThis, /thank you|rate con|great day/i);

  assert.equal(mike.report.broker_name, 'Mike');
  assert.equal(mike.report.broker_company, 'Summit Logistics');
  assert.equal(mike.report.origin, 'Dallas, TX');
  assert.equal(mike.report.destination, 'Kansas City, MO');
  assert.equal(mike.report.equipment, 'reefer');
  assert.equal(mike.report.loaded_miles, 550);
  assert.equal(mike.report.rate_offered_initial, 1100);
  assert.equal(mike.report.rate_agreed, 1400);
  assert.equal(mike.report.us_timezone, 'CT');
  assert.match(mike.report.pickup_datetime_us, /6:00 AM CT/);
  assert.match(mike.report.delivery_datetime_us, /10:00 AM CT \(Kansas City, MO\)/);
  assert.equal(mike.report.outcome, 'BOOKED');
  assert.ok(Array.isArray(mike.report.flux_triggers) && mike.report.flux_triggers.length >= 5);
  console.log('PASS [LIVE MIKE TAB AUDIO]: All 6 turns + report + Flux triggers verified!');

  // ================= SCENARIO 2: UNSEEN LIVE SCENARIO (RACHEL / BLUE RIDGE FREIGHT / FLATBED / ATL -> BNA) =================
  const unseen = await runChromeTabScenario({
    name: 'UNSEEN_LIVE',
    debugPort: 9242,
    files: [
      'unseen_turn1.wav',
      'unseen_turn2.wav',
      'unseen_turn3.wav',
      'unseen_turn4.wav',
      'unseen_turn5.wav',
    ],
  });

  console.log('UNSEEN_LIVE_CALL_REPORT_JSON:', JSON.stringify(unseen.report, null, 2));
  console.log('UNSEEN_LIVE_CALL_REPORT_TXT:\n' + unseen.txtReport);

  assert.doesNotMatch(unseen.turnLogs[0].sayThis, /when is pickup|how many loaded miles/i);
  assert.match(unseen.turnLogs[0].lane, /Atlanta, GA\s*→\s*Nashville, TN/i);
  assert.equal(unseen.turnLogs[4].decisionBadge, 'BOOKED — WARM GOODBYE');

  assert.equal(unseen.report.broker_name, 'Rachel');
  assert.equal(unseen.report.broker_company, 'Blue Ridge Freight');
  assert.equal(unseen.report.origin, 'Atlanta, GA');
  assert.equal(unseen.report.destination, 'Nashville, TN');
  assert.equal(unseen.report.equipment, 'flatbed');
  assert.equal(unseen.report.loaded_miles, 250);
  assert.equal(unseen.report.rate_offered_initial, 500);
  assert.equal(unseen.report.rate_agreed, 650);
  assert.equal(unseen.report.us_timezone, 'ET');
  assert.match(unseen.report.pickup_datetime_us, /12:00 PM ET/);
  assert.match(unseen.report.delivery_datetime_us, /9:00 AM CT \(Nashville, TN\)/);
  assert.equal(unseen.report.outcome, 'BOOKED');
  assert.ok(Array.isArray(unseen.report.flux_triggers) && unseen.report.flux_triggers.length >= 4);

  console.log('PASS [LIVE UNSEEN TAB AUDIO]: All 5 turns + report + Flux triggers verified!');
} finally {
  try {
    mockTabServer.close();
  } catch {}
  await app.close();
  fs.writeFileSync(callsFile, origCalls, 'utf-8');
  fs.writeFileSync(cbFile, origCb, 'utf-8');
  fs.writeFileSync(profFile, origProf, 'utf-8');
  fs.writeFileSync(refusedFile, origRefused, 'utf-8');
}
process.exit(0);

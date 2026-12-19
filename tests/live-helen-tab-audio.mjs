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
const origCalls = fs.readFileSync(callsFile, 'utf-8');
const origCb = fs.readFileSync(cbFile, 'utf-8');
const origProf = fs.readFileSync(profFile, 'utf-8');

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

// Serve the 5 real spoken WAV files on Chrome Tab 1 ("Mock TINE Tab") so Tab 2 captures genuine Tab Audio
const mockTabServer = http.createServer((req, res) => {
  const m = req.url?.match(/^\/turn(\d)\.wav/);
  if (m) {
    const file = path.join(FIXTURES, `helen_turn${m[1]}.wav`);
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
      // Keep persistent low-level audio sink open so Chrome attaches Tab Audio capture reliably
      const keepOsc = ctx.createOscillator();
      const keepGain = ctx.createGain();
      keepGain.gain.value = 0.00001;
      keepOsc.connect(keepGain).connect(ctx.destination);
      keepOsc.start();

      window.ensureAudio = () => ctx.resume();
      window.playTurn = async (n) => {
        await ctx.resume();
        const resp = await fetch('/turn' + n + '.wav?t=' + Date.now());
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

const userDataDir = path.join(ROOT, '.tmp-chrome-helen-live');
fs.mkdirSync(userDataDir, { recursive: true });

const chrome = spawn(
  CHROME_PATH,
  [
    '--window-position=-2400,-2400',
    '--window-size=1280,800',
    '--remote-debugging-port=9237',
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
      const ver = await (await fetch('http://127.0.0.1:9237/json/version')).json();
      const pages = await (await fetch('http://127.0.0.1:9237/json')).json();
      const copilotPage = pages.find((p) => p.type === 'page' && p.url.startsWith(baseUrl));
      if (copilotPage && ver.webSocketDebuggerUrl) {
        copilotWsUrl = copilotPage.webSocketDebuggerUrl;
        browserWsUrl = ver.webSocketDebuggerUrl;
        break;
      }
    } catch {}
    await new Promise((r) => setTimeout(r, 250));
  }
  assert.ok(copilotWsUrl && browserWsUrl, 'Copilot Chrome tab did not open');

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

  const browserCdp = await connectCdp(browserWsUrl);
  const { targetId } = await browserCdp.call('Target.createTarget', { url: mockTabUrl });
  await new Promise((r) => setTimeout(r, 800));
  const pagesAfter = await (await fetch('http://127.0.0.1:9237/json')).json();
  const mockPage = pagesAfter.find((p) => p.id === targetId || p.url.startsWith(mockTabUrl));
  assert.ok(mockPage?.webSocketDebuggerUrl, 'Mock TINE Tab did not open');

  const tab1 = await connectCdp(mockPage.webSocketDebuggerUrl);
  await tab1.call('Page.enable');
  await tab1.call('Runtime.enable');
  const tab2 = await connectCdp(copilotWsUrl);
  await tab2.call('Page.enable');
  await tab2.call('Runtime.enable');
  browserCdp.ws.close();

  // Wake Tab 1 WebAudio sink before Copilot clicks START CALL
  await tab1.call('Runtime.evaluate', { awaitPromise: true, expression: `window.ensureAudio()` });
  await new Promise((r) => setTimeout(r, 400));

  // Start Call in Copilot Tab 2 (captures Chrome Tab 1 audio live via getDisplayMedia!)
  await tab2.call('Runtime.evaluate', {
    userGesture: true,
    expression: `(() => {
      const origGetDisp = navigator.mediaDevices.getDisplayMedia.bind(navigator.mediaDevices);
      navigator.mediaDevices.getDisplayMedia = async (c) => {
        const s = await origGetDisp(c);
        window.__diagTracks = s.getAudioTracks().map((t) => ({ label: t.label, muted: t.muted, readyState: t.readyState }));
        return s;
      };
      document.querySelector('[data-testid="start-call-btn"]').click();
    })()`,
  });
  await new Promise((r) => setTimeout(r, 1500));

  let rxChunks = 0;
  let rxPeak = 0;
  for (const client of app.websocketServer.clients) {
    client.on('message', (data, isBinary) => {
      if (isBinary) {
        rxChunks += 1;
        const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
        for (let i = 0; i + 1 < buf.length; i += 2) {
          const v = Math.abs(buf.readInt16LE(i));
          if (v > rxPeak) rxPeak = v;
        }
      }
    });
  }

  const readDom = async () => {
    const r = await tab2.call('Runtime.evaluate', {
      returnByValue: true,
      expression: `(() => {
        const body = document.body.innerText;
        const laneLine = body.split('\\n').find((l) => l.includes('→')) || '';
        return {
          sayThis: document.querySelector('[data-testid="say-this-text"]')?.innerText || '',
          transcript: document.querySelector('[data-testid="live-transcript"]')?.innerText || '',
          lane: laneLine,
          bodySnippet: body.slice(0, 600),
          latency: document.querySelector('[data-testid="latency-readout"]')?.innerText || '',
        };
      })()`,
    });
    return r.result.value;
  };

  const turnLogs = [];
  let prevLatencyStr = (await readDom()).latency;
  for (let n = 1; n <= 5; n++) {
    const playRes = await tab1.call('Runtime.evaluate', {
      awaitPromise: true,
      returnByValue: true,
      userGesture: true,
      expression: `window.playTurn(${n})`,
    });
    let dom = await readDom();
    const waitStart = Date.now();
    const maxWaitMs = n === 1 ? 18000 : 12000;
    while (Date.now() - waitStart < maxWaitMs) {
      if (dom.latency && dom.latency !== prevLatencyStr && /\((?:model|manual|timeout)\)/.test(dom.latency)) {
        prevLatencyStr = dom.latency;
        // Wait briefly if a multi-sentence WAV (e.g. Turn 3) has a trailing EndOfTurn still landing
        if (n === 3 && !/check with my driver|887766/i.test(dom.sayThis)) {
          await new Promise((r) => setTimeout(r, 1500));
          dom = await readDom();
          if (dom.latency !== prevLatencyStr) prevLatencyStr = dom.latency;
        }
        break;
      }
      await new Promise((r) => setTimeout(r, 250));
      dom = await readDom();
    }
    const tracks = (await tab2.call('Runtime.evaluate', { returnByValue: true, expression: `window.__diagTracks || []` })).result.value;
    turnLogs.push({ turn: n, playRes: playRes.result.value, rxChunks, rxPeak, tracks, ...dom });
    console.log(`LIVE_TAB_AUDIO_TURN_${n}:`, JSON.stringify(turnLogs[turnLogs.length - 1]));
  }

  // Test A & Test I assertions on mid-call live SAY THIS + State Board progression
  assert.doesNotMatch(
    turnLogs[0].sayThis,
    /when is pickup/i,
    `Turn 1 asked for pickup even though pickup was stated: ${turnLogs[0].sayThis}`
  );
  assert.match(turnLogs[0].sayThis, /10 ?AM.*Philadelphia|Philadelphia.*10 ?AM/i, `Turn 1 must use pickup & Philadelphia: ${turnLogs[0].sayThis}`);
  assert.match(turnLogs[0].lane, /Philadelphia, PA\s*→\s*Knoxville, TN/i, `Turn 1 lane missing: ${turnLogs[0].lane}`);
  assert.match(turnLogs[0].bodySnippet, /10:00 AM ET/i, `Turn 1 must show ET timezone in UI`);
  assert.doesNotMatch(turnLogs[0].bodySnippet, /Waiting for rate & miles/i, 'UI must show Offer KNOWN, not Waiting for rate & miles');

  // Turn 3: MC answer line (populated test profile 887766) + Rate KNOWN ($1,500 agreed), never Waiting for rate & miles
  assert.match(turnLogs[2].sayThis, /887766|check with my driver/i, `Turn 3 must answer MC: ${turnLogs[2].sayThis}`);
  assert.match(turnLogs[2].bodySnippet, /Rate KNOWN:\s*\$1,500/i, `Turn 3 must display Rate KNOWN: $1,500 on screen`);
  assert.doesNotMatch(turnLogs[2].bodySnippet, /Waiting for rate & miles/i);

  // Turn 4: Read-back (rate + pickup/delivery) + email confirmation, NEVER ASK LOADED MILES & PICKUP
  assert.doesNotMatch(
    turnLogs[3].sayThis + ' ' + turnLogs[4].sayThis,
    /ASK LOADED MILES|How many loaded miles|when is pickup/i,
    `Went backwards after MC stall! Turn4="${turnLogs[3].sayThis}" Turn5="${turnLogs[4].sayThis}"`
  );
  assert.match(turnLogs[3].sayThis, /\$1,500/, 'Turn 4 must read back $1,500');
  assert.match(turnLogs[3].sayThis, /rate confirmation/i, 'Turn 4 must ask for rate confirmation');

  // Turn 5: Warm closing line (never empty SAY THIS on goodbye!)
  assert.ok(turnLogs[4].sayThis.trim().length > 15, `Turn 5 goodbye SAY THIS was empty!`);
  assert.match(turnLogs[4].sayThis, /thank you|appreciate|great day|rate con/i, `Turn 5 must show warm closing: ${turnLogs[4].sayThis}`);

  // Click END CALL in Tab 2 and inspect the resulting Call Report + Flux Trigger Log (Test I)
  await tab2.call('Runtime.evaluate', {
    expression: `document.querySelector('[data-testid="end-call-btn"]').click()`,
  });
  await new Promise((r) => setTimeout(r, 1500));

  const callsRes = await (await fetch(`${baseUrl}/api/calls`)).json();
  const latestReport = callsRes[0];
  assert.ok(latestReport, 'Call report must be created on End Call');
  const txtReport = await (await fetch(`${baseUrl}/api/calls/${encodeURIComponent(latestReport.id)}/report.txt`)).text();

  console.log('LIVE_CALL_REPORT_JSON:', JSON.stringify(latestReport, null, 2));
  console.log('LIVE_CALL_REPORT_TXT:\n' + txtReport);

  assert.equal(latestReport.origin, 'Philadelphia, PA');
  assert.equal(latestReport.destination, 'Knoxville, TN');
  assert.equal(latestReport.us_timezone, 'ET');
  assert.match(latestReport.started_at_us, /ET$/);
  assert.match(latestReport.pickup_datetime_us, /[A-Z][a-z]{2}, Dec \d{1,2}, 10:00 AM ET/i);
  assert.match(latestReport.pickup_datetime_pkt, /[A-Z][a-z]{2}, Dec \d{1,2}, 8:00 PM PKT/i);
  assert.match(latestReport.delivery_datetime_us, /[A-Z][a-z]{2}, Dec \d{1,2}, 10:00 AM ET \(Knoxville, TN\)/i);
  assert.equal(latestReport.rate_offered_initial, 1100);
  assert.equal(latestReport.rate_agreed, 1500);
  assert.equal(latestReport.outcome, 'BOOKED');
  assert.ok(latestReport.transcript_lines.length >= 3, 'Full transcript must be attached');
  assert.ok(Array.isArray(latestReport.flux_triggers) && latestReport.flux_triggers.length >= 4, 'Must log Flux EndOfTurn triggers');
  const timeoutTriggers = latestReport.flux_triggers.filter((t) => t.trigger === 'timeout');
  assert.equal(timeoutTriggers.length, 0, `Expected 0 timeout triggers on normal turns, got ${timeoutTriggers.length}`);

  console.log('PASS: REAL CHROME TAB AUDIO LIVE 5-TURN HELEN CALL + REPORT 100% VERIFIED');
} finally {
  try {
    chrome.kill('SIGKILL');
  } catch {}
  try {
    mockTabServer.close();
  } catch {}
  await app.close();
  fs.writeFileSync(callsFile, origCalls, 'utf-8');
  fs.writeFileSync(cbFile, origCb, 'utf-8');
  fs.writeFileSync(profFile, origProf, 'utf-8');
  try {
    fs.rmSync(userDataDir, { recursive: true, force: true });
  } catch {}
}

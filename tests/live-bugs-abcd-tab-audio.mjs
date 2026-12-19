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
const leadsFile = path.join(DATA_DIR, 'carrier-leads.json');
const effFile = path.join(DATA_DIR, 'effort-log.json');
const profFile = path.join(DATA_DIR, 'carrier-profiles.json');
const origCalls = fs.readFileSync(callsFile, 'utf-8');
const origCb = fs.readFileSync(cbFile, 'utf-8');
const origLeads = fs.readFileSync(leadsFile, 'utf-8');
const origEff = fs.readFileSync(effFile, 'utf-8');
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

async function runChromeTabScenario({ name, debugPort, files, testNowIso }) {
  const userDataDir = path.join(ROOT, `.tmp-chrome-${name.toLowerCase()}`);
  fs.mkdirSync(userDataDir, { recursive: true });
  const targetUrl = `${baseUrl}/?test_now_iso=${encodeURIComponent(testNowIso)}`;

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
      targetUrl,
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

    await tab2.call('Runtime.evaluate', {
      expression: `document.querySelector('[data-testid="start-call-btn"]').click()`,
    });
    await new Promise((r) => setTimeout(r, 1700));

    const readDom = async () => {
      const r = await tab2.call('Runtime.evaluate', {
        returnByValue: true,
        expression: `(() => {
          const body = document.body.innerText;
          const laneLine = body.split('\\n').find((l) => l.includes('→')) || '';
          return {
            sayThis: document.querySelector('[data-testid="say-this-text"]')?.innerText || '',
            decisionBadge: document.querySelector('[data-testid="decision-badge"]')?.innerText || '',
            lane: laneLine,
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
    try { chrome.kill('SIGKILL'); } catch {}
    await new Promise((r) => setTimeout(r, 350));
    try { fs.rmSync(userDataDir, { recursive: true, force: true }); } catch {}
  }
}

try {
  // UNSEEN LIVE (a): PKT morning boundary (Dec 15 9:53 AM PKT = Dec 14 10:53 PM CT), Des Moines, Iowa, day after tomorrow 7 AM, next morning 9 AM (NO city), $1,725 verbatim, structured Detention
  const scenA = await runChromeTabScenario({
    name: 'UNSEEN_ABCD_A',
    debugPort: 9261,
    testNowIso: '2026-12-15T04:53:00Z',
    files: ['abcd_a_1.wav', 'abcd_a_2.wav', 'abcd_a_3.wav', 'abcd_a_4.wav'],
  });
  console.log('UNSEEN_ABCD_A_REPORT_TXT:\n' + scenA.txtReport);
  assert.equal(scenA.report.origin, 'Des Moines, IA', 'Des Moines, Iowa must NOT become Omaha / Des Moines, NE');
  assert.equal(scenA.report.rate_agreed, 1725, 'Agreed rate "seventeen twenty-five" must be $1,725 verbatim (not $1,720)');
  assert.match(scenA.report.pickup_datetime_us, /^Thu, Dec 17, 7:00 AM CT$/);
  assert.match(scenA.report.delivery_datetime_us, /^Fri, Dec 18, 9:00 AM CT$/);
  assert.deepEqual(scenA.report.detention_lumper_tonu_notes, ['Detention: $60/hr after 90 min']);
  assert.equal(scenA.report.outcome, 'BOOKED');
  console.log('PASS [LIVE UNSEEN ABCD-A]: PKT-morning dates, next-morning delivery w/o city, Des Moines IA, $1,725 verbatim & structured detention verified!');

  // UNSEEN LIVE (b): Split New England states (Burlington VT -> Hartford CT), PKT 9:57 AM boundary tomorrow 9 AM -> sorry 11 AM, next morning 8 AM, $1,475 verbatim
  const scenB = await runChromeTabScenario({
    name: 'UNSEEN_ABCD_B',
    debugPort: 9262,
    testNowIso: '2026-12-15T04:57:00Z',
    files: ['abcd_b_1.wav', 'abcd_b_2.wav', 'abcd_b_3.wav', 'abcd_b_4.wav'],
  });
  console.log('UNSEEN_ABCD_B_REPORT_TXT:\n' + scenB.txtReport);
  assert.equal(scenB.report.origin, 'Burlington, VT');
  assert.equal(scenB.report.destination, 'Hartford, CT');
  assert.equal(scenB.report.rate_agreed, 1475, 'Agreed rate "fourteen seventy-five" must be $1,475 verbatim');
  assert.match(scenB.report.pickup_datetime_us, /^Wed, Dec 16, 11:00 AM ET$/);
  assert.match(scenB.report.delivery_datetime_us, /^Thu, Dec 17, 8:00 AM ET \(Hartford, CT\)$/);
  assert.equal(scenB.report.outcome, 'BOOKED');
  console.log('PASS [LIVE UNSEEN ABCD-B]: Split VT/CT cities, PKT-morning tomorrow 11 AM correction, next-morning delivery & $1,475 verbatim verified!');
} finally {
  try { mockTabServer.close(); } catch {}
  await app.close();
  fs.writeFileSync(callsFile, origCalls, 'utf-8');
  fs.writeFileSync(cbFile, origCb, 'utf-8');
  fs.writeFileSync(leadsFile, origLeads, 'utf-8');
  fs.writeFileSync(effFile, origEff, 'utf-8');
  fs.writeFileSync(profFile, origProf, 'utf-8');
}
process.exit(0);

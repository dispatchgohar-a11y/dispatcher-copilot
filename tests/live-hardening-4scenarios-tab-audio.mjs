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
const refusedFile = path.join(DATA_DIR, 'refused-loads.json');
const origCalls = fs.readFileSync(callsFile, 'utf-8');
const origCb = fs.readFileSync(cbFile, 'utf-8');
const origLeads = fs.readFileSync(leadsFile, 'utf-8');
const origEff = fs.readFileSync(effFile, 'utf-8');
const origProf = fs.readFileSync(profFile, 'utf-8');
const origRefused = fs.existsSync(refusedFile) ? fs.readFileSync(refusedFile, 'utf-8') : '[]';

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
          src.onended = () => resolve({ ok: true, duration: buf.duration, endedAtEpochMs: Date.now() });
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

async function runScenario({ name, debugPort, files, mode = 'BROKER' }) {
  const userDataDir = path.join(ROOT, `.tmp-chrome-${name.toLowerCase()}`);
  fs.mkdirSync(userDataDir, { recursive: true });
  const targetUrl = `${baseUrl}/?test_now_iso=${encodeURIComponent('2026-12-15T08:30:00Z')}`;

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

    const idleIdBar = (
      await tab2.call('Runtime.evaluate', {
        returnByValue: true,
        expression: `document.querySelector('[data-testid="dispatcher-identity-bar"]')?.innerText || ''`,
      })
    ).result.value;
    assert.equal(
      idleIdBar.trim(),
      'Ali Gohar — Gohar Dispatch — dispatchgohar@gmail.com',
      `${name}: Identity bar at idle mismatch: ${idleIdBar}`
    );

    if (mode === 'CARRIER_SALES') {
      await tab2.call('Runtime.evaluate', {
        expression: `document.querySelector('[data-testid="call-mode-carrier"]').click()`,
      });
      await new Promise((r) => setTimeout(r, 200));
    }

    await tab2.call('Runtime.evaluate', {
      expression: `(() => {
        window.__sayChanges = [];
        const installObs = () => {
          const el = document.querySelector('[data-testid="say-this-text"]');
          if (!el) { setTimeout(installObs, 40); return; }
          const obs = new MutationObserver(() => {
            window.__sayChanges.push({ ts: Date.now(), text: el.innerText });
          });
          obs.observe(el, { childList: true, characterData: true, subtree: true });
        };
        window.__startObs = installObs;
      })()`,
    });

    await tab2.call('Runtime.evaluate', {
      expression: `document.querySelector('[data-testid="start-call-btn"]').click(); window.__startObs();`,
    });
    await new Promise((r) => setTimeout(r, 3000));
    browserCdp.ws.close();

    const readDom = async () => {
      const r = await tab2.call('Runtime.evaluate', {
        returnByValue: true,
        expression: `(() => ({
          idBar: document.querySelector('[data-testid="dispatcher-identity-bar"]')?.innerText || '',
          sayThis: document.querySelector('[data-testid="say-this-text"]')?.innerText || '',
          decisionBadge: document.querySelector('[data-testid="decision-badge"]')?.innerText || '',
          latency: document.querySelector('[data-testid="latency-readout"]')?.innerText || '',
          deadWarning: document.querySelector('[data-testid="dead-area-warning"]')?.innerText || '',
          missingFlag: document.body.innerText.includes('MISSING PROFILE') || document.body.innerText.includes('MC missing'),
          transcript: document.querySelector('[data-testid="live-transcript"]')?.innerText || '',
          changes: window.__sayChanges || []
        }))()`,
      });
      return r.result.value;
    };

    const startSnap = await readDom();
    assert.match(
      startSnap.idBar,
      /Ali Gohar — Gohar Dispatch — dispatchgohar@gmail\.com/,
      `${name}: Active call identity bar mismatch: ${startSnap.idBar}`
    );

    const turnLogs = [];
    let prevLatencyStr = startSnap.latency;

    for (let i = 0; i < files.length; i++) {
      const f = files[i];
      const beforeSnap = await readDom();
      const prevChangeCount = beforeSnap.changes.length;
      const playRes = await tab1.call('Runtime.evaluate', {
        awaitPromise: true,
        returnByValue: true,
        userGesture: true,
        expression: `window.playFile('${f}')`,
      });
      const questionEndedAtMs = playRes.result.value.endedAtEpochMs;

      const waitStart = Date.now();
      let dom = await readDom();
      const maxWaitMs = i === 0 ? 22000 : 12500;
      while (Date.now() - waitStart < maxWaitMs) {
        if (dom.latency && dom.latency !== prevLatencyStr && /\((?:model|manual|timeout)\)/.test(dom.latency)) {
          prevLatencyStr = dom.latency;
          break;
        }
        await new Promise((r) => setTimeout(r, 50));
        dom = await readDom();
      }
      const interimChange = dom.changes[dom.changes.length - 1];
      if ((interimChange && interimChange.ts < questionEndedAtMs - 150) || (i === files.length - 1 && mode === 'BROKER' && !/GOODBYE/i.test(dom.decisionBadge))) {
        const settleStart = Date.now();
        const settleLimit = i === files.length - 1 ? 2800 : 1800;
        while (Date.now() - settleStart < settleLimit) {
          await new Promise((r) => setTimeout(r, 60));
          dom = await readDom();
          if (dom.latency && dom.latency !== prevLatencyStr && /\((?:model|manual|timeout)\)/.test(dom.latency)) {
            prevLatencyStr = dom.latency;
            if (i === files.length - 1 && /GOODBYE/i.test(dom.decisionBadge)) break;
          }
        }
      }

      const newChanges = dom.changes.slice(prevChangeCount).map((c) => c.text);
      const allSayThis = Array.from(new Set([...newChanges, dom.sayThis].filter(Boolean)));
      const newChange = dom.changes[dom.changes.length - 1];
      const sayChangedAtMs = dom.changes.length > prevChangeCount && newChange ? newChange.ts : Date.now();
      const serverMs = Number.parseInt(dom.latency, 10);
      assert.ok(Number.isFinite(serverMs) && serverMs < 1000, `${name} ${f} server latency ${dom.latency} (>=1000ms)`);
      assert.equal(/READY — GREET BROKER/i.test(dom.decisionBadge), false, `${name} ${f} reverted to GREETING mid-call!`);

      turnLogs.push({
        turn: i + 1,
        file: f,
        questionEndedAtIso: new Date(questionEndedAtMs).toISOString(),
        sayChangedAtIso: new Date(sayChangedAtMs).toISOString(),
        questionEndToSayThisMs: sayChangedAtMs - questionEndedAtMs,
        sayThis: dom.sayThis,
        allSayThis,
        decisionBadge: dom.decisionBadge,
        latency: dom.latency,
        deadWarning: dom.deadWarning,
        missingFlag: dom.missingFlag,
      });
      console.log(`${name}_TURN_${i + 1}:`, JSON.stringify(turnLogs[turnLogs.length - 1]));
    }

    await tab2.call('Runtime.evaluate', {
      expression: `document.querySelector('[data-testid="end-call-btn"]').click()`,
    });
    await new Promise((r) => setTimeout(r, 1500));

    const calls = JSON.parse(fs.readFileSync(callsFile, 'utf-8'));
    const report = calls[0];
    console.log(`${name}_REPORT:`, JSON.stringify({
      id: report.id,
      broker_name: report.broker_name,
      broker_company: report.broker_company,
      broker_tone: report.broker_tone,
      lane: `${report.origin} -> ${report.destination}`,
      rate_agreed: report.rate_agreed,
      detention_lumper_tonu_notes: report.detention_lumper_tonu_notes,
      outcome: report.outcome,
    }));

    tab1.ws.close();
    tab2.ws.close();
    return { turnLogs, report };
  } finally {
    try { chrome.kill('SIGKILL'); } catch {}
    await new Promise((r) => setTimeout(r, 350));
    try { fs.rmSync(userDataDir, { recursive: true, force: true }); } catch {}
  }
}

try {
  // Temporary authorized motor carrier profile for Broker H1-H3 (leaves insurance empty for H3 truth check; restored before H4 & in finally)
  const hAuthProf = JSON.parse(origProf);
  hAuthProf.profiles[0].carrier_name = 'Midwest Star Transport';
  hAuthProf.profiles[0].mc_number = '887766';
  hAuthProf.profiles[0].signed_dispatch_agreement = true;
  await fetch(`${baseUrl}/api/config/profiles`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(hAuthProf),
  });

  // Scenario A: Short intro ("Mike here with Summit Freight") + funny/weather mixed haggle + warm goodbye
  const h1 = await runScenario({
    name: 'H_SCEN_1',
    debugPort: 9275,
    files: ['h1_1.wav', 'h1_2.wav', 'h1_3.wav', 'h1_4.wav'],
  });
  assert.ok(
    h1.turnLogs[1].allSayThis.some((s) => /dry and clear|clear and dry/i.test(s)),
    `H1 Turn 2 must answer weather question across its EOT updates: ${JSON.stringify(h1.turnLogs[1].allSayThis)}`
  );
  assert.match(h1.turnLogs[2].sayThis, /dispatchgohar@gmail\.com/i);
  assert.match(h1.turnLogs[3].decisionBadge, /GOODBYE/i);
  assert.equal(h1.report.broker_name, 'Mike');
  assert.equal(h1.report.broker_company, 'Summit Freight');
  assert.equal(h1.report.origin, 'Nashville, TN');
  assert.equal(h1.report.destination, 'Charlotte, NC');
  assert.equal(h1.report.rate_agreed, 1325);
  assert.equal(h1.report.outcome, 'BOOKED');
  console.log('PASS [LIVE HARDENING H1]: Short-intro + Funny/Weather mixed haggle + Greeting-lock + Report verified!');

  // Scenario B: Comma intro ("Sara, Apex Logistics") + Rude rate drop + "Where is that accent from?" + Detention + Deal
  const h2 = await runScenario({
    name: 'H_SCEN_2',
    debugPort: 9276,
    files: ['h2_1.wav', 'h2_2.wav', 'h2_3.wav', 'h2_4.wav'],
  });
  assert.match(h2.turnLogs[1].sayThis, /based in Pakistan and work US hours/i, 'H2 Turn 2 must answer accent/location question honestly');
  assert.match(h2.turnLogs[2].sayThis, /dispatchgohar@gmail\.com/i);
  assert.match(h2.turnLogs[3].decisionBadge, /GOODBYE/i);
  assert.equal(h2.report.broker_name, 'Sara');
  assert.equal(h2.report.broker_company, 'Apex Logistics');
  assert.equal(h2.report.broker_tone, 'RUDE');
  assert.equal(h2.report.origin, 'Chicago, IL');
  assert.equal(h2.report.destination, 'Columbus, OH');
  assert.equal(h2.report.rate_agreed, 1150);
  assert.ok(h2.report.detention_lumper_tonu_notes.some((n) => /Detention: \$60\/hr after 2 hrs/i.test(n)));
  assert.equal(h2.report.outcome, 'BOOKED');
  console.log('PASS [LIVE HARDENING H2]: Comma-intro Rude Broker + Accent Question + Detention + Calm Booking verified!');

  // Scenario C: Vetting Barrage (Experience + Insurance + Carrier Rate Con) + Flatbed RED Market (Denver, CO)
  const h3 = await runScenario({
    name: 'H_SCEN_3',
    debugPort: 9277,
    files: ['h3_1.wav', 'h3_2.wav', 'h3_3.wav', 'h3_4.wav'],
  });
  assert.match(h3.turnLogs[0].deadWarning, /Denver/i, 'H3 Turn 1 must trigger Denver RED dead-area warning');
  assert.match(h3.turnLogs[1].sayThis, /full US business hours/i, 'H3 Turn 2 must answer dispatch experience cleanly');
  assert.match(h3.turnLogs[1].sayThis, /Gohar Dispatch/i, 'H3 Turn 2 must answer dispatch identity cleanly');
  assert.equal(h3.turnLogs[1].missingFlag, true, 'H3 Turn 2 must flag empty insurance/carrier without inventing');
  assert.match(h3.turnLogs[2].sayThis, /dispatchgohar@gmail\.com/i);
  assert.match(h3.turnLogs[3].decisionBadge, /GOODBYE/i);
  assert.equal(h3.report.broker_name, 'Tom');
  assert.match(h3.report.broker_company, /^Iron\s*horse Transport$/i);
  assert.equal(h3.report.origin, 'Houston, TX');
  assert.equal(h3.report.destination, 'Denver, CO');
  assert.equal(h3.report.rate_agreed, 3000);
  console.log('PASS [LIVE HARDENING H3]: Flatbed Denver RED + Multi-Question Experience/COI/Carrier-Truth verified!');

  // Scenario D: Carrier Sales Mode (restore clean empty profile)
  await fetch(`${baseUrl}/api/config/profiles`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: origProf,
  });
  const h4 = await runScenario({
    name: 'H_SCEN_4',
    debugPort: 9278,
    mode: 'CARRIER_SALES',
    files: ['h4_1.wav', 'h4_2.wav', 'h4_3.wav', 'h4_4.wav'],
  });
  assert.match(h4.turnLogs[0].sayThis, /Ali Gohar with Gohar Dispatch/i, 'H4 Turn 1 must answer Carrier name/company ask');
  assert.match(h4.turnLogs[0].sayThis, /dispatchgohar@gmail\.com/i, 'H4 Turn 1 must answer Carrier email ask');
  assert.match(h4.turnLogs[1].sayThis, /\$250 for the full week.*zero loads/i, 'H4 Turn 2 must give full-week $250 fee pitch');
  assert.match(h4.turnLogs[2].sayThis, /based in Pakistan.*approve every load/i, 'H4 Turn 3 must give Pakistan 5 protections');
  assert.match(h4.turnLogs[3].decisionBadge, /TRIAL BOOKED/i);
  const leadsSaved = JSON.parse(fs.readFileSync(leadsFile, 'utf-8'));
  assert.ok(leadsSaved.some((l) => l.trial_agreed === true), 'H4 must persist trial conversion to carrier-leads.json');
  console.log('PASS [LIVE HARDENING H4]: Carrier Sales Q&A + $250 Fee + Pakistan 5 Rules + Trial Lead Verified!');
} finally {
  fs.writeFileSync(callsFile, origCalls, 'utf-8');
  fs.writeFileSync(cbFile, origCb, 'utf-8');
  fs.writeFileSync(leadsFile, origLeads, 'utf-8');
  fs.writeFileSync(effFile, origEff, 'utf-8');
  fs.writeFileSync(profFile, origProf, 'utf-8');
  fs.writeFileSync(refusedFile, origRefused, 'utf-8');
  mockTabServer.close();
  await app.close();
}
process.exit(0);

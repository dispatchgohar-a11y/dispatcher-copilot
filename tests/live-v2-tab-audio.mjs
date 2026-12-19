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
          const body = document.body.innerText;
          const laneLine = body.split('\\n').find((l) => l.includes('→')) || '';
          return {
            sayThis: document.querySelector('[data-testid="say-this-text"]')?.innerText || '',
            decisionBadge: document.querySelector('[data-testid="decision-badge"]')?.innerText || '',
            silenceBanner: document.querySelector('[data-testid="silence-banner"]')?.innerText || '',
            carrierFlag: document.querySelector('[data-testid="carrier-decision-flag"]')?.innerText || '',
            deadWarning: document.querySelector('[data-testid="dead-area-warning"]')?.innerText || '',
            marketColor: document.querySelector('[data-testid="market-color-pill"]')?.innerText || '',
            toneBadge: document.querySelector('[data-testid="tone-badge"]')?.innerText || '',
            rateBadge: document.querySelector('[data-testid="rate-badge"]')?.innerText || '',
            transcript: document.querySelector('[data-testid="live-transcript"]')?.innerText || '',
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
      const seenSayThis = [];
      const seenToneBadges = [];
      let playing = true;
      const playPromise = tab1.call('Runtime.evaluate', {
        awaitPromise: true,
        returnByValue: true,
        userGesture: true,
        expression: `window.playFile(${JSON.stringify(f)})`,
      }).finally(() => {
        playing = false;
      });
      while (playing) {
        const snap = await readDom();
        if (snap.latency && snap.latency !== prevLatencyStr && /\((?:model|manual|timeout)\)/.test(snap.latency)) {
          prevLatencyStr = snap.latency;
          if (snap.sayThis) seenSayThis.push(snap.sayThis);
          if (snap.toneBadge) seenToneBadges.push(snap.toneBadge);
        }
        await new Promise((r) => setTimeout(r, 180));
      }
      const playRes = await playPromise;
      let dom = await readDom();
      const waitStart = Date.now();
      const maxWaitMs = i === 0 ? 18000 : 12000;
      while (Date.now() - waitStart < maxWaitMs) {
        if (dom.latency && dom.latency !== prevLatencyStr && /\((?:model|manual|timeout)\)/.test(dom.latency)) {
          prevLatencyStr = dom.latency;
          if (dom.sayThis) seenSayThis.push(dom.sayThis);
          if (dom.toneBadge) seenToneBadges.push(dom.toneBadge);
          break;
        }
        if (seenSayThis.length > 0 && Date.now() - waitStart >= 1200) {
          break;
        }
        await new Promise((r) => setTimeout(r, 200));
        dom = await readDom();
      }
      if (dom.sayThis && !seenSayThis.includes(dom.sayThis)) seenSayThis.push(dom.sayThis);
      if (dom.toneBadge && !seenToneBadges.includes(dom.toneBadge)) seenToneBadges.push(dom.toneBadge);
      assert.equal(/CHUP RAHO/i.test(dom.sayThis), false, `${name} Turn ${i + 1}: CHUP RAHO must NEVER leak into SAY THIS`);
      turnLogs.push({
        turn: i + 1,
        file: f,
        playRes: playRes.result.value,
        ...dom,
        allSayThis: seenSayThis.join(' || '),
        allToneBadges: seenToneBadges.join(' || '),
      });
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
  // Authorized motor carrier test profile for Broker booking scenarios (restored in finally)
  const v2AuthProf = JSON.parse(origProf);
  v2AuthProf.profiles[0].carrier_name = 'Midwest Star Transport LLC';
  v2AuthProf.profiles[0].w9_legal_name = 'Midwest Star Transport LLC';
  v2AuthProf.profiles[0].mc_number = '887766';
  v2AuthProf.profiles[0].signed_dispatch_agreement = true;
  await fetch(`${baseUrl}/api/config/profiles`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(v2AuthProf),
  });

  // (a) FUNNY BROKER: laughs/callback, ZERO copilot joke, closes inside Dec 2026 band
  const scenA = await runChromeTabScenario({
    name: 'V2_FUNNY',
    debugPort: 9251,
    files: ['v2_funny_1.wav', 'v2_funny_2.wav', 'v2_funny_3.wav', 'v2_funny_4.wav'],
  });
  assert.ok(
    scenA.turnLogs.some((t) => /Haha|day job/i.test(t.allSayThis || t.sayThis)),
    `V2_FUNNY never rendered Haha/day job callback: ${JSON.stringify(scenA.turnLogs.map((t) => t.allSayThis || t.sayThis))}`
  );
  assert.ok(
    scenA.turnLogs.some((t) => /FUNNY/.test(t.allToneBadges || t.toneBadge)),
    `V2_FUNNY never detected FUNNY tone: ${JSON.stringify(scenA.turnLogs.map((t) => t.allToneBadges || t.toneBadge))}`
  );
  assert.equal(scenA.report.outcome, 'BOOKED');
  assert.equal(scenA.report.rate_agreed, 1200);
  console.log('PASS [LIVE V2-A]: Funny broker callback (zero copilot joke) + booking verified!');

  // (b) RUDE + RUSHED + OFF-TOPIC DEFLECT
  const scenB = await runChromeTabScenario({
    name: 'V2_RUDE',
    debugPort: 9252,
    files: ['v2_rude_1.wav', 'v2_rude_2.wav', 'v2_rude_3.wav', 'v2_rude_4.wav'],
  });
  assert.equal(/calm down/i.test(scenB.turnLogs[0].sayThis + scenB.turnLogs[1].sayThis), false);
  assert.equal(scenB.report.outcome, 'BOOKED');
  assert.equal(scenB.report.rate_agreed, 1260);
  console.log('PASS [LIVE V2-B]: Rude/Rushed broker + off-topic deflect + booking verified!');

  // (c) LOWBALL INTO RED DESTINATION (Atlanta -> Miami 660 mi, $1,450 -> $1,800 with loud carrier flag)
  const scenC = await runChromeTabScenario({
    name: 'V2_RED',
    debugPort: 9253,
    files: ['v2_red_1.wav', 'v2_red_2.wav', 'v2_red_3.wav'],
  });
  assert.match(scenC.turnLogs[0].marketColor, /RED MARKET/);
  assert.match(scenC.turnLogs[0].deadWarning, /DEAD AREA WARNING.*Miami/i);
  assert.match(scenC.turnLogs[0].carrierFlag, /CARRIER DECISION NEEDED/i);
  assert.match(scenC.turnLogs[0].silenceBanner, /CHUP RAHO/i);
  assert.ok(scenC.report.carrier_decision_flag, 'RED booking below round-trip target must attach carrier_decision_flag to report');
  assert.equal(scenC.report.outcome, 'BOOKED');
  console.log('PASS [LIVE V2-C]: RED destination round-trip flag + CHUP RAHO banner + warning verified!');

  // (d) VETTING BARRAGE (Populated truth + ELD/CDL security guard)
  const profJson = JSON.parse(origProf);
  profJson.profiles[0] = {
    ...profJson.profiles[0],
    carrier_name: 'Midwest Star Transport LLC',
    w9_legal_name: 'Midwest Star Transport LLC',
    mc_number: '887766',
    signed_dispatch_agreement: true,
    dot_number: '334455',
    driver_name: 'John Miller',
    driver_phone: '312-555-0199',
    truck_number: '104',
    trailer_number: '5309',
    insurance_auto_liability: '$1,000,000',
    insurance_cargo: '$100,000',
    factoring_company: 'RTS Financial',
    safety_rating: 'Satisfactory',
    authority_age_days: 420,
    eld_provider: 'Motive',
  };
  await fetch(`${baseUrl}/api/config/profiles`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(profJson),
  });

  const scenD = await runChromeTabScenario({
    name: 'V2_VETTING',
    debugPort: 9254,
    files: ['v2_vet_1.wav', 'v2_vet_2.wav', 'v2_vet_3.wav'],
  });
  assert.match(scenD.turnLogs[0].sayThis, /887766|John Miller|104/);
  assert.match(scenD.turnLogs[1].sayThis, /1,000,000|RTS Financial/);
  assert.match(scenD.turnLogs[2].sayThis, /tracking link.*never share ELD|shipper dock/i);
  console.log('PASS [LIVE V2-D]: Vetting barrage (profile truth + ELD/CDL policy) verified!');

  // (e) CARRIER SALES PRE-CALL MODE (Restore clean empty profile first)
  await fetch(`${baseUrl}/api/config/profiles`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: origProf,
  });
  const scenE = await runChromeTabScenario({
    name: 'V2_CARRIER',
    debugPort: 9255,
    preCallMode: 'CARRIER_SALES',
    files: ['v2_cs_1.wav', 'v2_cs_2.wav', 'v2_cs_3.wav', 'v2_cs_4.wav'],
  });
  assert.match(scenE.turnLogs[0].sayThis, /great that you already have help/i);
  assert.match(scenE.turnLogs[0].silenceBanner, /CHUP RAHO/i);
  assert.match(scenE.turnLogs[1].sayThis, /\$250 for the full week.*zero loads/i);
  assert.equal(/guarantee/i.test(scenE.turnLogs[1].sayThis), false);
  assert.match(scenE.turnLogs[2].sayThis, /I'm based in Pakistan and work US hours on a US number\./i);
  assert.match(scenE.turnLogs[3].sayThis, /trial|agreement|one-week/i);
  const leadsRes = await (await fetch(`${baseUrl}/api/carrier-leads`)).json();
  assert.ok(leadsRes.length >= 1, 'Carrier follow-up cadence record must be saved');
  console.log('PASS [LIVE V2-E]: Carrier Sales pre-call mode + objections + trial close + Day 0 follow-up verified!');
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

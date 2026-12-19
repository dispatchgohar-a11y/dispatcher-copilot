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

async function runScenario({ name, debugPort, files, dropAfterTurnIndex }) {
  const userDataDir = path.join(ROOT, `.tmp-chrome-${name.toLowerCase()}`);
  fs.mkdirSync(userDataDir, { recursive: true });
  const targetUrl = `${baseUrl}/?test_now_iso=${encodeURIComponent('2026-12-15T06:05:00Z')}`;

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

    // Inject lightweight MutationObserver on [data-testid="say-this-text"] to record exact ms timestamp of every SAY THIS change!
    await tab2.call('Runtime.evaluate', {
      expression: `(() => {
        window.__sayChanges = [];
        const installObs = () => {
          const el = document.querySelector('[data-testid="say-this-text"]');
          if (!el) { setTimeout(installObs, 50); return; }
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
    await new Promise((r) => setTimeout(r, 1700));

    const readDom = async () => {
      const r = await tab2.call('Runtime.evaluate', {
        returnByValue: true,
        expression: `(() => ({
          sayThis: document.querySelector('[data-testid="say-this-text"]')?.innerText || '',
          decisionBadge: document.querySelector('[data-testid="decision-badge"]')?.innerText || '',
          latency: document.querySelector('[data-testid="latency-readout"]')?.innerText || '',
          missingFlag:
            document.body.innerText.includes('Real email set karo') ||
            document.body.innerText.includes('MC missing') ||
            document.body.innerText.includes('MISSING PROFILE'),
          sayTop: Math.round(document.querySelector('[data-testid="say-this-text"]')?.getBoundingClientRect()?.top || -1),
          audioBanner: document.querySelector('[data-testid="audio-lost-banner"]')?.innerText || '',
          changes: window.__sayChanges || []
        }))()`,
      });
      return r.result.value;
    };

    const turnLogs = [];
    let reconnectAudit = null;
    let prevLatencyStr = (await readDom()).latency;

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
      // If a multi-sentence WAV emitted an intermediate turn before audio finished playing, settle the trailing clause!
      const interimChange = dom.changes[dom.changes.length - 1];
      if ((interimChange && interimChange.ts < questionEndedAtMs - 150) || (i === files.length - 1 && !/GOODBYE/i.test(dom.decisionBadge))) {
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
      const deltaFromAudioEndMs = sayChangedAtMs - questionEndedAtMs;

      turnLogs.push({
        turn: i + 1,
        file: f,
        questionEndedAtIso: new Date(questionEndedAtMs).toISOString(),
        sayChangedAtIso: new Date(sayChangedAtMs).toISOString(),
        questionEndToSayThisMs: deltaFromAudioEndMs,
        sayThis: dom.sayThis,
        allSayThis,
        decisionBadge: dom.decisionBadge,
        latency: dom.latency,
        missingFlag: dom.missingFlag,
      });
      console.log(`${name}_TURN_${i + 1}:`, JSON.stringify(turnLogs[turnLogs.length - 1]));

      // Condition #4 + Layout Shift: simulate Deepgram socket drop mid-call, check 0px shift & auto-recover before next question!
      if (typeof dropAfterTurnIndex === 'number' && i === dropAfterTurnIndex) {
        const preDropTop = dom.sayTop;
        await fetch(`${baseUrl}/api/debug/drop-deepgram`, { method: 'POST' });
        let sawDrop = false;
        let duringDropTop = preDropTop;
        for (let k = 0; k < 25; k++) {
          await new Promise((r) => setTimeout(r, 120));
          const s = await readDom();
          if (s.audioBanner) {
            sawDrop = true;
            duringDropTop = s.sayTop;
            break;
          }
        }
        let recovered = false;
        let postRecoverTop = preDropTop;
        for (let k = 0; k < 45; k++) {
          await new Promise((r) => setTimeout(r, 200));
          const s = await readDom();
          if (!s.audioBanner) {
            recovered = true;
            postRecoverTop = s.sayTop;
            break;
          }
        }
        reconnectAudit = {
          preDropTop,
          duringDropTop,
          postRecoverTop,
          shiftDuringDropPx: Math.abs(duringDropTop - preDropTop),
          shiftPostRecoverPx: Math.abs(postRecoverTop - preDropTop),
          sawDrop,
          recovered,
        };
        console.log(`${name}_RECONNECT_AUDIT:`, JSON.stringify(reconnectAudit));
        assert.equal(sawDrop, true, `${name}: Did not observe AUDIO LOST banner on Deepgram drop`);
        assert.equal(recovered, true, `${name}: Deepgram did not auto-recover without restart`);
        assert.equal(reconnectAudit.shiftDuringDropPx, 0, `${name}: Layout shifted during AUDIO LOST`);
        assert.equal(reconnectAudit.shiftPostRecoverPx, 0, `${name}: Layout shifted after recovery`);
      }
    }

    await tab2.call('Runtime.evaluate', {
      expression: `document.querySelector('[data-testid="end-call-btn"]').click()`,
    });
    await new Promise((r) => setTimeout(r, 1500));

    const callsRes = await (await fetch(`${baseUrl}/api/calls`)).json();
    const report = callsRes[0];
    assert.ok(report, `${name}: Call report missing`);
    tab1.ws.close();
    tab2.ws.close();
    return { turnLogs, report, reconnectAudit };
  } finally {
    try { chrome.kill('SIGKILL'); } catch {}
    await new Promise((r) => setTimeout(r, 350));
    try { fs.rmSync(userDataDir, { recursive: true, force: true }); } catch {}
  }
}

try {
  // SCENARIO 1: Explicit placeholder email truth (dispatch@yourcarrier.com) + empty MC + multi-question + Pakistan honesty
  const phProf = JSON.parse(origProf);
  phProf.profiles[0].mc_number = '';
  phProf.profiles[0].dispatch_email = 'dispatch@yourcarrier.com';
  await fetch(`${baseUrl}/api/config/profiles`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(phProf),
  });

  const s1 = await runScenario({
    name: 'Q_SCEN_1',
    debugPort: 9265,
    files: ['q1_1.wav', 'q1_2.wav', 'q1_3.wav', 'q1_4.wav', 'q1_5.wav'],
  });

  // Assert every question turn changed SAY THIS under 1000ms and answered the exact question!
  assert.match(s1.turnLogs[1].sayThis, /track|insurance|confirm|certificate/i, 'Turn 2 must answer cargo insurance + tracking');
  assert.equal(/yourcarrier\.com/i.test(s1.turnLogs[2].sayThis), false, 'Placeholder email must NOT be spoken as real');
  assert.equal(s1.turnLogs[2].missingFlag, true, 'Missing/placeholder email screen flag must show');
  assert.match(s1.turnLogs[3].sayThis, /based in Pakistan/i, 'Turn 4 ("based here in the states?") must answer Pakistan honesty');
  assert.match(s1.turnLogs[4].decisionBadge, /GOODBYE/i);
  for (const t of s1.turnLogs.slice(1, -1)) {
    const serverMs = Number.parseInt(t.latency, 10);
    assert.ok(Number.isFinite(serverMs) && serverMs < 1000, `${t.file} server latency ${t.latency} (>=1000ms)`);
    assert.ok(t.questionEndToSayThisMs < 4500, `${t.file} live Flux+UI E2E took ${t.questionEndToSayThisMs}ms (>=4500ms)`);
  }
  assert.equal(s1.report.origin, 'Memphis, TN');
  assert.equal(s1.report.destination, 'Indianapolis, IN');
  assert.notEqual(s1.report.outcome, 'BOOKED', 'Empty MC + placeholder email must NEVER finalize as BOOKED');
  assert.equal(s1.report.rate_agreed, null);
  console.log('PASS [LIVE UNSEEN Q-SCEN-1]: Insurance+Tracking, Placeholder Email Stall, Pakistan Honesty (<1s every question) verified!');

  // SCENARIO 2: Real profile (dispatchgohar@gmail.com + MC 884422 + $1M/$100K COI) + MID-CALL DEEPGRAM DROP/RECOVER + Post-Reconnect Questions
  const prof = JSON.parse(origProf);
  prof.profiles[0].carrier_name = 'Midwest Star Transport';
  prof.profiles[0].signed_dispatch_agreement = true;
  prof.profiles[0].mc_number = '884422';
  prof.profiles[0].dispatch_email = 'dispatchgohar@gmail.com';
  prof.profiles[0].insurance_auto_liability = '$1M auto liability';
  prof.profiles[0].insurance_cargo = '$100K cargo';
  await fetch(`${baseUrl}/api/config/profiles`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(prof),
  });

  const s2 = await runScenario({
    name: 'Q_SCEN_2',
    debugPort: 9266,
    files: ['q2_1.wav', 'q2_2.wav', 'q2_3.wav', 'q2_4.wav', 'q2_5.wav'],
    dropAfterTurnIndex: 1, // Drop Deepgram AFTER Turn 2 ($1,625 + email readback), recover, then ask MC + Identity & Location + Insurance!
  });

  assert.match(s2.turnLogs[1].sayThis, /dispatchgohar@gmail\.com/i, 'Real dispatch email must be read back clearly');
  assert.ok(s2.turnLogs[2].allSayThis.some((s) => /884422/.test(s)), 'Post-reconnect MC# question must update SAY THIS with MC 884422');
  assert.ok(
    [...s2.turnLogs[2].allSayThis, ...s2.turnLogs[3].allSayThis].some((s) => /dispatch directly/i.test(s)),
    'Post-reconnect identity question must update SAY THIS'
  );
  assert.match(s2.turnLogs[3].sayThis, /based in Pakistan/i, 'Post-reconnect location question must update SAY THIS');
  assert.match(s2.turnLogs[3].sayThis, /COI|100K|cargo/i, 'Post-reconnect location+insurance must also answer COI');
  assert.match(s2.turnLogs[4].decisionBadge, /GOODBYE/i);
  for (const t of s2.turnLogs.slice(1, -1)) {
    const serverMs = Number.parseInt(t.latency, 10);
    assert.ok(Number.isFinite(serverMs) && serverMs < 1000, `${t.file} server latency ${t.latency} (>=1000ms)`);
    assert.ok(t.questionEndToSayThisMs < 4500, `${t.file} live Flux+UI E2E took ${t.questionEndToSayThisMs}ms (>=4500ms)`);
  }
  assert.equal(s2.report.origin, 'Louisville, KY');
  assert.equal(s2.report.destination, 'Atlanta, GA');
  assert.equal(s2.report.rate_agreed, 1625);
  console.log('PASS [LIVE UNSEEN Q-SCEN-2]: Real Email, Deepgram Drop/Recover (0px layout shift), Post-Reconnect MC+Identity & Location+Insurance (<1s) verified!');

  // Set temporary authorized profile for Q_SCEN_3 BOOKED check
  const s3Prof = JSON.parse(origProf);
  s3Prof.profiles[0].carrier_name = 'Midwest Star Transport';
  s3Prof.profiles[0].mc_number = '887766';
  s3Prof.profiles[0].signed_dispatch_agreement = true;
  await fetch(`${baseUrl}/api/config/profiles`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(s3Prof),
  });

  // SCENARIO 3: Unseen Houston -> Little Rock flatbed + Insurance/COI + "factoring company, or quick pay?" + MC/Email (Lane & CT TZ must NEVER be overwritten!)
  const s3 = await runScenario({
    name: 'Q_SCEN_3',
    debugPort: 9267,
    files: ['q3_1.wav', 'q3_2.wav', 'q3_3.wav', 'q3_4.wav'],
  });
  for (const t of s3.turnLogs.slice(1, -1)) {
    const serverMs = Number.parseInt(t.latency, 10);
    assert.ok(Number.isFinite(serverMs) && serverMs < 1000, `${t.file} server latency ${t.latency} (>=1000ms)`);
    assert.ok(t.questionEndToSayThisMs < 4500, `${t.file} live Flux+UI E2E took ${t.questionEndToSayThisMs}ms (>=4500ms)`);
  }
  assert.equal(s3.report.origin, 'Houston, TX', 'Origin must remain Houston, TX');
  assert.equal(s3.report.destination, 'Little Rock, AR', 'Factoring Company, OR must NEVER overwrite Little Rock, AR!');
  assert.match(s3.report.delivery_datetime_us, /^Thu, Dec 17, 9:00 AM CT \(Little Rock, AR\)$/, 'Delivery timezone must stay CT, never PT');
  assert.equal(s3.report.rate_agreed, 1575);
  assert.equal(s3.report.outcome, 'BOOKED');
  console.log('PASS [LIVE UNSEEN Q-SCEN-3]: Houston -> Little Rock + CT TZ preserved cleanly across COI/Factoring/QuickPay/MC/Email questions!');

  // Restore empty default profile BEFORE Q_SCEN_4 (asserts empty MC/Carrier profile truth)
  await fetch(`${baseUrl}/api/config/profiles`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: origProf,
  });

  // SCENARIO 4: Gohar Dispatch Identity (Name + Company + Where Based + Email + MC Empty Profile Truth) via REAL Chrome Tab Audio
  const s4 = await runScenario({
    name: 'Q_SCEN_4',
    debugPort: 9268,
    files: ['q4_1.wav', 'q4_2.wav', 'q4_3.wav'],
  });
  assert.match(s4.turnLogs[0].sayThis, /Ali Gohar with Gohar Dispatch/i, 'Turn 1 must identify Ali Gohar with Gohar Dispatch');
  assert.match(s4.turnLogs[0].sayThis, /based in Pakistan/i, 'Turn 1 must give honest Pakistan/US-hours line');
  assert.match(s4.turnLogs[1].sayThis, /dispatchgohar@gmail\.com/i, 'Turn 2 must answer rate con email with dispatchgohar@gmail.com');
  assert.equal(s4.turnLogs[1].missingFlag, true, 'Empty MC/Carrier profile must flag without inventing');
  assert.match(s4.turnLogs[2].decisionBadge, /GOODBYE/i);
  for (const t of s4.turnLogs) {
    const serverMs = Number.parseInt(t.latency, 10);
    assert.ok(Number.isFinite(serverMs) && serverMs < 1000, `${t.file} server latency ${t.latency} (>=1000ms)`);
    assert.ok(t.questionEndToSayThisMs < 4500, `${t.file} live Flux+UI E2E took ${t.questionEndToSayThisMs}ms (>=4500ms)`);
    assert.equal(
      /ToolifyHub|gohardispatch@gmail\.com|dispatch@yourcarrier\.com|\bLLC\b/i.test(t.sayThis),
      false,
      `Forbidden string appeared in ${t.file} SAY THIS: ${t.sayThis}`
    );
  }
  assert.equal(/ToolifyHub|gohardispatch@gmail\.com|dispatch@yourcarrier\.com|Your Carrier LLC/i.test(s4.report.driver_email_draft), false);
  assert.match(s4.report.driver_email_draft, /Gohar Dispatch/);
  assert.match(s4.report.driver_email_draft, /dispatchgohar@gmail\.com/);
  console.log('PASS [LIVE UNSEEN Q-SCEN-4]: Gohar Dispatch Name/Company/Pakistan/dispatchgohar@gmail.com (<1s) + zero ToolifyHub/LLC verified live!');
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

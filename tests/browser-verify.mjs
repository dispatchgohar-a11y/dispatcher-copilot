import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket from '../server/node_modules/ws/index.js';
import { buildApp } from '../server/dist/index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const DATA_DIR = path.join(ROOT, 'data');
const CHROME_PATH = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';

const callsFile = path.join(DATA_DIR, 'calls-history.json');
const cbFile = path.join(DATA_DIR, 'callbacks.json');
const origCalls = fs.readFileSync(callsFile, 'utf-8');
const origCb = fs.readFileSync(cbFile, 'utf-8');

class CdpClient {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.id = 0;
    this.pending = new Map();
    this.consoleErrors = [];
  }

  async connect() {
    await new Promise((resolve, reject) => {
      this.ws.once('open', resolve);
      this.ws.once('error', reject);
    });
    this.ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString());
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message));
        else resolve(msg.result);
      } else if (msg.method === 'Runtime.exceptionThrown') {
        this.consoleErrors.push(msg.params.exceptionDetails?.text || 'Runtime exception');
      }
    });
    await this.send('Page.enable');
    await this.send('Runtime.enable');
    await this.send('Emulation.setDeviceMetricsOverride', {
      width: 1440,
      height: 900,
      deviceScaleFactor: 1,
      mobile: false,
    });
  }

  send(method, params = {}) {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async eval(expression) {
    const res = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (res.exceptionDetails) {
      throw new Error(res.exceptionDetails.text || 'Eval exception');
    }
    return res.result?.value;
  }

  close() {
    this.ws.close();
  }
}

const app = await buildApp();
const address = await app.listen({ port: 0, host: '127.0.0.1' });
const baseUrl = address.replace('0.0.0.0', '127.0.0.1');

const userDataDir = path.join(ROOT, '.tmp-chrome-profile');
fs.mkdirSync(userDataDir, { recursive: true });

const chrome = spawn(
  CHROME_PATH,
  [
    '--headless=new',
    '--remote-debugging-port=9233',
    `--user-data-dir=${userDataDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--use-fake-ui-for-media-stream',
    '--use-fake-device-for-media-stream',
    '--disable-gpu',
    baseUrl,
  ],
  { stdio: 'ignore' }
);

try {
  // Wait for CDP endpoint
  let targetWsUrl = null;
  for (let i = 0; i < 30; i++) {
    try {
      const res = await fetch('http://127.0.0.1:9233/json');
      const pages = await res.json();
      const page = pages.find((p) => p.type === 'page' && p.webSocketDebuggerUrl);
      if (page) {
        targetWsUrl = page.webSocketDebuggerUrl;
        break;
      }
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  assert.ok(targetWsUrl, 'Chrome CDP did not become ready');

  const cdp = new CdpClient(targetWsUrl);
  await cdp.connect();
  await cdp.send('Page.navigate', { url: baseUrl });
  await new Promise((r) => setTimeout(r, 800));

  // Verify Idle Start button + Top Dispatcher Identity Bar + Pre-Call Mode Toggle
  const startText = await cdp.eval(`document.querySelector('[data-testid="start-call-btn"]')?.innerText`);
  assert.match(startText, /START CALL/);
  const idleIdentity = await cdp.eval(`document.querySelector('[data-testid="dispatcher-identity-bar"]')?.innerText || ''`);
  assert.equal(idleIdentity.trim(), 'Ali Gohar — Gohar Dispatch — dispatchgohar@gmail.com', `Unexpected idle identity bar: ${idleIdentity}`);
  const modeBrokerText = await cdp.eval(`document.querySelector('[data-testid="call-mode-broker"]')?.innerText || ''`);
  const modeCarrierText = await cdp.eval(`document.querySelector('[data-testid="call-mode-carrier"]')?.innerText || ''`);
  const modeProblemText = await cdp.eval(`document.querySelector('[data-testid="call-mode-problem"]')?.innerText || ''`);
  const modeEmergencyText = await cdp.eval(`document.querySelector('[data-testid="call-mode-emergency"]')?.innerText || ''`);
  assert.match(modeBrokerText, /Broker/i);
  assert.match(modeCarrierText, /Carrier/i);
  assert.match(modeProblemText, /Problem/i);
  assert.match(modeEmergencyText, /Emergency/i);

  const modeSizes = await cdp.eval(`['call-mode-broker','call-mode-carrier','call-mode-problem','call-mode-emergency'].map(id => {
    const r = document.querySelector('[data-testid="' + id + '"]')?.getBoundingClientRect();
    return r ? { id, w: Math.round(r.width), h: Math.round(r.height) } : { id, w: 0, h: 0 };
  })`);
  for (const ms of modeSizes) {
    assert.ok(ms.w >= 44 && ms.h >= 44, `Mode pill ${ms.id} touch target too small: ${ms.w}x${ms.h}`);
  }

  // Responsive check across all required viewports (320, 375, 768, 1024, 1440, 1920)
  for (const width of [320, 375, 768, 1024, 1440, 1920]) {
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width,
      height: 850,
      deviceScaleFactor: 1,
      mobile: width < 768,
    });
    await new Promise((r) => setTimeout(r, 120));
    const overflow = await cdp.eval(`({ sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth })`);
    assert.ok(overflow.sw <= overflow.cw, `Horizontal overflow at ${width}px: ${overflow.sw} > ${overflow.cw}`);
  }
  console.log('PASS [Chrome 1/3]: Idle screen & zero horizontal overflow at 320, 375, 768, 1024, 1440, 1920px');

  // Switch to laptop 1440px, click START CALL
  await cdp.send('Emulation.setDeviceMetricsOverride', {
    width: 1440,
    height: 900,
    deviceScaleFactor: 1,
    mobile: false,
  });
  await cdp.eval(`document.querySelector('[data-testid="start-call-btn"]').click()`);
  await new Promise((r) => setTimeout(r, 700));
  const activeIdentity = await cdp.eval(`document.querySelector('[data-testid="dispatcher-identity-bar"]')?.innerText || ''`);
  assert.match(activeIdentity, /Ali Gohar — Gohar Dispatch — dispatchgohar@gmail\.com/, `Missing active call identity bar: ${activeIdentity}`);

  // Enter Chicago -> Miami $2,400 (RED below RT target -> LOW · ALL-IN + DEAD AREA + CARRIER FLAG + CHUP RAHO)
  await cdp.eval(`(() => {
    const input = document.querySelector('[data-testid="type-in-fallback"]');
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
    setter.call(input, 'Chicago to Miami, 1,000 miles, dry van, pays $2,400');
    input.dispatchEvent(new Event('input', { bubbles: true }));
    document.querySelector('[data-testid="type-in-submit"]').click();
  })()`);
  await new Promise((r) => setTimeout(r, 500));

  const domState = await cdp.eval(`({
    deadWarning: document.querySelector('[data-testid="dead-area-warning"]')?.innerText || '',
    carrierFlag: document.querySelector('[data-testid="carrier-decision-flag"]')?.innerText || '',
    silenceBanner: document.querySelector('[data-testid="silence-banner"]')?.innerText || '',
    marketColorPill: document.querySelector('[data-testid="market-color-pill"]')?.innerText || '',
    rateBadge: document.querySelector('[data-testid="rate-badge"]')?.innerText || '',
    sayThis: document.querySelector('[data-testid="say-this-text"]')?.innerText || '',
    whyUr: document.querySelector('[data-testid="why-ur-text"]')?.innerText || '',
    offlineBanner: document.querySelector('[data-testid="offline-banner"]')?.innerText || '',
    latency: document.querySelector('[data-testid="latency-readout"]')?.innerText || '',
    sw: document.documentElement.scrollWidth,
    cw: document.documentElement.clientWidth
  })`);

  const healthRes = await fetch(`${baseUrl}/api/health`);
  const health = await healthRes.json();

  assert.match(domState.deadWarning, /DEAD AREA WARNING.*Miami/i);
  assert.match(domState.carrierFlag, /CARRIER DECISION NEEDED.*Miami/i);
  assert.match(domState.silenceBanner, /CHUP RAHO/i);
  assert.equal(/CHUP RAHO/i.test(domState.sayThis), false, 'CHUP RAHO must NEVER render inside SAY THIS');
  assert.match(domState.marketColorPill, /RED MARKET/);
  assert.match(domState.rateBadge, /\$2\.40\/mi/);
  assert.match(domState.rateBadge, /ALL-IN/);
  assert.match(domState.rateBadge, /LOW/);
  assert.ok(domState.sayThis.length > 20);
  assert.match(domState.whyUr, /WHY:/);
  if (health.deepgram_configured) {
    assert.equal(domState.offlineBanner, '', 'Offline banner should be hidden when Deepgram is live');
  } else {
    assert.match(domState.offlineBanner, /OFFLINE MODE/);
  }
  assert.match(domState.latency, /\d+\s*ms/);
  assert.ok(domState.sw <= domState.cw);

  // Measure SAY THIS Y-position before, during AUDIO LOST / Deepgram drop, and after auto-recovery (0px layout shift!)
  const rectBefore = await cdp.eval(`(() => { const r = document.querySelector('[data-testid="say-this-text"]')?.getBoundingClientRect(); return r ? Math.round(r.top) : -1; })()`);
  assert.ok(rectBefore > 0, 'say-this-text bounding rect missing');
  if (health.deepgram_configured) {
    await cdp.eval(`fetch('/api/debug/drop-deepgram', { method: 'POST' })`);
    let sawDropBanner = false;
    let rectDuringDrop = rectBefore;
    for (let i = 0; i < 20; i++) {
      await new Promise((r) => setTimeout(r, 150));
      const snap = await cdp.eval(`({
        banner: document.querySelector('[data-testid="audio-lost-banner"]')?.innerText || '',
        top: Math.round(document.querySelector('[data-testid="say-this-text"]')?.getBoundingClientRect()?.top || -1)
      })`);
      if (snap.banner) {
        sawDropBanner = true;
        rectDuringDrop = snap.top;
        break;
      }
    }
    assert.equal(sawDropBanner, true, 'AUDIO LOST banner did not appear after Deepgram drop');
    assert.equal(Math.abs(rectDuringDrop - rectBefore), 0, `Layout jumped during AUDIO LOST: ${rectBefore} -> ${rectDuringDrop}`);

    // Wait for calm auto-recovery back to connected without restart
    let recovered = false;
    let rectAfter = rectBefore;
    for (let i = 0; i < 40; i++) {
      await new Promise((r) => setTimeout(r, 200));
      const snap = await cdp.eval(`({
        banner: document.querySelector('[data-testid="audio-lost-banner"]')?.innerText || '',
        top: Math.round(document.querySelector('[data-testid="say-this-text"]')?.getBoundingClientRect()?.top || -1)
      })`);
      if (!snap.banner) {
        recovered = true;
        rectAfter = snap.top;
        break;
      }
    }
    assert.equal(recovered, true, 'Deepgram did not auto-recover without restart');
    assert.equal(Math.abs(rectAfter - rectBefore), 0, `Layout jumped after recovery: ${rectBefore} -> ${rectAfter}`);
  }
  console.log(`PASS [Chrome 2/3]: Live Call DOM + 0px layout shift across AUDIO LOST/recovery verified (Mode=${health.deepgram_configured ? 'ONLINE' : 'OFFLINE'})`);

  // Verify PEHLE WALA (Previous — Last 2 Lines) keeps prior SAY THIS lines without shifting top SAY THIS!
  const getSayCardTop = `Math.round((document.querySelector('[data-testid="say-this-text"]')?.parentElement?.getBoundingClientRect()?.top) || -1)`;
  let cardTopAfter1 = -1;
  let cardTopAfter2 = -1;
  const qLines = ['What is your dispatch company?', 'Are you based in the states?', 'How is the weather today?'];
  for (let i = 0; i < qLines.length; i++) {
    const line = qLines[i];
    await cdp.eval(`(() => {
      const input = document.querySelector('[data-testid="type-in-fallback"]');
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
      setter.call(input, ${JSON.stringify(line)});
      input.dispatchEvent(new Event('input', { bubbles: true }));
      document.querySelector('[data-testid="type-in-submit"]').click();
    })()`);
    await new Promise((r) => setTimeout(r, 350));
    if (i === 0) cardTopAfter1 = await cdp.eval(getSayCardTop);
    if (i === 1) cardTopAfter2 = await cdp.eval(getSayCardTop);
  }
  const pehleState = await cdp.eval(`(() => {
    const box = document.querySelector('[data-testid="pehle-wala-box"]');
    const items = [...document.querySelectorAll('[data-testid="pehle-wala-item"]')];
    const btn = document.querySelector('[data-testid="pehle-wala-replay-0"]');
    const btnRect = btn ? btn.getBoundingClientRect() : null;
    const cardEl = document.querySelector('[data-testid="say-this-text"]')?.parentElement;
    const topEl = document.querySelector('[data-testid="say-this-text"]');
    return {
      hasBox: Boolean(box),
      count: items.length,
      texts: items.map((el) => el.innerText),
      cardTopNow: Math.round(cardEl?.getBoundingClientRect()?.top || -1),
      topNow: Math.round(topEl?.getBoundingClientRect()?.top || -1),
      topText: topEl?.innerText || '',
      btnW: btnRect ? Math.round(btnRect.width) : 0,
      btnH: btnRect ? Math.round(btnRect.height) : 0,
    };
  })()`);
  assert.equal(pehleState.hasBox, true, 'PEHLE WALA box must render after new SAY THIS arrives');
  assert.equal(pehleState.count, 2, 'PEHLE WALA must keep at most the last 2 previous lines');
  assert.ok(pehleState.btnW >= 44 && pehleState.btnH >= 44, `Replay button must be >=44x44px (got ${pehleState.btnW}x${pehleState.btnH})`);
  assert.equal(Math.abs(cardTopAfter2 - cardTopAfter1), 0, `PEHLE WALA growth shifted top SAY THIS card (${cardTopAfter1} -> ${cardTopAfter2})`);
  assert.equal(Math.abs(pehleState.cardTopNow - cardTopAfter1), 0, `PEHLE WALA box must NOT shift top SAY THIS card (${cardTopAfter1} -> ${pehleState.cardTopNow})`);
  await cdp.eval(`document.querySelector('[data-testid="pehle-wala-replay-0"]').click()`);
  console.log(`PASS [Chrome 2B/3]: PEHLE WALA (Last 2 Lines) + 44x44 Replay + 0px top SAY THIS shift (${cardTopAfter1}->${cardTopAfter2}->${pehleState.cardTopNow}) verified`);

  // Click END CALL and verify Call Report modal renders
  await cdp.eval(`document.querySelector('[data-testid="end-call-btn"]').click()`);
  await new Promise((r) => setTimeout(r, 500));
  const modalVisible = await cdp.eval(`document.body.innerText.includes('Call Report & Post-Call Checklist')`);
  assert.equal(modalVisible, true, 'Post-Call Report modal did not open');

  // Verify CARRIER_SALES UI Labels (top pill CARRIER SALES + "Carrier said:" + Ali Gohar greeting)
  await cdp.eval(`location.reload()`);
  await new Promise((r) => setTimeout(r, 700));
  await cdp.eval(`document.querySelector('[data-testid="call-mode-carrier"]').click()`);
  await new Promise((r) => setTimeout(r, 150));
  await cdp.eval(`document.querySelector('[data-testid="start-call-btn"]').click()`);
  await new Promise((r) => setTimeout(r, 500));
  const carrierUi = await cdp.eval(`({
    modePill: document.querySelector('[data-testid="live-mode-pill"]')?.innerText || '',
    speakerLabel: document.querySelector('[data-testid="transcript-speaker-label"]')?.innerText || '',
    sayThis: document.querySelector('[data-testid="say-this-text"]')?.innerText || '',
  })`);
  assert.match(carrierUi.modePill, /CARRIER SALES/i, `Expected CARRIER SALES pill, got: ${carrierUi.modePill}`);
  assert.match(carrierUi.speakerLabel, /Carrier said:/i, `Expected "Carrier said:" label, got: ${carrierUi.speakerLabel}`);
  assert.match(carrierUi.sayThis, /Ali Gohar with Gohar Dispatch/i, `Carrier greeting missing name: ${carrierUi.sayThis}`);

  // Verify PROBLEM & EMERGENCY pre-call mode UI switches
  await cdp.eval(`location.reload()`);
  await new Promise((r) => setTimeout(r, 600));
  await cdp.eval(`document.querySelector('[data-testid="call-mode-problem"]').click()`);
  await new Promise((r) => setTimeout(r, 150));
  await cdp.eval(`document.querySelector('[data-testid="start-call-btn"]').click()`);
  await new Promise((r) => setTimeout(r, 450));
  const problemUi = await cdp.eval(`({
    modePill: document.querySelector('[data-testid="live-mode-pill"]')?.innerText || '',
    sayThis: document.querySelector('[data-testid="say-this-text"]')?.innerText || '',
  })`);
  assert.match(problemUi.modePill, /PROBLEM/i, `Expected PROBLEM pill, got: ${problemUi.modePill}`);
  assert.match(problemUi.sayThis, /driver parked safely|driver safe/i, `Expected Problem safety opener, got: ${problemUi.sayThis}`);

  await cdp.eval(`location.reload()`);
  await new Promise((r) => setTimeout(r, 600));
  await cdp.eval(`document.querySelector('[data-testid="call-mode-emergency"]').click()`);
  await new Promise((r) => setTimeout(r, 150));
  await cdp.eval(`document.querySelector('[data-testid="start-call-btn"]').click()`);
  await new Promise((r) => setTimeout(r, 450));
  const emergencyUi = await cdp.eval(`({
    modePill: document.querySelector('[data-testid="live-mode-pill"]')?.innerText || '',
    sayThis: document.querySelector('[data-testid="say-this-text"]')?.innerText || '',
  })`);
  assert.match(emergencyUi.modePill, /EMERGENCY/i, `Expected EMERGENCY pill, got: ${emergencyUi.modePill}`);
  assert.match(emergencyUi.sayThis, /911|safe/i, `Expected Emergency 911/safety opener, got: ${emergencyUi.sayThis}`);

  assert.equal(cdp.consoleErrors.length, 0, `Console errors found: ${cdp.consoleErrors.join('; ')}`);
  console.log('PASS [Chrome 3/3]: End Call modal + CARRIER SALES labels & greeting verified with 0 runtime errors');

  cdp.close();
} finally {
  chrome.kill('SIGKILL');
  await app.close();
  fs.writeFileSync(callsFile, origCalls, 'utf-8');
  fs.writeFileSync(cbFile, origCb, 'utf-8');
  await new Promise((r) => setTimeout(r, 400));
  try {
    fs.rmSync(userDataDir, { recursive: true, force: true });
  } catch {
    // Windows may briefly hold profile lock after Chrome exits
  }
}
process.exit(0);

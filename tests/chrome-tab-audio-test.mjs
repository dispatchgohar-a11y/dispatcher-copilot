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
const origCalls = fs.readFileSync(callsFile, 'utf-8');
const origCb = fs.readFileSync(cbFile, 'utf-8');

const app = await buildApp();
const address = await app.listen({ port: 0, host: '127.0.0.1' });
const baseUrl = address.replace('0.0.0.0', '127.0.0.1');

// Local HTTP server serving Tab 1 ("Mock TINE Tab") playing real 48kHz stereo spoken WAV
const wav48k = fs.readFileSync(path.join(FIXTURES, 'complex_48k.wav'));
const mockTabServer = http.createServer((req, res) => {
  if (req.url === '/audio.wav') {
    res.writeHead(200, { 'Content-Type': 'audio/wav', 'Content-Length': wav48k.length });
    res.end(wav48k);
    return;
  }
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(`<!doctype html><html><head><title>Mock TINE Tab</title></head>
    <body><h1>Mock TINE Tab Audio</h1>
    <audio id="player" src="/audio.wav" preload="auto" controls></audio>
    <script>
      const p = document.getElementById('player');
    </script></body></html>`);
});
await new Promise((r) => mockTabServer.listen(0, '127.0.0.1', r));
const mockTabPort = mockTabServer.address().port;
const mockTabUrl = `http://127.0.0.1:${mockTabPort}/`;

const userDataDir = path.join(ROOT, '.tmp-chrome-tab');
fs.mkdirSync(userDataDir, { recursive: true });

// Headless Chrome with auto-select-tab-capture-source-by-title for automated getDisplayMedia Tab Audio verification
const chrome = spawn(
  CHROME_PATH,
  [
    '--window-position=-2400,-2400',
    '--window-size=1280,800',
    '--remote-debugging-port=9236',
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
      const ver = await (await fetch('http://127.0.0.1:9236/json/version')).json();
      const pages = await (await fetch('http://127.0.0.1:9236/json')).json();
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
  const pagesAfter = await (await fetch('http://127.0.0.1:9236/json')).json();
  const mockPage = pagesAfter.find((p) => p.id === targetId || p.url.startsWith(mockTabUrl));
  assert.ok(mockPage?.webSocketDebuggerUrl, 'Mock TINE Tab did not open via Target.createTarget');

  const tab1 = await connectCdp(mockPage.webSocketDebuggerUrl);
  await tab1.call('Page.enable');
  await tab1.call('Runtime.enable');
  const tab2 = await connectCdp(copilotWsUrl);
  await tab2.call('Page.enable');
  await tab2.call('Runtime.enable');
  browserCdp.ws.close();

  // Click START CALL in Copilot Tab 2 (Tab Audio mode is default)
  await tab2.call('Runtime.evaluate', {
    expression: `document.querySelector('[data-testid="start-call-btn"]').click()`,
  });
  await new Promise((r) => setTimeout(r, 1400));

  // Reset & start Tab 1 audio cleanly once Tab Audio capture + WS pipeline is armed
  await tab1.call('Runtime.evaluate', {
    expression: `(() => { const p = document.getElementById('player'); p.currentTime = 0; return p.play(); })()`,
  });

  // Poll Tab 2 DOM for real Tab Audio capture -> Flux EndOfTurn -> Miami + $2,400 + SAY THIS
  let dom = null;
  for (let i = 0; i < 110; i++) {
    await new Promise((r) => setTimeout(r, 500));
    const r = await tab2.call('Runtime.evaluate', {
      returnByValue: true,
      expression: `({
        statusText: document.body.innerText.slice(0, 180),
        transcript: document.querySelector('[data-testid="live-transcript"]')?.innerText || '',
        deadWarning: document.querySelector('[data-testid="dead-area-warning"]')?.innerText || '',
        rateBadge: document.querySelector('[data-testid="rate-badge"]')?.innerText || '',
        sayThis: document.querySelector('[data-testid="say-this-text"]')?.innerText || '',
        latency: document.querySelector('[data-testid="latency-readout"]')?.innerText || '',
        audioLost: document.querySelector('[data-testid="audio-lost-banner"]')?.innerText || ''
      })`,
    });
    dom = r.result.value;
    if (/miami/i.test(dom.transcript) && /DEAD AREA WARNING/i.test(dom.deadWarning) && dom.rateBadge.includes('$2.40/mi')) {
      break;
    }
  }

  console.log('CHROME_TAB_AUDIO_DOM:', JSON.stringify(dom));
  assert.match(dom.statusText, /LIVE \(TINE TAB\)/i, 'Must stay in TINE Tab Audio mode');
  assert.match(dom.transcript, /miami/i, 'Tab Audio must transcribe Miami from Tab 1');
  assert.match(dom.deadWarning, /DEAD AREA WARNING.*Miami/i);
  assert.match(dom.rateBadge, /\$2\.40\/mi/);
  assert.ok(dom.sayThis.length > 20);

  // Test AUDIO LOST loud banner + automatic WebSocket reconnect when connection drops mid-call
  await tab2.call('Runtime.evaluate', {
    expression: `(() => {
      // Simulate real mid-call WebSocket drop by hooking active WS or closing Tab 1
      window.__origWebSocket = window.WebSocket;
    })()`,
  });
  // Force-close active server WS connections to simulate real ISP drop mid-call
  for (const client of app.websocketServer.clients) {
    client.terminate();
  }
  let sawAudioLost = false;
  let sawReconnected = false;
  for (let i = 0; i < 20; i++) {
    await new Promise((r) => setTimeout(r, 250));
    const r = await tab2.call('Runtime.evaluate', {
      returnByValue: true,
      expression: `({
        audioLost: document.querySelector('[data-testid="audio-lost-banner"]')?.innerText || '',
        bodyTop: document.body.innerText.slice(0, 220)
      })`,
    });
    const st = r.result.value;
    if (/AUDIO LOST/i.test(st.audioLost)) sawAudioLost = true;
    if (sawAudioLost && st.audioLost === '' && /LIVE \(TINE TAB\)/i.test(st.bodyTop)) {
      sawReconnected = true;
      break;
    }
  }
  console.log('CHROME_TAB_AUDIO_LOST_TEST:', JSON.stringify({ sawAudioLost, sawReconnected }));
  assert.equal(sawAudioLost, true, 'Must loudly display AUDIO LOST — reconnecting... on mid-call drop');
  assert.equal(sawReconnected, true, 'Must auto-reconnect and clear AUDIO LOST banner');

  tab2.ws.close();
  console.log('PASS: REAL CHROME TAB AUDIO (getDisplayMedia 48kHz -> 16kHz -> Deepgram -> DOM) + AUTO-RECOVERY');
} finally {
  chrome.kill('SIGKILL');
  mockTabServer.close();
  await app.close();
  fs.writeFileSync(callsFile, origCalls, 'utf-8');
  fs.writeFileSync(cbFile, origCb, 'utf-8');
  await new Promise((r) => setTimeout(r, 400));
  try { fs.rmSync(userDataDir, { recursive: true, force: true }); } catch {}
}

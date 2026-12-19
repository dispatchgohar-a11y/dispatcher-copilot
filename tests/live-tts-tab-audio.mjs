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

const userDataDir = path.join(ROOT, '.tmp-chrome-tts-live');
fs.mkdirSync(userDataDir, { recursive: true });

const chrome = spawn(
  CHROME_PATH,
  [
    '--window-position=-2400,-2400',
    '--window-size=1280,900',
    '--remote-debugging-port=9245',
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

try {
  let copilotWsUrl = null;
  let browserWsUrl = null;
  for (let i = 0; i < 40; i++) {
    try {
      const ver = await (await fetch('http://127.0.0.1:9245/json/version')).json();
      const pages = await (await fetch('http://127.0.0.1:9245/json')).json();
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

  const browserCdp = await connectCdp(browserWsUrl);
  const { targetId } = await browserCdp.call('Target.createTarget', { url: mockTabUrl });
  await new Promise((r) => setTimeout(r, 800));
  const pagesAfter = await (await fetch('http://127.0.0.1:9245/json')).json();
  const mockPage = pagesAfter.find((p) => p.id === targetId || p.url.startsWith(mockTabUrl));
  assert.ok(mockPage?.webSocketDebuggerUrl, 'Mock TINE Tab did not open');

  const tab1 = await connectCdp(mockPage.webSocketDebuggerUrl);
  await tab1.call('Page.enable');
  await tab1.call('Runtime.enable');
  const tab2 = await connectCdp(copilotWsUrl);
  await tab2.call('Page.enable');
  await tab2.call('Runtime.enable');
  browserCdp.ws.close();

  // Verify idle headphone hint
  const idleHint = (
    await tab2.call('Runtime.evaluate', {
      returnByValue: true,
      expression: `document.querySelector('[data-testid="headphone-hint"]')?.innerText || ''`,
    })
  ).result.value;
  assert.equal(idleHint.trim(), 'Headphones pehno — copilot ki awaaz sirf tumko aayegi, broker ko nahi.');

  // Instrument speechSynthesis & WebSocket in Tab 2 before starting call to measure <300ms TTS trigger & barge-in
  await tab2.call('Page.addScriptToEvaluateOnNewDocument', {
    source: `(() => {
      window.__ttsLog = [];
      window.__ttsCancelCount = 0;
      window.__wsDirectiveTs = [];
      const synth = window.speechSynthesis;
      const origSpeak = synth.speak.bind(synth);
      const origCancel = synth.cancel.bind(synth);
      synth.speak = (u) => {
        window.__ttsLog.push({
          ts: performance.now(),
          text: u.text,
          rate: u.rate,
          lang: u.lang,
          voice: u.voice ? u.voice.name : null,
        });
        return origSpeak(u);
      };
      synth.cancel = () => {
        window.__ttsCancelCount += 1;
        return origCancel();
      };
      const OrigWS = window.WebSocket;
      window.WebSocket = class extends OrigWS {
        constructor(url, protocols) {
          super(url, protocols);
          this.addEventListener('message', (ev) => {
            try {
              const d = JSON.parse(ev.data);
              if (d.type === 'directive' && d.directive && !d.directive.streaming) {
                window.__wsDirectiveTs.push({ ts: performance.now(), say: d.directive.say_this, turn: d.directive.turn_index });
              }
            } catch {}
          });
        }
      };
    })()`,
  });
  await tab2.call('Page.reload', { ignoreCache: true });
  await new Promise((r) => setTimeout(r, 900));

  await tab1.call('Runtime.evaluate', { awaitPromise: true, expression: `window.ensureAudio()` });
  await new Promise((r) => setTimeout(r, 400));

  // Track binary PCM chunks sent by Tab 2 to verify Tab 1 isolation (zero Tab 2 audio captured)
  await tab2.call('Runtime.evaluate', {
    userGesture: true,
    expression: `(() => {
      const origGetDisp = navigator.mediaDevices.getDisplayMedia.bind(navigator.mediaDevices);
      navigator.mediaDevices.getDisplayMedia = async (c) => {
        const s = await origGetDisp(c);
        window.__capturedTracks = s.getAudioTracks().map((t) => ({ label: t.label, id: t.id, muted: t.muted }));
        return s;
      };
      document.querySelector('[data-testid="start-call-btn"]').click();
    })()`,
  });
  await new Promise((r) => setTimeout(r, 1400));

  // Verify Live Screen elements: Headphone hint, 44x44 Mute toggle default ON
  const liveUiCheck = (
    await tab2.call('Runtime.evaluate', {
      returnByValue: true,
      expression: `(() => {
        const muteBtn = document.querySelector('[data-testid="tts-mute-btn"]');
        const replayBtn = document.querySelector('[data-testid="tts-replay-btn"]');
        const hint = document.querySelector('[data-testid="headphone-hint-live"]')?.innerText || '';
        const mr = muteBtn.getBoundingClientRect();
        const rr = replayBtn.getBoundingClientRect();
        return {
          muteText: muteBtn.innerText,
          mutePressed: muteBtn.getAttribute('aria-pressed'),
          muteW: mr.width,
          muteH: mr.height,
          replayW: rr.width,
          replayH: rr.height,
          hint,
          tracks: window.__capturedTracks || [],
        };
      })()`,
    })
  ).result.value;

  console.log('TTS_LIVE_UI_CHECK:', JSON.stringify(liveUiCheck));
  assert.match(liveUiCheck.muteText, /Voice ON|Speaking/i);
  assert.equal(liveUiCheck.mutePressed, 'false');
  assert.ok(liveUiCheck.muteH >= 44 && liveUiCheck.replayH >= 44, 'Buttons must be >= 44px touch targets');
  assert.equal(liveUiCheck.hint.trim(), 'Headphones pehno — copilot ki awaaz sirf tumko aayegi, broker ko nahi.');
  assert.equal(liveUiCheck.tracks.length, 1);
  assert.match(liveUiCheck.tracks[0].label, /Tab audio/i, 'Only Tab 1 audio track may be captured');

  // Play Turn 1 (Mike) in Tab 1 & wait for Turn 1 directive commit
  const prevLat = (
    await tab2.call('Runtime.evaluate', {
      returnByValue: true,
      expression: `document.querySelector('[data-testid="latency-readout"]')?.innerText || ''`,
    })
  ).result.value;

  await tab1.call('Runtime.evaluate', {
    awaitPromise: true,
    returnByValue: true,
    userGesture: true,
    expression: `window.playFile('mike_turn1.wav')`,
  });

  const w0 = Date.now();
  let turn1Committed = false;
  while (Date.now() - w0 < 26000) {
    const lat = (
      await tab2.call('Runtime.evaluate', {
        returnByValue: true,
        expression: `document.querySelector('[data-testid="latency-readout"]')?.innerText || ''`,
      })
    ).result.value;
    if (lat && lat !== prevLat && /\((?:model|manual|timeout)\)/.test(lat)) {
      turn1Committed = true;
      break;
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  assert.ok(turn1Committed, 'Turn 1 Flux EndOfTurn must commit within 26s');
  await new Promise((r) => setTimeout(r, 200));

  // Verify TTS spoke greeting + Turn 1 within < 300ms and spoke formatted SAY THIS only
  const ttsAfterTurn1 = (
    await tab2.call('Runtime.evaluate', {
      returnByValue: true,
      expression: `({ ttsLog: window.__ttsLog, wsDir: window.__wsDirectiveTs, cancels: window.__ttsCancelCount })`,
    })
  ).result.value;

  console.log('TTS_AFTER_TURN1:', JSON.stringify(ttsAfterTurn1));
  assert.ok(ttsAfterTurn1.ttsLog.length >= 2, 'Expected greeting + Turn 1 SAY THIS spoken');
  const lastSpoken = ttsAfterTurn1.ttsLog[ttsAfterTurn1.ttsLog.length - 1];
  const lastDir = ttsAfterTurn1.wsDir[ttsAfterTurn1.wsDir.length - 1];
  const speakDelayMs = lastSpoken.ts - lastDir.ts;
  console.log('TTS_SPEAK_DELAY_MS:', Math.round(speakDelayMs));
  assert.ok(speakDelayMs >= -5 && speakDelayMs < 300, `TTS delay ${speakDelayMs}ms exceeded 300ms!`);
  assert.ok(Math.abs(lastSpoken.rate - 0.9) < 0.01, `Expected TTS rate ~0.9, got ${lastSpoken.rate}`);
  assert.match(lastSpoken.lang, /^en-US$/i);
  assert.match(lastSpoken.text, /eleven hundred dollars|hundred dollars/i, 'Numbers must be formatted naturally');
  assert.doesNotMatch(lastSpoken.text, /WHY:|Next likely|Headphones/i, 'Must NEVER speak WHY/predictions/hints');

  // Test Broker Barge-In: wait for Turn 2 Flux EndOfTurn cleanly before Muting so it cannot race type-in fallback
  const cancelsBeforeBargeIn = ttsAfterTurn1.cancels;
  const dirCountBeforeTurn2 = ttsAfterTurn1.wsDir.length;
  await tab1.call('Runtime.evaluate', {
    awaitPromise: true,
    returnByValue: true,
    userGesture: true,
    expression: `window.playFile('mike_turn2.wav')`,
  });
  for (let i = 0; i < 40; i++) {
    await new Promise((r) => setTimeout(r, 250));
    const curDirs = (
      await tab2.call('Runtime.evaluate', { returnByValue: true, expression: `window.__wsDirectiveTs.length` })
    ).result.value;
    if (curDirs > dirCountBeforeTurn2) break;
  }
  const cancelsAfterBargeIn = (
    await tab2.call('Runtime.evaluate', { returnByValue: true, expression: `window.__ttsCancelCount` })
  ).result.value;
  assert.ok(cancelsAfterBargeIn > cancelsBeforeBargeIn, 'Broker speech barge-in must cancel active TTS');

  // Test Mute Toggle + persistence across reload + zero freeze
  await tab2.call('Runtime.evaluate', {
    expression: `document.querySelector('[data-testid="tts-mute-btn"]').click()`,
  });
  await new Promise((r) => setTimeout(r, 200));
  const countWhenMuted = (
    await tab2.call('Runtime.evaluate', { returnByValue: true, expression: `window.__ttsLog.length` })
  ).result.value;

  // Send fallback turn while Muted -> UI updates normally, NO TTS fires
  await tab2.call('Runtime.evaluate', {
    expression: `(() => {
      const inp = document.querySelector('[data-testid="type-in-fallback"]');
      const nativeSet = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      nativeSet.call(inp, 'Fourteen hundred, lets do it. What is your MC?');
      inp.dispatchEvent(new Event('input', { bubbles: true }));
      document.querySelector('[data-testid="type-in-submit"]').click();
    })()`,
  });
  await new Promise((r) => setTimeout(r, 500));
  const mutedStateCheck = (
    await tab2.call('Runtime.evaluate', {
      returnByValue: true,
      expression: `({
        ttsCount: window.__ttsLog.length,
        sayThis: document.querySelector('[data-testid="say-this-text"]')?.innerText || '',
        storedMuted: localStorage.getItem('copilot_tts_muted_v1'),
        muteBtnText: document.querySelector('[data-testid="tts-mute-btn"]')?.innerText || ''
      })`,
    })
  ).result.value;

  assert.equal(mutedStateCheck.ttsCount, countWhenMuted, 'Muted mode must suppress automatic TTS');
  assert.match(mutedStateCheck.sayThis, /\$1,400/, 'Call must keep advancing cleanly when Muted');
  assert.equal(mutedStateCheck.storedMuted, 'true', 'Mute choice must persist in localStorage');
  assert.match(mutedStateCheck.muteBtnText, /Muted/i);

  // Test explicit Replay ("Hear") still speaks formatted SAY THIS
  await tab2.call('Runtime.evaluate', {
    expression: `document.querySelector('[data-testid="tts-replay-btn"]').click()`,
  });
  await new Promise((r) => setTimeout(r, 150));
  const afterReplay = (
    await tab2.call('Runtime.evaluate', {
      returnByValue: true,
      expression: `window.__ttsLog[window.__ttsLog.length - 1]`,
    })
  ).result.value;
  assert.match(afterReplay.text, /fourteen hundred dollars/i);

  // Unmute back so persistence after reload starts unmuted / or verify persistence cleanly across reload
  await tab2.call('Runtime.evaluate', {
    expression: `document.querySelector('[data-testid="end-call-btn"]').click()`,
  });
  await new Promise((r) => setTimeout(r, 900));
  await tab2.call('Page.reload', { ignoreCache: true });
  await new Promise((r) => setTimeout(r, 700));
  await tab2.call('Runtime.evaluate', {
    userGesture: true,
    expression: `document.querySelector('[data-testid="start-call-btn"]').click()`,
  });
  await new Promise((r) => setTimeout(r, 1200));
  const persistedMuteText = (
    await tab2.call('Runtime.evaluate', {
      returnByValue: true,
      expression: `document.querySelector('[data-testid="tts-mute-btn"]')?.innerText || ''`,
    })
  ).result.value;
  assert.match(persistedMuteText, /Muted/i, 'Mute state must persist across reload and new call');

  console.log('PASS [LIVE TTS TAB AUDIO]: <300ms TTS trigger, natural phrasing, barge-in cancel, persistent mute, Replay & Tab 1 isolation verified!');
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
  try {
    fs.rmSync(userDataDir, { recursive: true, force: true });
  } catch {}
}
process.exit(0);

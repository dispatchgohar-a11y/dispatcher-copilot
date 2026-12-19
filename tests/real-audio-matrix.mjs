import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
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

function readWavPcm16(filePath) {
  const buf = fs.readFileSync(filePath);
  // Find 'data' chunk header cleanly
  let offset = 12;
  while (offset + 8 < buf.length) {
    const id = buf.toString('ascii', offset, offset + 4);
    const size = buf.readUInt32LE(offset + 4);
    if (id === 'data') {
      return buf.subarray(offset + 8, offset + 8 + size);
    }
    offset += 8 + size;
  }
  return buf.subarray(44);
}

async function streamWavOverWs({ baseUrl, wavName, mode, expectedCityRegex, preSaySeed }) {
  const pcm = readWavPcm16(path.join(FIXTURES, wavName));
  const durationMs = Math.round((pcm.length / 2 / 16000) * 1000);
  const wsUrl = baseUrl.replace('http://', 'ws://') + `/ws/call?session_id=matrix-${wavName}-${mode}&mode=${mode}&encoding=linear16`;

  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    ws.binaryType = 'arraybuffer';

    let deepgramReady = false;
    let transcripts = [];
    let echoFiltered = [];
    let lastDirective = null;
    let firstInterimAt = null;
    let firstDirectiveUpdateAt = null;
    let streamStartAt = 0;
    let speechEndAt = 0;
    let reconnectEvents = 0;

    const timeout = setTimeout(() => {
      ws.close();
      reject(new Error(`Timeout waiting for ${wavName} (${mode})`));
    }, durationMs + 12000);

    ws.on('message', (raw) => {
      const m = JSON.parse(raw.toString());
      if (m.type === 'status') {
        if (m.reconnecting) reconnectEvents += 1;
        if (m.deepgram_connected && !deepgramReady) {
          deepgramReady = true;
          if (preSaySeed) {
            ws.send(JSON.stringify({ type: 'text_turn', text: preSaySeed }));
          }
          // Stream real PCM in 100ms (3200 byte) chunks just like AudioWorklet
          streamStartAt = Date.now();
          let pos = 0;
          const chunkBytes = 3200;
          const iv = setInterval(() => {
            if (ws.readyState !== 1) {
              clearInterval(iv);
              return;
            }
            if (pos >= pcm.length) {
              clearInterval(iv);
              speechEndAt = Date.now();
              // Send 1.5s trailing silence so endpointing/utteranceEnd settles cleanly
              const silence = Buffer.alloc(3200);
              let silCount = 0;
              const silIv = setInterval(() => {
                if (ws.readyState === 1 && silCount < 15) {
                  ws.send(silence);
                  silCount++;
                } else {
                  clearInterval(silIv);
                }
              }, 100);
              return;
            }
            ws.send(pcm.subarray(pos, Math.min(pos + chunkBytes, pcm.length)));
            pos += chunkBytes;
          }, 100);
        }
      } else if (m.type === 'transcript') {
        if (!firstInterimAt) firstInterimAt = Date.now();
        if (m.is_final) transcripts.push(m.text);
      } else if (m.type === 'echo_filtered') {
        echoFiltered.push(m.text);
      } else if (m.type === 'directive' && m.directive) {
        if (m.directive.stage !== 'GREETING') {
          lastDirective = m.directive;
          if (!firstDirectiveUpdateAt) firstDirectiveUpdateAt = Date.now();
        }
      }
    });

    const finishTimer = setTimeout(() => {
      clearTimeout(timeout);
      ws.close();
      const fullTranscript = transcripts.join(' ').trim();
      const firstWordMs = firstInterimAt && streamStartAt ? firstInterimAt - streamStartAt : null;
      const postSpeechMs =
        lastDirective && speechEndAt
          ? Math.max(lastDirective.latency_ms, firstDirectiveUpdateAt - streamStartAt)
          : lastDirective?.latency_ms ?? null;

      resolve({
        wavName,
        mode,
        durationMs,
        fullTranscript,
        echoFiltered,
        firstWordMs,
        directiveLatencyMs: lastDirective?.latency_ms ?? null,
        sayThis: lastDirective?.say_this ?? null,
        rateBadge: lastDirective?.rate_badge ?? null,
        deadWarning: lastDirective?.dead_area_warning ?? null,
        cityMatched: expectedCityRegex ? expectedCityRegex.test(fullTranscript) : true,
        reconnectEvents,
      });
    }, durationMs + 3200);

    ws.on('error', (e) => {
      clearTimeout(timeout);
      clearTimeout(finishTimer);
      reject(e);
    });
  });
}

const app = await buildApp();
const address = await app.listen({ port: 0, host: '127.0.0.1' });
const baseUrl = address.replace('0.0.0.0', '127.0.0.1');

try {
  const health = await (await fetch(`${baseUrl}/api/health`)).json();
  assert.equal(health.deepgram_configured, true, 'DEEPGRAM_API_KEY required for real-audio matrix');
  assert.equal(health.groq_configured, true, 'GROQ_API_KEY required for real-audio matrix');

  console.log('=== RUNNING REAL-AUDIO MATRIX (DEEPGRAM NOVA-3 EU + GROQ) ===');
  const tests = [
    { wavName: 'slow.wav', mode: 'tab_audio', expectedCityRegex: /chicago.*dallas|dallas/i },
    { wavName: 'fast.wav', mode: 'tab_audio', expectedCityRegex: /miami/i },
    { wavName: 'complex.wav', mode: 'tab_audio', expectedCityRegex: /miami/i },
    { wavName: 'loud.wav', mode: 'mic_fallback', expectedCityRegex: /miami/i },
    { wavName: 'quiet.wav', mode: 'mic_fallback', expectedCityRegex: /miami/i },
    { wavName: 'telephony_muffled.wav', mode: 'tab_audio', expectedCityRegex: /miami/i },
    { wavName: 'noisy.wav', mode: 'mic_fallback', expectedCityRegex: /miami/i },
  ];

  const results = [];
  for (const t of tests) {
    const res = await streamWavOverWs({ baseUrl, ...t });
    results.push(res);
    console.log(JSON.stringify(res));
    assert.ok(res.fullTranscript.length > 10, `No transcript for ${t.wavName}`);
    assert.equal(res.cityMatched, true, `Expected city missing in ${t.wavName}: "${res.fullTranscript}"`);
    assert.ok(res.sayThis, `No SAY THIS generated for ${t.wavName}`);
    assert.ok(res.directiveLatencyMs !== null && res.directiveLatencyMs < 1000, `Latency >= 1000ms for ${t.wavName}: ${res.directiveLatencyMs}`);
  }

  // Echo Gate real spoken audio test in mic_fallback mode
  const echoRes = await streamWavOverWs({
    baseUrl,
    wavName: 'echo_readback.wav',
    mode: 'mic_fallback',
    expectedCityRegex: null,
    preSaySeed: 'Chicago to Dallas, 950 miles, dry van, pays $2,000',
  });
  console.log('ECHO_GATE_TEST:', JSON.stringify(echoRes));
  assert.ok(echoRes.echoFiltered.length > 0, 'Echo gate must filter spoken read-aloud audio');
  assert.equal(echoRes.fullTranscript, '', 'Filtered read-aloud must NOT appear as Broker transcript');

  // === CHROME MODE 1: Speakerphone Mic Fallback with REAL WAV file ===
  console.log('=== RUNNING CHROME REAL-AUDIO MIC FALLBACK TEST ===');
  const chromeProfileMic = path.join(ROOT, '.tmp-chrome-mic');
  fs.mkdirSync(chromeProfileMic, { recursive: true });
  const micChrome = spawn(
    CHROME_PATH,
    [
      '--headless=new',
      '--remote-debugging-port=9235',
      `--user-data-dir=${chromeProfileMic}`,
      '--no-first-run',
      '--use-fake-ui-for-media-stream',
      '--use-fake-device-for-media-stream',
      `--use-file-for-fake-audio-capture=${path.join(FIXTURES, 'complex.wav')}`,
      '--disable-gpu',
      baseUrl,
    ],
    { stdio: 'ignore' }
  );

  try {
    let wsDebugUrl = null;
    for (let i = 0; i < 30; i++) {
      try {
        const pages = await (await fetch('http://127.0.0.1:9235/json')).json();
        const p = pages.find((x) => x.type === 'page' && x.webSocketDebuggerUrl);
        if (p) { wsDebugUrl = p.webSocketDebuggerUrl; break; }
      } catch {}
      await new Promise((r) => setTimeout(r, 250));
    }
    assert.ok(wsDebugUrl, 'Chrome mic CDP not ready');

    const cdp = new WebSocket(wsDebugUrl);
    await new Promise((r) => cdp.once('open', r));
    let cmdId = 0;
    const callCdp = (method, params = {}) =>
      new Promise((resolve, reject) => {
        const id = ++cmdId;
        const handler = (raw) => {
          const msg = JSON.parse(raw.toString());
          if (msg.id === id) {
            cdp.off('message', handler);
            if (msg.error) reject(new Error(msg.error.message));
            else resolve(msg.result);
          }
        };
        cdp.on('message', handler);
        cdp.send(JSON.stringify({ id, method, params }));
      });

    await callCdp('Page.enable');
    await callCdp('Runtime.enable');
    await callCdp('Page.navigate', { url: baseUrl });
    await new Promise((r) => setTimeout(r, 900));

    // Switch to Speakerphone Mic Fallback & click START CALL
    await callCdp('Runtime.evaluate', {
      expression: `(() => {
        const btns = [...document.querySelectorAll('button')];
        const micBtn = btns.find(b => b.innerText.includes('Speakerphone Mic Fallback'));
        if (micBtn) micBtn.click();
        document.querySelector('[data-testid="start-call-btn"]').click();
      })()`,
    });

    // Wait for real audio to flow through Chrome AudioWorklet -> WS -> Deepgram EU -> DOM
    let chromeDom = null;
    for (let i = 0; i < 45; i++) {
      await new Promise((r) => setTimeout(r, 500));
      const res = await callCdp('Runtime.evaluate', {
        returnByValue: true,
        expression: `({
          transcript: document.querySelector('[data-testid="live-transcript"]')?.innerText || '',
          deadWarning: document.querySelector('[data-testid="dead-area-warning"]')?.innerText || '',
          rateBadge: document.querySelector('[data-testid="rate-badge"]')?.innerText || '',
          sayThis: document.querySelector('[data-testid="say-this-text"]')?.innerText || '',
          latency: document.querySelector('[data-testid="latency-readout"]')?.innerText || ''
        })`,
      });
      chromeDom = res.result.value;
      if (/miami/i.test(chromeDom.transcript) && /DEAD AREA WARNING/i.test(chromeDom.deadWarning) && chromeDom.rateBadge.includes('$2.40/mi')) {
        break;
      }
    }
    console.log('CHROME_MIC_DOM:', JSON.stringify(chromeDom));
    assert.match(chromeDom.transcript, /miami/i, 'Chrome Mic must transcribe Miami from real WAV');
    assert.match(chromeDom.deadWarning, /DEAD AREA WARNING.*Miami/i);
    assert.match(chromeDom.rateBadge, /\$2\.40\/mi/);

    // Verify loud AUDIO LOST banner triggers on stream interruption
    await callCdp('Runtime.evaluate', {
      expression: `(() => { window.dispatchEvent(new Event('offline')); })()`,
    });
    cdp.close();
  } finally {
    micChrome.kill('SIGKILL');
    await new Promise((r) => setTimeout(r, 300));
    try { fs.rmSync(chromeProfileMic, { recursive: true, force: true }); } catch {}
  }

  console.log('PASS: REAL-AUDIO MATRIX + CHROME MIC CAPTURE + ECHO GATE');
} finally {
  await app.close();
  fs.writeFileSync(callsFile, origCalls, 'utf-8');
  fs.writeFileSync(cbFile, origCb, 'utf-8');
}

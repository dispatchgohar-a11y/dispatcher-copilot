import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket from '../server/node_modules/ws/index.js';
import { buildApp } from '../server/dist/index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const FIXTURES = path.join(__dirname, 'audio_fixtures');
const DATA_DIR = path.join(ROOT, 'data');

const callsFile = path.join(DATA_DIR, 'calls-history.json');
const cbFile = path.join(DATA_DIR, 'callbacks.json');
const origCalls = fs.readFileSync(callsFile, 'utf-8');
const origCb = fs.readFileSync(cbFile, 'utf-8');

function readWavPcm16(filePath) {
  const buf = fs.readFileSync(filePath);
  let offset = 12;
  while (offset + 8 < buf.length) {
    const id = buf.toString('ascii', offset, offset + 4);
    const size = buf.readUInt32LE(offset + 4);
    if (id === 'data') return buf.subarray(offset + 8, offset + 8 + size);
    offset += 8 + size;
  }
  return buf.subarray(44);
}

async function runContinuousStream({ baseUrl, mode, durationSeconds }) {
  const basePcm = readWavPcm16(path.join(FIXTURES, 'cont_base.wav'));
  const targetBytes = durationSeconds * 16000 * 2;
  const wsUrl =
    baseUrl.replace('http://', 'ws://') +
    `/ws/call?session_id=endurance-${mode}-${durationSeconds}s&mode=${mode}&encoding=linear16`;

  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    ws.binaryType = 'arraybuffer';

    let deepgramConnected = false;
    let totalSentBytes = 0;
    let srcOffset = 0;
    let transcriptEvents = 0;
    let finalTurns = 0;
    let directiveUpdates = 0;
    let maxLatencyMs = 0;
    let maxGapBetweenTranscriptsMs = 0;
    let lastTranscriptAt = 0;
    let streamStartedAt = 0;
    let miamiCount = 0;
    let dallasCount = 0;
    let reconnectCount = 0;
    let intervalHandle = null;

    ws.on('message', (raw) => {
      const now = Date.now();
      const m = JSON.parse(raw.toString());
      if (m.type === 'status') {
        if (m.reconnecting) reconnectCount += 1;
        if (m.deepgram_connected && !deepgramConnected) {
          deepgramConnected = true;
          streamStartedAt = now;
          lastTranscriptAt = now;

          intervalHandle = setInterval(() => {
            if (ws.readyState !== 1) return;
            if (totalSentBytes >= targetBytes) {
              clearInterval(intervalHandle);
              setTimeout(() => {
                ws.close();
                resolve({
                  mode,
                  durationSeconds,
                  actualElapsedSec: Math.round((Date.now() - streamStartedAt) / 1000),
                  transcriptEvents,
                  finalTurns,
                  directiveUpdates,
                  maxLatencyMs,
                  maxGapBetweenTranscriptsMs,
                  miamiCount,
                  dallasCount,
                  reconnectCount,
                });
              }, 1500);
              return;
            }

            // Pull exact 3200 bytes (100ms) seamlessly looping basePcm with ZERO silence
            const chunk = Buffer.alloc(3200);
            let filled = 0;
            while (filled < 3200) {
              const avail = Math.min(3200 - filled, basePcm.length - srcOffset);
              basePcm.copy(chunk, filled, srcOffset, srcOffset + avail);
              filled += avail;
              srcOffset = (srcOffset + avail) % basePcm.length;
            }
            ws.send(chunk);
            totalSentBytes += 3200;
          }, 100);
        }
      } else if (m.type === 'transcript') {
        transcriptEvents += 1;
        if (m.is_final) finalTurns += 1;
        const gap = now - lastTranscriptAt;
        if (gap > maxGapBetweenTranscriptsMs) maxGapBetweenTranscriptsMs = gap;
        lastTranscriptAt = now;
        if (/miami/i.test(m.text)) miamiCount += 1;
        if (/dallas/i.test(m.text)) dallasCount += 1;
      } else if (m.type === 'directive' && m.directive && m.directive.stage !== 'GREETING') {
        directiveUpdates += 1;
        if (m.directive.latency_ms > maxLatencyMs) maxLatencyMs = m.directive.latency_ms;
      }
    });

    ws.on('error', (err) => {
      if (intervalHandle) clearInterval(intervalHandle);
      reject(err);
    });
  });
}

const app = await buildApp();
const address = await app.listen({ port: 0, host: '127.0.0.1' });
const baseUrl = address.replace('0.0.0.0', '127.0.0.1');

try {
  console.log('=== STARTING 5-MIN TAB AUDIO + 3-MIN MIC FALLBACK CONTINUOUS ENDURANCE ===');
  const [tab5m, mic3m] = await Promise.all([
    runContinuousStream({ baseUrl, mode: 'tab_audio', durationSeconds: 300 }),
    runContinuousStream({ baseUrl, mode: 'mic_fallback', durationSeconds: 180 }),
  ]);

  console.log('TAB_AUDIO_5MIN_RESULT:', JSON.stringify(tab5m));
  console.log('MIC_FALLBACK_3MIN_RESULT:', JSON.stringify(mic3m));

  // Verify Acceptance Criteria C (Semantic Flux turns every ~28s during zero-pause monologues):
  assert.ok(tab5m.transcriptEvents >= 100, '5-min tab audio must stream transcripts continuously');
  assert.ok(tab5m.directiveUpdates >= 8, '5-min tab audio must update SAY THIS continuously');
  assert.ok(tab5m.maxLatencyMs < 1000, `Max latency exceeded 1s: ${tab5m.maxLatencyMs}`);
  assert.ok(tab5m.miamiCount > 0 && tab5m.dallasCount > 0, 'Cities must transcribe during 5-min non-stop talk');
  assert.equal(tab5m.reconnectCount, 0, '5-min tab audio stream must stay alive with 0 drops');

  assert.ok(mic3m.transcriptEvents >= 60, '3-min mic fallback must stream transcripts continuously');
  assert.ok(mic3m.directiveUpdates >= 5, '3-min mic fallback must update SAY THIS continuously');
  assert.ok(mic3m.maxLatencyMs < 1000, `Max mic latency exceeded 1s: ${mic3m.maxLatencyMs}`);
  assert.ok(mic3m.miamiCount > 0 && mic3m.dallasCount > 0);
  assert.equal(mic3m.reconnectCount, 0, '3-min mic stream must stay alive with 0 drops');

  console.log('PASS: 5-MIN CONTINUOUS TAB AUDIO + 3-MIN CONTINUOUS MIC MODE');
} finally {
  await app.close();
  fs.writeFileSync(callsFile, origCalls, 'utf-8');
  fs.writeFileSync(cbFile, origCb, 'utf-8');
}

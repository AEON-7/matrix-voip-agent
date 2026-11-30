// Measures what MAC_ASR_EARLY_FIRE_MS saves, without a call: feeds real speech into MacASR's own
// chunk handler at realtime pace (speech, then silence), and times "end of speech" -> last "transcript".
// usage: node scripts/asr-earlyfire-check.mjs WAV [WAV...]      env: MAC_ASR_URL, CHECK_RUNS
// WAVs are resampled to 16 kHz mono by ffmpeg. Also checks that a mid-sentence pause drops the early result.
import { execFileSync } from "node:child_process";
import { MacASR } from "../dist/stt/mac-asr.js";

const URL_ = process.env.MAC_ASR_URL || "http://127.0.0.1:8001/v1"; // set MAC_ASR_URL to your ASR server
const RUNS = parseInt(process.env.CHECK_RUNS || "6", 10);
const CHUNK_MS = 30; // pw-record delivers roughly this much per read at --latency=20ms
const CHUNK_BYTES = (16000 * 2 * CHUNK_MS) / 1000;

function pcm16k(path, seconds) {
  return execFileSync("ffmpeg", ["-v", "error", "-i", path, "-t", String(seconds), "-ac", "1", "-ar", "16000", "-f", "s16le", "-"], { maxBuffer: 1 << 28 });
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Feed speech (optionally with an inserted pause) then silence; returns all transcripts and the delay of the last one. */
async function oneTurn(speech, earlyMs, pauseAtMs = 0) {
  process.env.MAC_ASR_EARLY_FIRE_MS = String(earlyMs); // read when the instance is constructed
  const asr = new MacASR(URL_, "check", "unused", "qwen3-asr");
  asr.running = true;
  const events = [];
  asr.on("transcript", (text) => events.push({ text, at: Date.now() }));
  const silence = Buffer.alloc(CHUNK_BYTES);
  const t0 = Date.now();
  let sent = 0;
  const feed = async (buf) => {
    for (let i = 0; i + CHUNK_BYTES <= buf.length; i += CHUNK_BYTES) {
      asr.processAudioChunk(buf.subarray(i, i + CHUNK_BYTES));
      sent += CHUNK_MS;
      const wait = t0 + sent - Date.now();
      if (wait > 0) await sleep(wait);
    }
  };
  if (pauseAtMs > 0) {
    // a pause longer than the early-fire wait but shorter than the end-of-turn rule, then more speech
    const cut = Math.floor((pauseAtMs * 32) / CHUNK_BYTES) * CHUNK_BYTES;
    await feed(speech.subarray(0, cut));
    for (let i = 0; i < Math.ceil(250 / CHUNK_MS); i++) await feed(silence);
    await feed(speech.subarray(cut));
  } else {
    await feed(speech);
  }
  const speechEnd = Date.now();
  for (let i = 0; i < Math.ceil(1500 / CHUNK_MS); i++) await feed(silence);
  await sleep(1500);
  asr.running = false;
  const last = events[events.length - 1];
  return { text: events.map((e) => e.text).join(" | "), count: events.length, ms: last ? last.at - speechEnd : -1 };
}

const med = (a) => [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)];
const wavs = process.argv.slice(2);
if (!wavs.length) { console.error("give at least one wav"); process.exit(2); }
let fail = 0;
for (const wav of wavs) {
  const name = wav.split("/").pop();
  for (const secs of [2, 5, 10]) {
    const speech = pcm16k(wav, secs);
    const row = {};
    for (const early of [0, 150]) {
      const ms = []; let text = ""; let count = 0;
      for (let i = 0; i < RUNS; i++) {
        const r = await oneTurn(speech, early);
        if (r.count === 0) { fail++; continue; }
        ms.push(r.ms); text = r.text; count = r.count;
      }
      row[early] = { ms, text, count };
    }
    const same = row[0].text === row[150].text;
    console.log(
      `${name} ${secs}s (${row[0].count} utterance(s)): end of speech -> transcript  classic median ${med(row[0].ms)}ms (${Math.min(...row[0].ms)}-${Math.max(...row[0].ms)})  ` +
        `early-fire median ${med(row[150].ms)}ms (${Math.min(...row[150].ms)}-${Math.max(...row[150].ms)})  saved ${med(row[0].ms) - med(row[150].ms)}ms  same text: ${same}`
    );
    if (!same) console.log(`   classic: ${JSON.stringify(row[0].text)}\n   early:   ${JSON.stringify(row[150].text)}`);
  }
  // an inserted mid-sentence pause must not change what is transcribed
  const speech = pcm16k(wav, 6);
  const whole = await oneTurn(speech, 0, 3000);
  const paused = await oneTurn(speech, 150, 3000);
  const ok = paused.count > 0 && paused.count === whole.count && paused.text === whole.text;
  if (!ok) fail++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name} pause case: same transcripts as classic (${whole.count} vs ${paused.count}): ${JSON.stringify(paused.text.slice(0, 90))}`);
  if (!ok) console.log(`   classic: ${JSON.stringify(whole.text)}\n   early:   ${JSON.stringify(paused.text)}`);
}
console.log(fail ? `${fail} problem(s)` : "all cases ok");
process.exit(fail ? 1 : 0);

// TTS speed probe (time to first audio, real-time factor), streamed PCM.
//   node scripts/tts-bench.mjs TTS_BASE ROUNDS OUT.json [LABEL]      (TTS_BASE for example http://127.0.0.1:8002/v1)
// The clone case needs a voice the server knows: BENCH_CLONE_VOICE (default "narrator") and
// BENCH_CLONE_REF, the reference clip's path as the TTS server sees it (default /voices/narrator.wav).
// Optional face load at the same time: FACE_LOAD=http://127.0.0.1:8720 pushes
// speech-like PCM in real time to the face server (v3 path) and reads /video,
// so MuseTalk renders continuously, the way a call does.
import { writeFileSync } from "node:fs";

const [BASE, ROUNDS = "3", OUT = "/tmp/tts-bench.json", LABEL = ""] = process.argv.slice(2);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const TEXTS = [
  "Hmm, let me think.",
  "It looks like rain will move in from the west around noon, so take an umbrella if you head out.",
  "The old lighthouse keeper climbed the spiral stairs every evening, lit the great lamp, and watched the ships slip past the rocks.",
];
const VOICES = {
  design: { model: "qwen3-tts", voice: "cheerful_female", instructions: "A warm, friendly young woman with a clear, gentle voice. Natural, conversational delivery." },
  clone: {
    model: "qwen3-tts-clone",
    voice: process.env.BENCH_CLONE_VOICE || "narrator",
    mode: "voice_clone",
    ref_audio: process.env.BENCH_CLONE_REF || "/voices/narrator.wav",
  },
};

let loadStop = false;
async function faceLoad(face) {
  const ac = new AbortController();
  const view = fetch(`${face}/video`, { signal: ac.signal }).then(async (r) => { for await (const _ of r.body) if (loadStop) break; }).catch(() => {});
  let s = 12345;
  let n = 0;
  while (!loadStop) {
    const utt = `load-${n++}`;
    const t0 = Date.now();
    for (let k = 0; k < 250 && !loadStop; k++) { // 10 s utterances, 40 ms chunks
      const b = Buffer.alloc(1920);
      for (let i = 0; i < 960; i++) {
        s = (s * 1664525 + 1013904223) >>> 0;
        const env = Math.abs(Math.sin((i + k * 960) / 2400)) * 9000;
        b.writeInt16LE(Math.round(((s / 4294967296) * 2 - 1) * env), i * 2);
      }
      await fetch(`${face}/pcm?utt=${utt}&sr=24000`, { method: "POST", body: b }).then((r) => r.arrayBuffer()).catch(() => {});
      await sleep(Math.max(0, t0 + (k + 1) * 40 - Date.now()));
    }
    await fetch(`${face}/end?utt=${utt}`, { method: "POST" }).catch(() => {});
  }
  ac.abort();
  await view;
}

async function one(text, v) {
  const t0 = Date.now();
  const r = await fetch(`${BASE}/audio/speech`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ...v, input: text, stream: true, response_format: "pcm" }),
  });
  if (!r.ok) return { error: r.status };
  let first = null;
  let bytes = 0;
  const gaps = [];
  let last = null;
  for await (const c of r.body) {
    const now = Date.now();
    if (first === null) first = now;
    // starvation: did audio arrive later than realtime playback from the first chunk would need it?
    const playedUntil = first + (bytes / 48);
    if (now > playedUntil && bytes > 0) gaps.push(now - playedUntil);
    bytes += c.length;
    last = now;
  }
  const audioMs = bytes / 48;
  return { ttfa: first - t0, total: last - t0, audioMs: Math.round(audioMs), rtf: +((last - t0) / audioMs).toFixed(3),
    stream_rtf: +((last - first) / Math.max(1, audioMs)).toFixed(3), starveMs: Math.round(gaps.reduce((a, b) => Math.max(a, b), 0)) };
}

const loadP = process.env.FACE_LOAD ? faceLoad(process.env.FACE_LOAD) : null;
if (loadP) await sleep(3000);
const res = [];
for (let r = 0; r < parseInt(ROUNDS, 10); r++) {
  for (const [vn, v] of Object.entries(VOICES)) {
    for (const t of TEXTS) {
      const x = await one(t, v);
      res.push({ voice: vn, chars: t.length, ...x });
      await sleep(300);
    }
  }
}
loadStop = true;
if (loadP) await loadP;
const by = {};
for (const x of res) {
  const k = `${x.voice}/${x.chars}`;
  (by[k] ??= []).push(x);
}
const med = (a) => { const s = [...a].sort((p, q) => p - q); return s[s.length >> 1]; };
const summary = Object.fromEntries(Object.entries(by).map(([k, a]) => [k, { n: a.length, ttfa: med(a.map((x) => x.ttfa)), rtf: med(a.map((x) => x.rtf)), starveMaxMs: Math.max(...a.map((x) => x.starveMs)) }]));
writeFileSync(OUT, JSON.stringify({ label: LABEL, faceLoad: !!loadP, res, summary }, null, 1));
console.log(JSON.stringify({ label: LABEL, faceLoad: !!loadP, summary }));

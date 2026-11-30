// Times one spoken turn end to end with the persona's own settings, without a call:
//   caller audio -> ASR -> LLM (streamed, persona prompt and tools) -> first speakable chunk -> TTS first audio.
// Run from a persona's working directory so its .env is used:
//   cd /path/to/agent-working-directory && node /path/to/matrix-voip-agent/scripts/turn-chain-check.mjs
// Never prints secret values. env: CHAIN_RUNS (default 5), CHAIN_QUESTIONS ("a|b|c")
import { execFileSync } from "node:child_process";
import { loadConfig } from "../dist/config.js";
import { assembleVoicePrompt } from "../dist/voice-pipeline.js";
import { VLLMClient } from "../dist/llm/vllm-client.js";
import { VoxtralTTS } from "../dist/tts/voxtral-tts.js";

const config = loadConfig();
const RUNS = parseInt(process.env.CHAIN_RUNS || "5", 10);
const QUESTIONS = (process.env.CHAIN_QUESTIONS ||
  "Hey, how are you doing today?|What do you think is the most beautiful idea in physics?|Can you tell me what time it is right now?").split("|");
const asrUrl = process.env.MAC_ASR_URL;
const asrModel = process.env.MAC_ASR_MODEL || "qwen3-asr";
const ttsBase = config.voxtral.baseUrl;
const med = (a) => [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)];
const rng = (a) => `${Math.round(Math.min(...a))}-${Math.round(Math.max(...a))}`;

console.log(`persona=${process.env.VOICE_PERSONA || "(main)"} mode=${config.voiceOutput.ttsResponseMode} llm=${config.vllm.baseUrl} model=${process.env.VLLM_VOICE_FAST_MODEL || config.vllm.model}`);
console.log(`asr=${asrUrl} tts=${ttsBase} voice=${config.voxtral.voice} tts_model=${config.voxtral.model} tts_mode=${process.env.VOXTRAL_TTS_MODE || "(design)"}`);
console.log(`sampling: temperature=${process.env.VLLM_TEMPERATURE} top_p=${process.env.VLLM_TOP_P} presence_penalty=${process.env.VLLM_PRESENCE_PENALTY} thinking_mode=${process.env.VLLM_VOICE_THINKING_MODE || "auto"}`);

// The caller's voice: a designed voice from the same TTS server, resampled to what the agent captures (16 kHz mono).
async function callerWav(text) {
  const r = await fetch(`${ttsBase}/audio/speech`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ model: "qwen3-tts", input: text, voice: "caller", instructions: "A relaxed adult man speaking casually on the phone.", response_format: "wav" }),
  });
  if (!r.ok) throw new Error(`caller TTS ${r.status}`);
  const wav = Buffer.from(await r.arrayBuffer());
  return execFileSync("ffmpeg", ["-v", "error", "-i", "pipe:0", "-ac", "1", "-ar", "16000", "-f", "wav", "-"], { input: wav, maxBuffer: 1 << 26 });
}

async function asr(wav) {
  const fd = new FormData();
  fd.append("file", new Blob([new Uint8Array(wav)], { type: "audio/wav" }), "audio.wav");
  fd.append("model", asrModel);
  const t = Date.now();
  const r = await fetch(`${asrUrl}/audio/transcriptions`, { method: "POST", headers: { Authorization: `Bearer ${process.env.MAC_ASR_API_KEY || "x"}` }, body: fd });
  if (!r.ok) throw new Error(`ASR ${r.status}`);
  const j = await r.json();
  return { ms: Date.now() - t, text: (j.text || "").trim() };
}

const assembled = assembleVoicePrompt(config, config.calls.callerName || "caller", false);
// Tools are offered exactly as on a call, but never executed here.
const llm = new VLLMClient(config.vllm.baseUrl, config.vllm.apiKey, config.vllm.model, assembled.systemPrompt);
const tts = new VoxtralTTS(config.voxtral.baseUrl, config.voxtral.voice, config.voxtral.model, config.voxtral.voiceDescription, config.voxtral.voiceStyleField, config.voxtral.language, config.voxtral.voiceStyleTemplate);
console.log(`system prompt ${assembled.systemPrompt.length} chars, tools=[${assembled.tools.map((t) => t.name).join(", ")}]\n`);

async function ttsFirstAudio(text) {
  const t = Date.now();
  const stream = await tts.synthesizeStream(text, { sentenceIndex: 1 });
  let first = -1, bytes = 0;
  for await (const chunk of stream) { if (first < 0) first = Date.now() - t; bytes += chunk.length; }
  const audioS = bytes / 2 / tts.outputSampleRate;
  return { ttfa: first, total: Date.now() - t, audioS };
}

const all = { asr: [], tok: [], chunk: [], ttfa: [], sum: [] };
for (const q of QUESTIONS) {
  const wav = await callerWav(q);
  const row = { asr: [], tok: [], chunk: [], ttfa: [], sum: [], rtf: [] };
  let heard = "", said = "", toolNote = "";
  for (let i = 0; i < RUNS; i++) {
    const a = await asr(wav);
    heard = a.text;
    const t0 = Date.now();
    let tok = -1, chunkMs = -1, firstChunk = "";
    let ttsP = null;
    const res = await llm.streamTurn([{ role: "user", content: a.text }], assembled.tools, false, {
      firstChunkMinChars: parseInt(process.env.VOICE_FIRST_CHUNK_MIN_CHARS || "40", 10),
      onFirstToken: () => { if (tok < 0) tok = Date.now() - t0; },
      onChunk: (c) => { if (chunkMs < 0) { chunkMs = Date.now() - t0; firstChunk = c; ttsP = ttsFirstAudio(c); } },
    });
    if (res.toolCalls.length) toolNote = `tool call: ${res.toolCalls.map((t) => t.name).join(", ")}`;
    if (!ttsP) { row.tok.push(tok); continue; } // a pure tool call: nothing spoken by the model itself
    const s = await ttsP;
    said = firstChunk;
    row.asr.push(a.ms); row.tok.push(tok); row.chunk.push(chunkMs); row.ttfa.push(s.ttfa); row.sum.push(a.ms + chunkMs + s.ttfa); row.rtf.push(s.audioS / (s.total / 1000));
  }
  console.log(`Q: ${JSON.stringify(q)}\n   heard: ${JSON.stringify(heard)}${toolNote ? "\n   " + toolNote : ""}`);
  if (row.sum.length) {
    console.log(`   first chunk spoken: ${JSON.stringify(said)}`);
    console.log(`   ASR ${med(row.asr)} ms (${rng(row.asr)}) | LLM first token ${med(row.tok)} ms (${rng(row.tok)}) | LLM first speakable chunk ${med(row.chunk)} ms (${rng(row.chunk)}) | TTS first audio ${med(row.ttfa)} ms (${rng(row.ttfa)}) | TTS speed ${med(row.rtf).toFixed(1)}x realtime`);
    console.log(`   transcript-in to first audio-out: median ${med(row.sum)} ms (${rng(row.sum)})   [${row.sum.length} runs]\n`);
    for (const k of ["asr", "tok", "chunk", "ttfa", "sum"]) all[k].push(...row[k]);
  } else {
    console.log(`   model went straight to a tool; LLM first token ${med(row.tok)} ms (${rng(row.tok)})\n`);
  }
}
if (all.sum.length) {
  console.log(`ALL SPOKEN TURNS (${all.sum.length}): ASR ${med(all.asr)} | LLM first token ${med(all.tok)} | LLM first chunk ${med(all.chunk)} | TTS first audio ${med(all.ttfa)} | ASR+LLM+TTS median ${med(all.sum)} ms (${rng(all.sum)})`);
}
process.exit(0);

// One-line health check of a persona's three endpoints using its own .env (run from the persona's directory):
//   LLM answers under the configured model name, ASR lists its model, TTS speaks a line in the persona's voice.
// Prints no secret values.
import { loadConfig } from "../dist/config.js";
import { VoxtralTTS } from "../dist/tts/voxtral-tts.js";

const name = process.env.SMOKE_NAME || process.env.VOICE_PERSONA || "?";
const config = loadConfig();
const out = [];
let bad = 0;
const model = process.env.VLLM_VOICE_FAST_MODEL || config.vllm.model;
try {
  const r = await fetch(`${config.vllm.baseUrl}/chat/completions`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${config.vllm.apiKey}` },
    body: JSON.stringify({ model, messages: [{ role: "user", content: "Reply with the single word OK." }], max_tokens: 4, temperature: 0, chat_template_kwargs: { enable_thinking: false } }),
    signal: AbortSignal.timeout(120000),
  });
  out.push(`llm[${model}]=${r.status}`); if (!r.ok) bad++;
} catch (e) { out.push(`llm=ERR ${e.message}`); bad++; }
try {
  const r = await fetch(`${process.env.MAC_ASR_URL}/models`, { headers: { Authorization: `Bearer ${process.env.MAC_ASR_API_KEY || "x"}` }, signal: AbortSignal.timeout(8000) });
  const j = await r.json().catch(() => ({}));
  const ids = (j.data || []).map((m) => m.id);
  const ok = ids.includes(process.env.MAC_ASR_MODEL || "");
  out.push(`asr[${process.env.MAC_ASR_MODEL}]=${ok ? "ok" : "MISSING " + ids.join(",")}`); if (!ok) bad++;
} catch (e) { out.push(`asr=ERR ${e.message}`); bad++; }
try {
  const tts = new VoxtralTTS(config.voxtral.baseUrl, config.voxtral.voice, config.voxtral.model, config.voxtral.voiceDescription, config.voxtral.voiceStyleField, config.voxtral.language, config.voxtral.voiceStyleTemplate);
  const t = Date.now();
  const s = await tts.synthesizeStream("Good to hear your voice again. What shall we talk about?", { sentenceIndex: 1 });
  let first = -1, bytes = 0;
  for await (const c of s) { if (first < 0) first = Date.now() - t; bytes += c.length; }
  const secs = bytes / 2 / tts.outputSampleRate;
  const ok = secs > 1.5 && secs < 12;
  out.push(`tts[${config.voxtral.model}/${config.voxtral.voice}]=${ok ? "ok" : "ODD"} ${secs.toFixed(1)}s audio, first ${first}ms`); if (!ok) bad++;
} catch (e) { out.push(`tts=ERR ${String(e.message).slice(0, 140)}`); bad++; }
console.log(`${bad ? "FAIL" : "ok  "} ${name.padEnd(11)} mode=${config.voiceOutput.ttsResponseMode.padEnd(7)} ${out.join("  ")}`);
process.exit(bad ? 1 : 0);

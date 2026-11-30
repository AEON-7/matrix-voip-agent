// Check for VOICE_TTS_RESPONSE_MODE=stream, run against the real LLM.
//
//   npm run build && PERSONA_ENV=/path/to/agent/.env node scripts/stream-turn-check.mjs
//
// Imports from this tree's dist/. Audio is stubbed: speakSentence is replaced
// with a recorder, so no TTS request, no PipeWire, no call. Non-secret
// settings are read from PERSONA_ENV (default: .env in the current directory); the API
// key is passed to the LLM client only and never printed. Model names are
// overridden to CHECK_MODEL (default aeon-xs) in this process only.
//
// Options: CHECK_RUNS_A=5 (casual-question runs), CHECK_SKIP_LLM=1 (offline cases only),
//          CHECK_LIVE_DIST=~/matrix-voip-agent/dist (read-only, for the regression case).

import { readFileSync, existsSync, mkdtempSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join, dirname } from "node:path";
import { tmpdir, homedir } from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";
import dotenv from "dotenv";

const here = dirname(fileURLToPath(import.meta.url));
const stageDist = join(here, "..", "dist");
const HOME = process.env.HOME || homedir();
const personaEnvPath = process.env.PERSONA_ENV || join(process.cwd(), ".env");
const liveDist = process.env.CHECK_LIVE_DIST || join(HOME, "matrix-voip-agent", "dist");
const MODEL = process.env.CHECK_MODEL || "aeon-xs";
const RUNS_A = parseInt(process.env.CHECK_RUNS_A || "5", 10);
const SKIP_LLM = process.env.CHECK_SKIP_LLM === "1";

// ---------------------------------------------------------------------------
// Environment (this process only)
// ---------------------------------------------------------------------------
const ALLOW = [
  "VLLM_BASE_URL", "VLLM_API_KEY", "VOICE_CALLER_NAME", "VLLM_SYSTEM_PROMPT",
  "VOICE_MEMORY_ENABLED", "VOICE_MEMORY_PATHS", "VOICE_MEMORY_MAX_CHARS", "VOICE_MEMORY_MAX_FILE_CHARS",
  "VOICE_PERSONA", "VOICE_PERSONA_WORKSPACE", "VOICE_PERSONA_SPEC", "VOICE_PERSONA_SPEC_FILES",
  "VOICE_RECALL", "VOICE_SKILL_BRIDGE", "VLLM_VOICE_THINKING_MODE", "VLLM_VOICE_TOOLS_THINKING",
  "VLLM_VOICE_CHAT_MAX_TOKENS", "VOICE_HISTORY_MAX_MESSAGES", "VOICE_HISTORY_KEEP_MESSAGES",
];
const SECRET = new Set(["VLLM_API_KEY"]);
const loaded = [];
if (existsSync(personaEnvPath)) {
  const parsed = dotenv.parse(readFileSync(personaEnvPath));
  for (const k of ALLOW) {
    if (parsed[k] !== undefined) {
      process.env[k] = parsed[k];
      loaded.push(SECRET.has(k) ? `${k}=(set, ${parsed[k].length} chars)` : k);
    }
  }
}
Object.assign(process.env, {
  MATRIX_USER_ID: "@stream-check:localhost",
  MATRIX_ACCESS_TOKEN: "not-used",
  VOXTRAL_ENABLED: "false",
  WHISPER_ENABLED: "false",
  VIDEO_ENABLED: "false",
  VOICE_TTS_RESPONSE_MODE: "stream",
  VLLM_MODEL: MODEL,
  VLLM_VOICE_FAST_MODEL: MODEL,
  VLLM_VOICE_DEEP_MODEL: MODEL,
  // Owner's call targets.
  VLLM_TEMPERATURE: "0.6",
  VLLM_TOP_P: "0.95",
  VLLM_PRESENCE_PENALTY: "0.5",
  // Keep deep turns small on the production LLM.
  VLLM_VOICE_THINKING_MAX_TOKENS: process.env.CHECK_THINKING_MAX_TOKENS || "2048",
  VOICE_HESITATION_MS: process.env.VOICE_HESITATION_MS || "1400",
});
// Never shell out to the gateway from this check.
process.env.VOICE_SKILL_BRIDGE = "false";

const imp = (p) => import(pathToFileURL(p).href);
const { loadConfig } = await imp(join(stageDist, "config.js"));
const { VoicePipeline, assembleVoicePrompt } = await imp(join(stageDist, "voice-pipeline.js"));
const { VLLMClient } = await imp(join(stageDist, "llm", "vllm-client.js"));
const { SpeechChunker } = await imp(join(stageDist, "llm", "speech-chunker.js"));
const { narrateToolCall, speakableCommand } = await imp(join(stageDist, "tools", "narration.js"));
const { makeLookTool } = await imp(join(stageDist, "tools", "look.js"));
const { setLogLevel } = await imp(join(stageDist, "logger.js"));
setLogLevel(process.env.CHECK_LOG_LEVEL || "warn");

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
const results = [];
function report(name, ok, detail = "") {
  results.push({ name, ok });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  ${detail}` : ""}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const median = (a) => { const s = [...a].sort((x, y) => x - y); const m = Math.floor(s.length / 2); return s.length % 2 ? s[m] : Math.round((s[m - 1] + s[m]) / 2); };

// fetch wrapper: records each chat-completions request body and tees streamed
// responses so the check can see raw reasoning text the pipeline discards.
const realFetch = globalThis.fetch;
let fetchLog = [];
let fakeFetch = null;
globalThis.fetch = async (url, init = {}) => {
  const isChat = String(url).includes("/chat/completions");
  const entry = { url: String(url), body: null, reasoning: "", raw: [] };
  if (isChat && init.body) { entry.body = JSON.parse(init.body); fetchLog.push(entry); }
  const resp = fakeFetch && isChat ? await fakeFetch(url, init) : await realFetch(url, init);
  if (!isChat || !resp.body || !entry.body?.stream) return resp;
  const [a, b] = resp.body.tee();
  (async () => {
    const reader = b.getReader(); const dec = new TextDecoder(); let buf = "";
    while (true) {
      const { done, value } = await reader.read(); if (done) break;
      buf += dec.decode(value, { stream: true });
      const lines = buf.split("\n"); buf = lines.pop() || "";
      for (const l of lines) {
        const t = l.trim(); if (!t.startsWith("data: ") || t === "data: [DONE]") continue;
        try {
          const d = JSON.parse(t.slice(6)).choices?.[0]?.delta || {};
          const r = d.reasoning_content ?? d.reasoning; if (typeof r === "string") entry.reasoning += r;
          if (entry.raw.length < 400) entry.raw.push(d);
        } catch {}
      }
    }
  })().catch(() => {});
  return new Response(a, { status: resp.status, headers: resp.headers });
};

function sseResponse(events) {
  const enc = new TextEncoder();
  const stream = new ReadableStream({
    async start(c) {
      for (const e of events) {
        if (e.delay) await sleep(e.delay);
        c.enqueue(enc.encode(`data: ${JSON.stringify({ choices: [{ index: 0, delta: e.delta || {}, finish_reason: e.finish || null }] })}\n\n`));
      }
      c.enqueue(enc.encode("data: [DONE]\n\n"));
      c.close();
    },
  });
  return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
}

/** Build a pipeline with audio replaced by a recorder. */
function makePipeline({ videoSource, tools } = {}) {
  const config = loadConfig();
  const sent = [];
  const client = { sendMessage: async (roomId, content) => { sent.push(content.body); return {}; } };
  const p = new VoicePipeline(config, client, "!check:localhost", "@caller:localhost", videoSource);
  p.running = true; // never start STT; never call stop() (it would save a transcript)
  const spoken = [];
  let turnStart = Date.now();
  p.speakSentence = async (text, context = {}) => {
    spoken.push({ t: Date.now() - turnStart, text, kind: context.sentenceIndex ? "reply" : "filler" });
  };
  if (tools) p.tools = tools(p.tools);
  const streamResults = [];
  const origStream = p.llm.streamTurn.bind(p.llm);
  p.llm.streamTurn = async (...args) => { const r = await origStream(...args); streamResults.push(r); return r; };
  return {
    p, spoken, sent, streamResults, config,
    async turn(text) {
      spoken.length = 0; streamResults.length = 0; fetchLog = [];
      turnStart = Date.now();
      await p.processTranscript(text);
      return Date.now() - turnStart;
    },
  };
}

function stubSearch(tools) {
  return tools.map((t) => t.name !== "web_search" ? t : {
    ...t,
    async execute(args) {
      return `1. Example result for "${args.query}": The telescope team released new deep-field images this week.\n2. Agency update: instruments nominal.`;
    },
  });
}

// ---------------------------------------------------------------------------
// (e) chunker on tricky strings (offline)
// ---------------------------------------------------------------------------
console.log("\n=== (e) sentence chunker");
const runOn = "So what we did was we went down to the river and then we walked along the bank for a while and the water was high because it had been raining all week and nobody had expected that much rain in the middle of summer so we just kept walking and talking about nothing";
const table = [
  ["The value is 3.5 percent today. That is up from 2.75 last year.", ["The value is 3.5 percent today.", "That is up from 2.75 last year."]],
  ["Dr. Smith met Mr. Jones at St. Mary's hospital. They talked for an hour.", ["Dr. Smith met Mr. Jones at St. Mary's hospital.", "They talked for an hour."]],
  ["Bring a few things, e.g. water and a map. Also vs. last time, leave early.", ["Bring a few things, e.g. water and a map.", "Also vs. last time, leave early."]],
  ["Well... I suppose so. And then... nothing happened at all, really.", null],
  ["Are you coming tonight? I hope so! It starts at 8 p.m. sharp.", ["Are you coming tonight?", "I hope so! It starts at 8 p.m. sharp."]], // "I hope so!" is under 12 chars: merged
  ["yeah i think that would work fine for both of us honestly", ["yeah i think that would work fine for both of us honestly"]],
  ["J. R. R. Tolkien wrote it in 1937. It is still popular.", ["J. R. R. Tolkien wrote it in 1937.", "It is still popular."]],
  ["See section No. 5 for the details. Thanks.", ["See section No. 5 for the details.", "Thanks."]],
  ["Here is **the answer**: use `df -h` to check. ```bash\ndf -h\n``` Done now.", null],
  [runOn, null],
  ["Version 2.0 shipped. The U.S. team approved it.", ["Version 2.0 shipped.", "The U.S. team approved it."]],
];
const splitInto = (s) => { const out = []; let i = 0; while (i < s.length) { const n = 1 + Math.floor(Math.random() * 5); out.push(s.slice(i, i + n)); i += n; } return out; };
let chunkOk = true;
for (const [input, expect] of table) {
  const c = new SpeechChunker({ firstChunkMinChars: 40 });
  const got = [];
  for (const piece of splitInto(input)) got.push(...c.push(piece));
  got.push(...c.flush());
  const pass = expect ? JSON.stringify(got) === JSON.stringify(expect) : got.length > 0;
  // Never split a decimal or leave markdown in speech.
  const bad = got.some((g) => /\d\.$/.test(g) && /^\d/.test(input.slice(input.indexOf(g) + g.length).trim())) || got.some((g) => /[*`#]/.test(g));
  const ok = pass && !bad;
  if (!ok) chunkOk = false;
  console.log(`${ok ? "ok " : "BAD"} ${JSON.stringify(input.slice(0, 70))}${input.length > 70 ? "..." : ""}`);
  for (const g of got) console.log(`      -> [${g.length}] ${g}`);
}
{
  // Run-on: every chunk within the legacy soft/hard limits; first chunk early.
  const c = new SpeechChunker({ firstChunkMinChars: 40 });
  const got = []; for (const piece of splitInto(runOn)) got.push(...c.push(piece)); got.push(...c.flush());
  const maxLen = Math.max(...got.map((g) => g.length));
  report("(e) 300-char run-on split at word boundaries, chunks <= 120 chars", maxLen <= 120 && got.join(" ") === runOn, `chunks=${got.length} max=${maxLen}`);
  const early = new SpeechChunker({ firstChunkMinChars: 40 });
  const first = early.push("Honestly, I think the best way to look at it, if you ask me, is this");
  report("(e) early first chunk at a clause break past 40 chars", first.length === 1 && first[0].length >= 40, JSON.stringify(first));
}
report("(e) chunker table", chunkOk);

// Narration (offline)
console.log("\n=== tool narration");
const narr = [
  ["web_search", { query: "latest James Webb telescope news" }],
  ["run_command", { command: "df -h | grep nvme" }],
  ["run_command", { command: "sudo TOKEN=abc123secret journalctl -u foo --since '1 hour ago' | tail -n 50" }],
  ["run_command", { command: "curl -s -H 'Authorization: Bearer sk-live-XXXXXXXXXXXXXXXXXXXX' https://example.com/api" }],
  ["run_command", { command: "nvidia-smi --query-gpu=memory.used --format=csv && uptime && free -h && ps aux | sort -k4 | head" }],
  ["look", { frames: 1 }],
  ["recall", { query: "what did I write about etheric force" }],
  ["use_my_skills", { task: "paint a melting clock over a desert at sunset with long shadows" }],
  ["get_current_time", {}],
  ["check_server_status", {}],
  ["send_message", { message: "hello" }],
  ["write_memory", { note: "x" }],
  ["set_heartbeat_schedule", {}],
  ["web_search", { query: "a very long query about the history of the transatlantic telegraph cable and the people who laid it in 1858" }],
];
let narrOk = true;
for (const [name, args] of narr) {
  const s = narrateToolCall(undefined, name, args);
  const leak = /secret|sk-live|Bearer|--|\/|=/.test(s);
  if (s.length > 90 || leak) narrOk = false;
  console.log(`  ${name.padEnd(22)} -> ${s} [${s.length}]`);
}
report("(b) narration texts <= 90 chars, no flags/paths/secrets", narrOk);
report("(b) df -h | grep nvme -> 'd f, then grep'", speakableCommand("df -h | grep nvme") === "d f, then grep");

// ---------------------------------------------------------------------------
// (d) request bodies: sampling from env (offline, fake server)
// ---------------------------------------------------------------------------
console.log("\n=== (d) request bodies");
{
  fakeFetch = async (url, init) => {
    const b = JSON.parse(init.body);
    if (b.stream) return sseResponse([{ delta: { content: "Hello there, nice to hear from you." } }, { finish: "stop" }]);
    return new Response(JSON.stringify({ choices: [{ message: { content: "ok" } }] }), { status: 200 });
  };
  const c = new VLLMClient("http://fake/v1", "k", MODEL, "sys");
  fetchLog = [];
  await c.streamTurn([{ role: "user", content: "hi" }], [], false);
  const sb = fetchLog[0].body;
  const keys = { temperature: sb.temperature, top_p: sb.top_p, presence_penalty: sb.presence_penalty, frequency_penalty: sb.frequency_penalty, top_k: sb.top_k, repetition_penalty: sb.repetition_penalty };
  console.log("  stream body sampling:", JSON.stringify(keys));
  report("(d) stream body carries VLLM_TEMPERATURE/TOP_P/PRESENCE_PENALTY, omits unset keys",
    sb.temperature === 0.6 && sb.top_p === 0.95 && sb.presence_penalty === 0.5 && !("top_k" in sb) && !("frequency_penalty" in sb) && !("repetition_penalty" in sb) && sb.stream === true);

  fetchLog = [];
  await c.chat([{ role: "user", content: "hi" }], [], false);
  const cb = fetchLog[0].body;
  report("(d) chat() body carries the same sampling keys", cb.temperature === 0.6 && cb.top_p === 0.95 && cb.presence_penalty === 0.5);

  const saved = { t: process.env.VLLM_TEMPERATURE, p: process.env.VLLM_TOP_P, pp: process.env.VLLM_PRESENCE_PENALTY };
  delete process.env.VLLM_TEMPERATURE; delete process.env.VLLM_TOP_P; delete process.env.VLLM_PRESENCE_PENALTY;
  process.env.VLLM_TOP_K = "20"; process.env.VLLM_REPETITION_PENALTY = "1.05"; process.env.VLLM_FREQUENCY_PENALTY = "0.1";
  fetchLog = [];
  await c.streamTurn([{ role: "user", content: "hi" }], [], false);
  const sb2 = fetchLog[0].body;
  report("(d) unset temperature is omitted from stream body; TOP_K/REPETITION/FREQUENCY added when set",
    !("temperature" in sb2) && sb2.top_k === 20 && sb2.repetition_penalty === 1.05 && sb2.frequency_penalty === 0.1);
  delete process.env.VLLM_TOP_K; delete process.env.VLLM_REPETITION_PENALTY; delete process.env.VLLM_FREQUENCY_PENALTY;
  fetchLog = [];
  await c.chat([{ role: "user", content: "hi" }], [], false);
  const cb2 = fetchLog[0].body;
  report("(d) chat() with nothing set: temperature 0, no new keys (unchanged)",
    cb2.temperature === 0 && !["top_p", "presence_penalty", "frequency_penalty", "top_k", "repetition_penalty"].some((k) => k in cb2));
  process.env.VLLM_TEMPERATURE = saved.t; process.env.VLLM_TOP_P = saved.p; process.env.VLLM_PRESENCE_PENALTY = saved.pp;
  fetchLog = [];
  for await (const _ of c.streamSentences([], "hi")) { /* drain */ }
  report("(d) legacy streamSentences keeps temperature 0.7 and no new keys",
    fetchLog[0].body.temperature === 0.7 && !("top_p" in fetchLog[0].body));
  fakeFetch = null;
}

// ---------------------------------------------------------------------------
// (g) regression: chunked/full prompt, tools and chat() body identical to the live dist
// ---------------------------------------------------------------------------
console.log("\n=== (g) other modes unchanged vs live dist (read-only import)");
if (existsSync(join(liveDist, "voice-pipeline.js"))) {
  const live = {
    cfg: await imp(join(liveDist, "config.js")),
    vp: await imp(join(liveDist, "voice-pipeline.js")),
    llm: await imp(join(liveDist, "llm", "vllm-client.js")),
  };
  const toolJson = (tools) => JSON.stringify(tools.map((t) => ({ n: t.name, d: t.description, p: t.parameters, f: t.fillerPhrase })));
  const fakeVideo = { isActive: () => true, getFrames: () => [] };
  const savedSampling = { t: process.env.VLLM_TEMPERATURE, p: process.env.VLLM_TOP_P, pp: process.env.VLLM_PRESENCE_PENALTY };
  for (const mode of ["chunked", "full", ""]) {
    if (mode) process.env.VOICE_TTS_RESPONSE_MODE = mode; else delete process.env.VOICE_TTS_RESPONSE_MODE;
    for (const video of [false, true]) {
      const a = live.vp.assembleVoicePrompt(live.cfg.loadConfig(), "Travis", video, video ? fakeVideo : undefined);
      const b = assembleVoicePrompt(loadConfig(), "Travis", video, video ? fakeVideo : undefined);
      report(`(g) mode=${mode || "(unset)"} video=${video}: system prompt + tools byte-identical`,
        a.systemPrompt === b.systemPrompt && toolJson(a.tools) === toolJson(b.tools), `${b.systemPrompt.length} chars, ${b.tools.length} tools`);
    }
  }
  // chat() body with the persona's own sampling (temperature only) must match.
  process.env.VLLM_TEMPERATURE = "0"; delete process.env.VLLM_TOP_P; delete process.env.VLLM_PRESENCE_PENALTY;
  fakeFetch = async () => new Response(JSON.stringify({ choices: [{ message: { content: "ok" } }] }), { status: 200 });
  const msgs = [{ role: "user", content: "what time is it" }];
  const cfgNow = loadConfig();
  const toolsNow = assembleVoicePrompt(cfgNow, "Travis", false).tools;
  fetchLog = [];
  await new live.llm.VLLMClient("http://fake/v1", "k", MODEL, "sys").chat(msgs, toolsNow, false);
  await new VLLMClient("http://fake/v1", "k", MODEL, "sys").chat(msgs, toolsNow, false);
  report("(g) chat() request body byte-identical to live dist when new keys are unset", JSON.stringify(fetchLog[0].body) === JSON.stringify(fetchLog[1].body));
  fakeFetch = null;
  process.env.VOICE_TTS_RESPONSE_MODE = "stream";
  process.env.VLLM_TEMPERATURE = savedSampling.t; process.env.VLLM_TOP_P = savedSampling.p; process.env.VLLM_PRESENCE_PENALTY = savedSampling.pp;
  const s = assembleVoicePrompt(loadConfig(), "Travis", false);
  report("(g) mode=stream uses the new wording", s.systemPrompt.includes("the system announces each tool run aloud") && s.systemPrompt.includes("usually one to three sentences"));
} else {
  console.log("  live dist not found, skipped");
}

// ---------------------------------------------------------------------------
// (h) hesitation filler (offline, fake server with controlled delays)
// ---------------------------------------------------------------------------
console.log("\n=== (h) hesitation filler");
{
  process.env.VLLM_VOICE_THINKING_MODE = "off";
  fakeFetch = async () => sseResponse([{ delay: 2200, delta: { content: "Sure, " } }, { delta: { content: "it is a lovely day outside." } }, { finish: "stop" }]);
  let h = makePipeline();
  await h.turn("how are you");
  console.log("  slow LLM:", JSON.stringify(h.spoken));
  report("(h) slow first token: one hesitation, then the reply", h.spoken.length >= 2 && h.spoken[0].kind === "filler" && h.spoken[0].t >= 1350 && h.spoken.filter((s) => s.kind === "filler").length === 1);
  fakeFetch = async () => sseResponse([{ delay: 300, delta: { content: "It is a lovely day outside. " } }, { delay: 50, delta: { content: "The sun is out" } }, { delay: 1800, delta: { content: " and warm." } }, { finish: "stop" }]);
  h = makePipeline();
  await h.turn("how are you");
  console.log("  fast LLM:", JSON.stringify(h.spoken));
  report("(h) speech queued before the deadline cancels the hesitation", h.spoken.every((s) => s.kind === "reply"));
  fakeFetch = async () => sseResponse([{ delay: 2500, delta: { tool_calls: [{ index: 0, id: "c1", type: "function", function: { name: "get_current_time" } }] } }, { delta: { tool_calls: [{ index: 0, function: { arguments: "{}" } }] }, finish: "tool_calls" }]);
  // second request (follow-up) answers immediately
  let n = 0;
  const toolFake = fakeFetch;
  fakeFetch = async (u, i) => (n++ === 0 ? toolFake(u, i) : sseResponse([{ delta: { content: "It is just after noon." } }, { finish: "stop" }]));
  h = makePipeline();
  await h.turn("what time is it");
  console.log("  tool turn:", JSON.stringify(h.spoken));
  const hes = h.config.voiceOutput.stream.hesitationFillers;
  report("(h) hesitation fires once per turn, narration follows", h.spoken.filter((s) => hes.includes(s.text)).length === 1 && h.spoken.some((s) => s.text === "Checking the clock."));
  fakeFetch = null;
  delete process.env.VLLM_VOICE_THINKING_MODE;
  const parsed = existsSync(personaEnvPath) ? dotenv.parse(readFileSync(personaEnvPath)) : {};
  if (parsed.VLLM_VOICE_THINKING_MODE) process.env.VLLM_VOICE_THINKING_MODE = parsed.VLLM_VOICE_THINKING_MODE;
}

// ---------------------------------------------------------------------------
// (f) image collapse: a history with two look results never sends > 2 images
// ---------------------------------------------------------------------------
console.log("\n=== (f) image limit");
let jpeg = null;
try {
  const dir = mkdtempSync(join(tmpdir(), "stream-check-"));
  const out = join(dir, "f.jpg");
  execFileSync("ffmpeg", ["-loglevel", "error", "-f", "lavfi", "-i", "color=c=steelblue:s=64x64", "-frames:v", "1", "-y", out]);
  jpeg = readFileSync(out);
} catch { /* no ffmpeg: use a fake body, no server request */ }
{
  const fakeFrames = (n) => Array.from({ length: n }, (_, i) => ({ ts: Date.now() - (n - i) * 1000, jpeg: jpeg || Buffer.from("x") }));
  const source = { isActive: () => true, getFrames: (count) => fakeFrames(Math.min(4, count)) };
  const look2 = makeLookTool(source, 2);
  const r = await look2.execute({ frames: 4 });
  report("(f) VIDEO_LOOK_MAX_FRAMES=2 clamps look to 2 frames", r.images.length === 2 && look2.parameters.frames.description.includes("1 to 2"));
  const look4 = makeLookTool(source);
  report("(f) default look tool unchanged (1 to 4)", look4.parameters.frames.description === "How many frames to return, 1 to 4. Use 1 unless motion context is needed.");

  const url = `data:image/jpeg;base64,${(jpeg || Buffer.from("x")).toString("base64")}`;
  const img = { type: "image_url", image_url: { url } };
  const h = makePipeline();
  h.p.history = [
    { role: "user", content: "what do you see" },
    { role: "assistant", content: "", tool_calls: [{ id: "a", type: "function", function: { name: "look", arguments: "{\"frames\":2}" } }] },
    { role: "tool", tool_call_id: "a", content: [{ type: "text", text: "Returning 2 camera frame(s)" }, img, img] },
    { role: "assistant", content: "I see a blue wall." },
    { role: "user", content: [{ type: "text", text: "and now?" }, img] }, // auto-attached frame on the current turn
    { role: "assistant", content: "", tool_calls: [{ id: "b", type: "function", function: { name: "look", arguments: "{\"frames\":4}" } }] },
    { role: "user", content: [{ type: "text", text: "[camera frames returned by the look tool]" }, img, img, img, img] },
  ];
  const turn = { userText: "and now?", t0: Date.now(), startIndex: 4, queued: true, filler: "none", speech: [], sentenceIndex: 0, turnText: "", firstTokenMs: -1, firstChunkMs: -1, hesitationTimer: null, llmRequests: 0, toolCalls: 0 };
  const countImgs = (msgs) => msgs.reduce((n, m) => n + (Array.isArray(m.content) ? m.content.filter((p) => p.type === "image_url").length : 0), 0);
  console.log(`  synthetic history: ${countImgs(h.p.history)} images in 3 messages`);
  if (!jpeg || SKIP_LLM) fakeFetch = async () => sseResponse([{ delta: { content: "A blue square." } }, { finish: "stop" }]);
  fetchLog = [];
  let res;
  try { res = await h.p.streamLLM(turn, false); } catch (e) { res = { content: `ERROR ${e.message}` }; }
  const sentImgs = countImgs(fetchLog[0].body.messages);
  const where = fetchLog[0].body.messages.map((m, i) => Array.isArray(m.content) ? `${i}:${m.role}:${m.content.filter((p) => p.type === "image_url").length}` : null).filter(Boolean);
  console.log(`  sent ${sentImgs} images (${where.join(" ")}); reply: ${String(res.content).slice(0, 100)}`);
  report("(f) request carries <= 2 images, all from the most recent look result", sentImgs <= 2 && where.length === 1 && where[0].includes(":user:"));
  if (jpeg && !SKIP_LLM) {
    report("(f) live server accepted the capped request", !String(res.content).startsWith("ERROR"));
    // Negative control: the same 4-image look result without the cap.
    fakeFetch = null;
    fetchLog = [];
    const raw = new VLLMClient(process.env.VLLM_BASE_URL, process.env.VLLM_API_KEY || "", MODEL, "You describe images in one short sentence.");
    let err = "";
    try { await raw.streamTurn([{ role: "user", content: [{ type: "text", text: "Describe these." }, img, img, img, img] }], [], false); } catch (e) { err = e.message; }
    console.log(`  control (4 images, no cap): ${err ? err.slice(0, 160) : "accepted"}`);
  }
  fakeFetch = null;
}

if (SKIP_LLM) {
  summary();
  process.exit(results.every((r) => r.ok) ? 0 : 1);
}

// ---------------------------------------------------------------------------
// (a) casual question, timings over RUNS_A runs
// ---------------------------------------------------------------------------
console.log(`\n=== (a) casual question x${RUNS_A} (live LLM ${MODEL})`);
const casual = ["How's your day going so far?", "What's your favourite season and why?", "Do you like cats or dogs better?", "What should I cook for dinner tonight?", "Tell me something nice about mornings.", "How do you feel about rainy days?", "What's a good name for a goldfish?"];
const timings = [];
for (let i = 0; i < RUNS_A; i++) {
  const h = makePipeline();
  const q = casual[i % casual.length];
  const total = await h.turn(q);
  const r = h.streamResults[0];
  const firstReply = h.spoken.find((s) => s.kind === "reply");
  const fillers = h.spoken.filter((s) => s.kind === "filler").map((s) => s.text);
  timings.push({ ttft: r?.firstTokenMs ?? -1, ttfc: r?.firstChunkMs ?? -1, firstSpeechQueued: firstReply?.t ?? -1, total, chunks: h.spoken.filter((s) => s.kind === "reply").length });
  console.log(`  run ${i + 1}: "${q}" ttft=${r?.firstTokenMs}ms ttfc=${r?.firstChunkMs}ms total=${total}ms fillers=${JSON.stringify(fillers)}`);
  for (const s of h.spoken) console.log(`      [${s.t}ms ${s.kind}] ${s.text}`);
  const last = h.p.history[h.p.history.length - 1];
  if (i === 0) report("(a) history ends with the assistant reply, user turn before it", last.role === "assistant" && h.p.history[h.p.history.length - 2].role === "user");
}
const okA = timings.every((t) => t.ttfc >= 0 && t.chunks > 0);
const fmt = (k) => { const v = timings.map((t) => t[k]); return `median ${median(v)}ms, range ${Math.min(...v)}-${Math.max(...v)}ms`; };
console.log(`  time to first token:          ${fmt("ttft")}`);
console.log(`  time to first speakable chunk: ${fmt("ttfc")}`);
console.log(`  total turn (no audio):        ${fmt("total")}`);
report("(a) chunks arrive on every run", okA);

// ---------------------------------------------------------------------------
// (b) tool turns: get_current_time and web_search
// ---------------------------------------------------------------------------
console.log("\n=== (b) tool turns (live LLM)");
process.env.VLLM_VOICE_THINKING_MODE = "off";
for (const [q, want] of [["What time is it right now?", "get_current_time"], ["Can you search the web for the latest news about the James Webb Space Telescope?", "web_search"]]) {
  const h = makePipeline({ tools: stubSearch });
  const total = await h.turn(q);
  const calls = h.streamResults.flatMap((r) => r.toolCalls);
  const narration = h.spoken.filter((s) => s.kind === "filler").map((s) => s.text);
  const follow = h.streamResults[h.streamResults.length - 1];
  console.log(`  "${q}" total=${total}ms requests=${h.streamResults.length}`);
  for (const r of h.streamResults) console.log(`    request: ttft=${r.firstTokenMs}ms ttfc=${r.firstChunkMs}ms total=${r.totalMs}ms finish=${r.finishReason} tools=${JSON.stringify(r.toolCalls)}`);
  for (const s of h.spoken) console.log(`      [${s.t}ms ${s.kind}] ${s.text}`);
  const roles = h.p.history.map((m) => m.role + (m.tool_calls ? "+tool_calls" : "")).join(" > ");
  console.log(`    history: ${roles}`);
  const hasToolResult = h.p.history.some((m) => m.role === "tool");
  report(`(b) ${want}: tool call parsed from the stream`, calls.some((c) => c.name === want), JSON.stringify(calls));
  report(`(b) ${want}: narration spoken`, narration.length > 0, JSON.stringify(narration));
  report(`(b) ${want}: follow-up answer streamed and stored`, follow && follow.toolCalls.length === 0 && follow.chunks.length > 0 && hasToolResult && h.p.history[h.p.history.length - 1].role === "assistant");
}
delete process.env.VLLM_VOICE_THINKING_MODE;

// ---------------------------------------------------------------------------
// (c) deep turn with thinking on
// ---------------------------------------------------------------------------
console.log("\n=== (c) deep turn, thinking on (live LLM)");
{
  process.env.VLLM_VOICE_THINKING_MODE = "auto";
  const h = makePipeline();
  const q = "Walk me through step by step why the sky looks blue, but keep it short.";
  const total = await h.turn(q);
  const r = h.streamResults[0];
  const reasoning = fetchLog.map((e) => e.reasoning).join(" ");
  const spokenText = h.spoken.map((s) => s.text).join(" ");
  const historyText = JSON.stringify(h.p.history);
  const pieces = reasoning.split(/[.\n]/).map((s) => s.trim()).filter((s) => s.length >= 25);
  const leaked = pieces.filter((s) => spokenText.includes(s) || historyText.includes(s));
  console.log(`  total=${total}ms ttft=${r?.firstTokenMs}ms ttfc=${r?.firstChunkMs}ms reasoning=${r?.reasoningChars} chars model=${r?.model} thinking=${fetchLog[0]?.body?.chat_template_kwargs?.enable_thinking} max_tokens=${fetchLog[0]?.body?.max_tokens}`);
  for (const s of h.spoken) console.log(`      [${s.t}ms ${s.kind}] ${s.text}`);
  console.log(`  reasoning sample (not spoken): ${JSON.stringify(reasoning.slice(0, 160))}`);
  report("(c) thinking filler spoken first", h.spoken[0]?.kind === "filler" && h.spoken[0].t < 100);
  report("(c) request had enable_thinking=true", fetchLog[0]?.body?.chat_template_kwargs?.enable_thinking === true);
  report("(c) reasoning received but none of it in speech or history", reasoning.length > 0 && leaked.length === 0, `reasoning ${reasoning.length} chars, leaked ${leaked.length}`);
  report("(c) a spoken answer came out", h.spoken.some((s) => s.kind === "reply"));
}

summary();
process.exit(results.every((r) => r.ok) ? 0 : 1);

function summary() {
  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
  for (const f of failed) console.log(`  FAILED: ${f.name}`);
  console.log(`persona env keys used: ${loaded.join(", ") || "(none)"}`);
}

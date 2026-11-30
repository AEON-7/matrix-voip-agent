// Probe how the live vLLM build streams content, reasoning and tool calls.
// Prints raw SSE delta objects (trimmed). Never prints the API key.
const base = process.env.VLLM_BASE_URL || "http://127.0.0.1:8000/v1"; // set VLLM_BASE_URL to your LLM server
const key = process.env.VLLM_API_KEY || "";
const model = process.env.PROBE_MODEL || "aeon-xs";
const headers = { "Content-Type": "application/json", Authorization: `Bearer ${key}` };

const tools = [
  { type: "function", function: { name: "get_current_time", description: "Current local date and time.", parameters: { type: "object", properties: {}, required: [] } } },
  { type: "function", function: { name: "web_search", description: "Search the web for current information.", parameters: { type: "object", properties: { query: { type: "string", description: "Search query" } }, required: ["query"] } } },
];

async function probe(label, body, maxLines = 40) {
  const t0 = Date.now();
  const resp = await fetch(`${base}/chat/completions`, { method: "POST", headers, body: JSON.stringify({ model, stream: true, ...body }) });
  console.log(`\n=== ${label}: HTTP ${resp.status}`);
  if (!resp.ok) { console.log((await resp.text()).slice(0, 400)); return; }
  const reader = resp.body.getReader();
  const dec = new TextDecoder();
  let buf = ""; let n = 0; let printed = 0; const keys = new Set();
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    const lines = buf.split("\n"); buf = lines.pop() || "";
    for (const line of lines) {
      const t = line.trim();
      if (!t.startsWith("data: ")) continue;
      const d = t.slice(6);
      n++;
      if (d === "[DONE]") { console.log(`[${Date.now() - t0}ms] [DONE]`); continue; }
      try {
        const j = JSON.parse(d);
        const ch = j.choices?.[0];
        if (ch?.delta) Object.keys(ch.delta).forEach((k) => keys.add(k));
        if (printed < maxLines) { printed++; console.log(`[${Date.now() - t0}ms] ${JSON.stringify({ delta: ch?.delta, finish: ch?.finish_reason })}`.slice(0, 300)); }
        else if (ch?.finish_reason) console.log(`[${Date.now() - t0}ms] finish=${ch.finish_reason} delta=${JSON.stringify(ch.delta).slice(0, 200)}`);
      } catch { console.log("unparsed:", d.slice(0, 120)); }
    }
  }
  console.log(`events=${n} delta keys=${[...keys].join(",")} total=${Date.now() - t0}ms`);
}

const mres = await fetch(`${base}/models`, { headers });
const mj = await mres.json().catch(() => ({}));
console.log("models:", (mj.data || []).map((m) => m.id).join(", "));

const sys = { role: "system", content: "You are on a phone call. Keep replies short. Use tools for the time and for current facts." };
await probe("tool: time", { messages: [sys, { role: "user", content: "What time is it right now?" }], tools, tool_choice: "auto", max_tokens: 200, chat_template_kwargs: { enable_thinking: false } });
await probe("tool: search", { messages: [sys, { role: "user", content: "Search the web for the latest news about the James Webb telescope." }], tools, tool_choice: "auto", max_tokens: 200, chat_template_kwargs: { enable_thinking: false } }, 60);
await probe("thinking on", { messages: [sys, { role: "user", content: "Is 391 prime? Answer in one sentence." }], max_tokens: 600, chat_template_kwargs: { enable_thinking: true } }, 12);
await probe("thinking on + tools", { messages: [sys, { role: "user", content: "What time is it? Think briefly first." }], tools, tool_choice: "auto", max_tokens: 600, chat_template_kwargs: { enable_thinking: true } }, 8);

import { VoiceTool } from "./types.js";
import { logger } from "../logger.js";

const TAG = "tools";

/**
 * Built-in voice tools — lightweight, fast, no external dependencies.
 */

const getCurrentTime: VoiceTool = {
  name: "get_current_time",
  description: "Current local date and time.",
  parameters: {},
  fillerPhrase: "Let me check the time.",
  async execute() {
    const now = new Date();
    const time = now.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", hour12: true });
    const date = now.toLocaleDateString("en-US", { weekday: "long", month: "long", day: "numeric", year: "numeric" });
    return `Current time: ${time}, ${date}`;
  },
};

const checkServerStatus: VoiceTool = {
  name: "check_server_status",
  description: "Check DGX Spark vLLM health and served models.",
  parameters: {},
  fillerPhrase: "Checking the server now.",
  async execute() {
    try {
      const resp = await fetch("http://192.168.1.116:8000/health", { signal: AbortSignal.timeout(5000) });
      if (resp.ok) {
        // Also get model info
        const modelsResp = await fetch("http://192.168.1.116:8000/v1/models", {
          headers: { Authorization: `Bearer ${process.env.VLLM_API_KEY || ""}` },
          signal: AbortSignal.timeout(5000),
        });
        if (modelsResp.ok) {
          const models = (await modelsResp.json()) as any;
          const modelList = models.data?.map((m: any) => m.id).join(", ") || "unknown";
          return `DGX Spark vLLM server is healthy. Running models: ${modelList}`;
        }
        return "DGX Spark vLLM server is healthy and responding.";
      }
      return `DGX Spark vLLM server returned status ${resp.status}.`;
    } catch (err: any) {
      return `DGX Spark vLLM server is not reachable: ${err.message}`;
    }
  },
};

const runShellCommand: VoiceTool = {
  name: "run_command",
  description: "Run a simple safe local shell command for system checks.",
  parameters: {
    command: { type: "string", description: "Simple safe command" },
  },
  fillerPhrase: "Running that command now.",
  async execute(args) {
    const { execSync } = await import("child_process");
    const cmd = args.command;

    // Safety: block obviously dangerous commands
    const blocked = ["rm -rf", "mkfs", "dd if=", ":(){ ", "fork bomb", "> /dev/sd", "shutdown", "reboot", "poweroff"];
    if (blocked.some((b) => cmd.toLowerCase().includes(b))) {
      return "I can't run that command — it could damage the system.";
    }

    try {
      const output = execSync(cmd, { timeout: 10000, maxBuffer: 4096 }).toString().trim();
      return output || "(command produced no output)";
    } catch (err: any) {
      return `Command failed: ${err.message.split("\n")[0]}`;
    }
  },
};

const webSearch: VoiceTool = {
  name: "web_search",
  description: "Search the web for current information.",
  parameters: {
    query: { type: "string", description: "Search query" },
  },
  fillerPhrase: "Let me search for that.",
  async execute(args) {
    const apiKey = process.env.BRAVE_SEARCH_API_KEY || "";
    if (!apiKey) {
      return "Web search is not configured (no BRAVE_SEARCH_API_KEY).";
    }

    try {
      const url = `https://api.search.brave.com/res/v1/web/search?q=${encodeURIComponent(args.query)}&count=3`;
      const resp = await fetch(url, {
        headers: { "X-Subscription-Token": apiKey, Accept: "application/json" },
        signal: AbortSignal.timeout(8000),
      });

      if (!resp.ok) return `Search failed with status ${resp.status}.`;

      const data = (await resp.json()) as any;
      const results = data.web?.results || [];
      if (results.length === 0) return `No results found for "${args.query}".`;

      return results
        .slice(0, 3)
        .map((r: any, i: number) => `${i + 1}. ${r.title}: ${r.description}`)
        .join("\n");
    } catch (err: any) {
      return `Search error: ${err.message}`;
    }
  },
};

const sendMatrixMessage: VoiceTool = {
  name: "send_message",
  description: "Send a text message in the Matrix room.",
  parameters: {
    message: { type: "string", description: "Message text" },
  },
  fillerPhrase: "Sending that message now.",
  async execute(args) {
    // This gets special handling in the pipeline — it needs the Matrix client
    return `__SEND_MATRIX__:${args.message}`;
  },
};

/**
 * All built-in voice tools
 */

const writeMemory: VoiceTool = {
  name: "write_memory",
  description:
    "Persist a short note into the persona memory journal for later recall. Use when the caller shares durable facts, decisions, preferences, or lessons. Speak naturally that you are making a note.",
  parameters: {
    note: { type: "string", description: "The note to remember (1-5 sentences)" },
    tags: { type: "string", description: "Optional comma-separated tags" },
  },
  fillerPhrase: "Making a note of this.",
  async execute(args) {
    const { appendFileSync, mkdirSync, existsSync } = await import("fs");
    const { join } = await import("path");
    const { homedir } = await import("os");
    const note = String(args.note || "").trim();
    if (!note) return "I need a note body to write.";
    const tags = String(args.tags || "").trim();
    // Resolve persona from Matrix localpart or VOICE_PERSONA
    const userId = process.env.MATRIX_USER_ID || "";
    const persona =
      (process.env.VOICE_PERSONA || "").trim() ||
      userId.replace(/^@/, "").split(":")[0] ||
      "unknown";
    const home = process.env.HOME || homedir();
    let ws = join(home, ".openclaw", `workspace-${persona}`);
    if (persona === "celina") {
      const main = join(home, ".openclaw", "workspace-main");
      if (existsSync(main)) ws = main;
    }
    const dir = join(ws, "memory", "voice-notes");
    try {
      mkdirSync(dir, { recursive: true });
      const stamp = new Date().toISOString();
      const day = stamp.slice(0, 10);
      const file = join(dir, `${day}.md`);
      const block = `\n## ${stamp}\n${tags ? `tags: ${tags}\n` : ""}${note}\n`;
      appendFileSync(file, block, "utf8");
      logger.info(TAG, `Wrote voice memory note for ${persona} -> ${file}`);
      return `Saved memory note for ${persona} in ${file}.`;
    } catch (err: any) {
      return `Could not write memory: ${err.message}`;
    }
  },
};

export const BUILT_IN_TOOLS: VoiceTool[] = [
  writeMemory,
  getCurrentTime,
  checkServerStatus,
  runShellCommand,
  webSearch,
  sendMatrixMessage,
];

export function getToolByName(name: string): VoiceTool | undefined {
  return BUILT_IN_TOOLS.find((t) => t.name === name);
}

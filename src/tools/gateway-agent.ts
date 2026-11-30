import { execFile } from "child_process";
import { existsSync } from "fs";
import { join } from "path";
import { homedir } from "os";
import { VoiceTool } from "./types.js";
import { logger } from "../logger.js";

const TAG = "gateway-bridge";

/**
 * FAST local recall: run the persona's obsidian_search.py (ripgrep-backed,
 * ~0.2s) directly over its corpus instead of delegating a full gateway agent
 * turn (qwen36-deep, ~100s+). This is the right tool for recall — a lookup, not
 * a reasoning turn. Returns formatted spoken-ready text, "" for no matches, or
 * null when the fast path is unavailable (caller falls back to the gateway).
 */
function resolveCorpusPaths(personaId: string): { script: string; corpus: string } | null {
  const home = process.env.HOME || homedir();
  const ws = join(home, ".openclaw", `workspace-${personaId}`);
  const corpus = [
    join(ws, "memory", `${personaId}-corpus`),
    join(ws, "memory"),
  ].find((p) => existsSync(p));
  if (!corpus) return null;
  const script = join(ws, "skills", "obsidian-direct", "scripts", "obsidian_search.py");
  if (!existsSync(script)) return null;
  return { script, corpus };
}

function runCorpusRecall(personaId: string, query: string, timeoutSeconds: number): Promise<string | null> {
  const paths = resolveCorpusPaths(personaId);
  if (!paths) return Promise.resolve(null);
  const killMs = Math.max(5, Math.floor(timeoutSeconds)) * 1000;
  const args = [paths.script, paths.corpus, query, "--limit", "5", "--json"];
  const t0 = Date.now();
  return new Promise<string | null>((resolvePromise) => {
    let settled = false;
    const done = (v: string | null) => { if (!settled) { settled = true; resolvePromise(v); } };
    execFile("python3", args, { timeout: killMs, maxBuffer: 8 * 1024 * 1024 }, (err, stdout) => {
      const ms = Date.now() - t0;
      if (err) {
        logger.warn(TAG, `Corpus recall for "${personaId}" failed in ${ms}ms (${(err.message || "").split("\n")[0]}); falling back`);
        done(null);
        return;
      }
      let arr: any;
      try { arr = JSON.parse(stdout); } catch { done(null); return; }
      if (!Array.isArray(arr) || arr.length === 0) {
        logger.info(TAG, `Corpus recall for "${personaId}" found nothing in ${ms}ms`);
        done("");
        return;
      }
      const top = arr.slice(0, 3).map((r: any) => {
        const title = String(r?.title || r?.path || "a note").replace(/\s+/g, " ").trim();
        const ctx = String(r?.matches?.[0]?.context || "").replace(/\s+/g, " ").trim().slice(0, 280);
        return ctx ? `"${title}": ${ctx}` : `"${title}"`;
      });
      logger.info(TAG, `Corpus recall for "${personaId}" returned ${arr.length} hits in ${ms}ms (fast path)`);
      done(`From your own writings — ${top.join("  ")}`);
    }).on("error", (e: any) => {
      logger.warn(TAG, `Corpus recall spawn failed for "${personaId}": ${e.message}; falling back`);
      done(null);
    });
  });
}

/**
 * Gateway bridge tools — on-demand access to the FULL persona runtime
 * (skills + active-memory + memorySearch corpus) WITHOUT routing the
 * conversational loop through it.
 *
 * The conversational loop stays direct-to-vLLM (qwen36-fast) for low latency.
 * These tools shell `openclaw agent --agent <persona> -m <task> --json` which
 * runs ONE sub-turn through openclaw-gateway.service (the persona's own
 * skill/memory machinery, model qwen36-deep). Measured ~5-10s warm, up to ~50s
 * cold/contended — tolerable ONLY because it is filler-covered and pull-only,
 * exactly like the look tool. Never place this in the turn loop.
 *
 * Safety:
 *  - ONE in-flight gateway turn per call (shared guard) so the model cannot fan
 *    out N concurrent gateway turns and OOM the box (the prior failure mode).
 *  - Bounded child-process kill timeout (belt) + --timeout flag (suspenders).
 *  - OPENCLAW_VOIP_DELEGATION=1 passed to the child as a recursion guard
 *    (defense-in-depth; structurally no voip/call skill exists in any workspace).
 *  - Fail-soft: any error/timeout returns a short spoken fallback string; a tool
 *    error must NEVER kill the call.
 */

export interface GatewayBridgeOptions {
  /** Resolved persona id -> openclaw agent --agent <personaId>. */
  personaId: string;
  /** CLI binary (VOICE_SKILL_BRIDGE_BIN), default "openclaw" (on PATH). */
  bin: string;
  /** Seconds for both --timeout flag and (with headroom) the child kill. */
  timeoutSeconds: number;
}

/** Shared one-in-flight guard across ALL gateway bridge tools for a single call. */
class InFlightGuard {
  private busy = false;
  tryAcquire(): boolean {
    if (this.busy) return false;
    this.busy = true;
    return true;
  }
  release(): void {
    this.busy = false;
  }
  get isBusy(): boolean {
    return this.busy;
  }
}

/**
 * Run one gateway sub-turn. Returns spoken-ready text. Fail-soft: returns a
 * graceful spoken string on any error/timeout rather than throwing.
 */
function runGatewayTurn(
  opts: GatewayBridgeOptions,
  guard: InFlightGuard,
  task: string,
  busyFallback: string,
  failFallback: string
): Promise<string> {
  if (!task || !task.trim()) {
    return Promise.resolve("I did not catch what you wanted me to work on. Could you say that again?");
  }

  if (!guard.tryAcquire()) {
    // Already running a gateway turn for this call — refuse a second concurrent
    // one rather than risk OOM/contention. The model can retry after.
    return Promise.resolve(busyFallback);
  }

  const flagTimeout = Math.max(5, Math.floor(opts.timeoutSeconds));
  // Child kill gets ~10s headroom over the CLI's own --timeout so the CLI's
  // graceful timeout fires first; the kill is only a backstop for a wedged proc.
  const killMs = (flagTimeout + 10) * 1000;

  // SECURITY / recursion guard (explicit, not just implicit): we deliberately
  // pass NEITHER --deliver NOR --channel. Per `openclaw agent --help`, without
  // --deliver the sub-agent's reply is NOT sent to any channel — it only comes
  // back on stdout for us to speak. This is the structural guarantee that a
  // delegated gateway turn can never trigger an outbound Matrix message or call
  // (combined with: no voip/call skill exists in any workspace). Build the args
  // explicitly here and never thread caller-controlled flags into them.
  const args = [
    "agent",
    "--agent",
    opts.personaId,
    "--message",
    task,
    "--json",
    "--thinking",
    "off",
    "--timeout",
    String(flagTimeout),
  ];

  // Defensive assertion: if a future edit ever introduces a delivery flag, fail
  // loud rather than silently enabling an outbound channel from a voice call.
  if (args.includes("--deliver") || args.includes("--channel")) {
    logger.error(TAG, "Refusing to delegate: delivery flag present in gateway args (recursion guard)");
    guard.release();
    return Promise.resolve(failFallback);
  }

  logger.info(TAG, `Delegating to gateway agent "${opts.personaId}" (timeout ${flagTimeout}s): "${task.slice(0, 120)}"`);
  const t0 = Date.now();

  return new Promise<string>((resolvePromise) => {
    let settled = false;
    const finish = (text: string) => {
      if (settled) return;
      settled = true;
      guard.release();
      resolvePromise(text);
    };

    const child = execFile(
      opts.bin,
      args,
      {
        timeout: killMs,
        maxBuffer: 8 * 1024 * 1024,
        env: { ...process.env, OPENCLAW_VOIP_DELEGATION: "1" },
      },
      (err, stdout, stderr) => {
        const ms = Date.now() - t0;
        if (err) {
          // execFile sets err.killed on timeout. Migration warnings live on
          // stderr and are benign; do not treat stderr presence as failure.
          const reason = (err as any).killed
            ? `timed out after ~${flagTimeout}s`
            : err.message?.split("\n")[0] || "unknown error";
          logger.warn(TAG, `Gateway turn for "${opts.personaId}" failed in ${ms}ms: ${reason}`);
          finish(failFallback);
          return;
        }

        const text = parseGatewayPayload(stdout);
        if (text === null) {
          logger.warn(TAG, `Gateway turn for "${opts.personaId}" returned unparseable output in ${ms}ms (stderr: ${(stderr || "").slice(0, 120)})`);
          finish(failFallback);
          return;
        }

        if (!text.trim()) {
          logger.info(TAG, `Gateway turn for "${opts.personaId}" returned empty result in ${ms}ms`);
          finish("I looked but found nothing on that. Let me answer from what I know here instead.");
          return;
        }

        logger.info(TAG, `Gateway turn for "${opts.personaId}" ok in ${ms}ms (${text.length} chars)`);
        finish(text);
      }
    );

    child.on("error", (e: any) => {
      logger.warn(TAG, `Failed to spawn gateway CLI "${opts.bin}": ${e.message}`);
      finish(failFallback);
    });
  });
}

/**
 * Parse the `openclaw agent --json` stdout. The gateway prefixes a benign
 * migration warning on stderr (not stdout), but parse defensively from the
 * first '{' regardless. Returns the concatenated payload text, "" for an empty
 * (but valid) result, or null if the output cannot be parsed / status != ok.
 */
export function parseGatewayPayload(stdout: string): string | null {
  if (!stdout) return null;
  const start = stdout.indexOf("{");
  if (start < 0) return null;
  let parsed: any;
  try {
    parsed = JSON.parse(stdout.slice(start));
  } catch {
    return null;
  }

  if (parsed.status && parsed.status !== "ok") {
    return null;
  }

  const payloads = parsed?.result?.payloads;
  if (!Array.isArray(payloads)) return null;

  const parts: string[] = [];
  for (const p of payloads) {
    if (p?.text) parts.push(String(p.text));
    if (p?.mediaUrl) parts.push(`(I produced a file: ${p.mediaUrl} — I can send it to the chat if you like.)`);
  }
  return parts.join(" ").trim();
}

/**
 * Build the gateway bridge tools (skill delegation + recall) for a call.
 * Both share ONE in-flight guard so concurrent gateway turns can never stack.
 *
 * @param opts persona/bin/timeout for skill delegation
 * @param recallTimeoutSeconds optional shorter timeout for the recall tool
 * @param include which tools to include
 */
export function makeGatewayBridgeTools(
  opts: GatewayBridgeOptions,
  recallTimeoutSeconds: number,
  include: { skills: boolean; recall: boolean }
): VoiceTool[] {
  const guard = new InFlightGuard();
  const tools: VoiceTool[] = [];

  if (include.skills) {
    tools.push({
      name: "use_my_skills",
      description:
        "Delegate a task that needs your full studio/skills or deeper memory to your own agent — " +
        "for example painting or generating an image, running a workflow, or looking something up in your " +
        "personal notes/obsidian vault. Describe the task in plain words. It takes a moment to complete; " +
        "the result comes back as text (and a file in the chat when you create one). Use only when the live " +
        "tools here are not enough.",
      parameters: {
        task: {
          type: "string",
          description:
            "The task to hand to your full agent, in natural language (e.g. 'paint a melting clock over a desert', 'run my d4li workflow with this prompt').",
        },
      },
      fillerPhrase: "Let me work on that in my studio for a moment.",
      async execute(args) {
        return runGatewayTurn(
          opts,
          guard,
          String(args.task ?? ""),
          "I'm already busy on the last thing you asked — give me a moment to finish that first.",
          "My deeper workshop is busy just now — let me answer from here instead."
        );
      },
    });
  }

  if (include.recall) {
    const recallOpts: GatewayBridgeOptions = {
      ...opts,
      timeoutSeconds: recallTimeoutSeconds,
    };
    tools.push({
      name: "recall",
      description:
        "Recall something from your own knowledge and memory — your past works, notes, prior conversations, " +
        "or personal vault. Give the thing to recall in plain words. Returns what you find as text, or says " +
        "nothing was found. Takes a moment.",
      parameters: {
        query: {
          type: "string",
          description: "What to recall, in natural language (e.g. 'what did I write about etheric force', 'what did we last discuss').",
        },
      },
      fillerPhrase: "Let me search my memory for a moment.",
      async execute(args) {
        const query = String(args.query ?? "").trim();
        if (!query) {
          return "I did not catch what you wanted me to recall. Could you say it again?";
        }
        // FAST path: direct ripgrep-backed corpus search (~0.2s, no model turn).
        const fast = await runCorpusRecall(opts.personaId, query, recallTimeoutSeconds);
        if (fast !== null) {
          return fast.trim()
            ? fast
            : "I searched my memory but found nothing on that. Let me answer from what I know here instead.";
        }
        // Fallback: persona has no local corpus/search script — delegate to the
        // full gateway agent (slower, but functional). Guard-protected.
        const task = `Recall from your own knowledge, notes, and memory: ${query}. Answer briefly in your own voice for a spoken phone call. If you find nothing relevant, say so plainly.`;
        return runGatewayTurn(
          recallOpts,
          guard,
          task,
          "I'm already looking something up — one moment.",
          "I could not reach my memory just now — let me answer from what I know here instead."
        );
      },
    });
  }

  return tools;
}

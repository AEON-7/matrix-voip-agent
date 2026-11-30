import { existsSync, readFileSync } from "fs";
import { homedir } from "os";
import { resolve } from "path";
import { logger } from "./logger.js";
import { Config } from "./config.js";

const TAG = "persona-spec";

export interface PersonaSpecResult {
  /** Assembled persona spec text (AGENTS.md + SOUL.md + optional capped USER.md). "" when unavailable/disabled. */
  spec: string;
  /** Resolved persona id (e.g. "alice"), even when spec is empty — handy for the gateway bridge --agent flag. */
  personaId: string;
  /** Resolved workspace directory used (for logging). */
  workspaceDir: string;
}

/**
 * Resolve the persona id for this voip unit.
 *
 * Single source of truth = the Matrix localpart, so it can never drift from a
 * separate env. Precedence:
 *   1. VOICE_PERSONA (explicit override)
 *   2. localpart of MATRIX_USER_ID  (@alice:example.org -> "alice")
 */
export function resolvePersonaId(config: Config): string {
  const override = (process.env.VOICE_PERSONA || "").trim();
  if (override) return override;
  const userId = config.matrix.userId || "";
  return userId.replace(/^@/, "").split(":")[0] || "";
}

function resolveWorkspaceDir(personaId: string): string {
  const override = (process.env.VOICE_PERSONA_WORKSPACE || "").trim();
  if (override) return override;
  // Celina (default OpenClaw agent) uses workspace-main, not workspace-celina.
  if (personaId === "celina" || personaId === "default") {
    const main = resolve(homedir(), ".openclaw", "workspace-main");
    if (existsSync(main)) return main;
  }
  return resolve(homedir(), ".openclaw", `workspace-${personaId}`);
}

function readFileSafe(path: string): string {
  try {
    if (!existsSync(path)) return "";
    return readFileSync(path, "utf8").trim();
  } catch (err: any) {
    logger.warn(TAG, `Failed to read ${path}: ${err.message}`);
    return "";
  }
}

/**
 * Load the persona's REAL spec (AGENTS.md + SOUL.md from the persona workspace)
 * as the base system prompt, optionally plus a small capped slice of USER.md for
 * caller continuity.
 *
 * Fail-soft: if the persona spec feature is disabled, the persona cannot be
 * resolved, or AGENTS.md is missing/empty, returns spec="" so the caller falls
 * back to today's behavior (VLLM_SYSTEM_PROMPT env). Reading is synchronous and
 * happens once per call in the VoicePipeline constructor (same cost profile as
 * loadVoiceMemoryContext today) so edits to the workspace files are picked up
 * without restarting the unit.
 */
export function loadPersonaSpec(config: Config): PersonaSpecResult {
  const personaId = resolvePersonaId(config);

  if (!config.persona.specEnabled) {
    return { spec: "", personaId, workspaceDir: "" };
  }

  if (!personaId) {
    logger.warn(TAG, "Persona spec enabled but persona id could not be resolved; falling back to env prompt");
    return { spec: "", personaId, workspaceDir: "" };
  }

  const workspaceDir = resolveWorkspaceDir(personaId);
  const files = config.persona.specFiles;
  const sections: string[] = [];

  for (const name of files) {
    const path = resolve(workspaceDir, name);
    let content = readFileSafe(path);
    if (!content) continue;

    // Cap any single file so an unexpectedly large workspace doc cannot blow
    // the voice-call prompt budget / TTFT.
    if (content.length > config.persona.maxFileChars) {
      content = `${content.slice(0, config.persona.maxFileChars).trim()}\n\n[truncated for voice-call prompt budget]`;
    }
    sections.push(content);
  }

  // AGENTS.md is the spec the task requires; if not even one file loaded, bail
  // to the safe fallback. (The first configured file is the primary spec.)
  if (sections.length === 0) {
    logger.warn(TAG, `Persona spec enabled but no spec files found under ${workspaceDir}; falling back to env prompt`);
    return { spec: "", personaId, workspaceDir };
  }

  let spec = sections.join("\n\n");

  // Hard overall cap as a final guard.
  if (spec.length > config.persona.maxChars) {
    spec = `${spec.slice(0, config.persona.maxChars).trim()}\n\n[truncated for voice-call prompt budget]`;
  }

  logger.info(
    TAG,
    `Loaded persona spec for "${personaId}" from ${workspaceDir} ` +
      `(${files.join("+")}, ${spec.length} chars)`
  );

  return { spec, personaId, workspaceDir };
}

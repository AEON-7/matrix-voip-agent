import type { VoiceTool } from "./types.js";

/**
 * Spoken tool narration for VOICE_TTS_RESPONSE_MODE=stream: instead of the
 * static fillerPhrase, say what is actually being run, built from the call's
 * arguments. A tool's own narrate() wins; otherwise the defaults below apply.
 * Narrations are capped at NARRATION_MAX_CHARS and never read out command
 * arguments (flags, paths, values), only program names.
 */

export const NARRATION_MAX_CHARS = 90;

/** Collapse a free-text argument into something speakable. */
function speakableText(value: unknown): string {
  return String(value ?? "")
    .replace(/https?:\/\/\S+/g, "a link")
    .replace(/[`*_#<>{}\[\]|\\"]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[.?!,;:]+$/, "");
}

function firstWords(text: string, n: number): string {
  const words = text.split(" ").filter(Boolean);
  return words.length > n ? words.slice(0, n).join(" ") : words.join(" ");
}

/** Cap at maxChars on a word boundary and make sure it ends with a period. */
export function capNarration(text: string, maxChars = NARRATION_MAX_CHARS): string {
  let t = text.replace(/\s+/g, " ").trim();
  if (t.length > maxChars) {
    const cut = t.slice(0, maxChars - 1);
    const sp = cut.lastIndexOf(" ");
    t = (sp > 20 ? cut.slice(0, sp) : cut).replace(/[\s,;:.-]+$/, "");
  }
  if (!/[.!?]$/.test(t)) t += ".";
  return t;
}

/** Programs whose names are spelled out letter by letter. */
const SPELLED: Record<string, string> = {
  df: "d f", du: "d u", ls: "l s", ps: "p s", ip: "i p", ss: "s s", nc: "n c",
  wc: "w c", lsof: "l s of", lsblk: "l s block", lscpu: "l s c p u", lsusb: "l s u s b",
  lspci: "l s p c i", dmesg: "d message", nproc: "n proc", pwd: "p w d", cd: "c d",
  "nvidia-smi": "nvidia S M I", nvtop: "n v top", htop: "h top", btop: "b top", iostat: "i o stat",
  vmstat: "v m stat", systemctl: "system control", journalctl: "journal control",
  hostnamectl: "hostname control", timedatectl: "time date control", sha256sum: "sha 256 sum",
  md5sum: "m d 5 sum", npm: "n p m", npx: "n p x", ssh: "s s h", scp: "s c p",
  tr: "t r", jq: "j q", rg: "r g", fd: "f d", yq: "y q", nmap: "n map", ufw: "u f w",
};

const WRAPPERS = new Set(["sudo", "env", "time", "nice", "nohup", "timeout", "exec", "command", "doas", "stdbuf", "ionice"]);

/** Turn one program token into a speakable name, or null if it does not look like one. */
function speakProgram(token: string): string | null {
  let name = token.replace(/^["']|["']$/g, "");
  name = name.split("/").pop() || name;
  name = name.replace(/\.(sh|py|js|mjs|pl|rb)$/i, "");
  const lower = name.toLowerCase();
  if (SPELLED[lower]) return SPELLED[lower];
  // Anything that does not look like a plain program name (long, odd
  // characters, mostly digits, or secret-looking) is not read out.
  if (!/^[a-z][a-z0-9._+-]{0,23}$/i.test(name)) return null;
  if (/\d{4,}/.test(name) || /[A-Za-z0-9]{20,}/.test(name)) return null;
  const words = name.replace(/[._+-]+/g, " ").trim();
  // Short names with no vowel ("dd", "xz") are spelled out.
  if (words.length <= 3 && !/[aeiouy]/i.test(words)) return words.split("").join(" ");
  return words;
}

/** "df -h | grep nvme" -> "d f, then grep". Never includes flags, paths or values. */
export function speakableCommand(command: unknown): string {
  const cmd = String(command ?? "");
  const segments = cmd.split(/\|\||&&|[|;&\n]/).map((s) => s.trim()).filter(Boolean);
  const programs: string[] = [];
  for (const seg of segments) {
    const tokens = seg.split(/\s+/).filter(Boolean);
    let i = 0;
    while (i < tokens.length) {
      const t = tokens[i];
      if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(t)) { i++; continue; } // VAR=value (never read)
      if (WRAPPERS.has(t)) {
        i++;
        while (i < tokens.length && tokens[i].startsWith("-")) i++; // wrapper flags
        if (t === "timeout" && i < tokens.length && /^\d/.test(tokens[i])) i++;
        continue;
      }
      break;
    }
    if (i >= tokens.length) continue;
    const spoken = speakProgram(tokens[i]);
    if (spoken && programs[programs.length - 1] !== spoken) programs.push(spoken);
  }
  if (programs.length === 0) return "a command";
  if (programs.length > 4) return `${programs.slice(0, 3).join(", then ")}, and more`;
  return programs.join(", then ");
}

/** Narrations that never vary with the arguments (the filler cache stores a vetted take of each). */
export const STATIC_NARRATIONS: readonly string[] = [
  "Searching the web.",
  "Taking a look through the camera.",
  "Searching my memory.",
  "Running my skills on that.",
  "Checking the clock.",
  "Checking the server status.",
  "Sending that to the chat.",
  "Making a note of that.",
];

function defaultNarration(name: string, args: Record<string, any>): string {
  switch (name) {
    case "web_search": {
      const q = speakableText(args.query);
      return q ? `Searching the web for ${q}.` : "Searching the web.";
    }
    case "run_command":
      return `Running ${speakableCommand(args.command)}.`;
    case "look":
      return "Taking a look through the camera.";
    case "recall": {
      const q = speakableText(args.query);
      return q ? `Searching my memory for ${q}.` : "Searching my memory.";
    }
    case "use_my_skills": {
      const task = firstWords(speakableText(args.task), 6);
      return task ? `Running my skills on that: ${task}.` : "Running my skills on that.";
    }
    case "get_current_time":
      return "Checking the clock.";
    case "check_server_status":
      return "Checking the server status.";
    case "send_message":
      return "Sending that to the chat.";
    case "write_memory":
      return "Making a note of that.";
    default:
      return `Running ${name.replace(/[_-]+/g, " ").trim()}.`;
  }
}

/** Spoken line for a tool call. Falls back to fillerPhrase if narration throws or is empty. */
export function narrateToolCall(tool: VoiceTool | undefined, name: string, args: Record<string, any>): string {
  try {
    const own = tool?.narrate?.(args ?? {});
    const text = own && own.trim() ? own : defaultNarration(name, args ?? {});
    return capNarration(text);
  } catch {
    return tool?.fillerPhrase || capNarration(defaultNarration(name, {}));
  }
}

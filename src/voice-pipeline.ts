import sdk from "matrix-js-sdk";
import childProcess from "child_process";
import { writeFileSync, mkdirSync } from "fs";
import { join } from "path";
import { WhisperLocalSTT } from "./stt/whisper-local.js";
import { MacASR } from "./stt/mac-asr.js";
import { OmniASR } from "./stt/omni-asr.js";
import { OpenAIRealtimeSTT } from "./stt/openai-realtime.js";
import { ElevenLabsTTS } from "./tts/elevenlabs.js";
import { VoxtralTTS, VoiceSynthesisContext } from "./tts/voxtral-tts.js";
import { VLLMClient, ChatMessage, ChatContentPart, ChatResponse, StreamTurnResult, buildVoiceSystemPrompt } from "./llm/vllm-client.js";
import { VoiceTool, VoiceToolRichResult } from "./tools/types.js";
import { narrateToolCall, STATIC_NARRATIONS } from "./tools/narration.js";
import { FillerCache } from "./tts/filler-cache.js";
import { BUILT_IN_TOOLS } from "./tools/built-in.js";
import { makeLookTool, jpegDataUrl } from "./tools/look.js";
import { makeGatewayBridgeTools } from "./tools/gateway-agent.js";
import type { VideoFrameSource } from "./video/frame-sampler.js";
import { teeTtsAudio, type TtsFeedUtt, type TtsSpeechFeed } from "./video/tts-feed.js";
import { Config } from "./config.js";
import { loadVoiceMemoryContext } from "./memory-context.js";
import { loadPersonaSpec, resolvePersonaId } from "./persona-spec.js";
import { logger } from "./logger.js";
import { Readable } from "node:stream";

const TAG = "voice-pipeline";

type STTBackend = WhisperLocalSTT | OpenAIRealtimeSTT | MacASR | OmniASR;

interface TranscriptEntry {
  timestamp: string;
  speaker: "user" | "celina";
  text: string;
}

/** Per-turn state for VOICE_TTS_RESPONSE_MODE=stream. */
interface StreamTurnState {
  userText: string;
  t0: number;
  /** History index of this turn's user message. */
  startIndex: number;
  /** True once anything (filler, narration, reply chunk) is queued for speech. */
  queued: boolean;
  filler: "none" | "thinking" | "hesitation";
  speech: Promise<void>[];
  sentenceIndex: number;
  turnText: string;
  /** ms from turn start to the first LLM token / first speakable chunk, -1 if none. */
  firstTokenMs: number;
  firstChunkMs: number;
  hesitationTimer: ReturnType<typeof setTimeout> | null;
  llmRequests: number;
  toolCalls: number;
}

function pickOne(items: string[]): string {
  return items[Math.floor(Math.random() * items.length)];
}

/** "Still working" lines spoken while a slow tool runs. */
const KEEPALIVE_PHRASES: readonly string[] = [
  "Still working on it.",
  "Just a moment more.",
  "Almost there.",
  "Bear with me a second.",
  "Still on it.",
];

const STREAM_APOLOGY = "Sorry, I lost the thread there for a second. What were you asking?";
const STREAM_LOOP_GUARD = "I ran into a loop trying to process that. Let me just answer directly.";

/** Every fixed line the stream mode can speak (the filler cache stores a vetted take of each). */
export function fixedVoiceLines(config: Config): string[] {
  const s = config.voiceOutput.stream;
  return [...s.thinkingFillers, ...s.hesitationFillers, ...KEEPALIVE_PHRASES, ...STATIC_NARRATIONS, STREAM_APOLOGY, STREAM_LOOP_GUARD];
}

/** The persona's filler cache, or null when it does not apply (other modes, cache off, cloud TTS). */
export function makeFillerCache(config: Config, sampleRate: number): FillerCache | null {
  if (config.voiceOutput.ttsResponseMode !== "stream") return null;
  if (!config.voiceOutput.stream.fillerCache || !config.voxtral.enabled) return null;
  const voiceKey = [
    config.voxtral.model,
    config.voxtral.voice,
    process.env.VOXTRAL_TTS_MODE || "",
    config.voxtral.voiceDescription,
    config.voxtral.language,
    process.env.VOXTRAL_VOICE_CLONE_REF_AUDIO || "",
  ].join("|");
  return new FillerCache(config.voiceOutput.stream.fillerCacheDir, voiceKey, sampleRate);
}

/**
 * Boot-time: store a vetted take of each fixed line that has none yet, in the
 * persona's own voice. Does nothing outside stream mode. Never throws; a line
 * without a clean take is synthesized live during calls, as before.
 */
export async function prewarmVoiceFillers(config: Config): Promise<void> {
  try {
    const tts = new VoxtralTTS(
      config.voxtral.baseUrl,
      config.voxtral.voice,
      config.voxtral.model,
      config.voxtral.voiceDescription,
      config.voxtral.voiceStyleField,
      config.voxtral.language,
      config.voxtral.voiceStyleTemplate
    );
    const cache = makeFillerCache(config, tts.outputSampleRate);
    if (!cache) return;
    const lines = fixedVoiceLines(config);
    const t0 = Date.now();
    const r = await cache.prewarm(lines, (text) => tts.synthesize(text, {}));
    logger.info(
      TAG,
      `Filler cache: ${r.ready} of ${new Set(lines).size} fixed lines ready (${r.made} made now, ${Date.now() - t0}ms)` +
        (r.failed.length ? `; no clean take, will be synthesized live: ${r.failed.map((l) => JSON.stringify(l)).join(", ")}` : "")
    );
  } catch (err: any) {
    logger.warn(TAG, `Filler cache prewarm skipped: ${err.message}`);
  }
}

export interface AssembledVoicePrompt {
  systemPrompt: string;
  tools: VoiceTool[];
  personaId: string;
  personaSpecOn: boolean;
  /** True when the gateway bridge tools were registered. */
  bridgeRegistered: boolean;
}

/**
 * Assemble the voice-call system prompt + tool list.
 *
 * Pulled out of the VoicePipeline constructor so BOTH the per-call constructor
 * AND the boot self-check (index.ts) run the IDENTICAL code path — the boot
 * check then proves prompt assembly + tool registration at startup instead of
 * only on the first live call. PURE w.r.t. process state: it reads config and
 * the workspace spec files (synchronous, fail-soft) and builds strings/tool
 * objects; it does NOT touch Matrix, audio, or the gateway. Safe to call at
 * boot with videoSource undefined (look tool simply not registered).
 *
 * When the persona spec is off/unresolved and no bridge tools are enabled, the
 * returned systemPrompt + tools are byte-identical to the pre-parity behavior.
 */
export function assembleVoicePrompt(
  config: Config,
  callerDisplayName: string,
  videoActive: boolean,
  videoSource?: VideoFrameSource
): AssembledVoicePrompt {
  // VOICE_TTS_RESPONSE_MODE=stream gets its own wording (tool runs are
  // narrated by the system); every other mode keeps its exact prompt.
  const streamMode = config.voiceOutput.ttsResponseMode === "stream";
  const voiceStyle = streamMode
    ? " This is a live phone call. Keep replies concise and conversational, usually one to three sentences. Give a fuller, more thorough answer when the question genuinely demands it or the caller asks for depth. Speak in plain prose with no markdown, lists, code, or symbols."
    : " This is a live phone call. Keep replies concise and to the point, like a natural spoken conversation, usually one to three sentences. Speak in plain prose with no markdown, lists, code, or symbols. Only go deeper or more elaborate when the caller explicitly asks for detail, a story, planning, or step by step help.";

  // Persona spec (layer 1): use the REAL persona spec (workspace AGENTS.md +
  // SOUL.md) as the base prompt when enabled, replacing the drifting
  // VLLM_SYSTEM_PROMPT env. The env prompt is kept as an OPTIONAL addendum.
  // When the spec is off/unresolved, this falls through to today's exact
  // behavior (byte-identical system prompt).
  const personaSpecResult = loadPersonaSpec(config);
  const personaId = personaSpecResult.personaId || resolvePersonaId(config);
  const personaSpec = personaSpecResult.spec;

  let baseSystemPrompt: string;
  if (personaSpec) {
    // The workspace AGENTS.md is written for a TEXT agent (mentions group-room
    // @-mentions, markdown, file-producing skills). Append the spoken-call
    // discipline AFTER it and a short bridge line so those text-agent
    // instructions are not followed verbatim on a live voice call.
    const voiceBridge =
      " Note: this is a SPOKEN phone call, not a chat room — ignore any instructions above about group rooms, @-mentions, markdown, or producing files/links directly; just speak naturally.";
    baseSystemPrompt = `${personaSpec}\n\nThe caller's name is ${callerDisplayName}.${voiceStyle}${voiceBridge}`;
    // Keep VLLM_SYSTEM_PROMPT as an addendum when both are set.
    if (config.vllm.systemPrompt) {
      baseSystemPrompt += `\n\n${config.vllm.systemPrompt}`;
    }
  } else {
    baseSystemPrompt = config.vllm.systemPrompt
      ? `${config.vllm.systemPrompt}\n\nThe caller's name is ${callerDisplayName}.${voiceStyle}`
      : buildVoiceSystemPrompt(callerDisplayName);
  }

  const memoryContext = loadVoiceMemoryContext(config.voiceMemory);
  let systemPrompt = memoryContext
    ? `${baseSystemPrompt}\n\n${memoryContext}`
    : baseSystemPrompt;

  // Hybrid voice discipline: default spoken path is fast/no-think; escalate
  // when needed; narrate tools and memory writes out loud.
  const toolSpeech = streamMode
    ? `When you need a tool, just call it: the system announces each tool run aloud to the caller, so do not announce or describe the tool call yourself, and do not say you are making a note when you write a memory.`
    : `When you use tools, speak naturally about what you are doing. When you write a memory or note, say something like "making a note of this."`;
  systemPrompt += `\nVoice hybrid mode: prefer short spoken replies without internal monologue. When you need deeper reasoning, the system may switch you to deep/think mode — a brief spoken filler is already played. ${toolSpeech} You may update skills, heartbeats, goals, and schedules via tools when available. Never dump markdown, code fences, or hidden chain-of-thought into speech.`;

  // Never mutate BUILT_IN_TOOLS (shared module-level array across all calls /
  // units in this process). Always build a fresh list via spread.
  let tools: VoiceTool[] = [...BUILT_IN_TOOLS];

  // Gateway bridge tools (layers 2+3): recall + use_my_skills — on-demand
  // access to the persona's full skill/memory runtime via `openclaw agent`,
  // WITHOUT routing the conversational loop through the gateway. Registered
  // only when env-gated on (default off => tool list byte-identical to today).
  const bridgeTools: VoiceTool[] = [];
  if (config.skillBridge.enabled || config.recall.enabled) {
    if (!personaId) {
      logger.warn(TAG, "Gateway bridge requested but persona id unresolved; skipping bridge tools");
    } else {
      bridgeTools.push(
        ...makeGatewayBridgeTools(
          {
            personaId,
            bin: config.skillBridge.bin,
            timeoutSeconds: config.skillBridge.timeoutSeconds,
          },
          config.recall.timeoutSeconds,
          { skills: config.skillBridge.enabled, recall: config.recall.enabled }
        )
      );
    }
  }

  let bridgeRegistered = false;
  if (bridgeTools.length > 0) {
    tools = [...tools, ...bridgeTools];
    bridgeRegistered = true;
    const names = bridgeTools.map((t) => t.name).join(" and ");
    if (streamMode) {
      systemPrompt += `\nYou can use ${names} during this call to reach your own deeper skills, corpus, and memory; these take a few moments, and the system tells the caller while they run.`;
      systemPrompt += `\nYou have full autonomy on this call: write memories and notes, create or update skills, heartbeats, and scheduled/recurring tasks, cancel schedules that no longer apply, and use goal/task tools when helpful. Confirm side-effects briefly once they are done. Stay concise unless the caller wants depth.`;
    } else {
      systemPrompt += `\nYou can use ${names} during this call to reach your own deeper skills, corpus, and memory; these take a few moments, so say a brief word to the caller while they run (for example: "running that now" or "let me check on that").`;
      systemPrompt += `\nYou have full autonomy on this call: write memories and notes (say "making a note of this" when you do), create or update skills, heartbeats, and scheduled/recurring tasks, cancel schedules that no longer apply, and use goal/task tools when helpful. Prefer spoken confirmation of side-effects. Stay concise unless the caller wants depth.`;
    }
    logger.info(TAG, `Gateway bridge tools registered: ${bridgeTools.map((t) => t.name).join(", ")} (persona=${personaId})`);
  }

  // Register the look tool only when this call actually has live video —
  // voice-only calls keep the exact tool list and prompt they had before. The
  // boot self-check passes videoActive=false so look is correctly absent there.
  if (videoActive && videoSource) {
    tools = [...tools, makeLookTool(videoSource, config.video.lookMaxFrames)];
    systemPrompt += `\nThe caller's camera is on: call the "look" tool whenever seeing the camera would help.`;
    logger.info(TAG, `Look tool registered (video call): tools = ${tools.map((t) => t.name).join(", ")}`);
  }

  // Stream mode: the spoken-style rule sits in the middle of a long prompt
  // (persona spec, memory). Real calls showed 30-60 s monologues in reply to
  // one-line remarks, so the rule is restated last, where it carries most weight.
  if (streamMode) {
    systemPrompt += `
Remember, this is a conversation out loud. Answer in one to three short sentences, then stop and let the caller respond. Go longer only when the caller asks for depth or the question truly cannot be answered briefly.`;
  }

  return { systemPrompt, tools, personaId, personaSpecOn: !!personaSpec, bridgeRegistered };
}

/**
 * Direct voice pipeline — minimum latency path:
 *
 * Caller speaks → Whisper STT → transcript
 *   → vLLM (direct HTTP, streamed) → sentence chunks
 *   → ElevenLabs TTS (per sentence) → PipeWire → caller hears Celina
 *
 * No Matrix in the loop during the call. Transcript saved to file after hangup.
 */
export class VoicePipeline {
  private stt: STTBackend | null = null;
  private tts: ElevenLabsTTS | VoxtralTTS;
  private llm: VLLMClient;
  private running = false;
  private speaking = false;
  private processing = false;
  private pendingTranscript: string | null = null;
  private synthesisTail: Promise<void> = Promise.resolve();
  private speechTail: Promise<void> = Promise.resolve();
  private sttMode: "whisper" | "openai" | "omni" = "whisper";
  private openaiPwRecord: childProcess.ChildProcess | null = null;
  private currentTtsProc: childProcess.ChildProcess | null = null;
  private currentTtsStream: Readable | null = null;
  private tools: VoiceTool[] = BUILT_IN_TOOLS;
  /** Aborts the in-flight streamed LLM request on hangup (stream mode only). */
  private turnAbort: AbortController | null = null;
  /** Vetted takes of fixed lines (stream mode only; null otherwise). */
  private fillerCache: FillerCache | null = null;

  /** Prefer a filler that has a vetted take stored; fall back to any. */
  private pickFiller(items: string[]): string {
    const cached = this.fillerCache ? items.filter((l) => this.fillerCache!.has(l)) : [];
    return pickOne(cached.length ? cached : items);
  }

  // Conversation history for context
  private history: ChatMessage[] = [];
  private transcript: TranscriptEntry[] = [];
  private callStartTime: string;
  private callerDisplayName: string;
  private personaId: string;

  constructor(
    private config: Config,
    private client: sdk.MatrixClient,
    private roomId: string,
    private callerUserId: string,
    private videoSource?: VideoFrameSource,
    /** avatar add-on, VIDEO_AVATAR_FEED=tts: returns the face feed (null otherwise; then nothing changes) */
    private avatarFeed?: () => TtsSpeechFeed | null
  ) {
    this.callerDisplayName = config.calls.callerName || "caller";
    const videoActive = !!this.videoSource?.isActive();

    // Select TTS backend: Voxtral (local) or ElevenLabs (cloud)
    if (config.voxtral.enabled) {
      this.tts = new VoxtralTTS(
        config.voxtral.baseUrl,
        config.voxtral.voice,
        config.voxtral.model,
        config.voxtral.voiceDescription,
        config.voxtral.voiceStyleField,
        config.voxtral.language,
        config.voxtral.voiceStyleTemplate
      );
    } else {
      this.tts = new ElevenLabsTTS(
        config.elevenlabs.apiKey,
        config.elevenlabs.voiceId,
        config.elevenlabs.model
      );
    }

    // Assemble the system prompt + tool list through the SHARED pure function
    // so the per-call constructor and the boot self-check (index.ts) exercise
    // the IDENTICAL code path and can never drift. videoSource frame access for
    // the look tool is wired here (the function only needs isActive()).
    const assembled = assembleVoicePrompt(config, this.callerDisplayName, videoActive, this.videoSource);
    this.personaId = assembled.personaId;
    this.tools = assembled.tools;

    logger.info(
      TAG,
      `System prompt assembled: persona="${this.personaId || "(default)"}", ` +
        `personaSpec=${assembled.personaSpecOn ? "on" : "off"}, ${assembled.systemPrompt.length} chars, ` +
        `tools=[${this.tools.map((t) => t.name).join(", ")}]`
    );

    this.llm = new VLLMClient(
      config.vllm.baseUrl,
      config.vllm.apiKey,
      config.vllm.model,
      assembled.systemPrompt
    );

    this.fillerCache = makeFillerCache(config, this.tts.outputSampleRate);

    this.callStartTime = new Date().toISOString();
  }

  async start(): Promise<void> {
    if (this.running) return;
    this.running = true;

    // Start STT — prefer local whisper, fall back to OpenAI
    await this.startSTT();

    // Wire transcript events — this is the hot path
    this.stt!.on("transcript", (text: string) => this.handleTranscript(text));
    this.stt!.on("speech_started", () => logger.debug(TAG, "Caller started speaking"));

    logger.info(TAG, `Voice pipeline started (STT: ${this.sttMode}, LLM: direct vLLM)`);
  }

  private async startSTT(): Promise<void> {
    // Try Nemotron Omni ASR first when enabled; keep Voxtral/ElevenLabs for TTS.
    if (process.env.OMNI_ASR_ENABLED === "true") {
      const omniAsrUrl = process.env.OMNI_ASR_BASE_URL || this.config.vllm.baseUrl;
      const omniAsrKey = process.env.OMNI_ASR_API_KEY || this.config.vllm.apiKey || "EMPTY";
      const omniAsrModel = process.env.OMNI_ASR_MODEL || this.config.vllm.model;
      try {
        const omniAsr = new OmniASR(omniAsrUrl, omniAsrKey, omniAsrModel, this.config.pipewire.sttCapture);
        await omniAsr.start();
        this.stt = omniAsr;
        this.sttMode = "omni";
        logger.info(TAG, `Using Nemotron Omni ASR for STT (${omniAsrModel})`);
        return;
      } catch (err: any) {
        logger.warn(TAG, `Nemotron Omni ASR failed: ${err.message}, trying MacBook ASR`);
      }
    }

    // Try MacBook ASR next (fast, dedicated fallback)
    const macAsrUrl = process.env.MAC_ASR_URL;
    const macAsrKey = process.env.MAC_ASR_API_KEY;
    const macAsrModel = process.env.MAC_ASR_MODEL || "Voxtral-Mini-4B-Realtime-2602-MLX-4bit";
    if (macAsrUrl && macAsrKey) {
      try {
        const macAsr = new MacASR(macAsrUrl, macAsrKey, this.config.pipewire.sttCapture, macAsrModel);
        await macAsr.start();
        this.stt = macAsr;
        this.sttMode = "whisper"; // reuse label for logging
        logger.info(TAG, "Using MacBook ASR for STT");
        return;
      } catch (err: any) {
        logger.warn(TAG, "MacBook ASR failed, trying local whisper");
      }
    }

    if (this.config.whisper.enabled) {
      try {
        const whisper = new WhisperLocalSTT(
          this.config.whisper.serverUrl,
          this.config.pipewire.sttCapture,
          this.config.whisper.serverBin,
          this.config.whisper.modelPath,
          this.config.whisper.vadModelPath,
          this.config.whisper.language,
          this.config.whisper.autoStartServer,
          this.config.whisper.serverPort
        );
        await whisper.start();
        this.stt = whisper;
        this.sttMode = "whisper";
        logger.info(TAG, "Using local whisper.cpp for STT");
        return;
      } catch (err: any) {
        logger.warn(TAG, `Local whisper failed: ${err.message}, trying OpenAI fallback`);
      }
    }

    if (this.config.openai.apiKey) {
      const openai = new OpenAIRealtimeSTT(
        this.config.openai.apiKey,
        this.config.openai.sttModel
      );
      await openai.connect();
      this.startOpenAICapture(openai);
      this.stt = openai;
      this.sttMode = "openai";
      logger.info(TAG, "Using OpenAI Realtime for STT (fallback)");
      return;
    }

    throw new Error("No STT backend available");
  }

  private startOpenAICapture(stt: OpenAIRealtimeSTT): void {
    const { spawn } = childProcess;
    this.openaiPwRecord = spawn("pw-record", [
      `--target=${this.config.pipewire.sttCapture}`,
      "--format=s16", "--rate=24000", "--channels=1", "--latency=20ms", "-",
    ], { stdio: ["ignore", "pipe", "pipe"] });

    this.openaiPwRecord!.stdout?.on("data", (chunk: Buffer) => {
      if (this.running && stt.isConnected) stt.sendAudio(chunk);
    });

    this.openaiPwRecord!.on("exit", (code: number) => {
      if (this.running && this.sttMode === "openai") {
        setTimeout(() => this.startOpenAICapture(stt), 1000);
      }
    });
  }

  /**
   * Hot path: transcript arrives -> LLM -> TTS -> speaker.
   *
   * Full-response TTS uses the non-streaming, tool-capable chat path so the
   * model can act before we synthesize one complete utterance. Chunked mode
   * keeps the lower-latency streaming path, but that path cannot use tools.
   */
  private async handleTranscript(text: string): Promise<void> {
    if (!this.running) return;

    if (this.isIgnorableTranscript(text)) {
      logger.info(TAG, `Ignored non-actionable transcript: "${text.substring(0, 80)}"`);
      return;
    }

    if (this.speaking) {
      logger.info(TAG, `Dropped transcript during TTS playback: "${text.substring(0, 80)}"`);
      return;
    }

    if (this.processing) {
      this.pendingTranscript = text;
      logger.info(TAG, `Queued transcript while busy: "${text.substring(0, 80)}"`);
      return;
    }

    await this.processTranscript(text);
  }

  private isIgnorableTranscript(text: string): boolean {
    const normalized = text.trim().replace(/[。.!?,，、\s]/g, "");
    if (!normalized) return true;

    const lower = normalized.toLowerCase();
    if (/^(uh|um|umm|hmm|mm|mmm|ah|oh)$/.test(lower)) return true;

    // Qwen/Voxtral ASR sometimes emits short CJK filler from breathing,
    // room noise, or TTS bleed. Keep this deliberately narrow.
    if (/^[嗯啊呃额哦唔是好]+$/.test(normalized) && normalized.length <= 4) {
      return true;
    }

    return false;
  }

  private async processTranscript(text: string): Promise<void> {
    if (!this.running || this.processing) return;

    this.processing = true;
    const busyWarning = setTimeout(() => {
      logger.warn(TAG, "Turn still processing after 120s; keeping lock to prevent overlapping speech");
    }, 120000);
    const t0 = Date.now();
    logger.info(TAG, `[${this.sttMode}] ${this.callerDisplayName} said: "${text}"`);

    this.transcript.push({
      timestamp: new Date().toISOString(),
      speaker: "user",
      text,
    });

    try {
      if (this.config.voiceOutput.ttsResponseMode === "stream") {
        await this.processStreamTurn(text, t0);
        this.trimHistory();
        return;
      }

      const fullResponseTts = this.config.voiceOutput.ttsResponseMode === "full";

      if (fullResponseTts) {
        const enableThinking = this.shouldEnableThinking(text);
        this.history.push(this.buildUserMessage(text));

        // Deep (thinking) path is slower; speak a brief filler so the caller
        // is not left in silence while the model reasons.
        let thinkingFiller: Promise<void> | null = null;
        if (enableThinking) {
          const fillers = [
            "Hmm, let me think about that for a minute.",
            "Let me check on that.",
            "Good question — give me a second to think it through.",
            "Hmm, let me consider that carefully.",
            "One moment while I work through this.",
          ];
          const phrase = fillers[Math.floor(Math.random() * fillers.length)];
          logger.info(TAG, `Deep path thinking filler: "${phrase}"`);
          thinkingFiller = this.speakSentence(phrase);
        }

        const response = await this.llm.chat(this.history, this.tools, enableThinking);
        logger.info(
          TAG,
          `Full voice LLM response ready in ${Date.now() - t0}ms ` +
            `(mode=${enableThinking ? "deep" : "fast"}, tools=${response.toolCalls.length})`
        );

        if (thinkingFiller) await thinkingFiller;

        if (response.toolCalls.length > 0) {
          await this.handleToolCalls(response, t0, 0, (process.env.VLLM_VOICE_TOOLS_THINKING ?? "on") !== "off" || enableThinking);
        } else if (response.content.trim()) {
          await this.speakAndLog(response.content, t0);
        } else {
          // Thinking can consume the whole budget and leave content empty
          // (reasoning went to reasoning_content / hit the token limit) — which
          // would otherwise end the turn in SILENCE. Retry once on the FAST
          // path so the caller always gets a spoken answer.
          logger.warn(TAG, "Empty turn (likely thinking-only); retrying fast for a spoken answer");
          const retry = await this.llm.chat(this.history, this.tools, false);
          if (retry.toolCalls.length > 0) {
            await this.handleToolCalls(retry, t0, 0, false);
          } else if (retry.content.trim()) {
            await this.speakAndLog(retry.content, t0);
          } else {
            await this.speakAndLog("Sorry, I lost the thread there for a second. What were you asking?", t0);
          }
        }

        this.trimHistory();
        return;
      }

      let fullResponse = "";
      let sentenceCount = 0;
      const speechJobs: Promise<void>[] = [];

      for await (const sentence of this.llm.streamSentences(this.history, text)) {
        if (!this.running) break;
        fullResponse += sentence + " ";
        sentenceCount++;
        if (sentenceCount === 1) {
          logger.info(TAG, `First voice text chunk ready in ${Date.now() - t0}ms`);
        }

        // Queue speech while continuing to read the LLM stream. Playback stays ordered.
        speechJobs.push(this.speakSentence(sentence, {
          userText: text,
          turnText: `${fullResponse}${sentence}`,
          sentenceIndex: sentenceCount,
        }));
      }

      await Promise.all(speechJobs);

      if (fullResponse.trim()) {
        this.history.push({ role: "user", content: text });
        this.history.push({ role: "assistant", content: fullResponse.trim() });
        this.transcript.push({
          timestamp: new Date().toISOString(),
          speaker: "celina",
          text: fullResponse.trim(),
        });
        const totalMs = Date.now() - t0;
        logger.info(TAG, `Turn complete in ${totalMs}ms (${sentenceCount} sentences): "${fullResponse.substring(0, 80)}..."`);
      }

      this.trimHistory();
    } catch (err: any) {
      logger.error(TAG, `LLM/TTS error: ${err.message}`);
    } finally {
      clearTimeout(busyWarning);
      this.processing = false;

      const next = this.pendingTranscript;
      this.pendingTranscript = null;
      if (this.running && next) {
        setTimeout(() => this.handleTranscript(next).catch((err: any) => {
          logger.error(TAG, `Queued transcript error: ${err.message}`);
        }), 0);
      }
    }
  }

  // -----------------------------------------------------------------------
  // VOICE_TTS_RESPONSE_MODE=stream: streamed, tool-capable turns. Speech
  // starts as soon as the first chunk exists, tools run when the stream ends
  // with tool calls, and fillers (thinking, hesitation, tool narration) go
  // through the same serialized speakSentence() queue as everything else.
  // -----------------------------------------------------------------------

  private async processStreamTurn(text: string, t0: number): Promise<void> {
    const cfg = this.config.voiceOutput.stream;
    const enableThinking = this.shouldEnableThinking(text);
    this.history.push(this.buildUserMessage(text));

    const turn: StreamTurnState = {
      userText: text,
      t0,
      startIndex: this.history.length - 1,
      queued: false,
      filler: "none",
      speech: [],
      sentenceIndex: 0,
      turnText: "",
      firstTokenMs: -1,
      firstChunkMs: -1,
      hesitationTimer: null,
      llmRequests: 0,
      toolCalls: 0,
    };

    if (enableThinking) {
      // Deep turn: speak a thinking filler right away, before the LLM answers.
      const phrase = this.pickFiller(cfg.thinkingFillers);
      turn.filler = "thinking";
      logger.info(TAG, `Deep turn thinking filler: "${phrase}"`);
      this.queueTurnSpeech(turn, phrase, false);
    } else if (cfg.hesitationMs > 0) {
      // Normal turn: one short hesitation if nothing has been queued in time.
      turn.hesitationTimer = setTimeout(() => {
        turn.hesitationTimer = null;
        if (turn.queued || !this.running) return;
        const phrase = this.pickFiller(cfg.hesitationFillers);
        turn.filler = "hesitation";
        logger.info(TAG, `Hesitation filler after ${Date.now() - t0}ms: "${phrase}"`);
        this.queueTurnSpeech(turn, phrase, false);
      }, cfg.hesitationMs);
      turn.hesitationTimer.unref?.();
    }

    try {
      const first = await this.streamLLM(turn, enableThinking);
      if (!this.running) return;
      if (first.toolCalls.length > 0) {
        const toolsThinking = (process.env.VLLM_VOICE_TOOLS_THINKING ?? "on") !== "off" || enableThinking;
        await this.runStreamTools(turn, first, 0, toolsThinking);
      } else if (first.content) {
        this.recordAssistantText(first.content);
      } else {
        // Thinking can consume the whole budget and leave content empty.
        // Retry once on the fast path so the caller always gets an answer.
        logger.warn(TAG, "Empty stream turn (likely thinking-only); retrying fast for a spoken answer");
        const retry = await this.streamLLM(turn, false);
        if (!this.running) return;
        if (retry.toolCalls.length > 0) {
          await this.runStreamTools(turn, retry, 0, false);
        } else if (retry.content) {
          this.recordAssistantText(retry.content);
        } else {
          this.speakStreamLine(turn, STREAM_APOLOGY);
        }
      }
    } finally {
      this.cancelHesitation(turn);
      this.turnAbort = null;
      // Hold the turn lock until everything queued has played, like chunked mode.
      await Promise.all(turn.speech);
      logger.info(
        TAG,
        `Stream turn complete in ${Date.now() - t0}ms: first LLM token ${turn.firstTokenMs}ms, ` +
          `first speakable chunk ${turn.firstChunkMs}ms, filler=${turn.filler}, ` +
          `mode=${enableThinking ? "deep" : "fast"}, llm requests=${turn.llmRequests}, tool calls=${turn.toolCalls}, ` +
          `chunks=${turn.sentenceIndex}`
      );
    }
  }

  /** One streamed LLM request for the current turn; chunks are queued for speech as they arrive. */
  private async streamLLM(turn: StreamTurnState, enableThinking: boolean): Promise<StreamTurnResult> {
    this.limitPromptImages(turn.startIndex);
    const ac = new AbortController();
    this.turnAbort = ac;
    turn.llmRequests++;
    return this.llm.streamTurn(this.history, this.tools, enableThinking, {
      signal: ac.signal,
      firstChunkMinChars: this.config.voiceOutput.stream.firstChunkMinChars,
      minChunkChars: this.config.voiceOutput.stream.minChunkChars,
      onFirstToken: () => {
        if (turn.firstTokenMs < 0) turn.firstTokenMs = Date.now() - turn.t0;
      },
      onChunk: (chunk) => {
        if (!this.running) return;
        if (turn.firstChunkMs < 0) {
          turn.firstChunkMs = Date.now() - turn.t0;
          logger.info(TAG, `First speakable chunk in ${turn.firstChunkMs}ms`);
        }
        this.queueTurnSpeech(turn, chunk, true);
      },
    });
  }

  /** Run the tool calls of a streamed response, then stream the follow-up. */
  private async runStreamTools(
    turn: StreamTurnState,
    response: ChatResponse,
    depth: number,
    enableThinking: boolean
  ): Promise<void> {
    if (depth >= 3) {
      logger.warn(TAG, "Max tool call depth reached");
      this.speakStreamLine(turn, STREAM_LOOP_GUARD);
      return;
    }

    const toolCallIds = response.toolCalls.map((tc, i) => tc.id || `call_${Date.now()}_${depth}_${i}`);
    this.history.push({
      role: "assistant",
      content: response.content || "",
      tool_calls: response.toolCalls.map((tc, i) => ({
        id: toolCallIds[i],
        type: "function",
        function: { name: tc.name, arguments: JSON.stringify(tc.arguments) },
      })),
    });
    if (response.content) {
      this.transcript.push({ timestamp: new Date().toISOString(), speaker: "celina", text: response.content });
    }

    for (let i = 0; i < response.toolCalls.length; i++) {
      const tc = response.toolCalls[i];
      const tool = this.tools.find((t) => t.name === tc.name);
      turn.toolCalls++;
      if (!tool) {
        logger.warn(TAG, `Unknown tool: ${tc.name}`);
        this.history.push({ role: "tool", content: `Error: unknown tool "${tc.name}"`, tool_call_id: toolCallIds[i] });
        continue;
      }

      const spoken = this.config.voiceOutput.stream.toolNarration
        ? narrateToolCall(tool, tc.name, tc.arguments)
        : tool.fillerPhrase;
      logger.info(TAG, `Tool call: ${tc.name}(${JSON.stringify(tc.arguments)}) — narration: "${spoken}"`);
      this.queueTurnSpeech(turn, spoken, false);

      const keepalive = this.startToolKeepalive(tc.name);
      const tTool = Date.now();
      let result: string | VoiceToolRichResult;
      try {
        result = await tool.execute(tc.arguments);
        if (typeof result === "string" && result.startsWith("__SEND_MATRIX__:")) {
          const msg = result.slice("__SEND_MATRIX__:".length);
          try {
            await this.client.sendMessage(this.roomId, { msgtype: "m.text", body: msg } as any);
            result = `Message sent to chat: "${msg}"`;
          } catch (err: any) {
            result = `Failed to send message: ${err.message}`;
          }
        }
      } catch (err: any) {
        result = `Tool error: ${err.message}`;
      } finally {
        keepalive.stop();
      }
      const resultText = typeof result === "string" ? result : result.text;
      logger.info(TAG, `Tool ${tc.name} completed in ${Date.now() - tTool}ms: "${resultText.substring(0, 100)}"`);
      // Narration and keepalives are already queued ahead of anything the
      // follow-up says, so there is no need to wait for them here.
      this.pushToolResult(result, toolCallIds[i]);
    }

    if (!this.running) return;
    const followUp = await this.streamLLM(turn, enableThinking);
    if (!this.running) return;
    if (followUp.toolCalls.length > 0) {
      await this.runStreamTools(turn, followUp, depth + 1, enableThinking);
    } else if (followUp.content) {
      this.recordAssistantText(followUp.content);
    } else {
      logger.warn(TAG, "Empty follow-up after tools; retrying fast for a spoken answer");
      const retry = await this.streamLLM(turn, false);
      if (!this.running) return;
      if (retry.toolCalls.length > 0) {
        await this.runStreamTools(turn, retry, depth + 1, false);
      } else if (retry.content) {
        this.recordAssistantText(retry.content);
      } else {
        this.speakStreamLine(turn, STREAM_APOLOGY);
      }
    }
  }

  /** Queue one utterance for the turn without waiting for playback. */
  private queueTurnSpeech(turn: StreamTurnState, text: string, isReply: boolean): void {
    turn.queued = true;
    this.cancelHesitation(turn);
    let context: VoiceSynthesisContext = {};
    if (isReply) {
      turn.sentenceIndex++;
      turn.turnText = turn.turnText ? `${turn.turnText} ${text}` : text;
      context = { userText: turn.userText, turnText: turn.turnText, sentenceIndex: turn.sentenceIndex };
    }
    turn.speech.push(this.speakSentence(text, context).catch(() => {}));
  }

  /** A fixed line (apology, loop guard): spoken, stored in history and transcript. */
  private speakStreamLine(turn: StreamTurnState, text: string): void {
    this.recordAssistantText(text);
    this.queueTurnSpeech(turn, text, true);
  }

  private recordAssistantText(text: string): void {
    this.history.push({ role: "assistant", content: text });
    this.transcript.push({ timestamp: new Date().toISOString(), speaker: "celina", text });
  }

  private cancelHesitation(turn: StreamTurnState): void {
    if (turn.hesitationTimer) {
      clearTimeout(turn.hesitationTimer);
      turn.hesitationTimer = null;
    }
  }

  /**
   * Keep every stream-mode request within the server's image limit
   * (VOICE_MAX_PROMPT_IMAGES, default 2). Only the most recent look result and
   * the current user turn (VIDEO_AUTO_ATTACH) may keep image parts, newest
   * first, up to the cap; everything else collapses to the same text stub
   * trimHistory() uses.
   */
  private limitPromptImages(turnStartIndex: number): void {
    let budget = this.config.voiceOutput.stream.maxPromptImages;
    let lookSeen = false;
    for (let i = this.history.length - 1; i >= 0; i--) {
      const msg = this.history[i];
      if (!Array.isArray(msg.content)) continue;
      const parts = msg.content;
      const imageCount = parts.filter((p) => p.type === "image_url").length;
      if (imageCount === 0) continue;

      const firstText = parts.find((p): p is Extract<ChatContentPart, { type: "text" }> => p.type === "text")?.text ?? "";
      const isLook = msg.role === "tool" || (msg.role === "user" && firstText.startsWith("[camera frames returned by the look tool]"));
      let allow = 0;
      if (isLook) {
        if (!lookSeen) allow = budget;
        lookSeen = true;
      } else if (msg.role === "user" && i >= turnStartIndex) {
        allow = budget;
      }
      allow = Math.min(allow, imageCount);
      budget -= allow;

      if (allow === imageCount) continue;
      const text = parts
        .filter((p): p is Extract<ChatContentPart, { type: "text" }> => p.type === "text")
        .map((p) => p.text)
        .join("\n");
      const omitted = imageCount - allow;
      if (allow === 0) {
        msg.content = `${text}\n[${omitted} camera frame(s) omitted]`.trim();
      } else {
        // Keep the freshest frames (look returns oldest first).
        const images = parts.filter((p) => p.type === "image_url").slice(-allow);
        msg.content = [{ type: "text", text: `${text}\n[${omitted} camera frame(s) omitted]`.trim() }, ...images];
      }
    }
  }

  private shouldEnableThinking(text: string): boolean {
    const mode = (process.env.VLLM_VOICE_THINKING_MODE || "auto").toLowerCase();
    if (["1", "true", "on", "always", "deep"].includes(mode)) return true;
    if (["0", "false", "off", "never", "fast"].includes(mode)) return false;

    const lower = text.toLowerCase();
    // Long turns and multi-step asks deserve the deep model.
    if (text.length > 700) return true;
    // Hybrid: casual chat stays on aeon-fast (/no_think path). Deeper work
    // escalates to aeon-deep with spoken fillers while reasoning.
    return /\b(think hard|think this through|deep dive|reason through|work through|analy[sz]e|prove|derive|calculate|debug|architect|design|implement|refactor|research|plan|strategy|compare|trade-?off|why does|how does|walk me through|step by step|break down|investigate|troubleshoot|root cause)\b/.test(lower);
  }

  /**
   * Build the user turn message. With VIDEO_AUTO_ATTACH=latest and a live
   * camera, the freshest ring-buffer frame rides along as an image part.
   * The look tool remains the primary vision path; this mode trades tokens
   * for zero-latency visual context. Default is off.
   */
  private buildUserMessage(text: string): ChatMessage {
    if (this.config.video.autoAttach === "latest" && this.videoSource?.isActive()) {
      const [frame] = this.videoSource.getFrames(1);
      if (frame) {
        logger.info(TAG, "Auto-attaching latest camera frame to user turn");
        return {
          role: "user",
          content: [
            { type: "text", text },
            { type: "image_url", image_url: { url: jpegDataUrl(frame.jpeg) } },
          ],
        };
      }
    }
    return { role: "user", content: text };
  }

  private trimHistory(): void {
    // Camera frames are expensive (1-2k tokens each at 512px). Once the turn
    // that used them is over, collapse image parts to a text stub — the model
    // can always call look again for a fresh frame.
    for (const msg of this.history) {
      if (Array.isArray(msg.content)) {
        const text = msg.content
          .filter((p): p is Extract<ChatContentPart, { type: "text" }> => p.type === "text")
          .map((p) => p.text)
          .join("\n");
        const imageCount = msg.content.filter((p) => p.type === "image_url").length;
        msg.content = imageCount > 0
          ? `${text}\n[${imageCount} camera frame(s) omitted]`.trim()
          : text;
      }
    }

    const maxMessages = parseInt(process.env.VOICE_HISTORY_MAX_MESSAGES || "24", 10);
    const keepMessages = parseInt(process.env.VOICE_HISTORY_KEEP_MESSAGES || "12", 10);
    if (this.history.length > maxMessages) {
      this.history = this.history.slice(-keepMessages);
    }
  }

  /**
   * Handle tool calls: filler speech → execute → LLM follow-up
   */
  private async handleToolCalls(
    response: import("./llm/vllm-client.js").ChatResponse,
    t0: number,
    depth: number = 0,
    enableThinking: boolean = false
  ): Promise<void> {
    if (depth >= 3) {
      logger.warn(TAG, "Max tool call depth reached");
      await this.speakAndLog("I ran into a loop trying to process that. Let me just answer directly.", t0);
      return;
    }

    const toolCallIds = response.toolCalls.map(
      (tc, i) => tc.id || `call_${Date.now()}_${depth}_${i}`
    );

    // Add assistant message with tool calls to history
    this.history.push({
      role: "assistant",
      content: response.content || "",
      tool_calls: response.toolCalls.map((tc, i) => ({
        id: toolCallIds[i],
        type: "function",
        function: { name: tc.name, arguments: JSON.stringify(tc.arguments) },
      })),
    });

    for (let i = 0; i < response.toolCalls.length; i++) {
      const tc = response.toolCalls[i];
      const tool = this.tools.find(t => t.name === tc.name);

      if (!tool) {
        logger.warn(TAG, `Unknown tool: ${tc.name}`);
        this.history.push({
          role: "tool",
          content: `Error: unknown tool "${tc.name}"`,
          tool_call_id: toolCallIds[i],
        });
        continue;
      }

      // Speak filler phrase while tool executes
      logger.info(TAG, `Tool call: ${tc.name}(${JSON.stringify(tc.arguments)}) — filler: "${tool.fillerPhrase}"`);
      const fillerPromise = this.speakSentence(tool.fillerPhrase);

      // Arm a periodic "still working" keepalive so a cold/contended gateway
      // turn (25-60s) does not leave the caller in dead air after the single
      // up-front fillerPhrase. The keepalive drains through the SAME serialized
      // speakSentence queue, so it can never overlap real speech; it is disarmed
      // the moment execute() resolves.
      const keepalive = this.startToolKeepalive(tc.name);

      // Execute tool in parallel with filler speech
      const tTool = Date.now();
      let result: string | VoiceToolRichResult;
      try {
        result = await tool.execute(tc.arguments);

        // Special handling for send_message tool
        if (typeof result === "string" && result.startsWith("__SEND_MATRIX__:")) {
          const msg = result.slice("__SEND_MATRIX__:".length);
          try {
            await this.client.sendMessage(this.roomId, { msgtype: "m.text", body: msg } as any);
            result = `Message sent to chat: "${msg}"`;
          } catch (err: any) {
            result = `Failed to send message: ${err.message}`;
          }
        }
      } catch (err: any) {
        result = `Tool error: ${err.message}`;
      } finally {
        // Disarm keepalive as soon as execute() settles, before we wait on any
        // in-flight keepalive utterance below.
        keepalive.stop();
      }

      const resultText = typeof result === "string" ? result : result.text;
      logger.info(TAG, `Tool ${tc.name} completed in ${Date.now() - tTool}ms: "${resultText.substring(0, 100)}"`);

      // Wait for the up-front filler AND any in-flight keepalive utterance to
      // finish before speaking the result, so playback stays ordered.
      await fillerPromise;
      await keepalive.drained();

      this.pushToolResult(result, toolCallIds[i]);
    }

    // Call LLM again with tool results
    const followUp = await this.llm.chat(this.history, this.tools, enableThinking);

    if (followUp.toolCalls.length > 0) {
      await this.handleToolCalls(followUp, t0, depth + 1, enableThinking);
    } else if (followUp.content) {
      await this.speakAndLog(followUp.content, t0);
    }
  }

  /**
   * Arm a periodic "still working" keepalive for a slow tool run.
   *
   * Returns a handle: call .stop() the moment the tool resolves, then await
   * .drained() before speaking the result so any in-flight keepalive utterance
   * finishes first.
   *
   * Safety / no-overlap: keepalive lines are enqueued through the SAME
   * serialized speakSentence() queue as every other utterance, and we never
   * schedule the NEXT keepalive until the PREVIOUS one's playback promise has
   * settled (recursive setTimeout, not setInterval). So a keepalive can never
   * overlap real speech, and if the tool finishes during a keepalive utterance,
   * stop() prevents any further scheduling and drained() lets the current one
   * complete. Off => zero behavior change (matches the pre-fix single-filler).
   */
  private startToolKeepalive(toolName: string): { stop: () => void; drained: () => Promise<void> } {
    const cfg = this.config.toolKeepalive;
    if (!cfg.enabled) {
      return { stop: () => {}, drained: () => Promise.resolve() };
    }

    const phrases = KEEPALIVE_PHRASES;

    let stopped = false;
    let count = 0;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let inFlight: Promise<void> = Promise.resolve();

    const schedule = (delayMs: number) => {
      timer = setTimeout(() => {
        timer = null;
        if (stopped || !this.running || count >= cfg.maxFillers) return;
        count++;
        const phrase = phrases[(count - 1) % phrases.length];
        logger.info(TAG, `Tool ${toolName} still running — keepalive filler #${count}: "${phrase}"`);
        // speakSentence serializes against all other speech; await it before
        // scheduling the next keepalive so they never stack.
        inFlight = this.speakSentence(phrase).catch(() => {});
        inFlight.then(() => {
          if (stopped || !this.running || count >= cfg.maxFillers) return;
          schedule(cfg.intervalSeconds * 1000);
        });
      }, delayMs);
      timer.unref?.();
    };

    schedule(cfg.initialDelaySeconds * 1000);

    return {
      stop: () => {
        stopped = true;
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
      },
      drained: () => inFlight,
    };
  }

  /**
   * Push a tool result to history. Image-bearing results (the look tool)
   * become OpenAI image_url content parts.
   *
   * VIDEO_LOOK_IMAGE_ROLE=tool (default) puts the image parts directly in the
   * role:"tool" message. Set "user" if the model's chat template rejects
   * images inside tool messages — the tool message then carries only the text
   * and the frames ride in an immediately following user message.
   */
  private pushToolResult(result: string | VoiceToolRichResult, toolCallId: string): void {
    if (typeof result === "string" || !result.images?.length) {
      this.history.push({
        role: "tool",
        content: typeof result === "string" ? result : result.text,
        tool_call_id: toolCallId,
      });
      return;
    }

    const imageParts: ChatContentPart[] = result.images.map((jpeg) => ({
      type: "image_url",
      image_url: { url: jpegDataUrl(jpeg) },
    }));

    const imageRole = this.config.video.lookImageRole;
    if (imageRole === "user") {
      this.history.push({ role: "tool", content: result.text, tool_call_id: toolCallId });
      this.history.push({
        role: "user",
        content: [
          { type: "text", text: "[camera frames returned by the look tool]" },
          ...imageParts,
        ],
      });
    } else {
      this.history.push({
        role: "tool",
        content: [{ type: "text", text: result.text }, ...imageParts],
        tool_call_id: toolCallId,
      });
    }
  }

  /**
   * Speak text and log to transcript
   */
  private async speakAndLog(text: string, t0: number): Promise<void> {
    // Strip markdown for TTS
    const clean = text
      .replace(/\*\*(.+?)\*\*/g, "$1")
      .replace(/\*(.+?)\*/g, "$1")
      .replace(/`(.+?)`/g, "$1")
      .replace(/```[\s\S]*?```/g, "")
      .replace(/#{1,6}\s/g, "")
      .replace(/\[(.+?)\]\(.+?\)/g, "$1")
      .trim();

    if (!clean) return;

    this.history.push({ role: "assistant", content: text });
    this.transcript.push({
      timestamp: new Date().toISOString(),
      speaker: "celina",
      text,
    });

    if (this.config.voiceOutput.ttsResponseMode === "full") {
      await this.speakSentence(clean, {
        turnText: text,
        sentenceIndex: 1,
      });
    } else {
      // Split into sentences and speak each
      const sentences = clean.match(/[^.!?]+[.!?]+/g) || [clean];
      for (const sentence of sentences) {
        if (!this.running) break;
        const trimmed = sentence.trim();
        if (trimmed.length > 5) {
          await this.speakSentence(trimmed, {
            turnText: text,
          });
        }
      }
    }

    const totalMs = Date.now() - t0;
    logger.info(TAG, `Turn complete in ${totalMs}ms: "${text.substring(0, 80)}..."`);
  }

  async speakSentence(text: string, context: VoiceSynthesisContext = {}): Promise<void> {
    if (!this.running) return;

    const synthStarted = Date.now();
    // Avatar (VIDEO_AVATAR_FEED=tts only): one face utterance per TTS request,
    // opened in call order so the face renders in playback order.
    const face = this.openAvatarFeed();
    const synthJob = this.synthesisTail.then(async () => {
      if (!this.running) return;
      let pcm: Buffer | Readable;
      try {
        pcm = await this.synthesizeSpeech(text, context);
      } catch (err) {
        face?.cancel();
        throw err;
      }
      logger.info(TAG, `Speech chunk synthesized in ${Date.now() - synthStarted}ms (${text.length} chars)`);
      return face ? teeTtsAudio(face, pcm) : pcm;
    });

    this.synthesisTail = synthJob.then(
      () => undefined,
      () => undefined
    );

    const playJob = this.speechTail.then(async () => {
      let pcm: Buffer | Readable | undefined;
      try {
        pcm = await synthJob;
      } catch (err: any) {
        logger.error(TAG, `TTS error for sentence: ${err.message}`);
        return;
      }

      if (!this.running || !pcm) {
        if (face) {
          face.cancel();
          if (pcm && !Buffer.isBuffer(pcm)) pcm.destroy(); // stop the eager read of a request that will not play
        }
        return;
      }

      this.speaking = true;
      const playStarted = Date.now();
      try {
        await this.playToTTS(pcm, face);
        logger.info(TAG, `Speech chunk played in ${Date.now() - playStarted}ms (${text.length} chars)`);
      } catch (err: any) {
        logger.error(TAG, `TTS playback error for sentence: ${err.message}`);
      } finally {
        this.speaking = false;
      }
    });

    this.speechTail = playJob.then(
      () => undefined,
      () => undefined
    );

    await playJob;
  }

  private synthesizeSpeech(text: string, context: VoiceSynthesisContext): Promise<Buffer | Readable> {
    // Stream mode: fixed lines (fillers, static narrations, keepalives) play from
    // the vetted cache when a take is stored. Reply chunks always carry a
    // sentenceIndex and are never served from it.
    if (this.fillerCache && context.sentenceIndex === undefined) {
      const hit = this.fillerCache.get(text);
      if (hit) {
        logger.debug(TAG, `Fixed line from cache (${hit.length} bytes): "${text}"`);
        return Promise.resolve(hit);
      }
    }
    if (this.tts instanceof VoxtralTTS) {
      if (process.env.VOXTRAL_STREAMING === "true") {
        return this.tts.synthesizeStream(text, context);
      }
      return this.tts.synthesize(text, context);
    }
    return this.tts.synthesize(text);
  }

  /** Avatar feed handle for one TTS request, or null (always null unless VIDEO_AVATAR_FEED=tts). */
  private openAvatarFeed(): TtsFeedUtt | null {
    if (!this.avatarFeed) return null;
    try {
      return this.avatarFeed()?.begin(this.tts.outputSampleRate) ?? null;
    } catch {
      return null; // the face never affects the audio
    }
  }

  private playToTTS(pcmOrStream: Buffer | Readable, face?: TtsFeedUtt | null): Promise<void> {
    const { spawn } = childProcess;
    return new Promise((resolve, reject) => {
      let settled = false;
      let timeout: ReturnType<typeof setTimeout> | null = null;
      const proc = spawn("pw-play", [
        `--target=${this.config.pipewire.ttsSink}`,
        "--format=s16",
        `--rate=${this.tts.outputSampleRate}`,
        "--channels=1",
        "-",
      ], { stdio: ["pipe", "ignore", "pipe"] });
      this.currentTtsProc = proc;
      face?.playStart();

      const finish = (err?: Error) => {
        if (settled) return;
        settled = true;
        if (timeout) clearTimeout(timeout);
        if (this.currentTtsProc === proc) this.currentTtsProc = null;
        if (!Buffer.isBuffer(pcmOrStream) && this.currentTtsStream === pcmOrStream) {
          this.currentTtsStream = null;
        }
        if (err && this.running) reject(err);
        else resolve();
      };

      proc.stderr?.on("data", (data: Buffer) => {
        const msg = data.toString().trim();
        if (msg) logger.warn(TAG, `TTS pw-play stderr: ${msg}`);
      });

      proc.on("exit", (code: number) => {
        if (code === 0 || !this.running) finish();
        else finish(new Error(`pw-play exited with ${code}`));
      });

      proc.on("error", (err) => finish(err));

      proc.stdin?.on("error", () => {}); // ignore EPIPE if pw-play exits early

      const timeoutMs = parseInt(process.env.VOXTRAL_PLAYBACK_TIMEOUT_MS || "90000", 10);
      timeout = setTimeout(() => {
        const err = new Error(`TTS playback timed out after ${timeoutMs}ms`);
        if (!Buffer.isBuffer(pcmOrStream)) pcmOrStream.destroy(err);
        proc.stdin?.destroy();
        try { proc.kill("SIGTERM"); } catch {}
        setTimeout(() => {
          try { proc.kill("SIGKILL"); } catch {}
        }, 1000).unref?.();
        finish(err);
      }, timeoutMs);
      timeout.unref?.();

      if (Buffer.isBuffer(pcmOrStream)) {
        proc.stdin?.write(pcmOrStream, () => {
          proc.stdin?.end();
        });
      } else if (proc.stdin) {
        this.currentTtsStream = pcmOrStream;
        pcmOrStream.once("error", (err) => {
          proc.stdin?.destroy();
          finish(err instanceof Error ? err : new Error(String(err)));
        });
        pcmOrStream.once("close", () => {
          if (!this.running) finish();
        });
        // Streaming TTS: pipe chunks straight into pw-play stdin as they arrive
        pcmOrStream.pipe(proc.stdin);
      }
    });
  }

  private cancelCurrentTtsPlayback(): void {
    const stream = this.currentTtsStream;
    this.currentTtsStream = null;
    if (stream) {
      stream.destroy();
    }

    const proc = this.currentTtsProc;
    this.currentTtsProc = null;
    if (proc) {
      try { proc.stdin?.destroy(); } catch {}
      try { proc.kill("SIGTERM"); } catch {}
      setTimeout(() => {
        try { proc.kill("SIGKILL"); } catch {}
      }, 1000).unref?.();
    }
  }

  /**
   * Save call transcript and audio log after hangup.
   */
  saveTranscript(): void {
    if (this.transcript.length === 0) return;

    try {
      const dir = join(process.env.HOME || "/tmp", "matrix-voip-agent", "transcripts");
      mkdirSync(dir, { recursive: true });

      const timestamp = this.callStartTime.replace(/[:.]/g, "-").replace("T", "_").slice(0, 19);
      const filename = `call-${timestamp}.md`;
      const filepath = join(dir, filename);

      let md = `# Voice Call Transcript\n\n`;
      md += `- **Date**: ${this.callStartTime}\n`;
      md += `- **Caller**: ${this.callerUserId}\n`;
      md += `- **Duration**: ${this.transcript.length} turns\n`;
      md += `- **STT**: ${this.sttMode}\n\n`;
      md += `---\n\n`;

      for (const entry of this.transcript) {
        const time = entry.timestamp.slice(11, 19);
        const speaker = entry.speaker === "user" ? `**${this.callerDisplayName}**` : "**Celina**";
        md += `[${time}] ${speaker}: ${entry.text}\n\n`;
      }

      writeFileSync(filepath, md);
      logger.info(TAG, `Transcript saved to ${filepath}`);

      // Also save as JSON for programmatic access
      const jsonPath = join(dir, `call-${timestamp}.json`);
      writeFileSync(jsonPath, JSON.stringify({
        callStart: this.callStartTime,
        caller: this.callerUserId,
        sttMode: this.sttMode,
        transcript: this.transcript,
      }, null, 2));
      logger.info(TAG, `JSON transcript saved to ${jsonPath}`);
    } catch (err: any) {
      logger.error(TAG, `Failed to save transcript: ${err.message}`);
    }
  }

  stop(): void {
    if (!this.running) return;
    this.running = false;
    if (this.turnAbort) {
      try { this.turnAbort.abort(); } catch {}
      this.turnAbort = null;
    }
    this.cancelCurrentTtsPlayback();

    // Save transcript before cleanup
    this.saveTranscript();

    // Stop STT
    if (this.stt) {
      if (this.stt instanceof WhisperLocalSTT) {
        this.stt.stop();
      } else if (this.stt instanceof MacASR) {
        this.stt.stop();
      } else {
        (this.stt as OpenAIRealtimeSTT).disconnect();
      }
      this.stt = null;
    }

    if (this.openaiPwRecord) {
      try { this.openaiPwRecord.kill("SIGTERM"); } catch {}
      this.openaiPwRecord = null;
    }

    logger.info(TAG, "Voice pipeline stopped");
  }

  get isRunning(): boolean {
    return this.running;
  }
}

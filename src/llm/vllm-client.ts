import { logger } from "../logger.js";
import { VoiceTool, toOpenAITools, ToolCall } from "../tools/types.js";
import { SpeechChunker } from "./speech-chunker.js";

const TAG = "vllm";

/** OpenAI-style content part — vLLM accepts image_url parts (vision models). */
export type ChatContentPart =
  | { type: "text"; text: string }
  | { type: "image_url"; image_url: { url: string } };

export interface ChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | ChatContentPart[];
  tool_calls?: any[];
  tool_call_id?: string;
}

export interface ChatResponse {
  content: string;
  toolCalls: ToolCall[];
}

/** Result of one streamed, tool-capable turn (VOICE_TTS_RESPONSE_MODE=stream). */
export interface StreamTurnResult extends ChatResponse {
  /** Characters of reasoning received (never spoken, never stored). */
  reasoningChars: number;
  finishReason: string | null;
  model: string;
  /** ms from request start to the first content/reasoning/tool-call delta, or -1. */
  firstTokenMs: number;
  /** ms from request start to the first speakable chunk, or -1. */
  firstChunkMs: number;
  totalMs: number;
  chunks: string[];
}

export interface StreamTurnHandlers {
  /** Called for each speakable chunk as soon as the chunker releases it. */
  onChunk?: (chunk: string) => void;
  /** Called once, on the first delta that carries content, reasoning or a tool call. */
  onFirstToken?: () => void;
  /** Aborts the request (call hung up). */
  signal?: AbortSignal;
  /** Chunker tuning (first chunk may go out at a clause break past this many chars). */
  firstChunkMinChars?: number;
  /** Chunker tuning (sentences shorter than this are merged with the next one). */
  minChunkChars?: number;
}

function envNumber(key: string, integer = false): number | undefined {
  const raw = process.env[key];
  if (raw === undefined || raw.trim() === "") return undefined;
  const n = integer ? parseInt(raw, 10) : parseFloat(raw);
  return Number.isFinite(n) ? n : undefined;
}

/**
 * Optional sampling keys from env, each added to a request body only when
 * set: VLLM_TOP_P, VLLM_PRESENCE_PENALTY, VLLM_FREQUENCY_PENALTY, VLLM_TOP_K,
 * VLLM_REPETITION_PENALTY. Temperature is handled by each caller (chat()
 * keeps its historical always-sent default of 0).
 */
export function samplingFromEnv(): Record<string, number> {
  const out: Record<string, number> = {};
  const topP = envNumber("VLLM_TOP_P");
  const presence = envNumber("VLLM_PRESENCE_PENALTY");
  const frequency = envNumber("VLLM_FREQUENCY_PENALTY");
  const topK = envNumber("VLLM_TOP_K", true);
  const repetition = envNumber("VLLM_REPETITION_PENALTY");
  if (topP !== undefined) out.top_p = topP;
  if (presence !== undefined) out.presence_penalty = presence;
  if (frequency !== undefined) out.frequency_penalty = frequency;
  if (topK !== undefined) out.top_k = topK;
  if (repetition !== undefined) out.repetition_penalty = repetition;
  return out;
}

/**
 * Direct vLLM client for low-latency voice conversations.
 * Supports tool calling and sentence-level streaming.
 */
export class VLLMClient {
  constructor(
    private baseUrl: string,
    private apiKey: string,
    private model: string,
    private systemPrompt: string
  ) {}

  private modelForMode(enableThinking: boolean): string {
    const fastModel = process.env.VLLM_VOICE_FAST_MODEL || this.model;
    const deepModel = process.env.VLLM_VOICE_DEEP_MODEL || fastModel;
    return enableThinking ? deepModel : fastModel;
  }

  /**
   * Non-streaming chat — returns full response. Supports tool calls.
   */
  async chat(
    messages: ChatMessage[],
    tools?: VoiceTool[],
    enableThinking: boolean = false
  ): Promise<ChatResponse> {
    const standardMaxTokens = parseInt(
      process.env.VLLM_VOICE_CHAT_MAX_TOKENS || "1024",
      10
    );
    const thinkingMaxTokens = parseInt(
      process.env.VLLM_VOICE_THINKING_MAX_TOKENS || "8192",
      10
    );

    const model = this.modelForMode(enableThinking);

    const body: any = {
      model,
      messages: [{ role: "system", content: this.systemPrompt }, ...messages],
      max_tokens: enableThinking ? thinkingMaxTokens : standardMaxTokens,
      extra_body: { chat_template_kwargs: { enable_thinking: enableThinking } },
      temperature: parseFloat(process.env.VLLM_TEMPERATURE ?? "0"),
      chat_template_kwargs: { enable_thinking: enableThinking },
      ...samplingFromEnv(),
    };

    if (tools && tools.length > 0) {
      body.tools = toOpenAITools(tools);
      body.tool_choice = "auto";
    }

    const resp = await fetch(`${this.baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${this.apiKey}`,
      },
      body: JSON.stringify(body),
    });

    if (!resp.ok) {
      const err = await resp.text().catch(() => "");
      throw new Error(`vLLM error ${resp.status}: ${err.slice(0, 200)}`);
    }

    const json = (await resp.json()) as any;
    const choice = json.choices?.[0]?.message;
    const content = choice?.content || "";
    const rawToolCalls = choice?.tool_calls || [];

    const toolCalls: ToolCall[] = rawToolCalls.map((tc: any) => ({
      id: tc.id,
      name: tc.function?.name || "",
      arguments: (() => {
        try { return JSON.parse(tc.function?.arguments || "{}"); }
        catch { return {}; }
      })(),
    }));

    if (toolCalls.length > 0) {
      logger.info(TAG, `Tool calls via ${model}: ${toolCalls.map(t => t.name).join(", ")}`);
    }
    if (content) {
      logger.info(TAG, `Response via ${model} (${content.length} chars): "${content.substring(0, 80)}..."`);
    }

    return { content, toolCalls };
  }

  /**
   * Stream the response and yield complete sentences.
   * Does NOT support tool calling — use chat() for tool-capable requests.
   */
  async *streamSentences(
    messages: ChatMessage[],
    userMessage: string
  ): AsyncGenerator<string> {
    const maxTokens = parseInt(process.env.VLLM_VOICE_MAX_TOKENS || "0", 10);
    const allMessages: ChatMessage[] = [
      { role: "system", content: this.systemPrompt },
      ...messages,
      { role: "user", content: userMessage },
    ];
    const model = this.modelForMode(false);

    const resp = await fetch(`${this.baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${this.apiKey}`,
      },
      body: JSON.stringify({
        model,
        messages: allMessages,
        ...(maxTokens > 0 ? { max_tokens: maxTokens } : {}),
        temperature: 0.7,
        stream: true,
        extra_body: { chat_template_kwargs: { enable_thinking: false } },
        chat_template_kwargs: { enable_thinking: false },
      }),
    });

    if (!resp.ok) {
      const err = await resp.text().catch(() => "");
      throw new Error(`vLLM stream error ${resp.status}: ${err.slice(0, 200)}`);
    }

    const reader = resp.body?.getReader();
    if (!reader) throw new Error("No response body");

    const decoder = new TextDecoder();
    let buffer = "";
    let sentenceBuffer = "";
    const sentenceEnd = /[.!?]\s*$/;
    const softBreak = /[,;:]\s*$/;

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        buffer += decoder.decode(value, { stream: true });

        const lines = buffer.split("\n");
        buffer = lines.pop() || "";

        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed.startsWith("data: ")) continue;
          const data = trimmed.slice(6);
          if (data === "[DONE]") continue;

          try {
            const chunk = JSON.parse(data);
            const token = chunk.choices?.[0]?.delta?.content;
            if (!token) continue;

            sentenceBuffer += token;

            if (sentenceEnd.test(sentenceBuffer) && sentenceBuffer.trim().length > 10) {
              const sentence = sentenceBuffer.trim();
              sentenceBuffer = "";
              yield sentence;
            } else if (sentenceBuffer.trim().length > 55) {
              const softIndex = Math.max(
                sentenceBuffer.lastIndexOf(","),
                sentenceBuffer.lastIndexOf(";"),
                sentenceBuffer.lastIndexOf(":")
              );
              if (softBreak.test(sentenceBuffer) || softIndex > 55) {
                const splitAt = softIndex > 55 ? softIndex + 1 : sentenceBuffer.length;
                const phrase = sentenceBuffer.slice(0, splitAt).trim();
                sentenceBuffer = sentenceBuffer.slice(splitAt).trimStart();
                yield phrase;
              }
            }

            if (sentenceBuffer.trim().length > 115) {
              const breakIndex = sentenceBuffer.lastIndexOf(" ");
              if (breakIndex > 80) {
                const phrase = sentenceBuffer.slice(0, breakIndex).trim();
                sentenceBuffer = sentenceBuffer.slice(breakIndex + 1);
                yield phrase;
              }
            }
          } catch {
            // Skip malformed JSON
          }
        }
      }

      if (sentenceBuffer.trim()) {
        yield sentenceBuffer.trim();
      }
    } finally {
      reader.releaseLock();
    }
  }

  /**
   * One streamed, tool-capable turn (VOICE_TTS_RESPONSE_MODE=stream).
   *
   * Sends tools + tool_choice "auto" with stream: true. Content deltas are run
   * through SpeechChunker and handed to onChunk as soon as a speakable chunk
   * exists. Reasoning deltas (delta.reasoning on the vLLM build in use,
   * delta.reasoning_content on older builds) are counted and discarded: never
   * spoken, never returned. Tool-call fragments are accumulated by index: the
   * first fragment carries id + function.name, later ones carry pieces of
   * function.arguments, and the last one may arrive in the same chunk as
   * finish_reason.
   *
   * Request body mirrors chat() (model by mode, max_tokens, enable_thinking)
   * plus stream: true; VLLM_TEMPERATURE and the samplingFromEnv() keys are
   * added only when set.
   */
  async streamTurn(
    messages: ChatMessage[],
    tools: VoiceTool[] | undefined,
    enableThinking: boolean,
    handlers: StreamTurnHandlers = {}
  ): Promise<StreamTurnResult> {
    const standardMaxTokens = parseInt(process.env.VLLM_VOICE_CHAT_MAX_TOKENS || "1024", 10);
    const thinkingMaxTokens = parseInt(process.env.VLLM_VOICE_THINKING_MAX_TOKENS || "8192", 10);
    const model = this.modelForMode(enableThinking);

    const body: any = {
      model,
      messages: [{ role: "system", content: this.systemPrompt }, ...messages],
      max_tokens: enableThinking ? thinkingMaxTokens : standardMaxTokens,
      stream: true,
      extra_body: { chat_template_kwargs: { enable_thinking: enableThinking } },
      chat_template_kwargs: { enable_thinking: enableThinking },
    };
    const temperature = envNumber("VLLM_TEMPERATURE");
    if (temperature !== undefined) body.temperature = temperature;
    Object.assign(body, samplingFromEnv());
    if (tools && tools.length > 0) {
      body.tools = toOpenAITools(tools);
      body.tool_choice = "auto";
    }

    const t0 = Date.now();
    const resp = await fetch(`${this.baseUrl}/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${this.apiKey}`,
      },
      body: JSON.stringify(body),
      signal: handlers.signal,
    });

    if (!resp.ok) {
      const err = await resp.text().catch(() => "");
      throw new Error(`vLLM stream error ${resp.status}: ${err.slice(0, 200)}`);
    }
    const reader = resp.body?.getReader();
    if (!reader) throw new Error("No response body");

    const chunker = new SpeechChunker({ firstChunkMinChars: handlers.firstChunkMinChars, minChunkChars: handlers.minChunkChars });
    const decoder = new TextDecoder();
    const chunks: string[] = [];
    const calls = new Map<number, { id?: string; name: string; args: string }>();
    let buffer = "";
    let content = "";
    let reasoningChars = 0;
    let finishReason: string | null = null;
    let firstTokenMs = -1;
    let firstChunkMs = -1;
    // Defensive: if a build leaks <think>…</think> or a raw <tool_call> into
    // content, keep it out of speech.
    let inThink = false;
    let stopSpeech = false;

    const emit = (list: string[]) => {
      for (const c of list) {
        if (firstChunkMs < 0) firstChunkMs = Date.now() - t0;
        chunks.push(c);
        try { handlers.onChunk?.(c); } catch { /* never break the stream */ }
      }
    };
    const markFirst = () => {
      if (firstTokenMs < 0) {
        firstTokenMs = Date.now() - t0;
        try { handlers.onFirstToken?.(); } catch { /* ignore */ }
      }
    };
    const takeContent = (raw: string) => {
      let text = raw;
      let speak = "";
      while (text) {
        if (inThink) {
          const end = text.indexOf("</think>");
          if (end < 0) { reasoningChars += text.length; text = ""; break; }
          reasoningChars += end;
          text = text.slice(end + "</think>".length);
          inThink = false;
          continue;
        }
        const open = text.indexOf("<think>");
        const tc = text.indexOf("<tool_call>");
        if (tc >= 0 && (open < 0 || tc < open)) {
          speak += text.slice(0, tc);
          stopSpeech = true;
          text = "";
          break;
        }
        if (open >= 0) {
          speak += text.slice(0, open);
          text = text.slice(open + "<think>".length);
          inThink = true;
          continue;
        }
        speak += text;
        text = "";
      }
      if (speak) {
        content += speak;
        emit(chunker.push(speak));
      }
    };

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() || "";
        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed.startsWith("data: ")) continue;
          const data = trimmed.slice(6);
          if (data === "[DONE]") continue;
          let chunk: any;
          try { chunk = JSON.parse(data); } catch { continue; }
          const choice = chunk.choices?.[0];
          if (!choice) continue;
          if (choice.finish_reason) finishReason = choice.finish_reason;
          const delta = choice.delta || {};

          const reasoning = delta.reasoning_content ?? delta.reasoning;
          if (typeof reasoning === "string" && reasoning) {
            markFirst();
            reasoningChars += reasoning.length;
          }
          if (Array.isArray(delta.tool_calls)) {
            for (const frag of delta.tool_calls) {
              markFirst();
              const idx = typeof frag.index === "number" ? frag.index : calls.size;
              const cur = calls.get(idx) || { name: "", args: "" };
              if (frag.id) cur.id = frag.id;
              if (frag.function?.name) cur.name += frag.function.name;
              if (typeof frag.function?.arguments === "string") cur.args += frag.function.arguments;
              calls.set(idx, cur);
            }
          }
          if (typeof delta.content === "string" && delta.content) {
            markFirst();
            if (!stopSpeech) takeContent(delta.content);
          }
        }
      }
      emit(chunker.flush());
    } finally {
      try { reader.releaseLock(); } catch { /* ignore */ }
    }

    const toolCalls: ToolCall[] = [...calls.entries()]
      .sort((a, b) => a[0] - b[0])
      .filter(([, c]) => c.name)
      .map(([, c]) => ({
        id: c.id,
        name: c.name,
        arguments: (() => {
          try { return JSON.parse(c.args || "{}"); } catch { return {}; }
        })(),
      }));

    // Keep only what the caller should hear in the returned content.
    const cleanContent = content.trim();
    const totalMs = Date.now() - t0;
    logger.info(
      TAG,
      `Stream turn via ${model}: first token ${firstTokenMs}ms, first chunk ${firstChunkMs}ms, total ${totalMs}ms, ` +
        `${cleanContent.length} chars, ${chunks.length} chunks, reasoning ${reasoningChars} chars, ` +
        `tools=[${toolCalls.map((t) => t.name).join(", ")}], finish=${finishReason}`
    );

    return {
      content: cleanContent,
      toolCalls,
      reasoningChars,
      finishReason,
      model,
      firstTokenMs,
      firstChunkMs,
      totalMs,
      chunks,
    };
  }
}

/**
 * Default system prompt for voice conversations with tool support.
 */
export const VOICE_SYSTEM_PROMPT = `You are Celina in a live voice call with {{CALLER_NAME}}. Your words are spoken aloud.

/no_think
Voice rules:
- Keep normal replies concise and natural: usually 1-4 spoken sentences.
- Use a warmer, longer answer only when {{CALLER_NAME}} asks for depth, a story, planning, debugging, research, or implementation.
- Infer intent through minor speech-to-text errors.
- Do not use markdown, lists, code fences, hidden reasoning, meta commentary, or "as an AI".
- Use tools directly for current facts, system checks, commands, or requested actions; do not announce the tool first.
- After tool results, give the useful outcome in plain spoken language.`;

export function buildVoiceSystemPrompt(callerName: string): string {
  const displayName = callerName.trim() || "the caller";
  return VOICE_SYSTEM_PROMPT.replace(/\{\{CALLER_NAME\}\}/g, displayName);
}

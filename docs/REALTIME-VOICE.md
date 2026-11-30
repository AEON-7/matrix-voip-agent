# Realtime voice: stream mode and a dedicated audio GPU

This page documents the configuration that brought a spoken turn down to about one second to the first word,
with tools, fillers and voice cloning all in play. It covers two things that were done together:

1. **Stream response mode** in this agent (`VOICE_TTS_RESPONSE_MODE=stream`): the reply is spoken sentence by
   sentence while the LLM is still writing it, tool runs are narrated, and short fillers cover any wait.
2. **Moving speech recognition and speech synthesis to their own GPU**, so they no longer compete with the LLM
   for memory and compute.

Everything here was measured on one deployment in November 2026: 31 agent personas on one agent host, Qwen3-TTS
and Qwen3-ASR on an RTX 5090 desktop (Windows 11 with WSL2), and the LLM on a DGX Spark. Your numbers will differ.

> **Example values:** every `192.168.x.x` address on this page is a placeholder. Substitute your own hosts.

## Results

| Measure | Before | After |
|---|---|---|
| TTS, time to first audio | about 0.4 s (DGX Spark, shared with the LLM) | 85 to 100 ms median on the audio GPU |
| TTS throughput | about 1.7× realtime | 3.5× to 5.4× realtime (short lines to long ones) |
| ASR, 2 to 3 s clip | about 120 ms | 78 ms median, 102 ms at the 90th percentile |
| End of speech to transcript | about 1.5 s | about 0.64 s |
| Transcript to first spoken audio | not measured | 1.1 to 1.4 s median |
| First words on a real call, turn with tools available | 4 to 31 s of silence (`full` mode) | 0.9 to 1.9 s (`stream` mode) |

Notes on these figures:

- The TTS gain is mostly hardware. With the Spark's own settings the 5090 already gave 94 to 112 ms to first
  audio; tuning took off roughly another 10 ms.
- "Transcript to first spoken audio" is the LLM's first sentence plus TTS first audio, three runs per question.
  One run in six took 5.1 s while other jobs were using the same LLM.
- The LLM is now the slowest leg. When it is shared with batch work, first words slip to 2 or 3 s and
  occasionally stall. Speech and recognition no longer contribute to that.

## Layout

```mermaid
flowchart LR
  caller([Caller, Matrix client]) <-- WebRTC --> agent
  subgraph agenthost [Agent host]
    agent[matrix-voip-agent<br/>one unit per persona]
    pw[PipeWire]
    agent --- pw
  end
  subgraph audiogpu [Audio GPU host]
    asr[Qwen3-ASR 1.7B on vLLM<br/>:8001]
    tts[Qwen3-TTS 1.7B<br/>VoiceDesign + clone, :8002]
    face[Lip-sync face server<br/>:8720, optional]
  end
  subgraph llmhost [LLM host]
    llm[OpenAI-compatible LLM<br/>:8000]
  end
  agent -- "caller audio" --> asr
  agent -- "streamed chat + tools" --> llm
  agent -- "sentences" --> tts
  tts -- "PCM while generating" --> agent
  agent -. "audio for lip sync" .-> face
```

All three hosts sit on one LAN. The agent calls each service directly; nothing is relayed through Matrix.

## Stream response mode

`chunked` mode speaks per sentence but cannot use tools. `full` mode supports tools but waits for the whole
reply, so a tool-capable persona stayed silent for seconds. `stream` does both:

- **One streamed request with the tool list.** Text is cut into sentences as it arrives and each sentence goes
  to TTS at once. The first chunk may be cut earlier, at a comma or dash, once it is long enough
  (`VOICE_FIRST_CHUNK_MIN_CHARS`). Very short sentences are merged with the next (`VOICE_MIN_CHUNK_CHARS`).
- **Tools run when the stream ends in tool calls**, and the follow-up answer is streamed the same way.
- **Tool narration.** Instead of a fixed "let me check", the agent says what it is running, built from the
  call's arguments. For shell commands it names the programs only, never flags, paths or values, and nothing
  that looks like a secret. `VOICE_TOOL_NARRATION=off` returns to each tool's fixed phrase.
- **Hesitation.** If nothing has been queued for speech after `VOICE_HESITATION_MS`, one short line is spoken
  ("Hmm, let me think.", "Umm, one second.", "Hmm.").
- **Thinking filler.** A turn that uses the model's reasoning opens with a line such as "Let me think about
  that for a minute."
- **Still-working lines** while a slow tool runs, and a spoken apology if the stream fails.
- **Sampling keys from the environment**, sent only when set.
- **A closing prompt line** asking for one to three short sentences unless the caller asks for depth. Without
  it, replies on real calls ran 30 to 60 s.
- **An image cap** (`VOICE_MAX_PROMPT_IMAGES`): only the newest `look` result and the current turn keep their
  frames, so a vision request stays inside the LLM server's per-prompt image limit.

### Settings as deployed

```bash
VOICE_TTS_RESPONSE_MODE=stream
VLLM_TEMPERATURE=0.6
VLLM_TOP_P=0.95
VLLM_PRESENCE_PENALTY=0.5
VLLM_VOICE_THINKING_MODE=off
VLLM_VOICE_TOOLS_THINKING=off
VOICE_HESITATION_MS=1800
VOICE_FIRST_CHUNK_MIN_CHARS=25
VIDEO_LOOK_MAX_FRAMES=2
MAC_ASR_EARLY_FIRE_MS=150
MAC_ASR_END_SILENCE_MS=750
MAC_ASR_URL=http://192.168.1.50:8001/v1        # example: the audio GPU host
VOXTRAL_BASE_URL=http://192.168.1.50:8002/v1   # example: the audio GPU host
VOXTRAL_STREAMING=true
```

Why each value:

| Setting | Value | Reason |
|---|---|---|
| `VLLM_VOICE_THINKING_MODE` | `off` | One reasoning turn took 47 s to its first word on a live call. `auto` brings deep turns back. |
| `VLLM_VOICE_TOOLS_THINKING` | `off` | Reasoning after a tool result took minutes on a busy LLM. |
| `VLLM_TEMPERATURE`, `VLLM_TOP_P`, `VLLM_PRESENCE_PENALTY` | `0.6`, `0.95`, `0.5` | Conversational sampling. In `stream` mode these are sent only when set. |
| `VOICE_HESITATION_MS` | `1800` | Later than the usual first sentence, so the filler is heard only on slow turns. Default `1400`. |
| `VOICE_FIRST_CHUNK_MIN_CHARS` | `25` | Lets the first words start at an early clause break. Default `40`. |
| `VIDEO_LOOK_MAX_FRAMES` | `2` | The LLM server here accepts two images per prompt. |
| `MAC_ASR_END_SILENCE_MS` | `750` | See the next section. `1000` is more patient. |
| `MAC_ASR_EARLY_FIRE_MS` | `150` | See the next section. |

The full list of keys, with defaults, is in [`.env.example`](../.env.example) and the README's configuration
reference.

**Persona prompts:** remove any sentence that tells the persona to announce its tools. The narration does that,
and a prompt that also asks for it produces doubled announcements.

## Turn-taking: when the caller has finished

Two changes in `src/stt/mac-asr.ts` removed about 0.9 s from every turn.

**End of turn by time.** The classic rule ends a turn after 12 quiet reads from `pw-record`. The code assumed
that was about 0.4 s. On a live call `pw-record` delivers its output in 4096-byte blocks, 128 ms each, so 12
reads is about 1.5 s of silence before the caller's words are even sent for recognition.
`MAC_ASR_END_SILENCE_MS` replaces the count with a duration. It resolves in 128 ms steps. 700 to 800 ms is a
natural pause; lower values cut people off.

**Early send.** With `MAC_ASR_EARLY_FIRE_MS=150` the utterance is posted to the ASR server after 150 ms of
trailing silence, while the end-of-turn timer keeps running. If the caller resumes, the result is dropped. If
not, the transcript is already there when the turn ends. The cost is one wasted request per mid-sentence pause,
which is cheap at 78 ms a request.

Together: about 1.5 s from end of speech to transcript became about 0.64 s.

## Filler cache

Voice-clone models are erratic on very short text. A bare "Hmm." came back anywhere from 0.4 s to 3.8 s long,
sometimes with noise in the tail. Fixed lines (fillers, fixed narrations, still-working lines) are therefore
synthesized once at startup in the persona's own voice, checked, and played from disk during calls
(`src/tts/filler-cache.ts`).

A take is kept only if its spoken length is plausible for the text and it has no silent hole longer than 0.7 s.
It is trimmed to a short lead and tail. Up to six takes are tried per line; a line with no clean take is
synthesized live as before. The cache lives in `filler-cache/` in the persona's working directory
(`VOICE_FILLER_CACHE_DIR`). Delete the folder after changing the voice.

## The audio GPU host

| Item | Value |
|---|---|
| GPU | RTX 5090, 32 GB |
| OS | Windows 11, WSL2 with Ubuntu 24.04, Python 3.12 |
| TTS | Qwen3-TTS-12Hz-1.7B VoiceDesign and Base (clone), on [faster-qwen3-tts](https://github.com/andimarafioti/faster-qwen3-tts) 0.4.0, torch 2.11 (cu128) |
| ASR | Qwen3-ASR-1.7B, bf16, on upstream vLLM 0.34 |
| Layout | everything under `~/aeon-voice/` (`tts/`, `asr/`, `models/`, `voices/`, `cache/`) |

Both services bind to `127.0.0.1` inside WSL and run as systemd user units. The files are in
[`deploy/audio-gpu-host/`](../deploy/audio-gpu-host/).

> **About the TTS server.** The launcher and settings below are for the streaming server build described in the
> [qwen3-tts-server](https://github.com/AEON-7/qwen3-tts-server) README, with a few additions made for this
> host. That build's source is not in the public repo yet. The same engine is available upstream as
> faster-qwen3-tts, and the tuning findings below apply to it as well.

### GPU memory

| Service | Held |
|---|---|
| TTS, VoiceDesign plus one clone copy | 9.8 GB |
| TTS, each further clone copy | 4.4 GB |
| ASR | 5.3 GB |
| Lip-sync face server (optional) | about 9.4 GB |
| Desktop and idle applications | about 2.6 GB |
| **All of it running** | **about 27.4 GB of 32.6 GB** |

### TTS settings

From [`deploy/audio-gpu-host/tts/tts.env`](../deploy/audio-gpu-host/tts/tts.env):

| Setting | Value | What it does |
|---|---|---|
| `QWEN_TTS_CHUNK_SCHEDULE` | `2,4,8` | Codec frames per streamed chunk; the last value repeats. A small first chunk means earlier first audio. The Spark used `4,6,8`. |
| `QWEN_TTS_COMPILE` | `max-autotune-no-cudagraphs` | `torch.compile` mode for the decode step, applied before CUDA-graph capture. |
| `QWEN_TTS_LOCK` | `per-model` | VoiceDesign and clone generate at the same time, each on its own CUDA stream. The Spark used one global queue. |
| `QWEN_TTS_CLONE_REPLICAS` | `1` | Copies of the clone model. Two copies let two clone voices speak at once without queueing. |
| `QWEN_TTS_CLONE_REF_CTX` | `25` | Reference frames used as acoustic context for early clone chunks, instead of the full reference clip. |
| `QWEN_TTS_MAX_SEQ_LEN` | `2048` | Static KV cache length. |
| `QWEN_TTS_EXIT_ON_CUDA_ERROR` | `1` | Exit on a CUDA error so systemd restarts the service. Under WSL2 such an error is sticky: every later request fails while the health check still passes. |
| `QWEN_TTS_CLONE_TEMPERATURE`, `_TOP_K`, `_TOP_P` | `0.5`, `30`, `0.9` | Clone sampling, unchanged from the Spark. |

### What the TTS benchmark showed

Ten runs per case, a designed voice and a cloned voice, short lines (about 2 s of audio) and long ones (22 to
28 s). "First audio" is the median time to the first PCM chunk.

| Variant | First audio | Throughput | Verdict |
|---|---|---|---|
| Spark settings unchanged (`4,6,8`) | 94 to 112 ms | 4.0× to 6.0× | baseline on this GPU |
| Chunk schedule `2,4,8` | 85 to 97 ms | 3.5× to 5.4× | **kept** |
| Chunk schedule `1,4,8` | 89 to 106 ms | 3.1× to 5.3× | no gain, one truncated take |
| `QWEN_TTS_COMPILE=max-autotune` | 110 to 302 ms | 1.8× to 5.3× | rejected: cold start 162 s instead of 30 to 70 s, and slower on short clone lines |
| CUDA-graphed codec decoder (`QWEN_TTS_GRAPH_DECODE_MAX=64`) | 103 ms | 3.8× | no gain, left off |
| Two clone copies, two clone streams at once | 152 to 176 ms | 2.6× to 4.5× each | works, but 4.4 GB more; not used beside the face server |
| Clone and designed voice at once (`per-model` lock) | 233 to 374 ms | 2.3× to 2.8× each | **kept**: both stay faster than realtime |

Short lines run at a lower multiple than long ones because the fixed start-up cost is a larger share of them.
Medians moved by 20 to 40 ms between identical rounds, so differences of that size in this table are noise.

### ASR settings

From [`deploy/audio-gpu-host/asr/run-asr.sh`](../deploy/audio-gpu-host/asr/run-asr.sh):

| Flag | Value | Reason |
|---|---|---|
| `--dtype` | `bfloat16` | Full-precision weights, 3.9 GB. |
| `--kv-cache-memory-bytes` | 256 MiB | Fixes the cache size, so vLLM does not claim a share of the whole card. |
| `--gpu-memory-utilization` | `0.19` | Ceiling for the process; the service settles at 5.3 GB. |
| `--max-num-seqs` | `4` | Enough for several personas on calls at once. |
| `--max-model-len` | `2048` | Utterances are short. |
| `--limit-mm-per-prompt` | one audio | One clip per request. |
| `VLLM_HOST_IP=127.0.0.1` | | Keeps vLLM's internal sockets on loopback. |

Measured through the running service:

| Clip length | Median | 90th percentile |
|---|---|---|
| about 2.8 s | 78 ms | 102 ms |
| about 5.9 s | 107 ms | 155 ms |
| about 11 s | 174 ms | 221 ms |
| about 21 s | 258 ms | 327 ms |

`--quantization fp8` is faster and holds about 1.4 GB less. It was not adopted because equal accuracy was not
shown.

### Reaching WSL services from the LAN

WSL2 forwards `127.0.0.1` ports to Windows' own loopback, not to the LAN. Two small pieces close the gap
([`deploy/audio-gpu-host/windows/`](../deploy/audio-gpu-host/windows/)):

- `lan_fwd.py`, a user-level TCP forwarder: LAN address and port to `127.0.0.1` and the same port. No admin
  rights. It ends at logoff, so start it again after a reboot.
- `expose-firewall.ps1`, run once as Administrator: an inbound rule for those ports that allows **only** the
  agent host's address. `unexpose-firewall.ps1` removes it.

Direct requests from the agent host take 5 to 8 ms. An SSH tunnel, used as a stopgap before the firewall rule
existed, added about 50 ms to every new connection.

### Starting and stopping

Neither unit is enabled at boot here, because the same desktop is used for other GPU work.
[`voice-up.sh`](../deploy/audio-gpu-host/voice-up.sh) starts both and waits until each answers
`/v1/models`; [`voice-down.sh`](../deploy/audio-gpu-host/voice-down.sh) stops them and frees the memory.
Enable the units if the host is dedicated.

From the agent host, [`deploy/agent-host/voice-path-check.sh`](../deploy/agent-host/voice-path-check.sh) checks
that both ports answer and runs each persona's LLM, ASR and voice once.

## Rolling out to many personas

All personas share one build, so a new build reaches every unit at its next restart. To move them one at a time:

1. Build the new code into a frozen release folder beside the repo, not into the shared `dist/`.
2. Point one unit at it with a systemd drop-in that overrides `ExecStart`, and restart that unit.
3. Set the persona's `.env` keys with a script that writes a backup beside each file and a manifest of what it
   changed, so one command restores them.
4. Place a real call. Then repeat for the rest, skipping any persona that is on a call (`GET /status`).

Rolling back is the reverse: restore the `.env` backups and remove the drop-in.

## Lip-sync face on the same GPU (experimental)

With `VIDEO_AVATAR=true` the agent sends a talking face as its video track. By default the face server is fed
from the outgoing call audio (`VIDEO_AVATAR_FEED=tap`), which forces a long audio delay so the face can keep up
(`VIDEO_AVATAR_AV_DELAY_MS` about 460). On a live call that gave a median face lag of 339 ms, with 3% of frames
late.

`VIDEO_AVATAR_FEED=tts` (`src/video/tts-feed.ts`) sends the TTS audio to the face server as it arrives, ahead
of playback. In a test harness the audio delay dropped to 200 ms and late frames fell from 41 to 63% to 2.1%.
It needs a face server that accepts queued utterances, and it has not run on live calls yet.

## Checks

Run from a persona's working directory, after `npm run build`:

| Script | What it tells you |
|---|---|
| `scripts/persona-smoke.mjs` | The LLM, the ASR server and the persona's voice each answer. |
| `scripts/turn-chain-check.mjs` | Times ASR, the LLM's first sentence and TTS first audio with the persona's own settings. |
| `scripts/asr-earlyfire-check.mjs WAV` | What early send saves, and that a mid-sentence pause does not change the transcript. |
| `scripts/stream-turn-check.mjs` | Stream-mode cases against the real LLM with audio stubbed: chunking, fillers, tools, narration. |
| `scripts/tts-bench.mjs TTS_BASE ROUNDS OUT.json` | TTS first audio and realtime factor. |

## Things that went wrong

- **A closed pipe at hangup crashed the agent.** A write to `pw-play` after the caller hung up raised `EPIPE`,
  and the crypto library's uncaught-exception handler rethrows. Fixed in `src/audio/pipewire-sink.ts`.
- **A turn kept running tools for minutes after the caller hung up** in `full` mode.
- **One sticky CUDA error under WSL2** hit both services at the same moment during benchmarks. The TTS service
  now exits and restarts on it.
- **Sharing the LLM with batch jobs** is the main cause of slow turns now.
- **A persona with no reference clip** fails voice-clone requests with a 404. Give every cloned persona a clip in
  the server's voice library, or use a designed voice.

## What is not here

Qwen-Audio-3.1 (September 2026) is a hosted API. No open weights were available when this was written, so the
stack stays on the open Qwen3-TTS and Qwen3-ASR models.

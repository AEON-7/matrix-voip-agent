/** Avatar video add-on config (dependency-free so config.ts can import it). */
export interface AvatarVideoConfig {
  /** VIDEO_AVATAR=false — publish the persona's face as the call video track */
  enabled: boolean;
  /** VIDEO_AVATAR_FACE_URL — MuseTalk live server (or LAN relay) base URL */
  faceUrl: string;
  /** VIDEO_AVATAR_AV_DELAY_MS=300 — delay applied to outgoing audio so lips line up (0 = audio untouched) */
  avDelayMs: number;
  /** VIDEO_AVATAR_VIDEO_LEAD_MS=100 — show frames this much before their audio leaves, compensating encode/decode latency */
  videoLeadMs: number;
  /** VIDEO_AVATAR_FPS=25 */
  fps: number;
  /** VIDEO_AVATAR_BITRATE_KBPS=1200 */
  bitrateKbps: number;
  /** VIDEO_AVATAR_WIDTH=0 — scale output width (0 = native 640); height keeps aspect */
  width: number;
  /** VIDEO_AVATAR_SPEECH_RMS=250 — s16 RMS above which outgoing audio counts as speech */
  speechRms: number;
  /** VIDEO_AVATAR_HANGOVER_MS=450 — silence that ends an utterance */
  hangoverMs: number;
  /** VIDEO_AVATAR_PUSH_MS=40 — PCM batch size per POST /pcm */
  pushMs: number;
  /** VIDEO_AVATAR_ON_OUTBOUND=false — also offer the face on calls the persona places */
  onOutbound: boolean;
  /** VIDEO_AVATAR_UTT_PREFIX=call — utt id prefix (lets the face server tell call vs temple apart) */
  uttPrefix: string;
  /** FFMPEG_BIN=ffmpeg */
  ffmpegBin: string;
  /**
   * VIDEO_AVATAR_FEED=tap — where the face gets its audio.
   *   tap: the outgoing call audio, as it is sent (speech gate decides utterances).
   *   tts: the voice pipeline hands each TTS request's PCM over as it arrives from TTS (ahead of playback),
   *        frames are scheduled against the TTS sample position; needs a face server with queued mode (v4).
   */
  feed: "tap" | "tts";
  /** VIDEO_AVATAR_TTS_LATENCY_MS=100 — tts feed: start of pw-play to the same audio at the tap, until calibrated */
  ttsLatencyMs: number;
  /** VIDEO_AVATAR_TTS_CALIBRATE=true — tts feed: find each request's audio in the tapped audio (cross-correlation) to re-anchor it and refine that latency */
  ttsCalibrate: boolean;
}

export function avatarConfigFromEnv(env: NodeJS.ProcessEnv = process.env): AvatarVideoConfig {
  const num = (k: string, d: number) => {
    const v = parseFloat(env[k] ?? "");
    return Number.isFinite(v) ? v : d;
  };
  const bool = (k: string, d: boolean) => {
    const v = env[k];
    return v === undefined ? d : /^(1|true|yes|on)$/i.test(v.trim());
  };
  return {
    enabled: bool("VIDEO_AVATAR", false),
    faceUrl: (env.VIDEO_AVATAR_FACE_URL || "http://127.0.0.1:8720").replace(/\/+$/, ""),
    avDelayMs: Math.max(0, Math.min(1000, num("VIDEO_AVATAR_AV_DELAY_MS", 300))),
    videoLeadMs: Math.max(0, Math.min(500, num("VIDEO_AVATAR_VIDEO_LEAD_MS", 100))),
    fps: Math.max(5, Math.min(30, num("VIDEO_AVATAR_FPS", 25))),
    bitrateKbps: Math.max(150, num("VIDEO_AVATAR_BITRATE_KBPS", 1200)),
    width: Math.max(0, num("VIDEO_AVATAR_WIDTH", 0)),
    speechRms: num("VIDEO_AVATAR_SPEECH_RMS", 250),
    hangoverMs: num("VIDEO_AVATAR_HANGOVER_MS", 450),
    pushMs: Math.max(20, num("VIDEO_AVATAR_PUSH_MS", 40)),
    onOutbound: bool("VIDEO_AVATAR_ON_OUTBOUND", false),
    uttPrefix: env.VIDEO_AVATAR_UTT_PREFIX || "call",
    ffmpegBin: env.FFMPEG_BIN || "ffmpeg",
    feed: /^tts$/i.test((env.VIDEO_AVATAR_FEED || "").trim()) ? "tts" : "tap",
    ttsLatencyMs: Math.max(0, Math.min(1000, num("VIDEO_AVATAR_TTS_LATENCY_MS", 100))),
    ttsCalibrate: bool("VIDEO_AVATAR_TTS_CALIBRATE", true),
  };
}


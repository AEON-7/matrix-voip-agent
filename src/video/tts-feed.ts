/**
 * Avatar video add-on, VIDEO_AVATAR_FEED=tts: the contract between the voice
 * pipeline and the avatar (dependency-free so voice-pipeline.ts can import it).
 * With the key unset the pipeline never gets a feed and nothing here runs.
 */
import { PassThrough, type Readable } from "node:stream";

/** One TTS request (one speakSentence) in the tts feed. Every method is fail-soft and never throws. */
export interface TtsFeedUtt {
  readonly id: string;
  /** PCM as received from TTS (s16le mono at the rate given to begin) */
  audio(pcm: Buffer): void;
  /** pw-play for this request has just been started and is being fed */
  playStart(): void;
  /** all audio of this request has been handed over (also after a part-way TTS failure) */
  end(): void;
  /** this request will never play (TTS error, hangup before playback) */
  cancel(): void;
}

/** What the voice pipeline sees of the avatar. */
export interface TtsSpeechFeed {
  begin(sampleRate: number): TtsFeedUtt | null;
}

/**
 * Hands TTS PCM to the feed as it arrives and returns what pw-play should read.
 * A stream is read eagerly (so the face also gets requests still waiting for
 * their turn to play) and buffered in a PassThrough; destroying the returned
 * stream destroys the TTS response too, and errors pass through unchanged.
 */
export function teeTtsAudio(fu: TtsFeedUtt, pcm: Buffer | Readable): Buffer | Readable {
  if (Buffer.isBuffer(pcm)) {
    fu.audio(pcm);
    fu.end();
    return pcm;
  }
  const out = new PassThrough();
  pcm.on("data", (c: Buffer) => {
    fu.audio(c);
    out.write(c);
  });
  pcm.once("end", () => {
    fu.end();
    out.end();
  });
  pcm.once("error", (err) => {
    fu.end();
    // while playing, fail exactly as the untee'd stream would; before playback
    // (no listener yet) end it, so the sentence plays what arrived instead of
    // raising an unhandled 'error'
    if (out.listenerCount("error") > 0) out.destroy(err);
    else out.end();
  });
  out.once("close", () => {
    fu.end();
    if (!pcm.destroyed) pcm.destroy();
  });
  return out;
}

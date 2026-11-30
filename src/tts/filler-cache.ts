import { createHash } from "crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "fs";
import { join } from "path";
import { logger } from "../logger.js";

const TAG = "filler-cache";

/**
 * Vetted cache of short fixed lines (fillers, static tool narrations,
 * keepalives) for VOICE_TTS_RESPONSE_MODE=stream.
 *
 * Why: voice-clone synthesis is erratic on very short text. Measured on the
 * production clone voices, a bare "Hmm." came back anywhere from 0.4 s to
 * 3.8 s, and one take in six of "Checking the clock." carried several seconds
 * of quiet tail. Long replies are fine; the lines the stream mode adds are the
 * short ones. So each fixed line is synthesized ahead of time, checked, trimmed
 * and stored; a call then plays the stored take (no TTS wait at all). A line
 * with no clean take is simply not cached and is synthesized live as before.
 */

const WINDOW_S = 0.02;
const LOUD_RMS = 200; // s16 RMS above which a 20 ms window counts as voice

/**
 * Check one take of a short fixed line. Returns it with leading and trailing
 * quiet trimmed, or null when it is not a clean rendition (too long or too
 * short for its text, or a long hole in the middle, which is how a runaway
 * that falls silent and then resumes looks).
 */
export function vetTake(pcm: Buffer, text: string, sampleRate: number): Buffer | null {
  const win = Math.floor(sampleRate * WINDOW_S) * 2;
  if (pcm.length < win * 5) return null;
  const rms: number[] = [];
  for (let p = 0; p + win <= pcm.length; p += win) {
    let sum = 0;
    for (let k = 0; k < win; k += 2) {
      const v = pcm.readInt16LE(p + k);
      sum += v * v;
    }
    rms.push(Math.sqrt(sum / (win / 2)));
  }
  const first = rms.findIndex((r) => r >= LOUD_RMS);
  if (first < 0) return null;
  let last = rms.length - 1;
  while (last > first && rms[last] < LOUD_RMS) last--;

  const spokenS = (last - first + 1) * WINDOW_S;
  const chars = text.trim().length;
  const maxS = 0.8 + 0.09 * chars;
  const minS = Math.max(0.25, 0.025 * chars);
  if (spokenS > maxS || spokenS < minS) return null;

  let hole = 0;
  let maxHole = 0;
  for (let i = first; i <= last; i++) {
    if (rms[i] < LOUD_RMS) hole++;
    else {
      if (hole > maxHole) maxHole = hole;
      hole = 0;
    }
  }
  if (maxHole * WINDOW_S > 0.7) return null;

  // keep 40 ms before the voice and 120 ms after it
  const from = Math.max(0, first - 2) * win;
  const to = Math.min(rms.length, last + 1 + 6) * win;
  return Buffer.from(pcm.subarray(from, to));
}

export class FillerCache {
  private mem = new Map<string, Buffer>();

  /**
   * @param dir       cache directory (per persona working directory by default)
   * @param voiceKey  everything that changes how the line sounds (model, voice, mode, description)
   */
  constructor(private dir: string, private voiceKey: string, private sampleRate: number) {}

  private path(text: string): string {
    const h = createHash("sha1").update(`${this.voiceKey}\n${this.sampleRate}\n${text}`).digest("hex").slice(0, 24);
    return join(this.dir, `${h}.s16`);
  }

  /** The stored take for this exact line, or null. Never throws. */
  get(text: string): Buffer | null {
    const hit = this.mem.get(text);
    if (hit) return hit;
    try {
      const p = this.path(text);
      if (!existsSync(p)) return null;
      const buf = readFileSync(p);
      if (buf.length < 1000) return null;
      this.mem.set(text, buf);
      return buf;
    } catch {
      return null;
    }
  }

  has(text: string): boolean {
    return this.get(text) !== null;
  }

  /**
   * Make sure each line has a stored take: synthesize up to `tries` takes of a
   * missing line and keep the first clean one. Runs lines one after another so
   * it never floods the TTS server.
   */
  async prewarm(
    lines: string[],
    synth: (text: string) => Promise<Buffer>,
    tries = 6
  ): Promise<{ ready: number; made: number; failed: string[] }> {
    try {
      mkdirSync(this.dir, { recursive: true });
    } catch {
      // unwritable dir: get() keeps returning null and everything is synthesized live
    }
    let ready = 0;
    let made = 0;
    const failed: string[] = [];
    for (const line of [...new Set(lines.map((l) => l.trim()).filter(Boolean))]) {
      if (this.has(line)) {
        ready++;
        continue;
      }
      let kept: Buffer | null = null;
      for (let i = 0; i < tries && !kept; i++) {
        try {
          kept = vetTake(await synth(line), line, this.sampleRate);
        } catch (err: any) {
          logger.debug(TAG, `take failed for "${line}": ${err.message}`);
          break; // the TTS server is not answering; do not hammer it
        }
      }
      if (!kept) {
        failed.push(line);
        continue;
      }
      try {
        const p = this.path(line);
        writeFileSync(`${p}.tmp`, kept);
        renameSync(`${p}.tmp`, p);
        this.mem.set(line, kept);
        ready++;
        made++;
      } catch (err: any) {
        logger.debug(TAG, `could not store "${line}": ${err.message}`);
        failed.push(line);
      }
    }
    return { ready, made, failed };
  }
}

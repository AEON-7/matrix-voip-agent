/**
 * Avatar video add-on — OUTBOUND half of the video add-on.
 *
 * The inbound half (frame-sampler.ts + `look` tool) lets the persona SEE the
 * caller. This file lets the caller SEE the persona: her lip-synced MuseTalk
 * face is published as the call's video track, in the SAME msid stream as the
 * existing audio so Element (matrix-js-sdk MatrixCall) renders one feed.
 *
 * The audio path is NOT rebuilt. AudioBridge keeps doing
 *   pw-record <tts_mic> → Opus → RTP
 * and only gains an optional tap (see AudioBridge OutgoingAudioTap):
 *   1. every outgoing 20 ms PCM frame is TEE'd here (copy; never blocks),
 *   2. optionally the outgoing audio is delayed by VIDEO_AVATAR_AV_DELAY_MS so
 *      the face renderer has time to draw the matching mouth shapes.
 *
 *   tts_mic PCM (48k) ─┬─► [delay D] ─► Opus ─► RTP audio      (unchanged path)
 *                      └─► SpeechGate ─► FaceClient POST /pcm?utt=&sr=24000
 *   face GET /video (MJPEG, X-Utt/X-Pts-Samples) ─► FrameScheduler (shows the
 *   frame for audio sample p exactly when sample p leaves the delay line)
 *   ─► 25 fps JPEG ─► ffmpeg libvpx (realtime) ─► RTP/UDP loopback
 *   ─► videoTransceiver.sender.sendRtp
 *
 * Everything here is fail-soft: any face/ffmpeg failure leaves the audio call
 * exactly as it was (the delay line keeps running at its fixed size).
 */
import childProcess from "child_process";
import dgram from "dgram";
import { RtpPacket } from "werift";
import { logger } from "../logger.js";
import type { TtsFeedUtt, TtsSpeechFeed } from "./tts-feed.js";
export type { TtsFeedUtt, TtsSpeechFeed } from "./tts-feed.js";

const TAG = "avatar-video";

import type { AvatarVideoConfig } from "./avatar-config.js";
export { avatarConfigFromEnv, type AvatarVideoConfig } from "./avatar-config.js";

// ───────────────────────── pure pieces (unit-tested) ─────────────────────────

export interface FaceFrame {
  jpeg: Buffer;
  /** utterance id this frame depicts, "" while idle */
  utt: string;
  /** sample offset (at the pushed sr) of the audio this frame depicts, -1 = idle/held */
  pts: number;
  /** wall ms the frame finished arriving */
  arrival: number;
}

/** Incremental parser for the live server's multipart/x-mixed-replace stream. */
export class MjpegParser {
  private buf: Buffer = Buffer.alloc(0);
  private readonly delim: Buffer;
  constructor(boundary = "frame") {
    this.delim = Buffer.from("--" + boundary);
  }

  feed(chunk: Buffer, now = Date.now()): FaceFrame[] {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    const out: FaceFrame[] = [];
    for (;;) {
      const i = this.buf.indexOf(this.delim);
      if (i < 0) {
        if (this.buf.length > this.delim.length) this.buf = this.buf.subarray(this.buf.length - this.delim.length);
        break;
      }
      const hEnd = this.buf.indexOf("\r\n\r\n", i);
      if (hEnd < 0) {
        if (i > 0) this.buf = this.buf.subarray(i);
        break;
      }
      const head = this.buf.subarray(i + this.delim.length, hEnd).toString("latin1");
      const hdr: Record<string, string> = {};
      for (const line of head.split("\r\n")) {
        const c = line.indexOf(":");
        if (c > 0) hdr[line.slice(0, c).trim().toLowerCase()] = line.slice(c + 1).trim();
      }
      const n = parseInt(hdr["content-length"] ?? "-1", 10);
      let body: Buffer;
      if (!(n >= 0)) {
        const j = this.buf.indexOf(this.delim, hEnd + 4);
        if (j < 0) break;
        body = Buffer.from(this.buf.subarray(hEnd + 4, j));
        while (body.length && (body[body.length - 1] === 0x0a || body[body.length - 1] === 0x0d)) body = body.subarray(0, -1);
        this.buf = this.buf.subarray(j);
      } else {
        if (this.buf.length < hEnd + 4 + n) break;
        body = Buffer.from(this.buf.subarray(hEnd + 4, hEnd + 4 + n));
        this.buf = this.buf.subarray(hEnd + 4 + n);
      }
      const pts = Math.trunc(parseFloat(hdr["x-pts-samples"] ?? "-1"));
      out.push({ jpeg: body, utt: hdr["x-utt"] ?? "", pts: Number.isFinite(pts) ? pts : -1, arrival: now });
    }
    return out;
  }
}

export function rms16(pcm: Buffer): number {
  const n = pcm.length >> 1;
  if (!n) return 0;
  let s = 0;
  for (let i = 0; i < n; i++) {
    const v = pcm.readInt16LE(i * 2);
    s += v * v;
  }
  return Math.sqrt(s / n);
}

/** 48 kHz → 24 kHz s16 mono (pairwise average; plenty for a lip-sync model). */
export function downsample2x(pcm: Buffer): Buffer {
  const n = pcm.length >> 2;
  const out = Buffer.alloc(n * 2);
  for (let i = 0; i < n; i++) {
    out.writeInt16LE((pcm.readInt16LE(i * 4) + pcm.readInt16LE(i * 4 + 2)) >> 1, i * 2);
  }
  return out;
}

export type GateEvent =
  | { type: "start"; utt: string; t0: number }
  | { type: "audio"; utt: string; pcm: Buffer }
  | { type: "end"; utt: string };

/**
 * Speech gate over the OUTGOING audio frames. Decides where an utterance of the
 * persona starts/ends from energy alone, so it works for every TTS backend,
 * filler phrase and barge-in without touching the voice pipeline.
 * t0 = source time (ms) of the first PCM frame of the utterance (incl. preroll).
 */
export class SpeechGate {
  private active: string | null = null;
  private silentMs = 0;
  private preroll: Array<{ pcm: Buffer; t: number }> = [];
  private n = 0;
  constructor(
    private rmsThreshold: number,
    private hangoverMs: number,
    private prefix = "call",
    private prerollFrames = 5,
    private frameMs = 20
  ) {}

  get current(): string | null {
    return this.active;
  }

  push(pcm: Buffer, t: number): GateEvent[] {
    const ev: GateEvent[] = [];
    const loud = rms16(pcm) >= this.rmsThreshold;
    if (!this.active) {
      if (loud) {
        this.active = `${this.prefix}-${Date.now().toString(36)}-${(this.n++).toString(36)}`;
        this.silentMs = 0;
        const first = this.preroll[0]?.t ?? t;
        ev.push({ type: "start", utt: this.active, t0: first });
        for (const p of this.preroll) ev.push({ type: "audio", utt: this.active, pcm: p.pcm });
        this.preroll = [];
        ev.push({ type: "audio", utt: this.active, pcm });
      } else {
        this.preroll.push({ pcm, t });
        if (this.preroll.length > this.prerollFrames) this.preroll.shift();
      }
      return ev;
    }
    ev.push({ type: "audio", utt: this.active, pcm });
    this.silentMs = loud ? 0 : this.silentMs + this.frameMs;
    if (this.silentMs >= this.hangoverMs) {
      ev.push({ type: "end", utt: this.active });
      this.active = null;
      this.silentMs = 0;
    }
    return ev;
  }

  /** Force-end (hangup). */
  flush(): GateEvent[] {
    if (!this.active) return [];
    const u = this.active;
    this.active = null;
    return [{ type: "end", utt: u }];
  }
}

export interface SchedulerStats {
  shown: number;
  idleShown: number;
  speechShown: number;
  late: number;
  dropped: number;
  /** face generation lag samples: arrival − audio time of the depicted sample (ms) */
  lagMs: number[];
}

/**
 * Decides which face JPEG is on screen at each video tick.
 * A speech frame depicting sample `pts` of utterance U is due when that sample
 * leaves the audio delay line:  due = t0(U) + pts/sr·1000 + D.
 * Idle frames pass straight through when no speech is pending.
 */
export class FrameScheduler {
  private utts = new Map<string, number>(); // utt -> t0 (source ms)
  private queue: Array<FaceFrame & { due: number }> = [];
  private current: Buffer | null = null;
  readonly stats: SchedulerStats = { shown: 0, idleShown: 0, speechShown: 0, late: 0, dropped: 0, lagMs: [] };
  constructor(private sr: number, private delayMs: number, private lateMs = 120, private maxQueue = 200) {}

  startUtt(utt: string, t0: number): void {
    this.utts.set(utt, t0);
    if (this.utts.size > 32) this.utts.delete(this.utts.keys().next().value as string);
  }

  /** speech is pending if any utterance's due window is still open */
  private speechPending(now: number): boolean {
    return this.queue.length > 0;
  }

  addFrame(f: FaceFrame): void {
    const t0 = f.utt ? this.utts.get(f.utt) : undefined;
    if (t0 === undefined || f.pts < 0) {
      // idle/held frame (or another client's utterance, e.g. the temple)
      if (this.queue.length === 0) this.current = f.jpeg;
      return;
    }
    const audioT = t0 + (f.pts / this.sr) * 1000;
    this.stats.lagMs.push(f.arrival - audioT);
    if (this.stats.lagMs.length > 2000) this.stats.lagMs.shift();
    this.queue.push({ ...f, due: audioT + this.delayMs });
    if (this.queue.length > this.maxQueue) {
      this.queue.shift();
      this.stats.dropped++;
    }
  }

  /** Called every 1/fps. Returns the JPEG to encode (null until the first frame arrives). */
  tick(now: number): Buffer | null {
    let picked: (FaceFrame & { due: number }) | null = null;
    while (this.queue.length && this.queue[0].due <= now) {
      const f = this.queue.shift()!;
      if (now - f.due > this.lateMs) {
        this.stats.late++;
      }
      picked = f;
    }
    if (picked) {
      this.current = picked.jpeg;
      this.stats.speechShown++;
    } else if (!this.speechPending(now)) {
      this.stats.idleShown++;
    }
    if (this.current) this.stats.shown++;
    return this.current;
  }

  lagSummary(): { n: number; p50: number; p95: number; max: number } {
    const a = [...this.stats.lagMs].sort((x, y) => x - y);
    const q = (p: number) => (a.length ? Math.round(a[Math.min(a.length - 1, Math.floor(p * a.length))]) : 0);
    return { n: a.length, p50: q(0.5), p95: q(0.95), max: a.length ? Math.round(a[a.length - 1]) : 0 };
  }
}

/** Fixed-length delay line for 20 ms PCM frames (D/20 frames). */
export class FrameDelay {
  private fifo: Buffer[] = [];
  constructor(readonly frames: number) {}
  push(pcm: Buffer): Buffer | null {
    if (this.frames <= 0) return pcm;
    this.fifo.push(pcm);
    return this.fifo.length > this.frames ? this.fifo.shift()! : null;
  }
  clear(): void {
    this.fifo = [];
  }
}

// ─────────────── TTS feed (VIDEO_AVATAR_FEED=tts), pure pieces ───────────────
//
// The voice pipeline hands every TTS request's PCM over when it arrives from
// TTS, ahead of playback. Each request is one face utterance (queued on the
// face server, ?q=1). A TtsTrack maps a sample of that request to the tap-clock
// time at which it appears in the outgoing audio:
//   first chunk:  max(pw-play start, arrival) + L
//   later chunks: max(end of previous chunk, arrival + L)   (a TTS underrun leaves a gap)
// L (pw-play → loopback → pw-record, about 100 ms) starts from config and is
// then measured: each request's own audio is found in the tapped audio by
// cross-correlation (8 kHz, 200 ms of its first loud audio, then once a second),
// which re-anchors that request and refines L for the next ones. Matching the
// waveform rather than onsets works for back-to-back sentences too.

/** first match search window (± ms around the prediction) */
export const TTS_SYNC_FIRST_MS = 300;
/** later matches (± ms) */
export const TTS_SYNC_NEXT_MS = 120;
/** template length (ms) */
export const TTS_SYNC_TPL_MS = 200;
/** a match counts when the normalised correlation peak is at least this */
export const TTS_SYNC_MIN_NCC = 0.6;
/** a correction smaller than this is ignored (tap clock jitter) */
export const TTS_SYNC_DEADBAND_MS = 4;

/** Running estimate of L, shared by all calls in this process. */
export class TtsLatency {
  private samples: number[] = [];
  constructor(public fallbackMs: number, private keep = 15) {}
  get ms(): number {
    if (!this.samples.length) return this.fallbackMs;
    const a = [...this.samples].sort((x, y) => x - y);
    return a[a.length >> 1];
  }
  get count(): number {
    return this.samples.length;
  }
  add(ms: number): void {
    this.samples.push(ms);
    if (this.samples.length > this.keep) this.samples.shift();
  }
}

/** 24 kHz (or any rate) s16 → 8 kHz float by block averaging (sr must be a multiple of 8000). */
export function to8k(pcm: Buffer, sr: number): Float32Array {
  const k = Math.max(1, Math.round(sr / 8000));
  const n = Math.floor(pcm.length / 2 / k);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    let s = 0;
    for (let j = 0; j < k; j++) s += pcm.readInt16LE((i * k + j) * 2);
    out[i] = s / k;
  }
  return out;
}

/**
 * The tapped audio of the last few seconds at 8 kHz, with each 20 ms frame's
 * stamp, and a smoothed clock: frame position → tap time (20 ms per frame plus
 * the median stamp offset around it; pw-record delivers frames in bursts).
 */
export class TapRing {
  readonly cap: number;
  private buf: Float32Array;
  private stamps: Float64Array;
  /** frames received so far */
  frames = 0;
  constructor(seconds = 10) {
    this.cap = seconds * 50;
    this.buf = new Float32Array(this.cap * 160);
    this.stamps = new Float64Array(this.cap);
  }
  push(pcm48: Buffer, t: number): void {
    const f = this.frames % this.cap;
    const n = Math.min(160, Math.floor(pcm48.length / 12));
    for (let i = 0; i < n; i++) {
      let s = 0;
      for (let j = 0; j < 6; j++) s += pcm48.readInt16LE((i * 6 + j) * 2);
      this.buf[f * 160 + i] = s / 6;
    }
    this.stamps[f] = t;
    this.frames++;
  }
  /** oldest frame still held */
  get first(): number {
    return Math.max(0, this.frames - this.cap);
  }
  sample(j: number): number {
    return this.buf[j % (this.cap * 160)];
  }
  private offsetAt(frame: number): number {
    const lo = Math.max(this.first, Math.round(frame) - 25);
    const hi = Math.min(this.frames - 1, Math.round(frame) + 25);
    const a: number[] = [];
    for (let i = lo; i <= hi; i++) a.push(this.stamps[i % this.cap] - 20 * i);
    if (!a.length) return 0;
    a.sort((x, y) => x - y);
    return a[a.length >> 1];
  }
  /** tap time of frame position x (may be fractional) */
  timeAt(x: number): number {
    return 20 * x + this.offsetAt(x);
  }
  /** frame position at tap time t (inverse of timeAt around the newest frames) */
  frameAt(t: number): number {
    const guess = (t - this.offsetAt(this.frames - 1)) / 20;
    return (t - this.offsetAt(guess)) / 20;
  }
}

export class TtsTrack {
  private chunks: Array<{ a: number; n: number }> = [];
  private segs: Array<{ s: number; t: number; n: number }> = [];
  /** step corrections from audio matching: for pts >= s add d (cumulative) */
  private corr: Array<{ s: number; d: number }> = [];
  private placed = 0;
  private placedSamples = 0;
  private vEnd = 0;
  private scanCarry: Buffer = Buffer.alloc(0);
  private scanned = 0;
  /** the request's audio at 8 kHz (for matching) */
  pcm8: Float32Array = new Float32Array(0);
  private pcm8n = 0;
  total = 0;
  playAt: number | null = null;
  ended = false;
  cancelled = false;
  /** a match has re-anchored this track */
  calibrated = false;
  /** next sample (input rate) to match at, -1 = none */
  nextSync = -1;
  syncs = 0;
  /** first loud 20 ms block (sample index, blocks aligned to sample 0), -1 until found */
  firstLoud = -1;
  /** latency the first chunk was placed with, and which kind: "ready" = audio was there when pw-play started */
  latencyUsed = 0;
  latencyKind: "ready" | "late" = "ready";
  /** time the first chunk was placed at (before corrections) */
  firstPlacedAt = 0;

  /** @param latency L for audio already there when pw-play starts (c) and for audio arriving later (r) */
  constructor(readonly id: string, readonly sr: number, private latency: () => { c: number; r: number }, private rmsThreshold: number) {}

  addAudio(pcm: Buffer, arrival: number): void {
    const n = pcm.length >> 1;
    if (!n || this.ended || this.cancelled) return;
    this.chunks.push({ a: arrival, n });
    this.total += n;
    const p8 = to8k(pcm, this.sr);
    if (this.pcm8n + p8.length > this.pcm8.length) {
      const nb = new Float32Array(Math.max(this.pcm8.length * 2, this.pcm8n + p8.length, 8000));
      nb.set(this.pcm8.subarray(0, this.pcm8n));
      this.pcm8 = nb;
    }
    this.pcm8.set(p8, this.pcm8n);
    this.pcm8n += p8.length;
    if (this.firstLoud < 0) {
      this.scanLoud(pcm);
      if (this.firstLoud >= 0) this.nextSync = this.firstLoud;
    }
    this.place();
  }

  get samples8(): number {
    return this.pcm8n;
  }

  start(playAt: number): void {
    if (this.playAt !== null) return;
    this.playAt = playAt;
    this.place();
  }

  private scanLoud(pcm: Buffer): void {
    const block = Math.round(this.sr / 50) * 2;
    let buf = this.scanCarry.length ? Buffer.concat([this.scanCarry, pcm]) : pcm;
    while (buf.length >= block) {
      if (rms16(buf.subarray(0, block)) >= this.rmsThreshold) {
        this.firstLoud = this.scanned;
        this.scanCarry = Buffer.alloc(0);
        return;
      }
      this.scanned += block >> 1;
      buf = buf.subarray(block);
    }
    this.scanCarry = Buffer.from(buf);
  }

  private place(): void {
    if (this.playAt === null) return;
    const L = this.latency();
    while (this.placed < this.chunks.length) {
      const c = this.chunks[this.placed];
      let t: number;
      if (this.placed === 0) {
        // pw-play needs about c ms from start to audio at the tap when the audio is already there,
        // about r ms from a write once it is running (streamed first chunk arriving after the start)
        const ready = this.playAt + L.c;
        const late = c.a + L.r;
        this.latencyKind = late > ready ? "late" : "ready";
        this.latencyUsed = this.latencyKind === "late" ? L.r : L.c;
        t = Math.max(ready, late);
        this.firstPlacedAt = t;
      } else {
        t = Math.max(this.vEnd, c.a + L.r);
      }
      this.segs.push({ s: this.placedSamples, t, n: c.n });
      this.vEnd = t + (c.n / this.sr) * 1000;
      this.placedSamples += c.n;
      this.placed++;
    }
  }

  private corrAt(pts: number): number {
    let d = 0;
    for (const c of this.corr) {
      if (c.s <= pts) d = c.d;
      else break;
    }
    return d;
  }

  /** tap-clock ms at which sample `pts` of this request goes out, undefined while unknown */
  timeOf(pts: number): number | undefined {
    if (!this.segs.length || pts < 0 || pts >= this.placedSamples) return undefined;
    let lo = 0;
    let hi = this.segs.length - 1;
    while (lo < hi) {
      const m = (lo + hi + 1) >> 1;
      if (this.segs[m].s <= pts) lo = m;
      else hi = m - 1;
    }
    const g = this.segs[lo];
    return g.t + ((pts - g.s) / this.sr) * 1000 + this.corrAt(pts);
  }

  /** tap-clock ms just after the last known sample, undefined before playback starts */
  endTime(): number | undefined {
    return this.segs.length ? this.vEnd + (this.corr.length ? this.corr[this.corr.length - 1].d : 0) : undefined;
  }

  /** measured: from sample `from` on, the audio goes out `ms` later than mapped (from 0 for the first match) */
  correct(from: number, ms: number): void {
    const d = this.corrAt(from) + ms;
    this.corr = this.corr.filter((c) => c.s < from);
    this.corr.push({ s: from, d });
  }
}

/**
 * Find `tpl` (8 kHz) in the tap ring between frame positions lo..hi (start of
 * the template). Returns the best start (8 kHz index) and its normalised
 * correlation, or null when the ring does not hold the range.
 */
export function matchInRing(ring: TapRing, tpl: Float32Array, lo8: number, hi8: number): { at: number; ncc: number } | null {
  const n = tpl.length;
  const first8 = ring.first * 160;
  const last8 = ring.frames * 160;
  lo8 = Math.max(first8, Math.floor(lo8));
  hi8 = Math.floor(hi8);
  if (hi8 + n > last8 || hi8 < lo8) return null;
  let tE = 0;
  for (let i = 0; i < n; i++) tE += tpl[i] * tpl[i];
  if (tE <= 0) return null;
  const x = new Float32Array(hi8 - lo8 + n);
  for (let i = 0; i < x.length; i++) x[i] = ring.sample(lo8 + i);
  // running window energy
  let wE = 0;
  for (let i = 0; i < n; i++) wE += x[i] * x[i];
  const floor = n * 1e4;
  let best = -2;
  let at = lo8;
  for (let s = 0; s <= hi8 - lo8; s++) {
    if (s > 0) wE += x[s + n - 1] * x[s + n - 1] - x[s - 1] * x[s - 1];
    let c = 0;
    for (let i = 0; i < n; i++) c += tpl[i] * x[s + i];
    const ncc = c / Math.sqrt(Math.max(wE, floor) * tE);
    if (ncc > best) {
      best = ncc;
      at = lo8 + s;
    }
  }
  return { at, ncc: best };
}

export interface TtsFrameRecord {
  utt: string;
  pts: number;
  arrival: number;
  /** tap-clock time the scheduler used for this frame's audio */
  audioT: number;
  due: number;
  shownAt: number;
}

/**
 * Scheduler for the TTS feed. Frames arrive in playback order (the face server
 * renders queued utterances in order) and often long before their audio plays;
 * a frame waits until its track knows when its audio goes out, then until
 * due = audioT + delay. Holds of our own utterances are ignored (the server's
 * "latest" frame may be one we have not shown yet); idle frames show only when
 * nothing of ours is queued or still playing.
 */
export class TtsFrameScheduler {
  private queue: FaceFrame[] = [];
  private current: Buffer | null = null;
  readonly stats: SchedulerStats & { orphaned: number; skipped: number } = {
    shown: 0, idleShown: 0, speechShown: 0, late: 0, dropped: 0, lagMs: [], orphaned: 0, skipped: 0,
  };
  /** optional per-frame hook (tests/harness) */
  onShown?: (r: TtsFrameRecord) => void;
  constructor(
    private tracks: Map<string, TtsTrack>,
    private delayMs: number,
    private lateMs = 120,
    private maxQueue = 750
  ) {}

  private speaking(now: number): boolean {
    for (const tr of this.tracks.values()) {
      if (tr.cancelled) continue;
      const end = tr.endTime();
      if (end === undefined) continue;
      if (!tr.ended || now <= end + this.delayMs + 40) return true;
    }
    return false;
  }

  addFrame(f: FaceFrame): void {
    const tr = f.utt ? this.tracks.get(f.utt) : undefined;
    if (tr && f.pts < 0) return;
    if (!tr || f.pts < 0) {
      if (this.queue.length === 0 && !this.speaking(f.arrival)) this.current = f.jpeg;
      return;
    }
    if (tr.cancelled) {
      this.stats.orphaned++;
      return;
    }
    this.queue.push(f);
    if (this.queue.length > this.maxQueue) {
      this.queue.shift();
      this.stats.dropped++;
    }
  }

  tick(now: number): Buffer | null {
    let picked: FaceFrame | null = null;
    while (this.queue.length) {
      const f = this.queue[0];
      const tr = this.tracks.get(f.utt);
      if (!tr || tr.cancelled) {
        this.queue.shift();
        this.stats.orphaned++;
        continue;
      }
      const at = tr.timeOf(f.pts);
      if (at === undefined) break;
      const due = at + this.delayMs;
      if (due > now) break;
      this.queue.shift();
      this.stats.lagMs.push(f.arrival - at);
      if (this.stats.lagMs.length > 2000) this.stats.lagMs.shift();
      if (now - due > this.lateMs) this.stats.late++;
      if (picked) this.stats.skipped++;
      this.onShown?.({ utt: f.utt, pts: f.pts, arrival: f.arrival, audioT: at, due, shownAt: now });
      picked = f;
    }
    if (picked) {
      this.current = picked.jpeg;
      this.stats.speechShown++;
    } else if (!this.queue.length && !this.speaking(now)) {
      this.stats.idleShown++;
    }
    if (this.current) this.stats.shown++;
    return this.current;
  }

  /** drop everything still queued (hangup) */
  clear(): void {
    this.queue = [];
  }

  lagSummary(): { n: number; p50: number; p95: number; max: number } {
    const a = [...this.stats.lagMs].sort((x, y) => x - y);
    const q = (p: number) => (a.length ? Math.round(a[Math.min(a.length - 1, Math.floor(p * a.length))]) : 0);
    return { n: a.length, p50: q(0.5), p95: q(0.95), max: a.length ? Math.round(a[a.length - 1]) : 0 };
  }
}

/** ffmpeg args: MJPEG frames on stdin at a constant rate → VP8 RTP on loopback. */
export function ffmpegVp8Args(cfg: AvatarVideoConfig, rtpPort: number): string[] {
  const vf = cfg.width > 0 ? ["-vf", `scale=${cfg.width}:-2`] : [];
  return [
    "-hide_banner", "-loglevel", "error", "-nostdin",
    "-f", "image2pipe", "-c:v", "mjpeg", "-framerate", String(cfg.fps), "-i", "pipe:0",
    "-an", ...vf,
    "-pix_fmt", "yuv420p",
    "-c:v", "libvpx", "-deadline", "realtime", "-cpu-used", "8", "-lag-in-frames", "0",
    "-error-resilient", "1", "-auto-alt-ref", "0",
    "-b:v", `${cfg.bitrateKbps}k`, "-maxrate", `${Math.round(cfg.bitrateKbps * 1.5)}k`, "-bufsize", `${cfg.bitrateKbps}k`,
    "-g", String(cfg.fps * 2), "-keyint_min", String(cfg.fps),
    "-f", "rtp", "-payload_type", "96", `rtp://127.0.0.1:${rtpPort}?pkt_size=1200`,
  ];
}

// ───────────────────────────── I/O pieces ─────────────────────────────

/** HTTP client for the MuseTalk live server wire API (same API the temple uses). */
export class FaceClient {
  private abort = new AbortController();
  private closed = false;
  constructor(private base: string, private sr = 24000) {}

  async health(): Promise<any> {
    const r = await fetch(`${this.base}/health`, { signal: AbortSignal.timeout(3000) });
    return r.json();
  }

  /** @param opts.queued tts feed: ?q=1 (face server v4 queued mode); opts.sr overrides the client rate */
  async push(utt: string, pcm: Buffer, opts: { queued?: boolean; sr?: number } = {}): Promise<void> {
    if (!pcm.length || this.closed) return;
    const q = opts.queued ? "&q=1" : "";
    try {
      const r = await fetch(`${this.base}/pcm?utt=${encodeURIComponent(utt)}&sr=${opts.sr ?? this.sr}${q}`, {
        method: "POST",
        body: new Uint8Array(pcm) as unknown as BodyInit,
        headers: { "Content-Type": "application/octet-stream" },
        signal: AbortSignal.timeout(5000),
      });
      await r.arrayBuffer();
    } catch (err: any) {
      logger.debug(TAG, `face /pcm failed: ${err.message}`);
    }
  }

  /** @param abort tts feed: drop the whole queued chain now (hangup) */
  async end(utt: string, abort = false): Promise<void> {
    try {
      const r = await fetch(`${this.base}/end?utt=${encodeURIComponent(utt)}${abort ? "&abort=1" : ""}`, {
        method: "POST",
        signal: AbortSignal.timeout(5000),
      });
      await r.arrayBuffer();
    } catch (err: any) {
      logger.debug(TAG, `face /end failed: ${err.message}`);
    }
  }

  /** Streams frames forever (reconnect w/ backoff) until close(). */
  async run(onFrame: (f: FaceFrame) => void): Promise<void> {
    let backoff = 500;
    while (!this.closed) {
      try {
        const r = await fetch(`${this.base}/video`, { signal: this.abort.signal });
        if (!r.ok || !r.body) throw new Error(`HTTP ${r.status}`);
        const m = /boundary=([^;]+)/i.exec(r.headers.get("content-type") || "");
        const parser = new MjpegParser(m ? m[1].trim().replace(/^"|"$/g, "") : "frame");
        backoff = 500;
        for await (const chunk of r.body as any) {
          for (const f of parser.feed(Buffer.from(chunk))) onFrame(f);
        }
      } catch (err: any) {
        if (this.closed) break;
        logger.warn(TAG, `face /video dropped: ${err.message} (retry in ${backoff}ms)`);
      }
      if (this.closed) break;
      await new Promise((res) => setTimeout(res, backoff));
      backoff = Math.min(backoff * 2, 5000);
    }
  }

  close(): void {
    this.closed = true;
    this.abort.abort();
  }
}

/** process-wide: calibrated pw-play → tap latency carries over to later calls */
let sharedTtsLatency: { c: TtsLatency; r: TtsLatency } | null = null;

/** Outgoing-audio tap contract used by AudioBridge. */
export interface OutgoingAudioTap {
  /** frames of delay to apply to outgoing audio (0 = none) */
  readonly delayFrames: number;
  /** copy of every outgoing 20 ms 48 kHz s16 mono frame, at source time t (ms) */
  onPcm(pcm: Buffer, t: number): void;
}

/**
 * Per-call orchestrator. Construct before the AudioBridge starts (it is the
 * bridge's tap); call start() once the video sender exists; stop() on hangup.
 */
export class AvatarVideo implements OutgoingAudioTap {
  readonly delayFrames: number;
  private gate: SpeechGate;
  private sched: FrameScheduler | TtsFrameScheduler;
  private face: FaceClient;
  // tts feed (VIDEO_AVATAR_FEED=tts) only
  private readonly ttsMode: boolean;
  private tracks = new Map<string, TtsTrack>();
  private ttsOrder: Array<{ tr: TtsTrack; pending: Buffer[]; pushed: boolean; endSent: boolean }> = [];
  private ttsN = 0;
  private ttsLat: { c: TtsLatency; r: TtsLatency };
  private ttsLastPushed: string | null = null;
  private ring: TapRing | null = null;
  private syncBusy = false;
  private ttsCal = { matched: 0, unmatched: 0, corrections: 0, firstErrMs: [] as number[], laterErrMs: [] as number[] };
  private ff: childProcess.ChildProcess | null = null;
  private sock: dgram.Socket | null = null;
  private ticker: ReturnType<typeof setInterval> | null = null;
  private pending = new Map<string, Buffer[]>();
  private pendingMs = new Map<string, number>();
  private pushChain: Promise<void> = Promise.resolve();
  private running = false;
  private stopped = false;
  private encFrames = 0;
  private rtpOut = 0;
  private firstSpeechLogged = false;

  constructor(private cfg: AvatarVideoConfig) {
    this.delayFrames = Math.round(cfg.avDelayMs / 20);
    this.gate = new SpeechGate(cfg.speechRms, cfg.hangoverMs, cfg.uttPrefix);
    this.ttsMode = cfg.feed === "tts";
    if (!sharedTtsLatency) sharedTtsLatency = { c: new TtsLatency(cfg.ttsLatencyMs), r: new TtsLatency(Math.max(0, cfg.ttsLatencyMs - 40)) };
    sharedTtsLatency.c.fallbackMs = cfg.ttsLatencyMs;
    sharedTtsLatency.r.fallbackMs = Math.max(0, cfg.ttsLatencyMs - 40);
    this.ttsLat = sharedTtsLatency;
    this.sched = this.ttsMode
      ? // frames may be due before their audio reaches the tap (no clamp): they can arrive that early
        new TtsFrameScheduler(this.tracks, this.delayFrames * 20 - cfg.videoLeadMs)
      : new FrameScheduler(24000, Math.max(0, this.delayFrames * 20 - cfg.videoLeadMs));
    this.face = new FaceClient(cfg.faceUrl, 24000);
  }

  /** AudioBridge tap — must never throw or block. */
  onPcm(pcm: Buffer, t: number): void {
    try {
      if (this.ttsMode) {
        // tts feed: keep the tapped audio for matching; the face gets its audio from the pipeline
        if (this.cfg.ttsCalibrate) {
          (this.ring ??= new TapRing()).push(pcm, t);
          if (!this.syncBusy) {
            this.syncBusy = true;
            setImmediate(() => {
              try {
                this.ttsSync();
              } catch (err: any) {
                logger.debug(TAG, `tts sync error: ${err.message}`);
              }
              this.syncBusy = false;
            });
          }
        }
        return;
      }
      for (const e of this.gate.push(pcm, t)) this.handleGate(e);
    } catch (err: any) {
      logger.debug(TAG, `tap error: ${err.message}`);
    }
  }

  /** tts feed: the voice pipeline's handle, null unless VIDEO_AVATAR_FEED=tts and the face is running. */
  ttsFeed(): TtsSpeechFeed | null {
    if (!this.ttsMode || !this.running || this.stopped) return null;
    return this;
  }

  /** TtsSpeechFeed: one TTS request starts (call order = playback order). */
  begin(sampleRate: number): TtsFeedUtt | null {
    try {
      if (!this.ttsMode || !this.running || this.stopped) return null;
      const id = `${this.cfg.uttPrefix}-tts-${Date.now().toString(36)}-${(this.ttsN++).toString(36)}`;
      const tr = new TtsTrack(id, sampleRate, () => ({ c: this.ttsLat.c.ms, r: this.ttsLat.r.ms }), this.cfg.speechRms);
      this.tracks.set(id, tr);
      if (this.tracks.size > 64) this.tracks.delete(this.tracks.keys().next().value as string);
      const slot = { tr, pending: [] as Buffer[], pushed: false, endSent: false };
      this.ttsOrder.push(slot);
      const safe = (f: () => void) => {
        try {
          f();
        } catch (err: any) {
          logger.debug(TAG, `tts feed error: ${err.message}`);
        }
      };
      return {
        id,
        audio: (pcm: Buffer) =>
          safe(() => {
            if (this.stopped || tr.ended || tr.cancelled || !pcm.length) return;
            tr.addAudio(pcm, Date.now());
            slot.pending.push(Buffer.from(pcm));
            this.ttsFlush();
          }),
        playStart: () =>
          safe(() => {
            if (this.stopped || tr.cancelled) return;
            tr.start(Date.now());
          }),
        end: () =>
          safe(() => {
            if (tr.ended) return;
            tr.ended = true;
            this.ttsFlush();
          }),
        cancel: () =>
          safe(() => {
            if (tr.cancelled) return;
            tr.cancelled = true;
            tr.ended = true;
            slot.pending = [];
            this.ttsFlush();
          }),
      };
    } catch (err: any) {
      logger.debug(TAG, `tts feed begin failed: ${err.message}`);
      return null;
    }
  }

  /**
   * Push pending TTS audio to the face in playback order: a request's audio
   * goes out only once every earlier request has pushed something or is
   * finished, so the face server's queue order is the playback order.
   */
  private ttsFlush(): void {
    let open = true;
    for (const s of this.ttsOrder) {
      if (!open) break;
      if (s.tr.cancelled && !s.pushed) {
        s.pending = [];
        s.endSent = true;
        continue;
      }
      if (s.pending.length && !s.tr.cancelled) {
        const body = Buffer.concat(s.pending);
        s.pending = [];
        s.pushed = true;
        const id = s.tr.id;
        const sr = s.tr.sr;
        this.ttsLastPushed = id;
        this.pushChain = this.pushChain.then(() => this.face.push(id, body, { queued: true, sr }));
      }
      if (s.tr.ended && !s.endSent) {
        s.endSent = true;
        if (s.pushed) {
          const id = s.tr.id;
          this.pushChain = this.pushChain.then(() => this.face.end(id));
        }
      }
      if (!s.pushed && !s.tr.ended) open = false;
    }
    while (this.ttsOrder.length && this.ttsOrder[0].endSent) this.ttsOrder.shift();
  }

  /**
   * tts feed: find one pending match point of a playing request in the tapped
   * audio. The first match of a request re-anchors all of it and is a sample
   * of L; later ones (each second) correct from their point on.
   */
  private ttsSync(): void {
    const ring = this.ring;
    if (!ring || this.stopped) return;
    for (const tr of this.tracks.values()) {
      if (tr.cancelled || tr.playAt === null || tr.nextSync < 0) continue;
      const tplN = (TTS_SYNC_TPL_MS * 8) | 0;
      const p = tr.nextSync;
      const p8 = Math.floor((p * 8000) / tr.sr);
      if (p8 + tplN > tr.samples8) {
        if (tr.ended) tr.nextSync = -1;
        continue;
      }
      const tpl = tr.pcm8.subarray(p8, p8 + tplN);
      let e = 0;
      for (let i = 0; i < tpl.length; i++) e += tpl[i] * tpl[i];
      if (Math.sqrt(e / tplN) < this.cfg.speechRms) {
        tr.nextSync = p + Math.round(tr.sr / 10); // quiet here: try 100 ms later
        continue;
      }
      const pred = tr.timeOf(p);
      if (pred === undefined) continue;
      const win = (tr.calibrated ? TTS_SYNC_NEXT_MS : TTS_SYNC_FIRST_MS) * 8;
      const c8 = ring.frameAt(pred) * 160;
      if ((ring.frames * 160) < c8 + win + tplN) continue; // not played far enough yet
      tr.nextSync = p + tr.sr; // next point one second later, whatever this one gives
      const m = matchInRing(ring, tpl, c8 - win, c8 + win);
      if (!m || m.ncc < TTS_SYNC_MIN_NCC) {
        this.ttsCal.unmatched++;
        return;
      }
      const err = ring.timeAt(m.at / 160) - pred;
      this.ttsCal.matched++;
      if (!tr.calibrated) {
        tr.calibrated = true;
        (tr.latencyKind === "late" ? this.ttsLat.r : this.ttsLat.c).add(tr.latencyUsed + err);
        tr.correct(0, err);
        this.ttsCal.corrections++;
        if (this.ttsCal.firstErrMs.length < 200) this.ttsCal.firstErrMs.push(Math.round(err));
      } else {
        if (this.ttsCal.laterErrMs.length < 200) this.ttsCal.laterErrMs.push(Math.round(err));
        if (Math.abs(err) > TTS_SYNC_DEADBAND_MS) {
          tr.correct(p, err);
          this.ttsCal.corrections++;
        }
      }
      tr.syncs++;
      logger.debug(TAG, `tts sync ${tr.id}@${p}: err ${Math.round(err)} ms ncc ${m.ncc.toFixed(2)}, L ${Math.round(this.ttsLat.c.ms)}/${Math.round(this.ttsLat.r.ms)} ms`);
      return; // one match per tap frame keeps the tap callback cheap
    }
  }

  private handleGate(e: GateEvent): void {
    if (this.ttsMode) return; // the tts feed does not use the gate
    if (e.type === "start") {
      (this.sched as FrameScheduler).startUtt(e.utt, e.t0);
      this.pending.set(e.utt, []);
      this.pendingMs.set(e.utt, 0);
      logger.debug(TAG, `utt start ${e.utt}`);
    } else if (e.type === "audio") {
      const list = this.pending.get(e.utt);
      if (!list) return;
      list.push(downsample2x(e.pcm));
      const ms = (this.pendingMs.get(e.utt) ?? 0) + 20;
      this.pendingMs.set(e.utt, ms);
      if (ms >= this.cfg.pushMs) this.flushPush(e.utt);
    } else {
      this.flushPush(e.utt);
      const utt = e.utt;
      this.pushChain = this.pushChain.then(() => this.face.end(utt));
      this.pending.delete(utt);
      this.pendingMs.delete(utt);
      const l = this.sched.lagSummary();
      logger.info(TAG, `utt end ${utt}; face lag p50=${l.p50}ms p95=${l.p95}ms (delay ${this.delayFrames * 20}ms)`);
    }
  }

  private flushPush(utt: string): void {
    const list = this.pending.get(utt);
    if (!list || !list.length) return;
    const body = Buffer.concat(list);
    this.pending.set(utt, []);
    this.pendingMs.set(utt, 0);
    // serialized so chunks of one utterance arrive in order
    this.pushChain = this.pushChain.then(() => this.face.push(utt, body));
  }

  /**
   * @param sendRtp videoTransceiver.sender.sendRtp (werift rewrites ssrc/PT/seq)
   */
  async start(sendRtp: (p: RtpPacket) => void): Promise<void> {
    if (this.running || this.stopped) return;
    this.running = true;
    try {
      const h = await this.face.health();
      logger.info(TAG, `face ok: engine=${h.engine} busy=${h.busy} viewers=${h.viewers}`);
    } catch (err: any) {
      logger.warn(TAG, `face health failed (${err.message}); continuing, frames will appear when it answers`);
    }
    if (this.stopped) return; // hung up while we were checking the face
    // RTP from ffmpeg → werift sender
    const sock = dgram.createSocket("udp4");
    this.sock = sock;
    await new Promise<void>((res) => sock.bind(0, "127.0.0.1", () => res()));
    if (this.stopped) {
      try { sock.close(); } catch { /* ignore */ }
      return;
    }
    const port = (sock.address() as any).port as number;
    sock.on("message", (msg) => {
      if (!this.running) return;
      try {
        const pkt = RtpPacket.deSerialize(msg);
        if (pkt.header.payloadType !== 96) return; // ignore RTCP muxed by ffmpeg
        sendRtp(pkt);
        this.rtpOut++;
      } catch {
        // ignore malformed
      }
    });
    try {
      this.ff = childProcess.spawn(this.cfg.ffmpegBin, ffmpegVp8Args(this.cfg, port), {
        stdio: ["pipe", "ignore", "pipe"],
      });
      this.ff.stdin?.on("error", () => {});
      this.ff.stderr?.on("data", (d: Buffer) => logger.debug(TAG, `ffmpeg: ${d.toString().trim()}`));
      this.ff.on("exit", (code) => {
        if (this.running) logger.warn(TAG, `ffmpeg exited (${code}); avatar video stopped, audio unaffected`);
        this.ff = null;
      });
      this.ff.on("error", (err) => {
        logger.error(TAG, `ffmpeg spawn failed: ${err.message}; avatar video disabled, audio unaffected`);
        this.ff = null;
      });
    } catch (err: any) {
      logger.error(TAG, `ffmpeg spawn failed: ${err.message}`);
    }
    void this.face.run((f) => {
      this.sched.addFrame(f);
      if (!this.firstSpeechLogged && f.pts >= 0 && f.utt.startsWith(this.cfg.uttPrefix)) {
        this.firstSpeechLogged = true;
        logger.info(TAG, "first lip-synced speech frame received");
      }
    });
    const period = 1000 / this.cfg.fps;
    let next = Date.now() + period;
    // constant-rate ticker (ffmpeg -framerate assumes exactly fps frames/sec)
    const loop = () => {
      if (!this.running) return;
      const now = Date.now();
      const jpeg = this.sched.tick(now);
      if (jpeg && this.ff?.stdin?.writable) {
        const ok = this.ff.stdin.write(jpeg);
        this.encFrames++;
        if (!ok) logger.debug(TAG, "ffmpeg stdin backpressure");
      }
      next += period;
      if (next < now - 1000) next = now + period; // resync after a stall
      this.ticker = setTimeout(loop, Math.max(0, next - Date.now())) as any;
    };
    this.ticker = setTimeout(loop, period) as any;
    logger.info(TAG, `avatar video started (${this.cfg.fps} fps, ${this.cfg.bitrateKbps} kbps, A/V delay ${this.delayFrames * 20} ms, video lead ${this.cfg.videoLeadMs} ms, face ${this.cfg.faceUrl}${this.ttsMode ? `, feed tts, L ${Math.round(this.ttsLat.c.ms)}/${Math.round(this.ttsLat.r.ms)} ms` : ""})`);
  }

  stats() {
    const base = { ...this.sched.stats, lagMs: undefined, lag: this.sched.lagSummary(), encFrames: this.encFrames, rtpOut: this.rtpOut };
    if (!this.ttsMode) return base;
    return { ...base, feed: "tts", ttsLatencyMs: Math.round(this.ttsLat.c.ms), ttsLatencyRunningMs: Math.round(this.ttsLat.r.ms), ttsLatencySamples: this.ttsLat.c.count + this.ttsLat.r.count, onsets: { ...this.ttsCal } };
  }

  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    for (const e of this.gate.flush()) this.handleGate(e);
    if (this.ttsMode) {
      // hangup: drop what the face still has queued for this call, and our own queue
      for (const tr of this.tracks.values()) {
        if (!tr.ended) tr.cancelled = true;
        tr.ended = true;
      }
      this.ttsOrder = [];
      (this.sched as TtsFrameScheduler).clear();
      const last = this.ttsLastPushed;
      if (last) this.pushChain = this.pushChain.then(() => this.face.end(last, true));
    }
    this.running = false;
    if (this.ticker) clearTimeout(this.ticker as any);
    this.ticker = null;
    this.face.close();
    try {
      this.ff?.stdin?.end();
      this.ff?.kill("SIGTERM");
    } catch {
      // ignore
    }
    this.ff = null;
    try {
      this.sock?.close();
    } catch {
      // ignore
    }
    this.sock = null;
    logger.info(TAG, `avatar video stopped: ${JSON.stringify(this.stats())}`);
  }
}

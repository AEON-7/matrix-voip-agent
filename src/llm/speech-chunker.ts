/**
 * Incremental sentence chunker for streamed LLM text (VOICE_TTS_RESPONSE_MODE=stream).
 *
 * Splits only at a sentence terminator that is followed by whitespace and
 * more text (or at end of stream), so a token that arrives as "3." and then
 * "5 litres" is never cut, and decimals, common abbreviations and initials stay
 * whole. The first chunk may go out early at a clause break (comma, semicolon,
 * colon, dash) once it is long enough, because time to first audio is what the
 * caller feels. Long clauses keep the soft-break behaviour of the legacy
 * streamSentences() path (clause break past 55 chars, word break past 115).
 *
 * Text inside ``` code fences is dropped. Every emitted chunk is passed through
 * stripMarkdownForSpeech().
 */

/** Abbreviations that never end a sentence (compared lowercase, dots inside kept). */
const NEVER_END = new Set([
  "mr", "mrs", "ms", "dr", "prof", "sr", "jr", "st", "vs", "e.g", "i.e", "cf",
  "approx", "mt", "ft", "gen", "gov", "sen", "rep", "rev", "capt", "lt", "col",
  "sgt", "dept", "est", "u.s", "u.k", "a.k.a",
]);
/** Abbreviations that end a sentence only when the next word is capitalised. */
const MAYBE_END = new Set(["etc", "a.m", "p.m", "inc", "ltd", "co", "corp", "jan", "feb", "mar", "apr", "jun", "jul", "aug", "sep", "sept", "oct", "nov", "dec"]);
/** Abbreviations that do not end a sentence when a number follows ("No. 5"). */
const BEFORE_NUMBER = new Set(["no", "vol", "fig", "p", "pp", "ch", "sec", "art", "op", "nos"]);

export interface ChunkerOptions {
  /** First chunk may be cut at a clause break once it is at least this long (default 40). */
  firstChunkMinChars?: number;
  /** Sentences shorter than this are merged with the following one (default 12). */
  minChunkChars?: number;
  /** Clause-break split threshold for long clauses (default 55, as streamSentences). */
  softBreakChars?: number;
  /** Hard word-break threshold for run-ons (default 115, as streamSentences). */
  hardBreakChars?: number;
}

const CLOSERS = `"'”’)]}`;

export function stripMarkdownForSpeech(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/\*\*(.+?)\*\*/g, "$1")
    .replace(/\*(.+?)\*/g, "$1")
    .replace(/__(.+?)__/g, "$1")
    .replace(/`(.+?)`/g, "$1")
    .replace(/#{1,6}\s/g, "")
    .replace(/\[(.+?)\]\(.+?\)/g, "$1")
    // Leftovers from markers that were split across chunks, list bullets, table pipes.
    .replace(/[*`#|]+/g, " ")
    .replace(/(^|\s)[-•]\s+/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

function isWs(c: string | undefined): boolean {
  return c !== undefined && /\s/.test(c);
}

export class SpeechChunker {
  private buf = "";
  private emitted = 0;
  private readonly firstMin: number;
  private readonly minChunk: number;
  private readonly soft: number;
  private readonly hard: number;

  constructor(opts: ChunkerOptions = {}) {
    this.firstMin = opts.firstChunkMinChars ?? 40;
    this.minChunk = opts.minChunkChars ?? 12;
    this.soft = opts.softBreakChars ?? 55;
    this.hard = opts.hardBreakChars ?? 115;
  }

  /** Number of chunks emitted so far. */
  get count(): number {
    return this.emitted;
  }

  /** Feed streamed text; returns zero or more speakable chunks. */
  push(text: string): string[] {
    this.buf += text;
    return this.drain(false);
  }

  /** End of stream: returns whatever is left as speakable chunks. */
  flush(): string[] {
    return this.drain(true);
  }

  private drain(final: boolean): string[] {
    const out: string[] = [];
    // Drop complete code fences.
    this.buf = this.buf.replace(/```[\s\S]*?```/g, " ");
    while (true) {
      // An unclosed fence (or trailing backticks that may open one) limits how
      // far we may look; at end of stream its content is discarded.
      let limit = this.buf.indexOf("```");
      if (limit < 0) {
        const m = /`{1,2}$/.exec(this.buf);
        limit = m && !final ? m.index : this.buf.length;
      }
      if (final && limit < this.buf.length) this.buf = this.buf.slice(0, limit);
      const view = this.buf.slice(0, limit);

      const cut = this.findCut(view, final);
      if (cut <= 0) break;
      const piece = this.buf.slice(0, cut);
      this.buf = this.buf.slice(cut).replace(/^\s+/, "");
      const spoken = stripMarkdownForSpeech(piece);
      if (spoken && /[\p{L}\p{N}]/u.test(spoken)) {
        out.push(spoken);
        this.emitted++;
      }
    }
    if (final) {
      const rest = stripMarkdownForSpeech(this.buf);
      this.buf = "";
      if (rest && /[\p{L}\p{N}]/u.test(rest)) {
        out.push(rest);
        this.emitted++;
      }
    }
    return out;
  }

  /** Returns the index to cut at (exclusive), or 0 when no chunk is ready. */
  private findCut(view: string, final: boolean): number {
    // 1. Sentence boundary.
    let start = 0;
    while (true) {
      const b = this.nextBoundary(view, start, final);
      if (b < 0) break;
      if (view.slice(0, b).trim().length >= this.minChunk) return b;
      start = b; // too short: merge with the next sentence
    }

    const trimmedLen = view.trim().length;

    // 2. Early first chunk at a clause break.
    if (this.emitted === 0 && trimmedLen >= this.firstMin) {
      const re = /[,;:](?=\s)|\s[–—-](?=\s)/g;
      let m: RegExpExecArray | null;
      let best = -1;
      while ((m = re.exec(view))) {
        const end = m.index + m[0].length;
        if (end >= this.firstMin && end < view.length) {
          best = end;
          break;
        }
      }
      if (best > 0 && view.slice(best).trim().length > 0) return best;
    }

    // 3. Legacy soft break: last clause break past the soft threshold.
    if (trimmedLen > this.soft) {
      const re = /[,;:](?=\s)/g;
      let m: RegExpExecArray | null;
      let last = -1;
      while ((m = re.exec(view))) {
        if (m.index > this.soft) last = m.index + 1;
      }
      if (last > 0 && view.slice(last).trim().length > 0) return last;
    }

    // 4. Hard word break for run-ons.
    if (trimmedLen > this.hard) {
      const sp = view.lastIndexOf(" ", view.length - 2);
      if (sp > 80) return sp;
    }
    return 0;
  }

  /**
   * Index just after the next sentence terminator (plus closing quotes) that
   * is followed by whitespace and more text, or -1. With final=true a
   * terminator at the very end also counts (the caller flushes the rest anyway).
   */
  private nextBoundary(s: string, from: number, final: boolean): number {
    for (let i = from; i < s.length; i++) {
      const c = s[i];
      if (c === "\n") {
        // Paragraph or list-line break.
        const rest = s.slice(i + 1);
        if (/\S/.test(rest) && s.slice(from, i).trim().length > 0) return i + 1;
        continue;
      }
      if (!".!?…。！？".includes(c)) continue;

      // Consume runs of terminators ("?!", "...") and closing quotes/brackets.
      let j = i + 1;
      while (j < s.length && ".!?…".includes(s[j])) j++;
      while (j < s.length && CLOSERS.includes(s[j])) j++;
      if (j >= s.length) {
        if (final) return j;
        return -1; // need to see what follows
      }
      if (!isWs(s[j])) {
        i = j - 1;
        continue; // "3.5", "e.g.x", "U.S.A", "...and"
      }
      // Look at the next word.
      let k = j;
      while (k < s.length && isWs(s[k])) k++;
      if (k >= s.length) {
        if (final) return j;
        return -1; // whitespace seen but not the next word yet
      }
      const next = s[k];
      const run = s.slice(i, j);
      const isEllipsis = run.startsWith("...") || run.startsWith("…");
      if (isEllipsis) {
        if (/\p{Lu}/u.test(next)) return j;
        i = j - 1;
        continue;
      }
      if (c === ".") {
        // Word before the dot.
        let w = i;
        while (w > 0 && !isWs(s[w - 1]) && !"([{\"'“‘".includes(s[w - 1])) w--;
        const word = s.slice(w, i);
        const lower = word.toLowerCase();
        if (/^\p{Lu}$/u.test(word)) { i = j - 1; continue; } // initials: "J. Smith"
        if (NEVER_END.has(lower)) { i = j - 1; continue; }
        if (MAYBE_END.has(lower) && !/\p{Lu}/u.test(next)) { i = j - 1; continue; }
        if (BEFORE_NUMBER.has(lower) && /\d/.test(next)) { i = j - 1; continue; }
        // Numbered list marker "1." at line start: not a sentence end.
        if (/^\d{1,2}$/.test(word) && (w === 0 || s[w - 1] === "\n")) { i = j - 1; continue; }
      }
      return j;
    }
    return -1;
  }
}

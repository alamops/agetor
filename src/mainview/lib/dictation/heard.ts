/**
 * Tells when a transcription lost words that an earlier one of the same audio had
 * (docs/architecture/dictation.md, "Live transcript").
 *
 * Whisper now and then leaves out a stretch of clear speech, mostly in audio longer than its window of 30 seconds. The same
 * audio, sent a little shorter for the live preview, came back whole. So the controller compares each new text with the words
 * the preview already had, and keeps those words, for the audio they came from, when a whole run of them is missing.
 *
 * Exports
 *   lostWords(heard, next, opts?)   how many words `next` is missing in whole runs that `heard` has; 0 when it lost none
 */

interface Token {
  key: string;
  /** In words: a character of a script written without spaces is about half of one, and what a better text writes as a mark, or not at all, is none. */
  weight: number;
  /** How many words more it may have been spelled out as: "555" is one here, and is said as three. */
  digits: number;
}

/** A run counts as left out from this many words on: shorter ones are the model wording something differently, or dropping an "um". */
const MIN_LOST_WORDS = 8;
/** The same where new words follow, which may also be the missing ones worded differently. */
const MIN_LOST_BEFORE_NEW_WORDS = 10;
/** Matching words count as a place both texts share only in runs of this many: "the" and "and" match anywhere. */
const MIN_ANCHOR = 3;
/** The word table is not built past this many cells (two texts of some 5,000 words): the later text is taken as it is. */
const MAX_CELLS = 25_000_000;

const NO_SPACE = "\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}\\p{Script=Thai}\\p{Script=Lao}\\p{Script=Khmer}\\p{Script=Myanmar}";
const WORD = new RegExp(`[${NO_SPACE}]\\p{M}*|(?:(?![${NO_SPACE}])[\\p{L}\\p{N}\\p{M}'’])+`, "gu");
const NO_SPACE_CHAR = new RegExp(`^[${NO_SPACE}]`, "u");

/** Said, and rightly not written as words: spelled marks in a path or an address ("slash", "dot"), and sounds between words. */
const UNCOUNTED = new Set(["slash", "backslash", "dot", "colon", "dash", "hyphen", "underscore", "um", "uh", "er", "erm", "hmm", "mm"]);

function tokensOf(text: string): Token[] {
  const out: Token[] = [];
  for (const m of text.matchAll(WORD)) {
    const key = m[0].toLowerCase().replace(/['’]/g, "");
    if (!key) continue;
    const weight = NO_SPACE_CHAR.test(key) ? 0.5 : (key.length === 1 && /\p{L}/u.test(key)) || UNCOUNTED.has(key) ? 0 : 1;
    out.push({ key, weight, digits: Math.max(0, (key.match(/\p{Nd}/gu)?.length ?? 0) - 1) });
  }
  return out;
}

/** Runs of words both texts share, in order: `[start in a, start in b, length]`, from the longest common subsequence. Null when the texts are too long to compare. */
function sharedRuns(a: Token[], b: Token[]): Array<[number, number, number]> | null {
  let head = 0;
  while (head < a.length && head < b.length && a[head]!.key === b[head]!.key) head++;
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail]!.key === b[b.length - 1 - tail]!.key) tail++;
  const n = a.length - head - tail;
  const m = b.length - head - tail;
  if (n * m > MAX_CELLS) return null;
  const pairs: Array<[number, number]> = [];
  for (let i = 0; i < head; i++) pairs.push([i, i]);
  if (n > 0 && m > 0) {
    const w = m + 1;
    const len = new Uint16Array((n + 1) * w);
    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) {
        len[i * w + j] =
          a[head + i]!.key === b[head + j]!.key
            ? len[(i + 1) * w + j + 1]! + 1
            : Math.max(len[(i + 1) * w + j]!, len[i * w + j + 1]!);
      }
    }
    for (let i = 0, j = 0; i < n && j < m; ) {
      if (a[head + i]!.key === b[head + j]!.key) pairs.push([head + i++, head + j++]);
      else if (len[(i + 1) * w + j]! >= len[i * w + j + 1]!) i++;
      else j++;
    }
  }
  for (let i = tail; i > 0; i--) pairs.push([a.length - i, b.length - i]);
  const runs: Array<[number, number, number]> = [];
  for (const [i, j] of pairs) {
    const last = runs.at(-1);
    if (last && last[0] + last[2] === i && last[1] + last[2] === j) last[2]++;
    else runs.push([i, j, 1]);
  }
  return runs;
}

/** The words `from`..`to` say one thing over and over, or only what stands right before or after them (a decoder caught in a loop): leaving them out was right. */
function isRepeat(t: Token[], from: number, to: number): boolean {
  const n = to - from;
  for (let p = 1; p <= n; p++) {
    let before = 0;
    let after = 0;
    let inside = 0;
    for (let i = from; i < to; i++) {
      if (i - p >= 0 && t[i]!.key === t[i - p]!.key) {
        before++;
        if (i - p >= from) inside++;
      }
      if (i + p < t.length && t[i]!.key === t[i + p]!.key) after++;
    }
    if (Math.max(before, after) >= n * 0.8 || (n >= 3 * p && inside >= (n - p) * 0.7)) return true;
  }
  return false;
}

const weigh = (t: Token[], from: number, to: number, by: "weight" | "digits" = "weight"): number => {
  let sum = 0;
  for (let i = from; i < to; i++) sum += t[i]![by];
  return sum;
};

/**
 * How many words of `heard` is `next` missing, counting only whole runs? Both are transcriptions of the same audio from the same
 * start, but they may end at different places: `next` may hold about `opts.fresh` words more (audio `heard` did not cover yet),
 * and `heard` about `opts.beyond` words more (audio `next` does not cover). Fewer words here and there are the later text's own
 * wording.
 */
export function lostWords(heard: string, next: string, opts: { fresh?: number; beyond?: number } = {}): number {
  const a = tokensOf(heard);
  if (weigh(a, 0, a.length) < MIN_LOST_WORDS) return 0;
  const b = tokensOf(next);
  const shared = sharedRuns(a, b);
  if (!shared) return 0;
  const anchors = shared.filter((r) => r[2] >= MIN_ANCHOR);
  let lost = 0;
  let i = 0; // the first word of `heard` not accounted for
  let j = 0; // and of `next`
  for (const [ai, bj, n] of [...anchors, [a.length, b.length, 0] as const]) {
    const atEnd = n === 0;
    const missing = weigh(a, i, ai) - (atEnd ? opts.beyond ?? 0 : 0);
    // A number in digits stands for the words it was spelled with, unless `heard` had it in digits too.
    const written = weigh(b, j, bj) + Math.max(0, weigh(b, j, bj, "digits") - weigh(a, i, ai, "digits"));
    // Words at the end of `next` may be new ones, or the missing ones said differently: only a longer run is surely lost then,
    // and none when the two texts have nothing in common and the later one is as long (another language, say).
    const other = anchors.length === 0 && written >= missing;
    const fresh = atEnd && !other ? Math.min(written, opts.fresh ?? 0) : 0;
    const instead = written - fresh;
    const least = fresh > 0 ? MIN_LOST_BEFORE_NEW_WORDS : MIN_LOST_WORDS;
    if (missing - instead >= least && missing >= 2 * instead && !isRepeat(a, i, ai)) lost += missing - instead;
    i = ai + n;
    j = bj + n;
  }
  return lost;
}

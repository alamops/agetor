/**
 * Whether the transcript keeps following its newest message after a scroll
 * event.
 *
 * A scroll event does not mean the user scrolled. Pinning the log to its bottom
 * queues one, and it is delivered a frame later: anything that made the content
 * taller (or the log shorter) in between leaves the view far from the bottom
 * although nobody moved it. Reading only the distance then ended the auto-scroll
 * for good, and a task that was still loading its history stayed near the top.
 * So the distance ends it only when the view also moved up.
 */
export function followsBottom(s: {
  /** The log was following before this event. */
  following: boolean;
  /** Distance from the bottom now. */
  fromBottom: number;
  scrollTop: number;
  /** The position to compare with (`nextFollowTop`). */
  lastScrollTop: number;
  nearBottomPx: number;
  /** The user just pressed something in the log (a "Show more"): its growth is theirs, and is not followed. */
  userResize: boolean;
}): boolean {
  if (s.fromBottom < s.nearBottomPx) return true;
  // 1 px: WebKit and Chromium round fractional offsets differently between a write and its event.
  return s.following && !s.userResize && s.scrollTop >= s.lastScrollTop - 1;
}

/**
 * The position the next scroll event is compared with. While the log still
 * follows from far above the bottom, a small move up does not lower it: moves of
 * a pixel at a time would otherwise each pass as rounding, and a reader who
 * scrolls up slowly would never stop the auto-scroll.
 */
export function nextFollowTop(s: {
  /** The log follows after this event (`followsBottom`). */
  following: boolean;
  fromBottom: number;
  scrollTop: number;
  lastScrollTop: number;
  nearBottomPx: number;
}): number {
  return s.following && s.fromBottom >= s.nearBottomPx ? Math.max(s.scrollTop, s.lastScrollTop) : s.scrollTop;
}

/** Same items in the same order (by identity). */
export function sameItems<T>(a: readonly T[], b: readonly T[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  // From the end: a stream that moved almost always differs in its last item.
  for (let i = a.length - 1; i >= 0; i--) if (a[i] !== b[i]) return false;
  return true;
}

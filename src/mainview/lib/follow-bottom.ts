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
  /** `scrollTop` as of the last pin or scroll event. */
  lastScrollTop: number;
  nearBottomPx: number;
  /** The user just pressed something in the log (a "Show more"): its growth is theirs, and is not followed. */
  userResize: boolean;
}): boolean {
  if (s.fromBottom < s.nearBottomPx) return true;
  // 1 px: WebKit and Chromium round fractional offsets differently between a write and its event.
  return s.following && !s.userResize && s.scrollTop >= s.lastScrollTop - 1;
}

/** Same items in the same order (by identity). */
export function sameItems<T>(a: readonly T[], b: readonly T[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  // From the end: a stream that moved almost always differs in its last item.
  for (let i = a.length - 1; i >= 0; i--) if (a[i] !== b[i]) return false;
  return true;
}

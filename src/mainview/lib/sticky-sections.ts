/**
 * Sticky-header grouping for the RunPanel transcript (the "sticky user
 * messages" preference): each user message heads a section whose body is
 * every event up to the next user message. Pure and generic over the node
 * type so the grouping rules are unit-testable without React.
 */

export type StickyItem<N> =
  /** A user message. `header` is its rendered bubble — null when the message
   *  renders nothing (a hidden harness-stack continuation prompt). */
  | { kind: "turn"; key: string; header: N | null; before: N[] }
  | { kind: "body"; key: string; nodes: N[] };

export interface StickySection<N> {
  /** React key. Must not change while the section only gains or loses rows:
   *  a new key remounts every message in it. */
  key: string;
  header: N | null;
  body: N[];
  /** Key of the section's first item, before `key` was carried over. */
  firstItemKey: string;
}

/**
 * Preamble events before the first user message share an initial headerless
 * section. Each subsequent VISIBLE user message starts a new section. A user
 * message that renders nothing (the hidden continuation agetor sends after an
 * account swap) does not open one: a headerless section mid-transcript would
 * end the previous turn's sticky header for no visible reason (review N4), so
 * its slotted interactions join the current section's body instead.
 *
 * `previousKeys` (item key to section key, from `stickySectionKeys` of the last
 * render) keeps the headerless section's identity. Its first row changes on
 * every front trim of the live window and on every "Load earlier" page, so a
 * key taken from that row remounted the whole section each time; for one long
 * turn that is the entire transcript, about a second per new message in WebKit.
 */
export function groupStickySections<N>(
  items: ReadonlyArray<StickyItem<N>>,
  trailing: readonly N[] = [],
  previousKeys?: ReadonlyMap<string, string>,
): StickySection<N>[] {
  const sections: StickySection<N>[] = [];
  let current: StickySection<N> = { key: "", header: null, body: [], firstItemKey: "" };
  for (const item of items) {
    if (item.kind === "turn" && item.header !== null) {
      if (current.header !== null || current.body.length > 0) sections.push(current);
      current = { key: item.key, header: item.header, body: [...item.before], firstItemKey: item.key };
      continue;
    }
    if (current.key === "") current.key = current.firstItemKey = item.key;
    if (item.kind === "turn") current.body.push(...item.before);
    else current.body.push(...item.nodes);
  }
  current.body.push(...trailing);
  if (current.header !== null || current.body.length > 0) sections.push(current);
  const first = sections[0];
  if (first && first.header === null && previousKeys) {
    const carried = carriedKey(items, previousKeys);
    // Never the key of a section that is still headed by its own message.
    if (carried !== null && !sections.some((s, i) => i > 0 && s.key === carried)) first.key = carried;
  }
  return sections;
}

/** The section key the headerless section's rows had in the last render. */
function carriedKey<N>(items: ReadonlyArray<StickyItem<N>>, previousKeys: ReadonlyMap<string, string>): string | null {
  for (const item of items) {
    if (item.kind === "turn" && item.header !== null) return null;
    const key = previousKeys.get(item.key);
    if (key !== undefined) return key;
  }
  return null;
}

/** Which section each item landed in: the next render's `previousKeys`. */
export function stickySectionKeys<N>(
  items: ReadonlyArray<StickyItem<N>>,
  sections: ReadonlyArray<StickySection<N>>,
): Map<string, string> {
  const out = new Map<string, string>();
  let next = 0;
  let key = "";
  for (const item of items) {
    if (sections[next]?.firstItemKey === item.key) key = sections[next++]!.key;
    // Rows before the first section render nothing and have none.
    if (key !== "") out.set(item.key, key);
  }
  return out;
}

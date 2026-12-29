/**
 * Sticky-header grouping for the RunPanel transcript (the "sticky user
 * messages" preference): each user message heads a section whose body is
 * every event up to the next user message. Pure and generic over the node
 * type so the grouping rules are unit-testable without React.
 */

export type StickyItem<N> =
  /** A user message. `header` is its rendered bubble — null when the message
   *  renders nothing (a hidden harness-stack continuation prompt). */
  | { kind: "turn"; key: string; header: N | null }
  | { kind: "body"; key: string; nodes: N[] }
  /** Open question and permission cards. They end the section they came in: a
   *  message sent later opens the next one below them. */
  | { kind: "cards"; ids: string[]; nodes: N[] };

export interface StickySection<N> {
  /** React key. Must not change while the section only gains or loses rows:
   *  a new key remounts every message in it. */
  key: string;
  header: N | null;
  body: N[];
  /** Key of the section's first item, before `key` was carried over. */
  firstItemKey: string;
}

const keyOf = <N>(item: StickyItem<N>): string => (item.kind === "cards" ? cardKey(item.ids[0] ?? "") : item.key);
const cardKey = (id: string): string => `card:${id}`;

/**
 * Preamble events before the first user message share an initial headerless
 * section. Each subsequent VISIBLE user message starts a new section. A user
 * message that renders nothing (the hidden continuation agetor sends after an
 * account swap) does not open one: a headerless section mid-transcript would
 * end the previous turn's sticky header for no visible reason (review N4).
 *
 * `previousKeys` (item key to section key, from `stickySectionKeys` of the last
 * render) keeps the headerless section's identity. Its first row changes on
 * every front trim of the live window and on every "Load earlier" page, so a
 * key taken from that row remounted the whole section each time; for one long
 * turn that is the entire transcript, about a second per new message in WebKit.
 *
 * It also keeps the section of an open card. When a turn has ended, its messages
 * are read again from the harness's transcript and all have new keys, and a card
 * mounted anew loses the focus and the caret of the person who is answering it.
 * So the section a card is in has the key of the section it was in.
 */
export function groupStickySections<N>(
  items: ReadonlyArray<StickyItem<N>>,
  previousKeys?: ReadonlyMap<string, string>,
): StickySection<N>[] {
  const sections: StickySection<N>[] = [];
  /** The key a section had by its cards. */
  const byCard = new Map<StickySection<N>, string>();
  let current: StickySection<N> = { key: "", header: null, body: [], firstItemKey: "" };
  for (const item of items) {
    if (item.kind === "turn" && item.header !== null) {
      if (current.header !== null || current.body.length > 0) sections.push(current);
      current = { key: item.key, header: item.header, body: [], firstItemKey: item.key };
      continue;
    }
    if (current.key === "") current.key = current.firstItemKey = keyOf(item);
    if (item.kind !== "turn") current.body.push(...item.nodes);
    if (item.kind === "cards" && !byCard.has(current)) {
      const had = item.ids.map((id) => previousKeys?.get(cardKey(id))).find((k) => k !== undefined);
      if (had !== undefined) byCard.set(current, had);
    }
  }
  if (current.header !== null || current.body.length > 0) sections.push(current);
  if (!previousKeys) return sections;

  // The cards' sections choose first. Whoever else had that key gets another one.
  const taken = new Set<string>();
  const take = (section: StickySection<N>, wanted: string): void => {
    let key = wanted;
    while (taken.has(key)) key += "~";
    taken.add(key);
    section.key = key;
  };
  for (const [section, key] of byCard) take(section, key);
  const first = sections[0];
  const carried = first && first.header === null ? carriedKey(items, previousKeys) : null;
  for (const section of sections) {
    if (byCard.has(section)) continue;
    if (section === first && section.header === null) {
      // Never the key of a section that is still headed by its own message.
      const free = carried !== null && !sections.some((s) => s !== first && s.key === carried);
      take(section, free ? carried : section.key);
    } else {
      take(section, previousKeys.get(section.firstItemKey) ?? section.key);
    }
  }
  return sections;
}

/** The section key the headerless section's rows had in the last render. */
function carriedKey<N>(items: ReadonlyArray<StickyItem<N>>, previousKeys: ReadonlyMap<string, string>): string | null {
  for (const item of items) {
    if (item.kind === "turn" && item.header !== null) return null;
    const key = previousKeys.get(keyOf(item));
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
    if (sections[next]?.firstItemKey === keyOf(item)) key = sections[next++]!.key;
    // Rows before the first section render nothing and have none.
    if (key === "") continue;
    if (item.kind === "cards") for (const id of item.ids) out.set(cardKey(id), key);
    else out.set(item.key, key);
  }
  return out;
}

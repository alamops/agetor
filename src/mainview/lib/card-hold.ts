/**
 * Keeps the card somebody is answering where it is on the screen
 * (docs/architecture/run-panel.md, "Answering while messages come").
 *
 * A card (`data-interaction-id`) is being answered from the press or the focus
 * that lands in it until the next one that lands outside it. The focus alone
 * doesn't tell: in WebKit a press on a radio button gives it none.
 */
export interface CardHold {
  /** Where a press or the focus went. */
  touched(target: EventTarget | null): void;
  /**
   * Call after anything in the scroller changed. `held`: the card is on the
   * screen and was put back where it was, so nothing else may scroll. `over`:
   * the card was on the screen and is gone now, said once.
   */
  settle(): "held" | "over" | null;
  /** A card is being answered, on the screen or scrolled away from. */
  active(): boolean;
  release(): void;
}

const CARD = "[data-interaction-id]";

export function createCardHold(getScroller: () => HTMLElement | null): CardHold {
  let id: string | null = null;
  /** Where the card is in what scrolls. Scrolling doesn't change it, so the user can still scroll. */
  let offset = 0;
  let height = 0;

  const find = (scroller: HTMLElement): HTMLElement | null =>
    [...scroller.querySelectorAll<HTMLElement>(CARD)].find((el) => el.dataset.interactionId === id) ?? null;
  const measure = (scroller: HTMLElement, card: HTMLElement): void => {
    const box = card.getBoundingClientRect();
    offset = box.top + scroller.scrollTop;
    height = box.height;
  };

  return {
    touched(target) {
      const scroller = getScroller();
      const card = target instanceof Element ? target.closest<HTMLElement>(CARD) : null;
      if (!scroller || !card || !scroller.contains(card)) {
        id = null;
        return;
      }
      id = card.dataset.interactionId ?? null;
      measure(scroller, card);
    },
    settle() {
      const scroller = getScroller();
      // Hidden behind another tab, nothing has a place.
      if (id === null || !scroller || scroller.getClientRects().length === 0) return null;
      const view = scroller.getBoundingClientRect();
      const top = offset - scroller.scrollTop;
      const seen = top < view.bottom && top + height > view.top;
      const card = find(scroller);
      if (!card) {
        id = null;
        return seen ? "over" : null;
      }
      const before = offset;
      measure(scroller, card);
      // Scrolled away from: it is no longer what they look at.
      if (!seen) return null;
      if (offset !== before) {
        scroller.scrollTop += offset - before;
        measure(scroller, card);
      }
      return "held";
    },
    active: () => id !== null,
    release() {
      id = null;
    },
  };
}

/** Tells `hold` of every press and focus on the page. Returns how to stop. */
export function watchCardHold(hold: CardHold): () => void {
  const on = (e: Event) => hold.touched(e.target);
  document.addEventListener("pointerdown", on, true);
  document.addEventListener("focusin", on, true);
  return () => {
    document.removeEventListener("pointerdown", on, true);
    document.removeEventListener("focusin", on, true);
  };
}

import { useEffect, useLayoutEffect, useRef } from "react";
import { buttonOf, keyMessage, modifiersOf, shortcutOf, wheelBy, type BrowserShortcut } from "@/lib/browser-input";
import { isImeKey } from "@/lib/ime-key";
import { isMacPlatform } from "@/lib/platform";
import { cn } from "@/lib/utils";
import { type BrowserClientMessage, type BrowserFrame } from "../../../shared/browser.ts";

export interface PageSize {
  width: number;
  height: number;
  scale: number;
}

/** A page with a size of its own, as small as it has to be to be seen whole. */
export interface PageFit {
  left: number;
  top: number;
  scale: number;
}

export function fitPage(page: { width: number; height: number }, panel: { width: number; height: number }): PageFit {
  const scale = Math.min(1, panel.width / page.width, panel.height / page.height);
  return { left: Math.floor((panel.width - page.width * scale) / 2), top: 0, scale };
}

/** A device lies in the middle of the panel with some room around it. */
export function fitDevice(device: { width: number; height: number }, panel: { width: number; height: number }): PageFit {
  const { scale } = fitPage(device, { width: panel.width - 2 * AROUND_DEVICE, height: panel.height - 2 * AROUND_DEVICE });
  return { left: Math.floor((panel.width - device.width * scale) / 2), top: Math.floor((panel.height - device.height * scale) / 2), scale };
}
const AROUND_DEVICE = 12;

export const fitStyle = (fit: PageFit | null): React.CSSProperties | undefined =>
  fit ? { position: "absolute", left: fit.left, top: fit.top, transform: `scale(${fit.scale})`, transformOrigin: "0 0" } : undefined;

interface Props {
  label: string;
  cursor: string;
  hidden: boolean;
  /** Where the page is drawn when it has a size of its own; null: it fills the panel. */
  fit: PageFit | null;
  /** With the round corners of a phone. */
  round: boolean;
  send: (message: BrowserClientMessage) => void;
  /** Called in the key press or the menu click itself. */
  onCopy: (cut: boolean) => void;
  onSize: (size: PageSize) => void;
  /** Return true for a key that was for something in front of the page. */
  onKeyFirst: (e: KeyboardEvent) => boolean;
  onShortcut: (shortcut: Exclude<BrowserShortcut, "app" | "copy" | "cut" | "paste">) => void;
  /** Given what draws a picture and what puts the keyboard on the page. */
  handle: React.RefObject<PageHandle | null>;
}

export interface PageHandle {
  draw(frame: BrowserFrame): Promise<void>;
  clear(): void;
  /** What it shows now. */
  still(): Promise<ImageBitmap>;
  focus(): void;
}

const MAC = isMacPlatform();
/** While the edge of the panel is dragged, the page follows this far behind. */
const RESIZE_MS = 80;

/** The picture of a page, and everything the user does on it. */
export function PageView({ label, cursor, hidden, fit, round, send, onCopy, onSize, onKeyFirst, onShortcut, handle }: Props) {
  const box = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const keys = useRef<HTMLTextAreaElement>(null);
  const scale = fit?.scale ?? 1;
  const now = useRef({ send, onCopy, onSize, onKeyFirst, onShortcut, scale });
  now.current = { send, onCopy, onSize, onKeyFirst, onShortcut, scale };

  useLayoutEffect(() => {
    handle.current = {
      async draw({ image, width, height, turn }) {
        const picture = await createImageBitmap(new Blob([image as Uint8Array<ArrayBuffer>], { type: image[0] === 0x89 ? "image/png" : "image/jpeg" }));
        const c = canvas.current;
        if (c) {
          const [w, h] = turn % 2 ? [picture.height, picture.width] : [picture.width, picture.height];
          if (c.width !== w || c.height !== h) Object.assign(c, { width: w, height: h });
          Object.assign(c.style, { width: `${width}px`, height: `${height}px` });
          const on = c.getContext("2d")!;
          on.setTransform(1, 0, 0, 1, w / 2, h / 2);
          on.rotate((turn * Math.PI) / 2);
          on.drawImage(picture, -picture.width / 2, -picture.height / 2);
          on.resetTransform();
        }
        picture.close();
      },
      clear() {
        const c = canvas.current;
        c?.getContext("2d")?.clearRect(0, 0, c.width, c.height);
      },
      still: () => createImageBitmap(canvas.current!),
      focus: () => keys.current?.focus({ preventScroll: true }),
    };
  }, [handle]);

  useEffect(() => {
    const el = box.current!;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const measure = () => {
      timer = undefined;
      const { width, height } = el.getBoundingClientRect();
      if (width >= 1 && height >= 1) now.current.onSize({ width: Math.floor(width), height: Math.floor(height), scale: window.devicePixelRatio > 1 ? 2 : 1 });
    };
    measure();
    const watch = new ResizeObserver(() => (timer ??= setTimeout(measure, RESIZE_MS)));
    watch.observe(el);
    return () => {
      watch.disconnect();
      clearTimeout(timer);
    };
  }, []);

  // The mouse. What only says where it is goes out once per frame.
  useEffect(() => {
    const el = canvas.current!;
    const at = (e: MouseEvent) => {
      const r = el.getBoundingClientRect();
      return { x: Math.round((e.clientX - r.left) / now.current.scale), y: Math.round((e.clientY - r.top) / now.current.scale) };
    };
    let moved: BrowserClientMessage | null = null;
    let turned: Extract<BrowserClientMessage, { t: "wheel" }> | null = null;
    let frame = 0;
    const flush = () => {
      cancelAnimationFrame(frame);
      frame = 0;
      if (moved) now.current.send(moved);
      if (turned) now.current.send(turned);
      moved = turned = null;
    };
    const soon = () => void (frame ||= requestAnimationFrame(flush));
    let pressed = false;
    const mouse = (type: "down" | "up" | "move", e: MouseEvent): BrowserClientMessage => ({
      t: "mouse", type, ...at(e), button: type === "move" ? (e.buttons & 1 ? "left" : "none") : buttonOf(e.button), buttons: e.buttons, clicks: type === "move" ? 0 : Math.max(1, e.detail), modifiers: modifiersOf(e),
    });
    const onDown = (e: MouseEvent) => {
      e.preventDefault();
      if (e.button > 2) return;
      // Where an input method opens its window.
      const around = box.current!.getBoundingClientRect();
      Object.assign(keys.current!.style, { left: `${e.clientX - around.left}px`, top: `${e.clientY - around.top}px` });
      keys.current!.focus({ preventScroll: true });
      flush();
      pressed = true;
      now.current.send(mouse("down", e));
    };
    const onMove = (e: MouseEvent) => {
      if (!pressed && e.target !== el) return;
      moved = mouse("move", e);
      soon();
    };
    const onUp = (e: MouseEvent) => {
      if (e.button > 2) {
        if (e.target === el) now.current.onShortcut(e.button === 3 ? "back" : "forward");
        return;
      }
      if (!pressed) return;
      pressed = e.buttons !== 0;
      flush();
      now.current.send(mouse("up", e));
    };
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      // Two fingers that pinch.
      if (e.ctrlKey) return;
      const { dx, dy } = wheelBy(e, el.clientHeight);
      turned = { t: "wheel", ...at(e), dx: (turned?.dx ?? 0) + dx, dy: (turned?.dy ?? 0) + dy, modifiers: modifiersOf(e) };
      soon();
    };
    const onMenu = (e: MouseEvent) => e.preventDefault();
    el.addEventListener("mousedown", onDown);
    el.addEventListener("wheel", onWheel, { passive: false });
    el.addEventListener("contextmenu", onMenu);
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
    return () => {
      cancelAnimationFrame(frame);
      el.removeEventListener("mousedown", onDown);
      el.removeEventListener("wheel", onWheel);
      el.removeEventListener("contextmenu", onMenu);
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
  }, []);

  // The keyboard. A field nobody sees takes it, because an input method and the clipboard need one.
  useEffect(() => {
    const el = keys.current!;
    const taken = (e: Event) => {
      e.preventDefault();
      e.stopPropagation();
    };
    const down = new Set<string>();
    const onKeyDown = (e: KeyboardEvent) => {
      if (isImeKey(e)) return e.stopPropagation();
      if (now.current.onKeyFirst(e)) return taken(e);
      const shortcut = shortcutOf(e, MAC);
      if (shortcut === "app") return;
      if (shortcut === "paste" || e.key === "Dead" || e.key === "Process") return e.stopPropagation();
      taken(e);
      if (shortcut === "copy" || shortcut === "cut") return now.current.onCopy(shortcut === "cut");
      if (shortcut) return now.current.onShortcut(shortcut);
      down.add(e.code);
      now.current.send(keyMessage(e, true, MAC));
      // A Mac doesn't say when a key is let go while Cmd is held.
      if (MAC && e.metaKey && down.delete(e.code)) now.current.send(keyMessage(e, false, MAC));
    };
    const onKeyUp = (e: KeyboardEvent) => {
      if (!down.delete(e.code)) return;
      taken(e);
      now.current.send(keyMessage(e, false, MAC));
    };
    const type = (text: string) => {
      el.value = "";
      if (text) now.current.send({ t: "text", text });
    };
    let composing = false;
    const onCompose = (e: CompositionEvent) => {
      composing = true;
      now.current.send({ t: "compose", text: e.data, start: e.data.length, end: e.data.length });
    };
    const onComposed = (e: CompositionEvent) => {
      composing = false;
      if (e.data) type(e.data);
      else now.current.send({ t: "compose", text: "", start: 0, end: 0 });
      el.value = "";
    };
    // What came without a key: the emoji picker, the system's dictation.
    const onInput = (e: Event) => {
      if (!composing && !(e as InputEvent).isComposing) type((e as InputEvent).inputType === "insertFromComposition" ? "" : el.value);
    };
    const onPaste = (e: ClipboardEvent) => {
      taken(e);
      type(e.clipboardData?.getData("text/plain") ?? "");
    };
    // From the Edit menu.
    const onCopy = (e: ClipboardEvent) => {
      taken(e);
      now.current.onCopy(e.type === "cut");
    };
    el.addEventListener("keydown", onKeyDown);
    el.addEventListener("keyup", onKeyUp);
    el.addEventListener("compositionupdate", onCompose);
    el.addEventListener("compositionend", onComposed);
    el.addEventListener("input", onInput);
    el.addEventListener("paste", onPaste);
    el.addEventListener("copy", onCopy);
    el.addEventListener("cut", onCopy);
    return () => {
      el.removeEventListener("keydown", onKeyDown);
      el.removeEventListener("keyup", onKeyUp);
      el.removeEventListener("compositionupdate", onCompose);
      el.removeEventListener("compositionend", onComposed);
      el.removeEventListener("input", onInput);
      el.removeEventListener("paste", onPaste);
      el.removeEventListener("copy", onCopy);
      el.removeEventListener("cut", onCopy);
    };
  }, []);

  return (
    <div ref={box} className={cn("group absolute inset-0 overflow-hidden", fit && "bg-muted")}>
      <canvas ref={canvas} data-testid="browser-page" className={cn("block bg-white", round && "rounded-[1.75rem]", hidden && "invisible")} style={{ ...fitStyle(fit), cursor }} />
      <textarea
        ref={keys}
        aria-label={`${label}. Keys go there. Press ${MAC ? "Cmd" : "Ctrl"}+L to leave it.`}
        data-testid="browser-keys"
        autoCapitalize="off"
        autoComplete="off"
        autoCorrect="off"
        spellCheck={false}
        className="pointer-events-none absolute left-0 top-0 h-4 w-px resize-none overflow-hidden border-0 bg-transparent p-0 text-transparent caret-transparent opacity-0 outline-none"
      />
      <div aria-hidden className="pointer-events-none absolute inset-0 ring-inset ring-ring/30 group-has-[:focus-visible]:ring-1" />
    </div>
  );
}

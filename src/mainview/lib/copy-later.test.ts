import { afterAll, beforeAll, expect, test } from "bun:test";
import { writeWhenRead } from "./copy-later.ts";

const real = Object.getOwnPropertyDescriptor(globalThis, "ClipboardItem");
beforeAll(() => {
  Object.defineProperty(globalThis, "ClipboardItem", { configurable: true, value: class { constructor(readonly parts: Record<string, Promise<Blob>>) {} } });
});
afterAll(() => {
  if (real) Object.defineProperty(globalThis, "ClipboardItem", real);
  else delete (globalThis as { ClipboardItem?: unknown }).ClipboardItem;
});

/** Like WebKit's: it takes something only while the user presses. */
function clipboard(refuses = false) {
  const has = { text: "before", pressed: true };
  const write = async ([item]: { parts: Record<string, Promise<Blob>> }[]) => {
    if (!has.pressed || refuses) throw new Error("NotAllowedError");
    has.text = await (await item!.parts["text/plain"]!).text();
  };
  return { has, clipboard: { write } as unknown as Clipboard };
}

test("a text that is read after the key press still gets into the clipboard", async () => {
  const { has, clipboard: to } = clipboard();
  let read = (_: string) => {};
  const written = writeWhenRead(new Promise((resolve) => (read = resolve)), to);
  has.pressed = false;
  read("hello");
  expect(await written).toBe(true);
  expect(has.text).toBe("hello");
});

test("with nothing selected the clipboard keeps what it has, and a refusal is told", async () => {
  const { has, clipboard: to } = clipboard();
  expect(await writeWhenRead(Promise.resolve(""), to)).toBe(false);
  expect(has.text).toBe("before");
  await expect(writeWhenRead(Promise.resolve("x"), clipboard(true).clipboard)).rejects.toThrow("NotAllowedError");
});

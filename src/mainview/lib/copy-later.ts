/** Thrown to the clipboard when there is nothing to copy, so that it keeps what it has. */
const NOTHING = new Error("nothing is selected");

/**
 * Put a text in the clipboard that is not known yet, and answer whether there was one. WebKit takes a text only during the key
 * press or click that asks for it, so it gets the promise of one: call this in the event itself.
 */
export async function writeWhenRead(text: Promise<string>, clipboard: Clipboard = navigator.clipboard): Promise<boolean> {
  const read = text.then((t) => {
    if (!t) throw NOTHING;
    return new Blob([t], { type: "text/plain" });
  });
  read.catch(() => {});
  try {
    await clipboard.write([new ClipboardItem({ "text/plain": read })]);
    return true;
  } catch (e) {
    // Browsers have errors of their own for a promise that failed.
    if ((await text) === "") return false;
    throw e;
  }
}

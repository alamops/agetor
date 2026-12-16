/**
 * What `expect(p).rejects` gives, without bun's nested event loop (B3d): tests that talk to real hosts await the promise
 * themselves and assert on the value.
 */

/** The reason `p` rejected with; a throw when it resolved. */
export async function rejectionOf(p: Promise<unknown>): Promise<unknown> {
  let value: unknown;
  try {
    value = await p;
  } catch (reason) {
    return reason;
  }
  throw new Error(`expected a rejection, it resolved with ${String(value)}`);
}

/** The message of the Error `p` rejected with. */
export async function rejectionMessage(p: Promise<unknown>): Promise<string> {
  const reason = await rejectionOf(p);
  if (!(reason instanceof Error)) throw new Error(`expected an Error, it rejected with ${String(reason)}`);
  return reason.message;
}

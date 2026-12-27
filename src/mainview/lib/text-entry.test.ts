import { expect, test } from "bun:test";
import { isWritingOutside } from "./text-entry.ts";

const element = (text: boolean): Element => ({ closest: () => (text ? {} : null) }) as unknown as Element;
const holding = (...inside: Element[]): Element => ({ contains: (e: Element) => inside.includes(e) }) as unknown as Element;

test("what appears by itself takes the keyboard, but not out of a field elsewhere", () => {
  const field = element(true);
  const button = element(false);
  expect(isWritingOutside(holding(), field)).toBe(true);
  expect(isWritingOutside(holding(field), field)).toBe(false);
  expect(isWritingOutside(holding(), button)).toBe(false);
  expect(isWritingOutside(holding(), null)).toBe(false);
  expect(isWritingOutside(null, field)).toBe(true);
});

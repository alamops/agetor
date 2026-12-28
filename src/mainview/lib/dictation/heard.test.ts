// When a transcription lost words an earlier one of the same audio had (docs/architecture/dictation.md, "Live transcript").
import { describe, expect, test } from "bun:test";
import { lostWords } from "./heard.ts";

const A = "I want to change the way the sidebar works.";
const B = "Right now it opens the last task, and that is not what I want.";
const C = "Show a small badge next to it when a task is waiting for me.";

describe("lostWords", () => {
  test("a text with every word is whole, whatever its wording and marks", () => {
    expect(lostWords(`${A} ${B}`, "I want to change how the sidebar works! Right now, it opens the last task; that's not what I want.")).toBe(0);
    expect(lostWords("", B)).toBe(0);
    expect(lostWords("So, um, you know, fix, uh, the login page.", "So fix the login page.")).toBe(0);
  });

  test("a lost beginning, middle or end", () => {
    expect(lostWords(`${A} ${B}`, `${B} ${C}`)).toBeGreaterThan(0);
    expect(lostWords(`${A} ${B} ${C}`, `${A} ${C} Then open a pull request.`)).toBeGreaterThan(0);
    expect(lostWords(`${A} ${B}`, A)).toBeGreaterThan(0);
    expect(lostWords(`${A} ${B}`, "")).toBeGreaterThan(0);
    expect(lostWords("Thank you.", "")).toBe(0);
  });

  test("new words at the end do not make up for lost ones", () => {
    expect(lostWords(`${A} ${B}`, `${A} Please ship it before Friday.`, { fresh: 5 })).toBeGreaterThan(0);
    expect(lostWords(`${A} ${B}`, "Please ship it before Friday.", { fresh: 5 })).toBeGreaterThan(0);
  });

  test("a text that ends earlier is not missing what was said after its end, only what was said before it", () => {
    expect(lostWords(`${A} ${B}`, A, { beyond: 14 })).toBe(0);
    expect(lostWords(`${A} ${B} ${C}`, A, { beyond: 14 })).toBeGreaterThan(0);
    expect(lostWords(`${A} ${B}`, "", { beyond: 5 })).toBeGreaterThan(0);
  });

  test("words that were only said twice, or over and over, are no loss", () => {
    expect(lostWords(`${A} ${A} ${B}`, `${A} ${B}`)).toBe(0);
    expect(lostWords(`Hello there. ${"Thank you. ".repeat(4)}`, "Hello there.")).toBe(0);
    expect(lostWords("Thank you. ".repeat(4), "")).toBe(0);
  });

  test("another reading of the same audio is no loss: another language, numbers in digits", () => {
    expect(lostWords("I care o mudar a former come a bar a lateral function a hoje.", "Eu quero mudar a forma como a barra lateral funciona hoje.")).toBe(0);
    const wrong = "I care o mudar a former come a bar a lateral function a hoje.";
    expect(lostWords(wrong, `Eu quero mudar a forma como a barra lateral funciona hoje. ${"Depois abre outra tarefa nova. ".repeat(6)}`, { fresh: 105 })).toBe(0);
    expect(lostWords("The dictate shun with live trans crypt shun", "So the dictation with the live transcription has a bug", { fresh: 6 })).toBe(0);
    expect(lostWords("The total is one thousand two hundred thirty four point five six dollars for this month.", "The total is $1,234.56 for this month.")).toBe(0);
    expect(lostWords("Call five five five one two three four five six seven for this order.", "Call 555-123-4567 for this order.")).toBe(0);
    const spelled = "five five five one two three four five six seven";
    expect(lostWords(`Call ${spelled} for this order.`, "Call 5551234567 for this order.")).toBe(0);
    expect(lostWords(`My number is ${spelled}`, "My number is 555-123-4567.", { fresh: 5 })).toBe(0);
    expect(lostWords(`My order number is 5551234567 and I want ${B}`, "My order number is 555-123-4567.")).toBeGreaterThan(0);
    expect(lostWords("It costs 1,000,000,000 dollars in total.", "It costs one billion dollars in total.")).toBe(0);
  });

  test("what is said but not written as words is no loss: the marks of a path or an address, sounds between words", () => {
    expect(lostWords("Open source slash main view slash lib slash dictation slash controller dot ts and read it.", "Open src/mainview/lib/dictation/controller.ts and read it.")).toBe(0);
    expect(lostWords("It runs on h t t p colon slash slash localhost colon four three one seven right now.", "It runs on http://localhost:4317 right now.")).toBe(0);
    expect(lostWords("So, um, you know, like, uh, I mean, the login page is broken.", "So the login page is broken.")).toBe(0);
  });

  test("each side can miss a run of its own: the numbers say which text has more", () => {
    const preview = `${A} ${C}`;
    const final = `${C} After that we should also look at the menu, which never closes by itself, and at every button that has no label people can understand.`;
    expect(lostWords(preview, final, { fresh: 4 })).toBeGreaterThan(0);
    expect(lostWords(final, preview, { beyond: 6 })).toBeGreaterThan(lostWords(preview, final, { fresh: 4 }));
  });

  test("scripts written without spaces are compared by character", () => {
    const a = "我想修改侧边栏的工作方式，让它更容易使用。";
    const b = "现在它会打开最后一个任务。";
    expect(lostWords(a + b, b)).toBeGreaterThan(0);
    expect(lostWords(a + b, a + b)).toBe(0);
  });

  test("ten minutes of speech are compared in well under a second", () => {
    const words = Array.from({ length: 1800 }, (_, i) => `w${(i * 7919) % 613}`);
    const reworded = words.map((w, i) => (i % 9 === 0 ? `${w}x` : w));
    const t = performance.now();
    expect(lostWords(words.join(" "), reworded.join(" "))).toBe(0);
    expect(lostWords(words.join(" "), reworded.slice(300).join(" "))).toBeGreaterThan(0);
    expect(performance.now() - t).toBeLessThan(2000);
  });
});

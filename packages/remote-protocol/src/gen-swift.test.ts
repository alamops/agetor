/**
 * The iPhone app's types are generated from this package's messages and route schemas (`scripts/gen-swift.ts`). This fails when a message
 * or a route's type changed and the Swift files were not written again, or when a field the app reads is gone.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { OUT_DIR, buildSwift } from "../scripts/gen-swift.ts";
import { MESSAGES } from "./messages.ts";

describe("the iPhone app's generated types", () => {
  const files = buildSwift();

  test("the files in the repository are current (bun run gen:swift)", () => {
    expect(readdirSync(OUT_DIR).sort()).toEqual(Object.keys(files).sort());
    // Git may check a text file out with CRLF on Windows.
    for (const [name, text] of Object.entries(files)) expect(readFileSync(resolve(OUT_DIR, name), "utf8").replaceAll("\r\n", "\n")).toBe(text);
  });

  test("every message has a Swift type", () => {
    for (const type of Object.keys(MESSAGES)) expect(files["Messages.swift"]).toContain(` = ${JSON.stringify(type)}\n`);
  });
});

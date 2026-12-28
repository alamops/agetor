import { describe, expect, test } from "bun:test";
import { DEVICE_NAME_MAX } from "@agetor/remote-protocol/constants";
import { macName, validateMacName } from "./mac-name.ts";

describe("the Mac's name for phones", () => {
  test("is the preference, then the computer's name, then the host's", async () => {
    const names = (preference: string | null, computer: string | null) =>
      macName({ preference: async () => preference, computerName: () => computer, hostname: () => "studio.local" });
    expect(await names("Desk", "Studio")).toBe("Desk");
    expect(await names(null, "Studio")).toBe("Studio");
    expect(await names("\u200b", null)).toBe("studio.local");
  });

  test("fits the messages whatever it is written with", async () => {
    // An emoji is one code point and two of the units that the messages count.
    const name = await macName({ preference: async () => null, computerName: () => "💻".repeat(30), hostname: () => "" });
    expect(name).toBe("💻".repeat(DEVICE_NAME_MAX / 2));
    expect(validateMacName("💻".repeat(30))).toBeNull();
  });
});

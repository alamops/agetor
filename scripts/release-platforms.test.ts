import { describe, expect, test } from "bun:test";
import { parseReleasePlatforms } from "./release-platforms.ts";

describe("parseReleasePlatforms", () => {
  test("defaults to both platforms", () => {
    expect(parseReleasePlatforms([], {}, "macos")).toEqual({
      platforms: ["macos", "windows"],
      explicit: false,
      positionals: [],
    });
  });

  test("accepts --platforms with any case and aliases, keeping the version positional", () => {
    expect(parseReleasePlatforms(["patch", "--platforms", "macOS,WINDOWS"], {}, "macos")).toEqual({
      platforms: ["macos", "windows"],
      explicit: true,
      positionals: ["patch"],
    });
    expect(parseReleasePlatforms(["--platforms=win,osx", "1.2.3"], {}, "macos")).toEqual({
      platforms: ["macos", "windows"],
      explicit: true,
      positionals: ["1.2.3"],
    });
  });

  test("supports a single platform and de-duplicates repeats", () => {
    expect(parseReleasePlatforms(["--platforms", "windows"], {}, "macos").platforms).toEqual(["windows"]);
    expect(parseReleasePlatforms(["--platforms=macos,mac,darwin"], {}, "macos").platforms).toEqual(["macos"]);
  });

  test("AGETOR_RELEASE_WINDOWS=0 narrows the default to the host; =1 keeps both", () => {
    expect(parseReleasePlatforms([], { AGETOR_RELEASE_WINDOWS: "0" }, "macos").platforms).toEqual(["macos"]);
    expect(parseReleasePlatforms([], { AGETOR_RELEASE_WINDOWS: "off" }, "windows").platforms).toEqual(["windows"]);
    expect(parseReleasePlatforms([], { AGETOR_RELEASE_WINDOWS: "1" }, "macos").platforms).toEqual(["macos", "windows"]);
  });

  test("an explicit --platforms wins over the env toggle", () => {
    expect(
      parseReleasePlatforms(["--platforms", "macos"], { AGETOR_RELEASE_WINDOWS: "1" }, "macos").platforms,
    ).toEqual(["macos"]);
    expect(
      parseReleasePlatforms(["--platforms", "windows"], { AGETOR_RELEASE_WINDOWS: "0" }, "macos").platforms,
    ).toEqual(["windows"]);
  });

  test("rejects an unknown platform, an empty list and a missing value", () => {
    expect(() => parseReleasePlatforms(["--platforms", "linux"], {}, "macos")).toThrow(/unknown platform/);
    expect(() => parseReleasePlatforms(["--platforms="], {}, "macos")).toThrow(/at least one/);
    expect(() => parseReleasePlatforms(["--platforms"], {}, "macos")).toThrow(/needs a value/);
  });
});

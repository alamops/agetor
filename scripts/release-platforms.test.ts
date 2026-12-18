import { describe, expect, test } from "bun:test";
import { parseReleasePlatforms, triggerTagFor } from "./release-platforms.ts";

describe("parseReleasePlatforms", () => {
  test("defaults to every platform", () => {
    expect(parseReleasePlatforms([], {}, "macos")).toEqual({
      platforms: ["macos", "windows", "linux"],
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
    expect(parseReleasePlatforms(["--platforms=linux,win,osx", "1.2.3"], {}, "macos")).toEqual({
      platforms: ["macos", "windows", "linux"],
      explicit: true,
      positionals: ["1.2.3"],
    });
  });

  test("supports a single platform and de-duplicates repeats", () => {
    expect(parseReleasePlatforms(["--platforms", "windows"], {}, "macos").platforms).toEqual(["windows"]);
    expect(parseReleasePlatforms(["--platforms", "Linux"], {}, "macos").platforms).toEqual(["linux"]);
    expect(parseReleasePlatforms(["--platforms=macos,mac,darwin"], {}, "macos").platforms).toEqual(["macos"]);
  });

  test("each env toggle drops its platform from the default, never the host's own", () => {
    expect(parseReleasePlatforms([], { AGETOR_RELEASE_WINDOWS: "0" }, "macos").platforms).toEqual(["macos", "linux"]);
    expect(parseReleasePlatforms([], { AGETOR_RELEASE_LINUX: "off" }, "macos").platforms).toEqual(["macos", "windows"]);
    expect(parseReleasePlatforms([], { AGETOR_RELEASE_WINDOWS: "0", AGETOR_RELEASE_LINUX: "no" }, "macos").platforms).toEqual(["macos"]);
    expect(parseReleasePlatforms([], { AGETOR_RELEASE_WINDOWS: "off" }, "windows").platforms).toEqual(["macos", "windows", "linux"]);
    expect(parseReleasePlatforms([], { AGETOR_RELEASE_MACOS: "0" }, "linux").platforms).toEqual(["windows", "linux"]);
    expect(parseReleasePlatforms([], { AGETOR_RELEASE_WINDOWS: "1" }, "macos").platforms).toEqual(["macos", "windows", "linux"]);
  });

  test("an explicit --platforms wins over the env toggles", () => {
    expect(
      parseReleasePlatforms(["--platforms", "macos"], { AGETOR_RELEASE_WINDOWS: "1" }, "macos").platforms,
    ).toEqual(["macos"]);
    expect(
      parseReleasePlatforms(["--platforms", "linux"], { AGETOR_RELEASE_LINUX: "0" }, "macos").platforms,
    ).toEqual(["linux"]);
  });

  test("rejects an unknown platform, an empty list and a missing value", () => {
    expect(() => parseReleasePlatforms(["--platforms", "freebsd"], {}, "macos")).toThrow(/unknown platform/);
    expect(() => parseReleasePlatforms(["--platforms="], {}, "macos")).toThrow(/at least one/);
    expect(() => parseReleasePlatforms(["--platforms"], {}, "macos")).toThrow(/needs a value/);
  });
});

describe("triggerTagFor", () => {
  test("names the tag each Release workflow listens for", () => {
    expect(triggerTagFor("windows", "1.2.5")).toBe("windows-build-1.2.5");
    expect(triggerTagFor("linux", "1.2.5")).toBe("linux-build-1.2.5");
  });
});

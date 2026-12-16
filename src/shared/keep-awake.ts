// The "keep awake" preference (Settings → General → Power). Shared by the
// core (`src/bun/keep-awake.ts`, which holds the OS assertion) and the
// webview (the Settings picker), so both read one parser and one default.
//
// No runtime imports from either process, like every other `src/shared/`
// module.
//
// Values:
//   "app"   (default) — the desktop app holds the computer awake for as long
//                       as it is open; a headless/background core holds only
//                       while agent work is active, because a login-item core
//                       that sits idle all day must not pin a laptop awake.
//   "tasks"           — every core holds only while agent work is active.
//   "off"             — never hold.
//
// The stored row is an opaque string written through `PUT /preferences/…`.
// A missing row means the default; the old boolean spellings are accepted so
// a hand-written "false" can't be read as a typo'd "on".

export const KEEP_AWAKE_PREF = "keepAwake";

export type KeepAwakePreference = "app" | "tasks" | "off";

export const DEFAULT_KEEP_AWAKE_PREFERENCE: KeepAwakePreference = "app";

/** Parse a stored `keepAwake` value. Missing or unrecognised → the default. */
export function parseKeepAwakePreference(value: string | null | undefined): KeepAwakePreference {
  switch ((value ?? "").trim().toLowerCase()) {
    case "tasks":
      return "tasks";
    case "off":
    case "false":
    case "0":
    case "no":
      return "off";
    case "app":
    case "true":
    case "on":
    case "1":
    case "yes":
      return "app";
    default:
      return DEFAULT_KEEP_AWAKE_PREFERENCE;
  }
}

/** The picker's ordered options; the labels are UI copy, not stored values. */
export const KEEP_AWAKE_OPTIONS: ReadonlyArray<{ value: KeepAwakePreference; label: string }> = [
  { value: "app", label: "While Agetor is open" },
  { value: "tasks", label: "While tasks are running" },
  { value: "off", label: "Off" },
];

// A stand-in for the agent host's `usage` mode, run by the core-side usage tests as
// `bun fake-usage-host.ts usage --bin <claude> --cwd <dir>`. FAKE_USAGE_HOST_MODE steers it:
//   ok       a clean answer with two windows
//   missing  {ok:false, reason:"method-missing"}
//   garbage  not JSON
//   exit1    exits 1 with nothing on stdout
//   hang     never answers (the core's timeout must end it)
// FAKE_USAGE_HOST_LOG receives the argv and the CLAUDE_CONFIG_DIR / CODEX_HOME the core passed.
import { appendFileSync } from "node:fs";

const mode = process.env.FAKE_USAGE_HOST_MODE ?? "ok";
if (process.env.FAKE_USAGE_HOST_LOG) {
  appendFileSync(
    process.env.FAKE_USAGE_HOST_LOG,
    `${JSON.stringify({ argv: process.argv.slice(2), configDir: process.env.CLAUDE_CONFIG_DIR ?? null, hasMasterToken: process.env.AGETOR_API_TOKEN !== undefined })}\n`,
  );
}
if (mode === "hang") await new Promise(() => {});
if (mode === "exit1") process.exit(1);
if (mode === "garbage") {
  process.stdout.write("this is not json\n");
  process.exit(0);
}
if (mode === "missing") {
  process.stdout.write(`${JSON.stringify({ ok: false, source: "sdk", reason: "method-missing" })}\n`);
  process.exit(0);
}
process.stdout.write(
  `${JSON.stringify({
    ok: true,
    source: "sdk",
    planType: "max",
    windows: [
      { id: "five_hour", label: "Session (5h)", usedPercent: 12, resetsAtMs: 1_796_749_200_000 },
      { id: "weekly_all", label: "Weekly", usedPercent: 51, resetsAtMs: 1_797_076_800_000 },
      { id: "bad", label: "no percent" },
    ],
    fetchedAtMs: 1_796_749_000_000,
  })}\n`,
);

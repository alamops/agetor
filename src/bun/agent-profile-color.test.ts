// Agent colours (migration 101, src/shared/agent-color.ts): stored on the
// profile, validated by the db module, copied into task snapshots.
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const DATA_DIR = mkdtempSync(path.join(tmpdir(), "agetor-agent-color-"));
process.env.AGETOR_DATA_DIR = DATA_DIR;

afterAll(async () => {
  const { rmTestDataDir } = await import("./test-data-dir.ts");
  rmTestDataDir(DATA_DIR);
});

test("a profile stores a palette colour, keeps it across unrelated edits, and clears it with null", async () => {
  const { agentProfiles } = await import("./db.ts");
  const p = agentProfiles.insert({ name: `Colour ${Date.now()}`, harness: "claude-code", model: "opus-5.5", color: "teal" });
  expect(p.color).toBe("teal");
  expect(agentProfiles.update(p.id, { instructions: "x" })?.color).toBe("teal");
  expect(agentProfiles.update(p.id, { color: "pink" })?.color).toBe("pink");
  expect(agentProfiles.update(p.id, { color: null })?.color).toBeNull();
});

test("a profile without a colour reads null; an unknown colour is refused", async () => {
  const { agentProfiles } = await import("./db.ts");
  const p = agentProfiles.insert({ name: `Plain ${Date.now()}`, harness: "claude-code", model: "opus-5.5" });
  expect(p.color).toBeNull();
  expect(() => agentProfiles.update(p.id, { color: "#ff0000" })).toThrow("color must be one of");
  expect(() => agentProfiles.insert({ name: `Bad ${Date.now()}`, harness: "claude-code", model: "opus-5.5", color: "chartreuse" })).toThrow();
});

test("a task snapshot carries the profile's colour", async () => {
  const { snapshotFromProfile } = await import("../shared/agent-profile.ts");
  const snap = snapshotFromProfile(
    { id: "p1", name: "QA", harness: "claude-code", model: "opus-5.5", effort: null, mode: null, speed: "off", maxMode: false, opencodeServer: "shared", instructions: "", skills: [], color: "violet", createdAt: 0, updatedAt: 0 },
    { kind: "claude-code", label: "Claude Code" },
    1,
  );
  expect(snap.color).toBe("violet");
});

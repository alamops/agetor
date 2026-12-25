import { expect, test } from "bun:test";
import { CREW_LIMITS, matchCrewRef, parseCrewInput, parseCrewPatch, type Crew } from "./crew.ts";

const errorOf = (body: unknown): string => {
  const parsed = parseCrewPatch(body);
  if (!("error" in parsed)) throw new Error("expected an error");
  return parsed.error;
};

test("a body comes back normalized", () => {
  expect(parseCrewInput({
    name: "  Storefront ",
    folders: [{ path: "/a", base: " main " }, { path: "/b" }, { path: "/c", base: "" }],
    skills: ["/release-notes", "  review  code "],
    pipelines: [{ pipelineId: "p1", purpose: "  Bugs only " }, { pipelineId: "p2", purpose: "  " }],
    agents: [{ profileId: "a1" }],
  })).toEqual({
    value: {
      name: "Storefront",
      folders: [{ path: "/a", base: "main" }, { path: "/b", base: null }, { path: "/c", base: null }],
      skills: ["release-notes", "review code"],
      pipelines: [{ pipelineId: "p1", purpose: "Bugs only", leadReviews: false }, { pipelineId: "p2", purpose: null, leadReviews: false }],
      agents: [{ profileId: "a1", purpose: null }],
    },
  });
});

test("a patch carries only what the body has, and an empty list empties it", () => {
  expect(parseCrewPatch({})).toEqual({ value: {} });
  expect(parseCrewPatch({ skills: [], archived: true })).toEqual({ value: { skills: [], archived: true } });
});

test("a create needs a name and can't start archived", () => {
  expect(parseCrewInput({ skills: [] })).toEqual({ error: "name required" });
  expect(parseCrewInput({ name: "x", archived: true })).toHaveProperty("error");
});

test("names: empty, too long, control characters, and the one that is kept", () => {
  expect(errorOf({ name: "   " })).toBe("name required");
  expect(errorOf({ name: "x".repeat(CREW_LIMITS.name + 1) })).toContain("80 characters");
  expect(errorOf({ name: "a\nb" })).toContain("control characters");
  expect(errorOf({ name: " earlier TASKS " })).toContain("Earlier tasks");
  expect(errorOf({ name: 4 })).toContain("must be a string");
});

test("text that SQLite would store differently is refused", () => {
  expect(errorOf({ instructions: "a\ud800b" })).toContain("not text");
  expect(errorOf({ instructions: "a\0b" })).toContain("not text");
  expect(parseCrewPatch({ instructions: "fine 🚀" })).toEqual({ value: { instructions: "fine 🚀" } });
});

test("an entry that is there twice is refused, also when only its spelling differs", () => {
  expect(errorOf({ folders: [{ path: "/a" }, { path: "/a", base: "dev" }] })).toContain("there twice");
  expect(errorOf({ skills: ["/lint", "lint"] })).toContain("there twice");
  expect(errorOf({ agents: [{ profileId: "a" }, { profileId: "a", purpose: "other" }] })).toContain("there twice");
});

test("a base that git would read as an option is refused", () => {
  expect(errorOf({ folders: [{ path: "/a", base: "--upload-pack=x" }] })).toContain("not a branch name");
  expect(errorOf({ folders: [{ path: "/a", base: "  -x" }] })).toContain("not a branch name");
});

test("wrong shapes are refused", () => {
  for (const body of [null, [], "x", { folders: {} }, { folders: ["/a"] }, { pipelines: [{ id: "p" }] }, { skills: ["/"] }, { archived: "yes" }]) {
    expect(parseCrewPatch(body)).toHaveProperty("error");
  }
  expect(errorOf({ skills: Array.from({ length: CREW_LIMITS.list + 1 }, (_, i) => `s${i}`) })).toContain("at most 50");
});

test("a reference finds an id first, then a name in any case", () => {
  const crew = (id: string, name: string) => ({ id, name }) as Crew;
  const list = [crew("1", "Shop"), crew("shop", "Other")];
  expect(matchCrewRef(list, "shop")).toEqual({ crew: list[1]! });
  expect(matchCrewRef(list, " SHOP ")).toEqual({ crew: list[0]! });
  expect(matchCrewRef(list, "nope")).toEqual({ error: 'unknown project "nope"' });
});

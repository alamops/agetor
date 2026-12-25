import { expect, test } from "bun:test";
import { parseCrewPatch } from "./crew.ts";
import { CREW_FOLLOW, FOLLOW_TEXT, type FollowedItem, followedText, followsMore, gitPlaceOf, isBotName, placeText, samePlace } from "./crew-follow.ts";

test("an address is read on every host, and nothing else is one", () => {
  const cases: [string, string | null][] = [
    ["https://github.com/acme/shop/pull/42", "pull request 42 of acme/shop"],
    ["https://github.com/acme/shop/pull/42/files#diff-1", "pull request 42 of acme/shop"],
    ["https://github.com/acme/shop/issues/7", "issue 7 of acme/shop"],
    ["https://gitlab.example.com/group/sub/shop/-/merge_requests/3?tab=x", "pull request 3 of group/sub/shop"],
    ["https://gitlab.com/acme/shop/-/work_items/9", "issue 9 of acme/shop"],
    ["https://bitbucket.org/acme/shop/pull-requests/5", "pull request 5 of acme/shop"],
    ["https://github.com/acme/shop/pulls", null],
    ["https://github.com/acme/shop/pull/0", null],
    ["https://github.com/acme/shop/pull/42abc", null],
    ["ssh://github.com/acme/shop/pull/42", null],
    ["", null],
  ];
  for (const [url, text] of cases) {
    const place = gitPlaceOf(url);
    expect([url, place && placeText(place)]).toEqual([url, text]);
  }
});

test("the same place has the same kind, number and repository, however it is written", () => {
  const pull = "https://github.com/acme/shop/pull/4";
  expect(samePlace(pull, "https://github.com/Acme/Shop/pull/4#c1")).toBe(true);
  for (const other of ["https://github.com/acme/shop/issues/4", "https://github.com/acme/admin/pull/4", "https://github.com/acme/shop/pull/5", "x"]) expect(samePlace(pull, other)).toBe(false);
  expect(samePlace("x", "x")).toBe(false);
});

test("doing more by itself is told from doing less", () => {
  expect(CREW_FOLLOW.map((f) => FOLLOW_TEXT[f].label)).toEqual(["Off", "Tell me", "Tasks act"]);
  expect([followsMore("act", "tell"), followsMore("tell", "off"), followsMore("tell", "act"), followsMore("act", "act"), followsMore(undefined, "off")]).toEqual([true, true, false, false, false]);
  expect(parseCrewPatch({ follow: "tell" })).toEqual({ value: { follow: "tell" } });
  for (const bad of ["on", null, true]) expect(parseCrewPatch({ follow: bad })).toHaveProperty("error");
});

test("a followed pull request says how it stands", () => {
  const item: FollowedItem = { kind: "pull", repo: "acme/shop", number: 4, url: "", state: "open", failing: [], pending: false, conflict: false, checkedAt: 1, error: null };
  const cases: [Partial<FollowedItem>, string][] = [
    [{}, "Open"],
    [{ checkedAt: null }, "Not looked at yet"],
    [{ failing: ["unit"], pending: true, conflict: true }, "Open, conflicts with its base, a check fails, checks run"],
    [{ failing: ["unit", "lint"] }, "Open, 2 checks fail"],
    [{ state: "merged" }, "Merged"],
    [{ state: "closed" }, "Closed"],
    [{ error: "timeout", state: "merged" }, "Can't be reached"],
  ];
  for (const [more, text] of cases) expect(followedText({ ...item, ...more })).toBe(text);
});

test("a program's account is known by its name", () => {
  for (const name of ["coderabbitai[bot]", "coderabbitai", "sourcery-ai", "project_12_bot_ab12", "renovate-bot", "Dependabot"]) expect(isBotName(name)).toBe(true);
  for (const name of ["ana", "alamops", "botanist", "robot-fan", "me"]) expect(isBotName(name)).toBe(false);
});

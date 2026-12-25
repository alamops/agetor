import { expect, test } from "bun:test";
import {
  allowsMoreGit, DEFAULT_GIT_PERMISSIONS, GIT_ACT_NAMES, GIT_ACTS, GIT_GRANT_LEVELS, GIT_GRANTS, type GitCall, gitDetails, gitDid, gitNoticeStatus, gitNoticeText, gitWants,
  parseGitAct, parseGitNotice, parseGitPermissions, readGitPermissions, withGitText,
} from "./crew-git.ts";

const error = (args: Record<string, unknown>): string => {
  const got = parseGitAct(args);
  return "error" in got ? got.error : "none";
};

test("a new project reads and pushes, asks before it posts in public or merges, and deletes nothing", () => {
  expect(DEFAULT_GIT_PERMISSIONS).toEqual({ read: "allowed", push: "allowed", comment: "public", issues: "public", merge: "ask", remove: "off" });
  for (const g of GIT_GRANTS) expect(GIT_GRANT_LEVELS[g]).toContain(DEFAULT_GIT_PERMISSIONS[g]);
});

test("a level that isn't known is refused when it is set, and is off when it was saved", () => {
  expect(parseGitPermissions({ merge: "allowed" })).toEqual({ value: { merge: "allowed" } });
  for (const bad of [null, [], "off", { merge: "public" }, { read: "ask" }, { deploy: "off" }, { merge: null }]) expect(parseGitPermissions(bad)).toHaveProperty("error");
  expect(readGitPermissions({ merge: "off", push: "twice", deploy: "allowed" })).toEqual({ ...DEFAULT_GIT_PERMISSIONS, merge: "off", push: "off" });
  for (const nothing of [null, undefined, "x"]) expect(readGitPermissions(nothing)).toEqual(DEFAULT_GIT_PERMISSIONS);
});

test("allowing more is told from allowing less", () => {
  const before = DEFAULT_GIT_PERMISSIONS;
  for (const more of [{ merge: "allowed" }, { remove: "ask" }, { comment: "allowed", push: "off" }] as const) expect(allowsMoreGit(more, before)).toBe(true);
  for (const less of [{}, before, { comment: "ask" }, { read: "off", push: "ask" }] as const) expect(allowsMoreGit(less, before)).toBe(false);
});

test("each act takes what it needs and nothing else", () => {
  const all = { number: 7, on: "issue", commentId: 3, title: "T", text: "B", verdict: "approve", people: ["ana"], branch: "old", tag: "v1", taskId: "t" };
  for (const act of GIT_ACT_NAMES) {
    const rule: { needs: readonly string[]; may?: readonly string[]; oneOf?: true } = GIT_ACTS[act];
    const needed = Object.fromEntries(rule.needs.map((f) => [f, all[f as keyof typeof all]]));
    const enough = { action: act, ...needed, ...(rule.oneOf ? { title: "T" } : {}) };
    expect(error(enough)).toBe("none");
    for (const f of rule.needs) expect(error({ ...enough, [f]: undefined })).toContain(f);
    for (const f of Object.keys(all)) if (!rule.needs.includes(f) && !rule.may?.includes(f)) expect(error({ ...enough, [f]: all[f as keyof typeof all] })).toBe(`${act} takes no ${f}`);
  }
  expect(error({})).toStartWith("action must be one of");
  expect(error({ action: "edit_issue", number: 7 })).toContain("needs one of");
  expect(error({ action: "review", number: 7, verdict: "request_changes" })).toContain("text or lines");
  expect(error({ action: "comment", on: "line", number: 7, text: "x" })).toContain("part of a review");
});

test("what an agent leaves empty says nothing, but no labels at all is an answer", () => {
  expect(parseGitAct({ action: "comment", on: "pull", number: 7, text: " Hi. ", title: "", labels: null, draft: false, lines: [] })).toEqual({ value: { act: "comment", on: "pull", number: 7, text: "Hi." } });
  expect(parseGitAct({ action: "edit_issue", number: 7, labels: [] })).toEqual({ value: { act: "edit_issue", number: 7, labels: [] } });
});

test("a name can't be an option of git, and a title is one line", () => {
  for (const branch of ["-f", "--delete", "+main", ":main", "a b", "a:b", "^x"]) expect(error({ action: "delete_branch", branch })).toContain("is not a name");
  expect(error({ action: "delete_branch", branch: "feature/a-1" })).toBe("none");
  expect(error({ action: "create_issue", title: "a\nb" })).toContain("one line");
  for (const number of [0, -1, 1.5, "7"]) expect(error({ action: "merge", number })).toContain("whole number");
});

const call = (more: Partial<GitCall>): GitCall => ({ act: "comment", dir: "/repos/shop", repo: "acme/shop", ...more });

test("a call reads the same on the card and in the chat", () => {
  expect(gitWants(call({ on: "issue", number: 7 }))).toBe("comment on issue 7 of acme/shop");
  expect(gitDid(call({ on: "pull", number: 9 }))).toBe("commented on pull request 9 of acme/shop");
  expect(gitWants(call({ act: "edit_issue", number: 7, state: "closed" }))).toBe("close issue 7 of acme/shop");
  expect(gitWants(call({ act: "push", branch: "fix" }))).toBe("push to the branch fix of acme/shop");
  expect(gitDetails(call({ act: "edit_issue", number: 7, labels: [], assignees: ["ana", "bo"] }))).toEqual(["Labels: none", "Assigned to: ana, bo"]);
  expect(gitDetails(call({ act: "review", number: 9, verdict: "comment", lines: [{ file: "a.ts", line: 3, old: true, text: "Why?" }] }))).toEqual(["Verdict: Comment", "a.ts, old line 3: Why?"]);
});

test("the user can change the text of a call, but not empty it or give one to a call without", () => {
  expect(withGitText(call({ text: "a" }), " b ")).toEqual({ value: call({ text: "b" }) });
  for (const own of ["", "  ", 3, null]) expect(withGitText(call({ text: "a" }), own)).toHaveProperty("error");
  expect(withGitText(call({ act: "merge" }), "b")).toHaveProperty("error");
});

test("the line in the chat keeps only an address of the web", () => {
  const notice = { did: "merged pull request 9 of acme/shop", url: "https://github.com/acme/shop/pull/9", by: "Fix it" };
  expect(parseGitNotice(gitNoticeStatus(notice))).toEqual(notice);
  expect(parseGitNotice(gitNoticeStatus({ ...notice, url: "javascript:alert(1)" }))!.url).toBeNull();
  for (const other of ["crew-git: {", "crew-git: null", "crew-git: {}", "something"]) expect(parseGitNotice(other)).toBeNull();
  expect(gitNoticeText(notice)).toBe("“Fix it” merged pull request 9 of acme/shop");
  expect(gitNoticeText({ ...notice, by: null })).toBe("Merged pull request 9 of acme/shop");
});

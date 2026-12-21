import { describe, expect, test } from "bun:test";
import { credentialFormProblem, credentialToSave, providerForHost, tokenCreateUrl } from "./git-credentials-fix.ts";

describe("tokenCreateUrl", () => {
  test("GitHub pre-ticks the recommended classic scopes and names the token", () => {
    const url = new URL(tokenCreateUrl("github"));
    expect(url.origin + url.pathname).toBe("https://github.com/settings/tokens/new");
    expect(url.searchParams.get("scopes")).toBe("repo,workflow,read:org,project,notifications");
    expect(url.searchParams.get("description")).toBe("Agetor");
  });

  test("GitLab uses the canonical host for a self-hosted instance and the api scope", () => {
    const url = new URL(tokenCreateUrl("gitlab", "gitlab.example.com"));
    expect(url.host).toBe("gitlab.example.com");
    expect(url.searchParams.get("scopes")).toBe("api");
    expect(new URL(tokenCreateUrl("gitlab")).host).toBe("gitlab.com");
  });

  test("Bitbucket opens the Atlassian API tokens page", () => {
    expect(tokenCreateUrl("bitbucket")).toBe("https://id.atlassian.com/manage-profile/security/api-tokens");
  });
});

describe("credentialToSave", () => {
  test("joins a Bitbucket email and token, and keeps a pasted email:token", () => {
    expect(credentialToSave("bitbucket", " ATATT ", " jane@example.com ")).toBe("jane@example.com:ATATT");
    expect(credentialToSave("bitbucket", "jane@example.com:ATATT", "other@example.com")).toBe("jane@example.com:ATATT");
  });

  test("keeps GitHub and GitLab tokens as typed", () => {
    expect(credentialToSave("github", " ghp_x ", "ignored")).toBe("ghp_x");
    expect(credentialToSave("gitlab", "glpat-x", "")).toBe("glpat-x");
  });
});

describe("credentialFormProblem", () => {
  test("asks for each missing field", () => {
    expect(credentialFormProblem("github", "", "t", "")).toContain("host");
    expect(credentialFormProblem("github", "github.com", " ", "")).toContain("token");
    expect(credentialFormProblem("bitbucket", "bitbucket.org", "ATATT", "")).toContain("email");
    expect(credentialFormProblem("bitbucket", "bitbucket.org", "a@b.c:ATATT", "")).toBeNull();
    expect(credentialFormProblem("github", "github.com", "ghp_x", "")).toBeNull();
  });
});

describe("providerForHost", () => {
  test("guesses from the host name", () => {
    expect(providerForHost("github-work.com")).toBe("github");
    expect(providerForHost("gitlab.example.com")).toBe("gitlab");
    expect(providerForHost("bitbucket.org")).toBe("bitbucket");
    expect(providerForHost("example.com")).toBeNull();
    expect(providerForHost(null)).toBeNull();
  });
});

test("tokenCreateUrl opens gitlab.com for a GitLab ssh alias", () => {
  expect(new URL(tokenCreateUrl("gitlab", "gitlab-work.com")).host).toBe("gitlab.com");
});

test("tokenCreateUrl prefers the resolved GitLab web host over the remote's name", () => {
  expect(new URL(tokenCreateUrl("gitlab", "gitlab-work", "git.example.com")).host).toBe("git.example.com");
  expect(new URL(tokenCreateUrl("gitlab", "gitlab-work.example.com", "gitlab-work.example.com")).host).toBe("gitlab-work.example.com");
});

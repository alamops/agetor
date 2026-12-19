import { describe, expect, test } from "bun:test";
import { classifyCredentialError, isCredentialError } from "./credential-error.ts";

describe("isCredentialError", () => {
  test("detects the marker phrase github.ts's privateRepoHint appends", () => {
    const err = "acme/app was not found on GitHub — if the repo is private, add a token for github.com in Settings → Git host tokens";
    expect(isCredentialError(err)).toBe(true);
  });

  test("detects the marker phrase gitlab.ts's authHint appends", () => {
    const err = "acme/app was not found on GitLab — if the project is private, add a token for gitlab.com in Settings → Git host tokens";
    expect(isCredentialError(err)).toBe(true);
  });

  test("detects the marker phrase bitbucket.ts's bitbucketAccessHint appends, including the authenticated-403 scope-check append", () => {
    const notFound = "acme/app was not found on Bitbucket (…) — if the repo is private, add a credential for bitbucket.org in Settings → Git host tokens (Bitbucket Basic auth: email:api_token)";
    expect(isCredentialError(notFound)).toBe(true);

    const scopeAppend = "Branch restrictions: at least 2 approvals are required to merge this pull request. — if the configured credential for bitbucket.org lacks the required Bitbucket scopes, update it in Settings → Git host tokens.";
    expect(isCredentialError(scopeAppend)).toBe(true);
  });

  test("returns false for a plain error with no Settings pointer", () => {
    expect(isCredentialError("500 Internal Server Error")).toBe(false);
    expect(isCredentialError("Branch restrictions: at least 2 approvals are required to merge this pull request.")).toBe(false);
  });

  test("returns false for null", () => {
    expect(isCredentialError(null)).toBe(false);
  });
});

describe("classifyCredentialError", () => {
  test("reads provider, host and a missing token from privateRepoHint's 404", () => {
    const err = "acme/app was not found on GitHub — if the repo is private, add a token for github-work.com in Settings → Git host tokens";
    expect(classifyCredentialError(err)).toEqual({ provider: "github", host: "github-work.com", reason: "missing" });
  });

  test("reads a rejected token from privateRepoHint's 401", () => {
    const err = "GitHub rejected the token for github.com (Bad credentials) — it may have expired or been revoked; replace it in Settings → Git host tokens";
    expect(classifyCredentialError(err)).toEqual({ provider: "github", host: "github.com", reason: "rejected" });
  });

  test("reads GitLab's authHint, including a self-hosted host", () => {
    const err = "acme/app: GitLab requires authentication (401) — add a token for gitlab.example.com in Settings → Git host tokens (the configured token was rejected — check it belongs to the right account)";
    expect(classifyCredentialError(err)).toEqual({ provider: "gitlab", host: "gitlab.example.com", reason: "rejected" });
  });

  test("reads Bitbucket's rejected credential", () => {
    const err = "Bitbucket authentication failed (Unauthorized) — the credential stored for bitbucket.org was rejected; replace it in Settings → Git host tokens (Bitbucket Basic auth: email:api_token). Check it's a current API token, not a retired app password.";
    expect(classifyCredentialError(err)).toEqual({ provider: "bitbucket", host: "bitbucket.org", reason: "rejected" });
  });

  test("recognizes the up-front no-token refusals of a write", () => {
    expect(classifyCredentialError("GitHub authentication required to comment")).toEqual({ provider: "github", host: null, reason: "missing" });
    expect(classifyCredentialError("GitLab authentication required to merge")).toEqual({ provider: "gitlab", host: null, reason: "missing" });
  });

  test("recognizes GitHub's bare 401 body as a rejected token", () => {
    expect(classifyCredentialError("Bad credentials")).toEqual({ provider: "github", host: null, reason: "rejected" });
  });

  test("a provider name inside the project path doesn't override the adapter's wording", () => {
    const err = "team/GitHub was not found on GitLab — if the project is private, add a token for gitlab.com in Settings → Git host tokens";
    expect(classifyCredentialError(err)?.provider).toBe("gitlab");
  });

  test("reads Bitbucket's authenticated-403 scope append", () => {
    const err = "Forbidden — if the configured credential for bitbucket-work.com lacks the required Bitbucket scopes, update it in Settings → Git host tokens.";
    expect(classifyCredentialError(err)).toEqual({ provider: "bitbucket", host: "bitbucket-work.com", reason: "rejected" });
  });

  test("ignores other errors", () => {
    expect(classifyCredentialError("500 Internal Server Error")).toBeNull();
    expect(classifyCredentialError("The comment mentions Bad credentials somewhere")).toBeNull();
    expect(classifyCredentialError(undefined)).toBeNull();
  });
});

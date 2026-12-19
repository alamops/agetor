import { GIT_HOST_TOKENS_SECTION, type GitProvider } from "../../shared/types.ts";
import { providerForHost } from "./git-credentials-fix.ts";

/**
 * Detects whether a git-provider error string is a credential error — i.e.
 * one of the enriched hints built server-side by `bitbucketAccessHint` /
 * `bitbucketViewerAccessHint` (src/bun/bitbucket.ts), `privateRepoHint`
 * (src/bun/github.ts), or `authHint` (src/bun/gitlab.ts). All three append
 * the same marker phrase, `Settings → ${GIT_HOST_TOKENS_SECTION}`, so
 * matching it here (rather than a status code we don't have at this layer)
 * is what lets `GitHubDialog` swap the bare error row for an actionable
 * explainer panel while every other list-load failure keeps the plain row.
 * `null` (no error) is not a credential error. This is a heuristic, not a
 * structured signal — a false negative just degrades to the plain error row.
 */
export function isCredentialError(error: string | null): boolean {
  return classifyCredentialError(error) !== null;
}

/** What a credential error says, as far as its text tells. */
export interface CredentialErrorInfo {
  /** The provider the error names, or null when the text doesn't say. */
  provider: GitProvider | null;
  /** The raw remote host (the key a token is saved under), or null. */
  host: string | null;
  /** `rejected`: a credential was sent and refused (expired, revoked, wrong
   *  account, missing scope). `missing`: none was configured, or the text
   *  doesn't tell. */
  reason: "missing" | "rejected";
}

const MARKER = `Settings → ${GIT_HOST_TOKENS_SECTION}`;

/** `"GitHub authentication required to comment"` and its GitLab/Bitbucket
 *  siblings: the up-front no-token refusals of every write in the adapters. */
const AUTH_REQUIRED_RE = /\b(GitHub|GitLab|Bitbucket) authentication required\b/;

/** GitHub's own bodies for a 401 on the routes that don't go through
 *  `privateRepoHint`. Matched whole so an unrelated sentence that happens to
 *  contain the words doesn't open the fix flow. */
const GITHUB_401_RE = /^(Bad credentials|Requires authentication)$/i;

/** The host a hint names, in the phrasings the three adapters use. */
const HOST_RES = [
  /\bfor ([a-z0-9.-]+\.[a-z0-9-]+)\b(?= in Settings)/i,
  /\btoken for ([a-z0-9.-]+\.[a-z0-9-]+)\b/i,
  /\bcredential (?:stored )?for ([a-z0-9.-]+\.[a-z0-9-]+)\b/i,
  /\bcheck the credential for ([a-z0-9.-]+\.[a-z0-9-]+)\b/i,
];

const REJECTED_RE = /configured (token|credential)|stored for .* was rejected|rejected the token|lacks the required|cannot access it|token was rejected|^bad credentials$/i;

/** The adapters' own phrases that name the provider ("not found on GitLab",
 *  "GitHub rejected the token", "Bitbucket authentication failed", "the
 *  required Bitbucket scopes"). A provider name elsewhere in the text, such as
 *  in a project called team/GitHub, is not a signal. */
const PROVIDER_PHRASE_RE =
  /\b(?:on|from) (GitHub|GitLab|Bitbucket)\b|\b(GitHub|GitLab|Bitbucket) (?:authentication|requires|rejected|denied)\b|\byour (GitHub|GitLab|Bitbucket) account\b|\brequired (Bitbucket) scopes\b|\((Bitbucket) Basic auth\b/;

function providerFromText(text: string): GitProvider | null {
  const m = PROVIDER_PHRASE_RE.exec(text);
  const name = m?.slice(1).find((g) => g !== undefined);
  if (name === "GitHub") return "github";
  if (name === "GitLab") return "gitlab";
  if (name === "Bitbucket") return "bitbucket";
  return null;
}

/**
 * Reads a git-provider error string and says whether a missing or refused
 * credential caused it, and which provider and host it names. Recognizes the
 * `Settings → Git host tokens` marker the adapters' hints carry, the
 * "<Provider> authentication required to …" refusals, and GitHub's bare
 * "Bad credentials". Returns null for any other error. Pure.
 */
export function classifyCredentialError(error: string | null | undefined): CredentialErrorInfo | null {
  if (!error) return null;
  const text = error.trim();
  const marker = text.includes(MARKER);
  const authRequired = AUTH_REQUIRED_RE.exec(text);
  const github401 = GITHUB_401_RE.test(text);
  if (!marker && !authRequired && !github401) return null;

  let host: string | null = null;
  for (const re of HOST_RES) {
    const m = re.exec(text);
    if (m?.[1]) { host = m[1].toLowerCase(); break; }
  }
  const provider = github401 ? "github" : providerFromText(text) ?? providerForHost(host);
  const reason = REJECTED_RE.test(text) ? "rejected" : "missing";
  return { provider, host, reason };
}

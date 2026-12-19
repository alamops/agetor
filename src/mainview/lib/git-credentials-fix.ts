import type { GitProvider } from "../../shared/types.ts";

/**
 * Pure helpers behind the "Connect <provider>" fix flow
 * (`components/git-credentials/GitCredentialsFixDialog.tsx`), which a
 * credential error opens from the Git dialog, the issue and PR dialogs and the
 * task panel. Kept apart from the component so the URLs and the Bitbucket
 * credential format are unit-tested. docs/architecture/git-workspace.md.
 */

/** Classic-token scopes the GitHub link pre-ticks: the set the setup guide
 *  recommends for full access (`CLASSIC_SCOPES` in github-setup-guide.ts). */
export const GITHUB_PREFILL_SCOPES = ["repo", "workflow", "read:org", "project", "notifications"] as const;

/** The name the new token is given on the provider's page. */
export const TOKEN_NAME = "Agetor";

export const PROVIDER_LABEL: Record<GitProvider, string> = {
  github: "GitHub",
  gitlab: "GitLab",
  bitbucket: "Bitbucket",
};

/** The host a provider's default token is saved under. */
export const DEFAULT_HOST: Record<GitProvider, string> = {
  github: "github.com",
  gitlab: "gitlab.com",
  bitbucket: "bitbucket.org",
};

/** The GitLab instance to open. The canonical host folds every GitLab
 *  instance into gitlab.com, so the remote's own host is passed instead; it
 *  is used when one of its labels is exactly "gitlab" (gitlab.example.com),
 *  which an ssh alias such as gitlab-work.com is not. */
function gitlabWebHost(remoteHost: string | null): string {
  const h = (remoteHost ?? "").trim().toLowerCase();
  if (!/^[a-z0-9.-]+\.[a-z]{2,}$/.test(h)) return "gitlab.com";
  return h.split(".").slice(0, -1).includes("gitlab") ? h : "gitlab.com";
}

/**
 * The page that creates a token, with as much pre-filled as the provider
 * allows. GitHub's classic form takes `scopes` and `description`; GitLab's
 * personal-access-token page takes `name` and `scopes`; Atlassian's page
 * takes nothing. `webHost` is where the provider's pages live, as
 * `GET /github/provider-info` resolves it (an ssh alias to its HostName); when
 * it isn't known, the remote host is guessed from (`gitlabWebHost`).
 */
export function tokenCreateUrl(provider: GitProvider, remoteHost: string | null = null, webHost: string | null = null): string {
  switch (provider) {
    case "github": {
      const q = new URLSearchParams({ scopes: GITHUB_PREFILL_SCOPES.join(","), description: TOKEN_NAME });
      return `https://github.com/settings/tokens/new?${q.toString()}`;
    }
    case "gitlab": {
      const q = new URLSearchParams({ name: TOKEN_NAME, scopes: "api" });
      const resolved = webHost?.trim().toLowerCase() ?? "";
      const instance = /^[a-z0-9.-]+\.[a-z]{2,}$/.test(resolved) ? resolved : gitlabWebHost(remoteHost);
      return `https://${instance}/-/user_settings/personal_access_tokens?${q.toString()}`;
    }
    case "bitbucket":
      return "https://id.atlassian.com/manage-profile/security/api-tokens";
  }
}

/** Guess the provider of a raw remote host, for an error that names only a
 *  host. Null when the host doesn't say. */
export function providerForHost(host: string | null): GitProvider | null {
  if (!host) return null;
  const h = host.toLowerCase();
  if (h.includes("github")) return "github";
  if (h.includes("gitlab")) return "gitlab";
  if (h.includes("bitbucket")) return "bitbucket";
  return null;
}

/**
 * The string saved in the token store. GitHub and GitLab save the token as
 * typed; Bitbucket saves Basic auth as one `email:api_token` string. A
 * Bitbucket token pasted already in that form is kept as it is.
 */
export function credentialToSave(provider: GitProvider, token: string, email: string): string {
  const t = token.trim();
  if (provider !== "bitbucket") return t;
  const e = email.trim();
  if (!e || t.includes(":")) return t;
  return `${e}:${t}`;
}

/** Why the Save button is off, or null when the form can be saved. */
export function credentialFormProblem(provider: GitProvider, host: string, token: string, email: string): string | null {
  if (!host.trim()) return "Enter the host the token is for.";
  if (!token.trim()) return "Paste the token.";
  if (provider === "bitbucket" && !token.includes(":") && !email.trim()) {
    return "Enter the email of your Atlassian account.";
  }
  return null;
}

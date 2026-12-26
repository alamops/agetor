import type { GitHubUser } from "../shared/types.ts";

/** The open pull request of a branch, as a Git host names it. */
export interface OpenPull {
  htmlUrl: string;
  number: number | null;
  /** The branch it goes into; null when the host didn't say. */
  base: string | null;
  /** Who opened it; null when the host didn't say. */
  author: GitHubUser | null;
}

/** Build one from a host's answer. Its address is shown as a link: only an http(s) one is passed on. */
export function openPull(url: unknown, number: unknown, base: unknown, author: GitHubUser | null): OpenPull | null {
  if (typeof url !== "string" || !/^https?:\/\//i.test(url)) return null;
  return { htmlUrl: url, number: typeof number === "number" ? number : null, base: typeof base === "string" ? base : null, author };
}

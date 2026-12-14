import rehypeRaw from "rehype-raw";
import rehypeSanitize from "rehype-sanitize";

/**
 * Rehype pipeline for every GitHub/GitLab/Bitbucket markdown body the Git
 * dialog renders (PR/issue descriptions, conversation comments, review
 * comments, review bodies).
 *
 * `rehype-raw` parses the raw HTML these bodies routinely contain — bot
 * comments with `<details>/<summary>`, `<sub>`, `<br>`, and HTML comments such
 * as `<!-- hidden note -->` — which `react-markdown` otherwise drops whole.
 * `rehype-sanitize` then applies GitHub's own allow-list (scripts, event
 * handlers, `style`, iframes and unknown tags are stripped) so third-party
 * bodies can't inject active markup into the webview.
 */
export const GH_MD_REHYPE_PLUGINS = [rehypeRaw, rehypeSanitize];

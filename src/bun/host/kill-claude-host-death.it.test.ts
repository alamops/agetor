// T80a (ledger K5, K10, K11): Claude on a real detached host while a REAL core process is killed with SIGKILL; the cases and their rules are in
// kill1-claude-cases-test-util.ts (one half here, the other half in the sibling file, so each stays well inside 180 s).

import { defineClaudeKillCases } from "./kill1-claude-cases-test-util.ts";

await defineClaudeKillCases({ prefix: "k1d-", port: 4549, cases: ["K5", "K10-alive", "K10-closed", "K11"] });

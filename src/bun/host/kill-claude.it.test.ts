// T80a (ledger K1, K2, K4): Claude on a real detached host while a REAL core process is killed with SIGKILL; the cases and their rules are in
// kill1-claude-cases-test-util.ts (one half here, the other half in the sibling file, so each stays well inside 180 s).

import { defineClaudeKillCases } from "./kill1-claude-cases-test-util.ts";

await defineClaudeKillCases({ prefix: "k1c-", port: 4548, cases: ["K1", "K2-app", "K2-background", "K4"] });

// T80b (docs/plans/agent-host-claude-sdk.md section 5, ledger K1 to K5, K10, K11) for OpenCode 2.x: a core killed with SIGKILL while a
// turn runs on the agetor-owned `opencode serve` (its own `server` host, the repo's fake OpenCode server). The cases and what they
// assert are in kill2-opencode-cases-test-util.ts; they are split over this file and its siblings so each stays inside the 180 s unit limit.

import { defineOpencodeKillCases } from "./kill2-opencode-cases-test-util.ts";

await defineOpencodeKillCases({ prefix: "k2o-", port: 4570, cases: ["K1", "K2", "K11"] });

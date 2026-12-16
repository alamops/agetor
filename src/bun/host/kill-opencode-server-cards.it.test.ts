// T80b, OpenCode 2.x, K3: see kill-opencode-server.it.test.ts and kill2-opencode-cases-test-util.ts.

import { defineOpencodeKillCases } from "./kill2-opencode-cases-test-util.ts";

await defineOpencodeKillCases({ prefix: "k2p-", port: 4571, cases: ["K3"] });

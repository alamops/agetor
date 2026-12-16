// T80b (docs/plans/agent-host-claude-sdk.md section 5, ledger K1 to K5, K10, K11): a core killed with SIGKILL while Cursor runs on a real
// detached host (the repo's fake ACP agent behind the gate of kill2-gate-agent-test-util.ts). The cases and what they assert are
// described in kill2-acp-cases-test-util.ts; this file runs them for cursor on its own port.

import { defineAcpKillCases } from "./kill2-acp-cases-test-util.ts";

await defineAcpKillCases({ kind: "cursor", prefix: "k2a-", port: 4563 });

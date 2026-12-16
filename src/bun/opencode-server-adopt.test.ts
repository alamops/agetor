// POSIX-only test suite (shell/ssh stubs, POSIX paths or permissions).
// Windows runs its cross-platform core suites via `bun run test:win`;
// this file skips explicitly on win32 instead of failing on missing /bin/sh.

import { setupOpencodeServerSuite } from "./opencode-server-test-util.ts";

// The `adopt` part of the manager's suite with the server on an agent host: judging a server's health, adopting it and
// its state file. The other parts are in opencode-server.test.ts and opencode-server-restart.test.ts.
await setupOpencodeServerSuite("host", ["adopt"]);

// POSIX-only test suite (shell/ssh stubs, POSIX paths or permissions).
// Windows runs its cross-platform core suites via `bun run test:win`;
// this file skips explicitly on win32 instead of failing on missing /bin/sh.

import { setupOpencodeServerSuite } from "./opencode-server-test-util.ts";

// The `restart` part of the manager's suite with the server on an agent host: changed launch settings, a core restart,
// a server an earlier Agetor started, an unconfirmed stop and the server directory. The other parts are in
// opencode-server.test.ts and opencode-server-adopt.test.ts.
await setupOpencodeServerSuite("host", ["restart"]);

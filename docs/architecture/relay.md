# The relay (`services/relay/`)

The Companion's relay passes sealed frames between a Mac and its phones. It holds no key that can read or make one. What every relay must do is [remote-relay-contract.md](../specs/remote-relay-contract.md); this file is about the one Agetor runs, on Cloudflare Workers. The Mac's side of the connection is [remote-gateway.md](remote-gateway.md).

Nothing runs yet: no relay is deployed, and no signed file names one ([the addresses](remote-gateway.md#the-addresses)). This repository holds the code and its tests, never a Cloudflare credential. Deploys come from the private `alamops/agetor-cloud` repository, which pins a commit of this one.

## Parts

| Path | Holds |
| --- | --- |
| `src/mailbox/` | the mailbox without any platform code: `mailbox.ts` (who is there, which frames wait, order, numbers, the queue's limits), `limits.ts` (the values and the `LIMITS` override) |
| `src/cloudflare/worker.ts` | the front door: checks the address, counts new connections, hands the WebSocket to an object |
| `src/cloudflare/mailbox-object.ts` | the Durable Object: one for each mailbox, and the home of the connections that named it |
| `src/cloudflare/store.ts` | what the object writes to its storage |
| `scripts/build.ts` | `bun run build` → `dist/relay.js`, one module: what the tests run and a deploy uploads |

It is not a Bun workspace: its only dependencies are the local Cloudflare runtime and types for its tests, over 200 MB that nobody else needs. The build needs only the install at the root.

## Where a connection lives

A client opens `<relay>/v1/<id of its first mailbox>` (`relaySocketUrl`, `packages/remote-protocol/src/relay-url.ts`). The Worker gives the socket to the Durable Object of that mailbox and is out of the way. The object accepts it with **hibernation**: when nobody has sent anything for about ten seconds the object leaves memory and costs nothing, and the socket stays open.

The id in the address is a hint about where to put the socket, never proof. Only a key in the `hello` joins a mailbox, so knowing an id gives nothing. A relay that ignores the path works too (the local test relay does), and this one accepts the bare address: the socket then lives in an object of its own, and every frame costs calls between objects. `relayConformance(…, { bare: true })` runs the whole contract that way.

**Why not hold the socket in the Worker** and read the `hello` there: a Worker's processor time is limited for the whole request, 10 ms on the Free plan, and a WebSocket is one request for as long as it is open. An object's limit starts again with each message.

**A second mailbox.** A `hello` carries today's and yesterday's key, so a connection joins two mailboxes and around midnight the two sides may have different ones first. The object that holds the socket is its *home*; the other mailbox is another object. The home calls `join`, `send`, `ack` and `leave` there, and that object calls `deliver` and `evict` back. A call in the first group never waits for one in the second (`call` queues them), so two objects can't wait for each other. A member whose home no longer has the connection is taken out when a frame for it fails, or by an hourly check.

**When a call fails**, because Cloudflare moved or restarted the other object, it is tried again three times within 1.3 seconds. A frame that still can't be delivered must not be skipped, because an acknowledgement counts for everything before it: the mailbox takes the member out, stores what waits and has its connection closed, so the client connects again and gets the queue. If even the call that closes it fails, the connection learns it from its next `send`: `replaced` when another one has its place, otherwise a close with 4403, after which it may connect again. One that only pings or acknowledges is not told; it gets nothing more until it sends or connects again. That takes calls failing for over two seconds while the socket stays open, so nothing looks for it.

**A connection that ends while the object sleeps.** Pings don't load the mailbox, so the close may be the first thing that does. The stored member then has no socket, and loading the mailbox takes it out and tells the other side. The Mac relies on that `peer`: it stops streaming to a phone that left.

## Frames

- **Away:** the frame is stored at once and survives a restart.
- **There:** the frame is sent at once and stays in memory until it is acknowledged. It is stored if that takes more than two seconds (`storeAfterMs`), or when that side leaves. A timer keeps the object in memory until then. If the mailbox's object stops inside those two seconds the frame is lost, which costs the Mac and the phone their session, and they start a new one. Storing every frame would cost two writes each: for the 10,000 daily users of the spec's estimate, at 2,000 frames each, about $1,200 a month beside about $13 for everything else.
- **Numbers** (`seq`) only go up for a mailbox, also after a restart and after an empty mailbox was forgotten, because the core drops a number it has already taken. There is no stored counter: a mailbox starts at the clock in milliseconds times 2^20, or above the highest stored frame. They are not consecutive and are large (over 60 bits).
- **`full`** answers a frame over the queue (64 frames or 256 KB, unacknowledged frames included) or over the mailbox's 1 GB. Nothing older is dropped.
- **Too fast** (50 frames a second, 2 MB in ten seconds, on average): the frame is dropped without an answer. What a connection did not use adds up to three seconds of frames and 2 MB, because everything a client sent during a network stall arrives at once. `RelayRate` (`packages/remote-protocol/src/relay-rate.ts`) is the one rule for this relay and the local test relay.
- **Not solved: a network that stalls at full pace for more than about 1.4 seconds**, on either side. The queue holds 64 unacknowledged frames, so of a longer burst, or for a phone that stops acknowledging, the rest is answered `full`. The core ignores that: the frames are lost and the session starts again. The load test (G13) decides whether the queue grows or the core slows down.

The volume is stored once every 64 MB, so an ordinary mailbox never writes it. It is forgotten when both sides are gone and nothing waits; below 64 MB also when the object sleeps.

## What is kept

| | |
| --- | --- |
| Mailbox keys | hashed when the `hello` arrives, never stored |
| Mailbox ids | the object's name and part of its storage, while someone is connected or a frame waits |
| Frames | see above; deleted when acknowledged or after ten minutes, by an alarm, though nobody comes back |
| Connections | a random name, the role, the joined mailboxes and the time of the last frame, with the socket |
| Addresses | the Worker passes the address to Cloudflare's rate limiter and to nothing else; the object never gets it |

When nobody is there and nothing waits, the object deletes everything it stored. Cloudflare keeps the past of a SQLite object's storage for [30 days](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/#pitr-point-in-time-recovery-api), so what was deleted may exist in its copies for that long: the ciphertext and what is listed above, nothing readable. The [privacy policy](https://agetor.dev/privacy) says so. **The code logs nothing** (`relay.test.ts` fails on `console`), and an error closes the connection without a detail. Workers Logs, Logpush and Tail have to be off in the deploy settings.

## Limits

`DEFAULT_LIMITS` has the values of the contract. The variable `LIMITS`, a JSON object, overrides the ones it names; an unknown name or a value that is not a positive whole number throws, so a mistake shows at the first connection of a deploy and lifts nothing.

New connections are counted by a rate limit binding (`CONNECTIONS`, 30 in 60 seconds), for an IPv4 address or an IPv6 /64. Cloudflare counts for each of its locations and roughly.

**Not built: the ten-minute block after 20 failed `hello`s a minute.** Every 32-byte key opens some mailbox, so a wrong key does not fail, and a guess is one in 2^256. What is left is a broken `hello`, which costs a connection each time, and those are counted already. A block would also have to write addresses down, and the relay must not.

## What a deploy has to set

| | |
| --- | --- |
| Module | `dist/relay.js`, compatibility date `2026-12-01` (`COMPATIBILITY_DATE` in `test/start.ts`: change both together) |
| Durable Object | binding `MAILBOX`, class `MailboxObject`, created as a SQLite class |
| Rate limit | binding `CONNECTIONS`, `simple: { limit: 30, period: 60 }` |
| Variables | `LIMITS`, optional |
| Logs | Workers Logs, Logpush and Tail off |

A later version must be able to read what this one stored, and this one what the later one stores, or a rollback loses waiting frames.

## Tests

`cd services/relay && bun install && bun run typecheck && bun run lint:async && bun test`. CI runs it as the job `relay`. They run the built module in `workerd`, the runtime Cloudflare uses, started by Node (`test/serve.mjs`), because Miniflare hangs in Bun 1.3:

- `src/mailbox/mailbox.test.ts`: the mailbox with a clock and storage of the test's own.
- `test/contract.test.ts`: `relayConformance`, the suite the local test relay passes too, with and without the mailbox in the address.
- `test/relay.test.ts`: restart, sleep, midnight, expiry from disk, idle connections, the limit on connections.
- `test/failures.test.ts`: calls between two objects that fail (`failing-relay.ts`).
- `test/core.test.ts`: a real headless core and the headless phone, each at its end: board, bursts, the core killed and started again, revoke.

Two run against a relay that is deployed, from `agetor-cloud`'s workflows: `test/deployed.test.ts` (the contract, with `AGETOR_RELAY_URL`; for staging, because it opens nearly as many connections as production allows an address in a minute) and `scripts/smoke.ts` (a frame each way through a few new mailboxes).

`workerd` shows a close to a client that has never sent anything only when the socket goes away; the idle test pings once because of that.

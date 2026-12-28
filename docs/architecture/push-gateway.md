# The push gateway (`services/push-gateway/`)

The Companion's push gateway passes sealed pushes from a Mac to Apple. The requests, answers and what the app has to do are in [push-gateway-contract.md](../specs/push-gateway-contract.md); this file is about the service. The Mac's side is `src/bun/remote/push.ts` ([remote-gateway.md](remote-gateway.md#push)).

Nothing runs yet: no gateway is deployed, and no signed file names one ([the addresses](remote-gateway.md#the-addresses)). This repository holds the code and its tests, never a Cloudflare or Apple credential. Deploys come from the private `alamops/agetor-cloud` repository, which pins a commit of this one.

## Parts

| Path | Holds |
| --- | --- |
| `src/worker.ts` | the routes, the proof of a signed request, and the schedule |
| `src/requests.ts` | reads a body: exactly the known fields, at most 4 KB |
| `src/store.ts`, `migrations/` | the D1 database |
| `src/vault.ts` | encrypts the token and the send key |
| `src/apns.ts`, `src/apns-key.ts` | the request to Apple, and the token that proves who sends it |
| `src/config.ts`, `src/ranges.ts` | settings, limits, switches and address ranges |
| `scripts/build.ts` | `bun run build` → `dist/push-gateway.js`, one module: what the tests run and a deploy uploads |
| `scripts/smoke.ts` | the check for a gateway that is deployed |

`packages/remote-protocol/src/push-gateway.ts` makes the signed requests, for the core and the tests. Like the relay it is not a Bun workspace, and its build needs only the install at the root.

## A push

1. The address is checked against the blocked ranges and counted.
2. The body is read, and the registration it names is fetched and decrypted. None: `410`.
3. The proof: the HMAC, then the time, then the nonce, which is written down last, so a forged request uses up nothing.
4. The push is counted against the registration's limits.
5. Apple gets it. On a `5xx` or no answer it is tried once more, then dropped.

A `410` or `BadDeviceToken` from Apple deletes the registration, unless the phone has replaced its token meanwhile. `DeviceTokenNotForTopic` does not: a typing mistake in `APNS_TOPIC` would then delete every phone.

**Apple's token.** The gateway runs in many places at once, and Apple refuses new provider tokens that come faster than every 20 minutes. So the time in the token only changes every 40 minutes, and the signature is deterministic: every copy makes the same token without talking to the others.

**HTTP/2.** Apple takes nothing else. A deployed Worker's `fetch` uses it for Apple, by the reports of others who do this ([workerd#4841](https://github.com/cloudflare/workerd/issues/4841)); Cloudflare's documentation doesn't promise it, and the local runtime can't do it. **The first deploy has to prove it**: `scripts/smoke.ts` does, without a phone ([Tests](#tests)). If it fails, `src/apns.ts` is the only part that has to move elsewhere.

## What is kept

| | |
| --- | --- |
| Push token, send key | AES-256-GCM, bound to the `push_ref`. Readable only with a `TOKEN_KEY` secret |
| `push_ref` | the row's key |
| Token tag | a keyed hash, to find a token's other registrations |
| Use | the day it was last used, the minute of the last push, and how many in that minute and hour |
| Nonces | ten minutes, then deleted by the schedule's next run |
| Addresses | go to Cloudflare's rate limiter and nowhere else |
| Pushes | never stored |

**Deleted rows can be restored for a while.** D1 keeps every database's past ([Time Travel](https://developers.cloudflare.com/d1/reference/time-travel/)): 30 days on the Paid plan, 7 on the Free one, always on. Only the owner of the Cloudflare account can go back. The privacy note (G12) has to say so.

A registration goes when the phone or the Mac deletes it, when Apple calls its token dead, or after 90 days without use. **The code logs nothing** (`gateway.test.ts` fails on `console`), and an error is a `500` without a word, except that a missing or wrong setting is named, never shown.

## Limits and switches

| | Where |
| --- | --- |
| 10 pushes a minute and 60 an hour for a registration, 20 registrations for a token, 90 days unused | `DEFAULT_LIMITS` in `src/config.ts`; `LIMITS` overrides any, for example `{"pushesPerHour":30}` |
| 10 new registrations a minute for an address (a /48 network for IPv6) and 300 requests (a /64) | the two rate limit bindings |
| Pause registrations, pause pushes, block address ranges for a time | `SWITCHES`, for example `{"pausePushes":true,"blocked":[{"range":"203.0.113.0/24","until":"2027-01-31T00:00:00Z"}]}` |

Changing a variable in Cloudflare's dashboard works at once, and the next deploy sets it back to what agetor-cloud says. An unknown name or a wrong value in either stops the gateway instead of lifting a limit. A running copy of the gateway can get new settings without starting anew, so it compares them on every request (`configFor`).

**What the limits don't stop.** There are no accounts, so:

- Many addresses can together register made-up tokens. A row is about 1 KB and stays 90 days: some 8 million fill D1's 10 GB, or 400,000 the Free plan's 500 MB, and then no push goes out. Pausing registrations stops it.
- On the Free plan, 100,000 row writes a day are for everyone together, and one sender within its limits can use them up in hours. **Use the Paid plan before the public launch.**
- Who knows a phone's token can push its registrations out with 20 new ones. Only Apple, the phone and this gateway know it.

## What a deploy has to set

| | |
| --- | --- |
| Module | `dist/push-gateway.js`, compatibility date `2026-12-01` (`COMPATIBILITY_DATE` in `test/start.ts`: change both together) |
| Database | D1, binding `DB`, with `migrations/` applied before the module is uploaded |
| Rate limits | bindings `REQUESTS` (`simple: { limit: 300, period: 60 }`) and `REGISTRATIONS` (`simple: { limit: 10, period: 60 }`), each with its own `namespace_id` |
| Schedule | every ten minutes: `*/10 * * * *` |
| Variables | `APNS_TEAM_ID`, `APNS_TOPIC` (the app's bundle id), `APNS_KEY_ID_DEVELOPMENT`, `APNS_KEY_ID_PRODUCTION`; `LIMITS` and `SWITCHES` are optional |
| Secrets | `APNS_P8_<key id>` for each of the two keys: the whole text of its `.p8` file. `TOKEN_KEY_1`: `openssl rand -base64 32` |
| Logs | Workers Logs, Logpush and Tail off |

Until all of it is there, `GET /` answers with a `500` that names what is missing, and then with `Agetor push gateway`. That Apple accepts the keys and the topic only shows with a real push.

Each environment needs **both** Apple keys, the development (sandbox) and the production one, because a phone says which its token is for. Staging gets phones of both kinds too: a build from Xcode and one from TestFlight.

**Change an Apple key.** Create the new one as the old one's related key, add its secret, change `APNS_KEY_ID_…`, and then delete the old secret and revoke the key. Its name holds the key id, so there is no moment when the id and the key don't match.

**Change the token key.** Add `TOKEN_KEY_2`. New registrations use the highest number at once, and the schedule encrypts 200 old ones anew in each run. When `SELECT count(*) FROM registrations WHERE key_version < 2` is 0, delete `TOKEN_KEY_1`. Deleting it earlier loses nothing for good: pushes to those phones fail until it is back.

A later version must be able to read what this one stored, and this one what the later one stores, or a rollback breaks: migrations only add.

## Not here yet

- **Android.** `platform` takes only `ios`, and there is no sender for Google. The owner put the Android app off (2026-12-28).
- **Per-minute totals and alerts** (G9 of the relay spec), for this service and the relay together. Until then nothing tells the owner that, for example, an Apple key was revoked.

## Tests

`cd services/push-gateway && bun install && bun run typecheck && bun run lint:async && bun test`. CI runs it as the job `push-gateway`. They run the built module in `workerd`, the runtime Cloudflare uses, started by Node (`test/serve.mjs`), with a stand-in for Apple that gets every request the gateway makes:

- `test/gateway.test.ts`: the contract, refusals, replays, Apple's answers, limits, switches, the schedule, a changed token key, and the database's files searched for tokens and keys.
- `test/core.test.ts`: a real headless core and two headless phones: a question reaches both and only they can read it, a revoked phone's registration is deleted, and a dead token stops the pushes until the phone registers again.
- `src/*.test.ts`: settings, address ranges and Apple's token.

One check runs against a gateway that is deployed, staging or production: `bun services/push-gateway/scripts/smoke.ts <address>`. It registers made-up phones (4 of the 10 an address may register in a minute), replaces and deletes them, and pushes to both of Apple's services. The gateway answers `410` there only when Apple refused the made-up token, so a pass proves the deployed Worker talks HTTP/2 with Apple. A `502` there means that Apple didn't answer, or refused something else, such as a key. It doesn't prove that the keys and the topic are right, or that a phone shows a push: that takes a real one. A paused gateway fails the check, and a run that fails can leave one made-up registration, which goes after 90 days. Right after a deploy, Cloudflare may still answer with the old version for a moment.

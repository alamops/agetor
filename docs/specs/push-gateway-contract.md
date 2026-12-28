# Push gateway contract

What the push gateway, the core and the phone apps agree on. It fills in the "Push gateway" sections of the Agetor Relay and Push Gateway Spec, which leaves open how the requests look and how a phone signs its own. [push-gateway.md](../architecture/push-gateway.md) is about the service that does this.

The gateway passes a sealed push from a Mac to Apple. It can't open it and takes no text to show. All it sees of a Mac is the address that a push comes from.

## 1. How a push reaches a phone

1. The app asks Apple for a push token and registers it: `POST /v1/register`. It gets a `push_ref` and a `send_key`.
2. It gives both to its Mac over the encrypted session: `push-register` with an `id`, `pushRef` and `sendKey`. The Mac answers `ok` with that `id`, or `error`.
3. The Mac seals a push to the phone's push key and sends it: `POST /v1/push`.
4. The gateway gives it to Apple with a fixed text. The app's notification service extension opens the sealed part and shows the real title.

**One registration for each Mac.** A phone paired with two Macs registers twice, so that revoking it on one doesn't stop the other's pushes. One token can have 20 registrations; one more takes the place of the one unused for longest.

**The gateway's address** comes with the relay's, from Agetor's signed remote config. The app and its Mac must use the same gateway: a registration made at staging is a `410` in production.

## 2. Requests

Bodies are JSON, at most 4 KB, with exactly the fields listed: a missing or an extra one is `400`. All hex is lower case.

| Request | Fields | Signed | Success |
| --- | --- | --- | --- |
| `POST /v1/register` | `platform`, `environment`, `token` | no | `201` with `{"push_ref","send_key"}` |
| `PUT /v1/register/{push_ref}` | `push_ref`, `platform`, `environment`, `token`, `ts`, `nonce` | yes | `204` |
| `DELETE /v1/register/{push_ref}` | `push_ref`, `ts`, `nonce` | yes | `204` |
| `POST /v1/push` | `push_ref`, `kind`, `collapse`, `sealed`, `ts`, `nonce` | yes | `202` |

| Field | Value |
| --- | --- |
| `platform` | `ios`. Android has no value yet |
| `environment` | `development` or `production`, as in the app's `aps-environment` entitlement. A build from Xcode has development tokens; TestFlight and the App Store have production ones |
| `token` | Apple's device token in hex |
| `push_ref` | 32 hex digits |
| `send_key` | 64 hex digits, a 32-byte key |
| `kind` | `needs-you`, `finished` or `alert` (a phone was paired or revoked) |
| `collapse` | 16 to 64 characters of base64url. A new push with the same value takes the place of the old one |
| `sealed` | base64 with padding of exactly 1,072 bytes (`sealPush`, `vectors/agetor-push.json`) |
| `ts` | now, in milliseconds since 1970 |
| `nonce` | 32 hex digits, random, new for every request |

**Signed** means the header `x-agetor-mac`: HMAC-SHA256 under `send_key`, in hex, over the canonical JSON (RFC 8785) of the body. The clock may be off by five minutes, and a nonce works once. `packages/remote-protocol/vectors/agetor-push-gateway.json` has a request of each kind, and `src/push-gateway.ts` there makes them.

## 3. Answers

An error has the body `{"code": "…"}`.

| Status | Code | Meaning | What to do |
| --- | --- | --- | --- |
| `400` | `malformed` | a wrong field, type or size | a bug: don't repeat it |
| `401` | `bad-proof` | wrong key, clock off by over five minutes, or a nonce used before | don't repeat it as it is |
| `403` | `blocked` | the address is in a blocked range | |
| `410` | `gone` | the registration doesn't exist, or Apple says that the token is dead | the core stops pushing; the phone registers again and tells its Mac. After a `DELETE` it means done |
| `404` | none | no such address | a bug |
| `429` | `limited` | over a limit | wait at least as long as `Retry-After` says; at the hourly limit it can be longer |
| `500` | none | the gateway has a problem of its own | keep the registration, try later |
| `502` | `not-delivered` | Apple didn't take the push. It is dropped | nothing: the phone catches up when it opens |
| `503` | `paused`, `try-again` | registrations or pushes are switched off, or another change came first | the phone tries later, a push is dropped |

## 4. What the app does

- **Register** after pairing, and again after a `410`. Send the new `push_ref` and `send_key` to that Mac.
- **Replace** (`PUT`) when Apple hands out a new token, and at least once a month: a registration that is unused for 90 days is deleted.
- **Delete** when the user turns notifications off or removes a Mac in the app. The Mac deletes it when the phone is revoked there.
- Keep `send_key` in the keychain. Whoever has it can send this phone pushes with a fixed text, move the registration to another token, or delete it. It opens no push.

**What arrives.** `aps.alert.title` is one of the fixed texts, `aps.thread-id` is `collapse`, and `sealed` at the top level holds the sealed push in base64. `openPush` in `packages/remote-protocol/src/push-payload.ts` shows how to open it. The push key is different for each Mac, so an app paired with several tries each of its keys.

**What is inside:** `{"v": 1, "taskId", "kind", "title", "subtitle", "ts"}`, where `subtitle` can be null. This `kind` is more exact than the one the gateway sees, and new values will come: show the title and subtitle whatever it is.

| Inner `kind` | `taskId` | Tapping it opens |
| --- | --- | --- |
| `device-paired`, `device-revoked` | `agetor`, which is not a task | the list of Macs, or nothing |
| any other, for example `waiting`, `blocked`, `failed` | the task's id | that task |

| `kind` | Fixed text | Interruption level | Priority |
| --- | --- | --- | --- |
| `needs-you` | A task needs you | `time-sensitive` | 10 |
| `finished` | A task finished | `active` | 5, no sound |
| `alert` | Your paired devices changed | `active` | 10 |

Apple keeps a push for an hour if it can't deliver it. If the extension can't open one, the fixed text stays.

## 5. Limits

| Limit | Value |
| --- | --- |
| New registrations of one address (IPv6: of one /48 network) | 10 a minute |
| Requests of one address (IPv6: of one /64 network) | 300 a minute |
| Pushes to one registration | 10 a minute and 60 an hour |
| Registrations of one token | 20 |

The first two are counted at each of Cloudflare's locations, so they are approximate.

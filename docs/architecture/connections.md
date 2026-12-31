# The MCP servers of a project ("connections" in code)

The user connects a service once, such as Supabase, Fireflies, Slack, Jira or a Figma file, and says in each project what its agents may do there. The orchestrator and the tasks of that project then use it on every harness.

**Agetor is the MCP client, not the harness.** The core signs in, holds the sign-in and talks to the server. Agents get two tools of Agetor's own ([What agents get](#what-agents-get)). So one sign-in works for all nine kinds, no agent holds a token, the project's levels hold whatever mode an agent runs in, and a server that is connected later works in a session that is already open. This is apart from the servers a harness has by itself: those stay in its own config, and for Claude in its [extensions manager](claude-extensions.md).

| File | What it holds |
|---|---|
| `src/shared/connections.ts` | the types, the levels, the checks of what the user gives, and `SERVICES`, the services the app offers |
| `src/bun/connections/client.ts` | reaching a server, reading its tools, calling one |
| `src/bun/connections/stdio.ts` | a server that is a program, started through `coreSpawn` |
| `src/bun/connections/sign-in.ts` | signing in in the browser, and renewing |
| `src/bun/connections/secrets.ts` | the only file with secrets |
| `src/bun/connections/manage.ts` | what the app's routes do |
| `src/bun/connections/agent-tools.ts` | the two tools and the question to the user |
| `src/bun/db-core/connections.ts`, `db-core/ops/connection-ops.ts`, migration 127 | the tables `connections` and `crew_connections` |
| `src/mainview/components/projects/ConnectionDialog.tsx`, `src/mainview/lib/connections.ts`, `lib/connection-form.ts` | the screen |

The MCP protocol itself is `@modelcontextprotocol/client`.

## A connection

A name (unique in any case, agents see it), an address or a program, how to sign in (`oauth`, `key` or `none`), its state and the tools it had at the last look. An address is `https://`, or `http://` on this computer.

| State | Means |
|---|---|
| `new` | nobody has reached it yet |
| `ready` | its tools were read |
| `sign-in` | the user has to sign in, for the first time or again |
| `failed` | it can't be reached or refuses, and `problem` says why |

- `checkConnection` reads the tools: after a connection is added or changed, after a sign-in, when the user asks, and when an agent looks and the list is older than an hour. A renewal that fails for good, or a call that is answered with 401, sets `sign-in`.
- There is one session for each server, whoever uses it. It is closed after five minutes without a call, and a program is ended with it. A call may take 30 minutes without a sign of life from the server, and progress starts that time anew.
- Changes are announced as the global event `connections`. The app reads the list again then, over the stream it has.

## Where the sign-ins are

`<dataDir>/connections.json`, 0600, read without following links and written as a new file that is renamed over the old one. It holds pasted keys, a program's variables, and tokens with what renewing them takes. The database holds none of that, no route gives it back (the app gets only the names of the headers or variables), and every value is registered with the log redactor. As with the other files of the data folder, a program that runs as the user can read it, so this keeps a sign-in out of an agent's way, not out of its reach.

**What was given for one server is never sent to another.** A new origin, another command or another way to sign in drops the secrets, and the user gives them again. Only the path or the query can change under a kept key. Removing a connection removes its secrets. Signing out forgets the token here; the service may still list the app.

## Signing in

OAuth 2.1 with PKCE, in the user's own browser (`api.openExternal`, never the browser in the app, whose pages agents can use).

1. `POST /connections/:id/sign-in` asks the server how to sign in, registers Agetor there, and answers with the page to open.
2. The service sends the browser back to `http://localhost:43170/callback`. A listener on 127.0.0.1 is open only while somebody signs in, for 15 minutes at most. When the port is taken it uses another one, except for an app the user registered by hand, whose address is fixed.
3. The callback must carry the random `state` of a sign-in that is open. Only then is the code exchanged and the sign-in kept, so one that is given up or refused leaves the old one as it was.

A token that is refused is renewed and the call goes out again. Renewals of one connection wait for each other, because many services accept each refresh token once. `invalid_grant` and its kind end the sign-in; any other failure leaves it.

**Services that don't let every app register:**

- **Slack** lets in only apps of the user's own workspace. The form opens Slack's page with the whole app filled in (`SLACK_MANIFEST`), and the user pastes its Client ID. It needs no secret, because of PKCE.
- **Figma**'s online server lets in only apps on Figma's list. Agetor offers the server in Figma's desktop app, on this computer, which needs no sign-in.

A service in `SERVICES` is only a filled-in form. Every other server goes in under "Another server", with a sign-in, headers, or a command and its variables.

## What a project allows

`connections` of a project ([crews.md](crews.md#the-data)) holds one entry for each: `{connectionId, read, change, tools, trusted}`.

- `read` is for tools whose server marks them as only reading (`readOnlyHint`), `change` for all others. Each is `off`, `ask` or `allowed`; a new entry reads by itself and asks before it changes something. That mark is the server's own word, and the screen says so.
- `tools` has the levels of single tools. The screen drops one that says the same as its group.
- `trusted` is about [text from outside](#text-from-outside).
- **Only the app opens anything.** The command line may take a connection away or lower a level (`opensConnections`), a phone can't send the field, and the routes that add, change, sign in or remove are `callers: "app"`. `GET /connections` gives the command line only id, name and state, for `agetor projects show`.
- **Another server starts anew.** When a connection gets another origin or command (`serverOf`), every project that uses it loses its trust and its single tools, and *Change* goes back to `ask` where it was `allowed`.
- Lowering a group takes along its tools that were set higher (`withLevel`).
- An [export](bundle.md#projects) leaves connections out. A copy of a project keeps them.

## What agents get

The orchestrator has the two tools always, a task and a pipeline's step or helper when their project allows anything of a connected service (`taskServerOf`; Earlier tasks too). They stand in the server the agent has anyway ([crew-lead.md](crew-lead.md#the-tools)).

| Tool | Answers |
|---|---|
| `find_service_tools` | every service with its tools by name; with `service`, `search` or `tools`, those tools with their arguments |
| `use_service_tool` | what the service answered: its text between markers with a random token, up to 60,000 characters, and up to five pictures |

An agent keeps the MCP servers the user set up in its harness, next to these ([crew-lead.md](crew-lead.md#the-harnesss-own-mcp-servers)). What a project allows holds for its own connections only.

Two tools and not one for each: a service with a hundred tools costs a session nothing until somebody looks, no harness has to take a schema of somebody else, and a connection needs no new session. What is off is not shown, and refused when it is called anyway. An unknown tool makes Agetor read the list again once.

**Asking.** A tool on `ask` puts the permission card of the browser's tools into the chat of whoever asks (`registerFxPermission`, `service:<key>`), with the arguments as they are. *Always allow in this project* sets `allowed` for that tool; from a phone the card can be answered once, without *Always*. After a yes the project is read again, because the user may have changed it meanwhile. Stop all refuses the orchestrator's calls.

**A call is done once.** An agent whose harness stops waiting is told that the user has not answered yet, or that the service is still at work, and asks again with the same arguments. That joins the call under way, or fetches the answer that is waiting for it. When the connection breaks in a call, or the stream ends without its answer (`AddressTransport`), the agent is told that nobody knows whether it was done; Agetor doesn't try again by itself.

### Text from outside

A chat message, a ticket or a row in a database can be written by anybody, so what a service says counts as [text from outside](crew-lead.md#text-from-outside), whichever tool said it:

- **The orchestrator** gets the notice above its chat, once for each service and project. Until the user trusts it, everything there waits as usual, and so does every call that changes something in a service, `allowed` or not, without an *Always* on its card.
- **A task** that read some counts as one that works on such text: what it does in Git and what it changes in a service waits, and so does what it reports.
- **Trust what it says**, in the project's settings for that connection, or *Trust it* in the notice, ends that for this service in this project. The two are one setting (`crew_connections.trusted`): turned off again, the service is asked about again.
- What a tool is called and says about itself is between markers as well, but is not text from outside. The words of an error are.

Reading goes on meanwhile. An agent that was talked into it could still put something it knows into a search, so a server nobody trusts is better left out of a project.

## Tests

| File | What it checks |
|---|---|
| `src/shared/connections.test.ts`, `src/mainview/lib/connection-form.test.ts` | the shapes, the levels, the services that are offered, and the form |
| `src/bun/connections.test.ts` | signing in and renewing, keys, a program, and what the orchestrator and a task may do |
| `e2e/project-connections.spec.ts` | the screen, the question in the chat, and a second project. `SHOTS=<folder>` keeps pictures |

`src/test-mcp-service.ts` is a service on this computer, with OAuth, a key, and tools that read and change. `src/bun/fixtures/mcp/program.ts` is one that is a program. No test reaches a real service.

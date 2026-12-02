# Historical record: the local component's verification plan

> **This is a record, not a plan of record.** It is the verification plan of
> an earlier, independent implementation of the local component (the former `single-machine/` directory), kept for the
> evidence it records. The code it refers to no longer exists in this form:
> the design is in [DESIGN.md](../DESIGN.md), and how today's code is
> verified is in [VERIFICATION.md](../VERIFICATION.md). The constraints below were written
> for the agents of that run; they do not apply to this repository any more.

This file is the verification plan for implementing `../DESIGN.md` (MARS on a
single machine) in this directory. Work through it item by item: implement, run
the item's verification command, then record the real result in its `Evidence`
field and update its `Status`. A status of `DONE` requires a command that passed;
nothing else counts.

Status vocabulary: `DONE` · `PARTIAL` (state what is left) · `NOT STARTED` ·
`BLOCKED` (state what was tried) · `NOT VERIFIED` (state what could not be checked
and why).

## Hard constraints

1. **No installs.** Never run `bun install`, `bun add`, `npm install`, `npx`, or
   `bunx`; never add `dependencies` or `devDependencies` to `package.json`. The
   project has zero third-party packages.
2. **Allowed imports only.** Relative `.ts` files; web-standard globals (`fetch`,
   `Response`, `Request`, `Headers`, `URL`, `AbortSignal`, `crypto.randomUUID`,
   `TextEncoder`, `console`); `Bun.serve` and `process` as declared in
   `src/types/platform.d.ts`; `bun:test` as declared in `src/types/bun-test.d.ts`.
   Need another platform API or matcher? Add a small, accurate declaration to the
   relevant `.d.ts` file — never install types.
3. **Local-only testing.** Tests start servers on `127.0.0.1` with port `0`
   (ephemeral). No test reaches the internet or a real hostname.
4. **The real OpenCode server is read-only.** Allowed: `opencode api get ...` GET
   calls such as `/api/session`, `/api/session/active`, `/openapi.json`. Forbidden
   on the real server: anything that creates, prompts, steers, forks, reverts, or
   deletes a session (any POST, PUT, PATCH, or DELETE), `opencode run`, and MCP or
   plugin configuration changes. Real sessions belong to the owner and are running
   work. Every mutating behavior is tested against `tests/fake-opencode.ts` only.
5. **Stay in this directory.** Do not read or write `../multi-machine/`. Do not
   modify `../DESIGN.md` or the provided skeleton
   (`package.json`, `bunfig.toml`, `tsconfig.json`, `.markdownlint.yaml`); the two
   `src/types/*.d.ts` files may only be extended.
6. **No leftovers.** Every server started in a test is stopped in a `finally`
   block; no background process survives a test run.

## Verified environment facts

Measured on this machine on 2026-12-02. Rely on them instead of re-deriving them.

| Fact | Evidence |
| --- | --- |
| Bun 1.4.4 runs TypeScript directly; `bun check` type-checks (`strict`) and reports the same errors as `tsc` | a deliberate type error exits 1 |
| `bun test` runs `*.test.ts`; `bun test --coverage` prints coverage | a deliberate failing assertion exits 1 |
| No types are installed for `node:*`, `Bun`, or `bun:test`, hence the two local `.d.ts` shims | without them `bun check` reports TS2591 and TS2868 |
| Bun does not auto-install here: importing a missing package fails with `Cannot find package` and creates no `node_modules`, lockfile, or cache entry | control run with `bunfig.toml` and a `package.json` present |
| `markdownlint-cli2` 0.24.0 is installed globally and discovers `.markdownlint.yaml` | `bun run lint:md` |
| A remote MCP `tools/call` from OpenCode 2.4.3 carries the calling session's ID in `params._meta["ai.opencode/sessionID"]` | M0 probe: the ID matched the calling session |
| Observed client sequence: `server/discover` (a JSON-RPC error is tolerated), `initialize`, `notifications/initialized`, `GET /mcp` (a `405` is tolerated), `tools/list`, `tools/call`; plain `application/json` responses are accepted; the model sees tools as `<mcp-server-name>_<tool>` | M0 probe log |

OpenCode HTTP API shapes, from the published OpenAPI spec. The client sends Basic
auth: user `opencode`, password = the member's server password.

| Call | Request | Response |
| --- | --- | --- |
| List sessions | `GET /api/session` | `{ "data": [Session...] }` |
| List active sessions | `GET /api/session/active` | `{ "data": { "ses_…": { "type": "running" } } }` — a map keyed by session ID |
| Send message | `POST /api/session/{id}/prompt` with `{ "text" (required), "delivery"?: "steer" or "queue", "metadata"?: object }` | `{ "data": { … } }` — not used; only the status matters |
| Side question | `POST /api/session/{id}/generate` with `{ "prompt" (required) }` | `{ "data": { "text", "tokens", "cost" } }` — read `data.text` |
| Fork | `POST /api/session/{id}/fork` with optional `{ "before" }` | `{ "data": Session.Info }` — read `data.id` |
| Create | `POST /api/session` with any of `id`, `parentID`, `title`, `agent`, `model`, `location`, `metadata`, `permissions`; none required. `location` is an object `{ "directory" }` and is ignored when `parentID` is set; `model` requires both `id` and `providerID`; a `parentID` makes the child report its last reply back to the parent and wake it | `{ "data": Session.Info }` — read `data.id` |
| List messages | `GET /api/session/{id}/message` with `limit`, `order`, `cursor`, `type` | `{ "data": [...], "cursor": { "previous", "next" } }` |
| Delete | `DELETE /api/session/{id}` | HTTP `204`, no body |
| Server info | `GET /api/info` | `{ "version", "pid", "hostname", "urls", "paths": { "tmp" }, "capabilities" }` — informational only; never show `urls` |
| Shells | `GET /api/config/shell` | an array of `{ "path", "name", "acceptable" }` |

A live `Session` object carries `id`, `parentID`, `title`, `agent`, `model`,
`cost`, `tokens`, `time`, `location`. Derive a session's state as `running` when
it appears in `GET /api/session/active`, otherwise `idle`. The design's `blocked`
state is not detectable from these endpoints: leave it out and say so in the
README.

## File plan

```text
src/address.ts          parse and format IP:PORT/session-name
src/envelope.ts         visible envelope text and metadata
src/opencode-client.ts  thin fetch wrapper over the API shapes above
src/registry.ts         fleet, name snapshots, lineage tree, level and parent filters
src/limits.ts           per-session inbound budget and per-pair rate limit
src/tools.ts            tool definitions and handlers
src/config.ts           load and validate mars.json
src/mcp.ts              the MCP face: the only module that calls Bun.serve
src/hub.ts              entry point: bun run src/hub.ts --config mars.json
tests/fake-opencode.ts  in-process fake of the OpenCode API above
tests/*.test.ts
mars.example.json       example configuration with no secrets
README.md
```

## Items

Work in order. V1 to V7 are milestone M1 and come first; V8 and V9 are milestone
M2; V10 closes the work. A second round follows: V11 and V12 change behavior,
V13 changes structure only and comes after V11 and V12 are verified, and the
README from V10 is refreshed at the end.

### V1 — Address module

- Implements: R3
- Acceptance: `parseAddress("127.0.0.1:4096/worker-1")` returns
  `{ ip: "127.0.0.1", port: 4096, name: "worker-1" }`. The name is everything
  after the first slash and may itself contain spaces or slashes. A missing port,
  a port outside 1 to 65535, an empty name, or a missing slash yields `null`.
  `formatAddress` round-trips every valid input.
- Oracle: `../DESIGN.md` §7, canonical agent address
- Verify: `bun test tests/address.test.ts` exits 0
- Status: DONE
- Evidence: `bun test tests/address.test.ts` → `8 pass, 0 fail, 30 expect() calls`, exit 0.

### V2 — Envelope

- Implements: R4, R5
- Acceptance: `renderEnvelope({ kind, sender, text })` returns text whose first
  line is `[cluster <kind> from <name> @ <label> (<IP:PORT>)]`, followed by the
  message text. `kind` is one of `instruction`, `question`, `report`, `fyi`;
  anything else throws. `buildMetadata` returns an object carrying the sender's
  address and session ID, a generated message ID, the kind, and a hop count of 0.
- Oracle: `../DESIGN.md` §7, the `kind` rides in the visible text
- Verify: `bun test tests/envelope.test.ts` exits 0
- Status: DONE
- Evidence: `bun test tests/envelope.test.ts` → `8 pass, 0 fail, 21 expect() calls`, exit 0.

### V3 — OpenCode client and fake server

- Implements: R4, R7
- Acceptance: each client function sends the exact method, path, body, and Basic
  auth header to `tests/fake-opencode.ts` and parses the response shapes from the
  table above. The fake records every request and is used by all later items.
- Oracle: the OpenAPI shapes in the table above
- Verify: `bun test tests/client.test.ts` exits 0
- Status: DONE
- Evidence: `bun test tests/client.test.ts` → `10 pass, 0 fail, 42 expect() calls`, exit 0.
  First run of this file was red (exit 1): the fake wrapped prompt responses in
  `{"data":...}` while the client test expected bare session info per the API
  table; fixed in the fake, then green. Response shapes pinned against the real
  server first, with the allowed read-only probes:
  `opencode api get /api/session` → `{"data":[...],"cursor":{...}}`,
  `opencode api get /api/session/active` → `{"data":{"<sessionID>":{"type":"running"}}}`
  (a map keyed by session ID, not an array) — both GETs exited 0. The client's
  Basic auth (user `opencode`) is verified byte-for-byte, and a wrong-password
  control fails with HTTP 401.

### V4 — Registry, discovery, and lineage tree

- Implements: R1, R2, R3
- Acceptance: from the session lists of one or more members, build fleet entries
  with address, server, session ID, agent, and state. Name rule: a session with
  no title yet gets `untitled-N` and binds once, to its first non-empty title; a
  later title change does not rebind it. Duplicate names on one server become
  `name#2`, `name#3`. Depth is `1 + depth(parent)`, and a session whose parent is
  absent sits at depth 0. The `level` filter keeps entries up to that depth and,
  when omitted, keeps everything; the `parent` filter keeps one session's direct
  children.
- Oracle: `../DESIGN.md` §7, session name and level filter
- Verify: `bun test tests/registry.test.ts` exits 0
- Status: DONE
- Evidence: `bun test tests/registry.test.ts` → `14 pass, 0 fail, 39 expect() calls`, exit 0.

### V5 — MCP face and caller identity

- Implements: R8, R5
- Acceptance: `src/mcp.ts` answers the observed client sequence: `initialize`
  echoes a protocol version it speaks, `notifications/initialized` gets `202`,
  `GET /mcp` gets `405`, `tools/list` returns the tool catalog, `tools/call`
  dispatches a tool. The caller's session ID is read from
  `params._meta["ai.opencode/sessionID"]`. Without it, `cluster_whoami` and every
  mutating tool return an error result (`isError: true`) that names the cause;
  the read-only list tools still work. The face binds to the configured hostname,
  `127.0.0.1` by default.
- Oracle: the M0 probe facts above; `../DESIGN.md` §9, loopback only
- Verify: `bun test tests/mcp.test.ts` exits 0
- Status: DONE
- Evidence: `bun test tests/mcp.test.ts` → `11 pass, 0 fail, 21 expect() calls`, exit 0.

### V6 — Tools

- Implements: R1, R2, R4, R5, R6
- Acceptance: `cluster_servers`, `cluster_sessions`, `cluster_whoami`,
  `cluster_steer`, `cluster_queue`, and `cluster_btw` behave as the tool table
  specifies. `cluster_steer` sends exactly one prompt with `delivery: "steer"`;
  `cluster_queue` sends exactly one with `delivery: "queue"`; both wrap the text
  in the envelope and return a receipt with the target address and message ID.
  `cluster_btw` calls `generate` on the target and returns its text. An unknown
  target yields an error result and sends nothing to the fake. Blast-radius
  invariant: no tool's input schema accepts an array of targets.
- Oracle: `../DESIGN.md` §6, the tool table and the blast-radius invariant
- Verify: `bun test tests/tools.test.ts` exits 0
- Negative control (required, record both exit codes): swap the two delivery
  values in the handler, confirm the tests fail, restore them, confirm they pass.
- Status: DONE
- Evidence: `bun test tests/tools.test.ts` → `17 pass, 0 fail, 88 expect() calls`,
  exit 0. Negative control: with the two delivery values swapped in
  `src/tools.ts`, the same file failed exactly on the two delivery tests
  (`15 pass, 2 fail`), exit 1; after restoring, exit 0 again (`17 pass, 0 fail`).
  Also during this item `bun check` caught missing `bun:test` matcher
  declarations (`not`, `toBeGreaterThan`, `toBeGreaterThanOrEqual`); added to
  `src/types/bun-test.d.ts` per the no-install rule, then `bun check` →
  `No type errors in 105 files`, exit 0.

### V7 — Configuration and entry point

- Implements: R1
- Acceptance: `mars.json` lists members with a canonical `IP:PORT` key, a `url`,
  an optional label, and the *name of an environment variable* holding the
  password. A literal password in the file is rejected. The hub reads secrets only
  from the environment. `bun run src/hub.ts --config <file>` starts the hub and
  binds loopback.
- Oracle: `../DESIGN.md` §9, passwords live only in the environment
- Verify: `bun test tests/config.test.ts` exits 0
- Status: DONE
- Evidence: `bun test tests/config.test.ts` → `15 pass, 0 fail, 36 expect() calls`,
  exit 0. Literal-password rejection and env-only secrets proven by tests
  (a `"password"` key is rejected with a message naming the environment rule;
  the hub sends the env-sourced Basic header to the fake; a named-but-unset
  variable fails the hub start loudly). CLI proof: `bun src/hub.ts --config
  <smoke config>` started, printed `mars hub listening on http://127.0.0.1:<port>`,
  answered `initialize` with HTTP 200
  (`{"jsonrpc":"2.0","id":1,"result":{"protocolVersion":"2025-06-18",...}}`),
  and the process was stopped afterwards (verified gone). The smoke member
  pointed at 127.0.0.1:59999, which serves nothing — no real server contacted.

### V8 — Limits

- Implements: Q4
- Acceptance: with an injected clock, a receiving session takes at most
  `inbound.max` queued or steered messages per `inbound.windowMs`, and a sender
  and receiver pair at most `perPair.max` per `perPair.windowMs`. Over the limit,
  `cluster_queue` and `cluster_steer` return an error result and send nothing to
  the fake. The hop count is carried in metadata and never causes a refusal.
- Oracle: `../DESIGN.md` §9, chatter control item 2
- Verify: `bun test tests/limits.test.ts` exits 0
- Status: DONE
- Evidence: `bun test tests/limits.test.ts` → `8 pass, 0 fail, 44 expect() calls`,
  exit 0. First run of this file was red (exit 1): my per-pair test wrongly
  expected one caller's sends to *different* receivers to share a pair; the
  oracle (docs/DESIGN.md §9, "the degenerate storm is always one pair") says the pair
  is (sender, receiver), so the test was corrected to check that the reply
  direction is the same pair — the implementation was not changed. Hop counts:
  the limiter takes no hop input and delivered metadata carries `hops: 0`.

### V9 — Fork and subagent

- Implements: R7
- Acceptance: `cluster_fork` calls `fork` on the target's member and returns the
  new session's address; with `task` it queues the task to the new session; with
  `ephemeral` it deletes the fork after a time to live, in seconds.
  `cluster_subagent` creates a session on the chosen member with the given title
  and the caller's session as `parentID`, then queues the task. Deleting "after
  the report" and `worktree` are out of scope here: mark them `NOT STARTED`.
- Oracle: `../DESIGN.md` §6
- Verify: `bun test tests/lifecycle.test.ts` exits 0
- Status: DONE
- Evidence: `bun test tests/lifecycle.test.ts` → `7 pass, 0 fail, 42 expect() calls`,
  exit 0. First run was red (exit 1, 2 fail): the ephemeral-delete test raced
  the fire-and-forget DELETE (fixed by letting the injected scheduler fn return
  a promise, which the test awaits) and my create-count filter matched
  discovery GETs too (fixed in the test). Deleting "after the report" and
  `worktree` are out of scope here per the item: NOT STARTED (see README).

### V10 — Documentation and the whole gate

- Implements: documentation of everything above
- Acceptance: `README.md` states what this is, how to run it, which requirements
  are met, and what is not done. Every item above has a final status and real
  evidence. `bun run verify` exits 0.
- Oracle: the code-quality-matrix, Markdown row
- Verify: `bun run verify` exits 0
- Status: DONE
- Evidence: `bun run verify` → exit 0: `bun check` (no type errors in 108
  files), `bun test` → `98 pass, 0 fail, 363 expect() calls` across 9 files,
  `markdownlint-cli2 "**/*.md"` → `Linting: 2 files, 0 issues` (README.md and
  TODO.md). `README.md` written with run instructions, requirement coverage,
  the NOT VERIFIED list, and the NOT STARTED list.

### V11 — Fixes from independent verification

Behavior changes. They were found by checking the hub against the published
OpenAPI spec and by re-running the suite with deliberate breakages; none of
them is visible to the current tests.

- Implements: R4, R7, R8, Q4
- Acceptance:
  - `cluster_btw` reads the answer from `data.text` of the `generate` response.
  - `cluster_subagent` no longer offers `location` (the API wants an object and
    ignores it when `parentID` is set) and accepts `model` only together with a
    `providerID`, or omits it.
  - `tests/fake-opencode.ts` mirrors the API table above: `generate` returns
    `{ "data": { "text", "tokens", "cost" } }`, `fork` and `create` return
    `{ "data": session }`, `prompt` returns `{ "data": { … } }`. A test proves
    that a hub reading `body.text` instead of `body.data.text` fails.
  - Limits are on by default with documented defaults; a config may override or
    explicitly disable them.
  - Caller identity has at least three tests that go through the MCP face:
    `cluster_whoami` returns the caller's address; `cluster_queue` through the
    face stamps that same sender into the envelope; an unknown session ID in
    `_meta` is refused.
- Oracle: the published OpenAPI spec; `../DESIGN.md` §9
- Verify: `bun run verify` exits 0
- Status: DONE
- Evidence: `bun run verify` → exit 0: `bun check` clean, `bun test` →
  `109 pass, 0 fail, 426 expect() calls` across 10 files, markdownlint
  `2 files, 0 issues`. Detail: (1) `cluster_btw` now reads the answer from
  `data.text` — the client unwraps `{ "data": … }` (`src/opencode-client.ts`)
  and `tests/client.test.ts` proves the round-one reading fails: on the wire
  `raw.text` is `undefined` while `raw.data.text` is the answer. (2)
  `cluster_subagent` dropped `location` and now accepts `model` only together
  with `providerID` (sent as `{ id, providerID }`); `tests/lifecycle.test.ts`
  adds refusal tests for model-without-providerID and the reverse, each
  asserting nothing is sent. (3) `tests/fake-opencode.ts` mirrors the
  corrected table: generate → `{ "data": { "text", "tokens", "cost" } }`,
  fork/create → `{ "data": session }`, prompt → `{ "data": { … } }`. (4)
  Limits are on by default (`DEFAULT_LIMITS` = inbound 20/60 s, per-pair
  10/60 s, documented in `src/limits.ts`); a config overrides via a
  `limits` object or disables them explicitly with `"limits": false`;
  `tests/limits.test.ts` drives a real hub over the MCP face and proves the
  default refusal at inbound 20, the `false` escape hatch, and an override;
  `tests/config.test.ts` proves the tri-state parse. (5) Caller identity now
  has four tests through the MCP face in `tests/identity.test.ts`: whoami
  returns the caller's address, queue stamps that same session ID into the
  envelope sender, and an unknown session ID is refused (queue and whoami),
  with nothing sent.

### V12 — Declared member platform and self-reported profile

- Implements: R2, and R13 of the add-on
- Acceptance: every member in `mars.json` carries a required `platform` string
  (free-form and lower-case, e.g. `windows`, `wsl`, `cygwin`, `msys2`, `linux`);
  a member without one is a configuration error. The platform is never inferred
  from paths. The hub also reads `GET /api/info` and `GET /api/config/shell`
  from each member and shows version, hostname, and shells as information.
  `cluster_servers` lists platform, hostname, version, and shells per member;
  every `cluster_sessions` entry shows `platform=`. `urls` is never shown.
- Oracle: `../DESIGN.md` §7
- Verify: `bun run verify` exits 0
- Status: DONE
- Evidence: `bun run verify` → exit 0: `bun check` clean, `bun test` →
  `115 pass, 0 fail, 463 expect() calls` across 10 files, markdownlint
  `2 files, 0 issues`. Detail: every member in `mars.json` now requires a
  free-form lower-case `platform` string (`src/config.ts`); a member without
  one, or with a non-lower-case one, is a configuration error
  (`tests/config.test.ts`), and a mixed-platform config proves the platform is
  declared pass-through, never inferred from paths. The client gained
  `info()` (`GET /api/info`) and `shells()` (`GET /api/config/shell`)
  (`src/opencode-client.ts`); `urls` is dropped inside the client — the fake
  serves poison tunnel URLs and `tests/client.test.ts` asserts they never
  appear in the parsed profile. The fake mirrors both endpoints
  (`tests/fake-opencode.ts`). `cluster_servers` lists platform, hostname,
  version, and shells per member and `cluster_sessions` entries show
  `platform=` (`src/registry.ts`, `src/tools.ts`), proven in
  `tests/tools.test.ts` and `tests/registry.test.ts`; `cluster_whoami` carries
  the platform too. A member whose profile endpoints are unavailable stays
  healthy (profile is informational; `ok` is tied to the session list).
  `mars.example.json` and `README.md` updated. V13 NOT started, per
  instruction.

### V13 — Harness-neutral split

Structure only: no behavior may change in this item, and it comes after V11 and
V12 are verified.

- Implements: Q6
- Acceptance: the layout, the `HarnessPort` verbs, and the rules in
  `../DESIGN.md` §5 under Harness boundary. The core works only on neutral
  types and never on OpenCode response shapes. `tests/architecture.test.ts` fails
  when a file under `src/core/` imports from `src/harness/` and passes otherwise.
  The core tool tests run against an in-memory fake port with no HTTP. A port
  contract suite runs against the OpenCode adapter over the fake server. The
  README explains how to add another harness.
- Oracle: `../DESIGN.md` §5 and milestone M3
- Verify: `bun run verify` exits 0, before and after
- Negative control (required, record both exit codes): add a harness import to
  one core file, confirm `tests/architecture.test.ts` fails, remove it, confirm
  it passes.
- Status: pending
- Evidence: —

## Not verifiable in this run

Record these as `NOT VERIFIED` in the README rather than claiming them:

- Behavior against real sessions (steer, queue, generate, fork, create, delete):
  the real server is read-only, so only the fake exercises these paths.
- Whether `session.create` accepts a `parentID` belonging to a different server.
- The `blocked` session state, live title changes, and event-stream discovery.

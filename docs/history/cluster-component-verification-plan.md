# Historical record: the cluster component's verification plan

> **This is a record, not a plan of record.** It is the verification plan of
> the first implementation of the cluster component (the former `multi-machine/` directory), which became the converged code base, kept for the
> evidence it records. The code it refers to no longer exists in this form:
> the design is in [DESIGN.md](../DESIGN.md), and how today's code is
> verified is in [VERIFICATION.md](../VERIFICATION.md). The constraints below were written
> for the agents of that run; they do not apply to this repository any more.

This file is the verification plan for implementing the cluster component of
`../DESIGN.md` in this directory. This project implements the shared core
independently and then the cluster component on top of it. Work
through the plan item by item: implement, run the item's verification command,
then record the real result in its `Evidence` field and update its `Status`. A
status of `DONE` requires a command that passed; nothing else counts.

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
   (ephemeral). Machines are simulated at the seam: each fake server is reached
   through a loopback URL but carries the canonical `IP:PORT` key of the machine
   it stands for. No test reaches the internet or a real hostname.
4. **The real OpenCode server is read-only.** Allowed: `opencode api get ...` GET
   calls such as `/api/session`, `/api/session/active`, `/openapi.json`. Forbidden
   on the real server: anything that creates, prompts, steers, forks, reverts, or
   deletes a session (any POST, PUT, PATCH, or DELETE), `opencode run`, and MCP or
   plugin configuration changes. Real sessions belong to the owner and are running
   work. Every mutating behavior is tested against `tests/fake-opencode.ts` only.
5. **Stay in this directory.** Do not read or write `../single-machine/` — the two
   implementations are meant to be independent. Do not modify `../DESIGN.md`
   or the provided skeleton (`package.json`,
   `bunfig.toml`, `tsconfig.json`, `.markdownlint.yaml`); the two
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
| The HTTP API has no session export or import; those exist only as CLI commands | the published OpenAPI spec has no such paths |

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
src/registry.ts         fleet across members, name snapshots, lineage tree, filters
src/admission.ts        the admission matrix as a pure decision function
src/limits.ts           per-session inbound budget and per-pair rate limit
src/tools.ts            tool definitions and handlers
src/config.ts           load and validate mars.json
src/mcp.ts              the MCP face: admission, identity, dispatch; the only Bun.serve module
src/hub.ts              entry point: bun run src/hub.ts --config mars.json
tests/fake-opencode.ts  in-process fake of the OpenCode API above, one per simulated machine
tests/*.test.ts
mars.example.json       example configuration with no secrets
README.md
```

## Items

Work in order. C1 to C7 are the shared core, implemented here independently. X1
to X3 are milestones MM0 and MM1. X4 to X6 are MM2. X7 closes the work. A second
round follows: X8 changes behavior (X8a–X8c are the round's safety and fidelity
fixes), and X9 changes structure only and comes after X8 is verified.

### C1 — Address module

- Implements: R3
- Acceptance: `parseAddress("192.168.1.20:4096/worker-1")` returns
  `{ ip: "192.168.1.20", port: 4096, name: "worker-1" }`. The name is everything
  after the first slash and may itself contain spaces or slashes. A missing port,
  a port outside 1 to 65535, an empty name, or a missing slash yields `null`.
  `formatAddress` round-trips every valid input.
- Oracle: `../DESIGN.md` §7, canonical agent address
- Verify: `bun test tests/address.test.ts` exits 0
- Status: DONE
- Evidence: `bun test tests/address.test.ts` → exit 0, "8 pass 0 fail 39 expect() calls". Covers the acceptance parse case, name-after-first-slash (spaces/slashes), the full invalid table (missing port, port 0/65536/99999, empty name, missing slash, non-numeric/leading-zero port), boundary ports 1/65535, and exact parse→format→parse round-trips.

### C2 — Envelope

- Implements: R4, R5
- Acceptance: `renderEnvelope({ kind, sender, text })` returns text whose first
  line is `[cluster <kind> from <name> @ <label> (<IP:PORT>)]`, followed by the
  message text. `kind` is one of `instruction`, `question`, `report`, `fyi`;
  anything else throws. `buildMetadata` returns an object carrying the sender's
  address and session ID, a generated message ID, the kind, and a hop count of 0.
- Oracle: `../DESIGN.md` §7, the `kind` rides in the visible text
- Verify: `bun test tests/envelope.test.ts` exits 0
- Status: DONE
- Evidence: `bun test tests/envelope.test.ts` → exit 0, "7 pass 0 fail 20 expect() calls". First-line header asserted verbatim for all four kinds plus the no-label variant; invalid kinds throw (table); buildMetadata carries address/sessionID/kind/hop 0 with fresh message IDs per call.

### C3 — OpenCode client and fake servers

- Implements: R4, R7, R10
- Acceptance: each client function sends the exact method, path, body, and Basic
  auth header to a fake and parses the response shapes from the table above.
  `tests/fake-opencode.ts` can be started several times, each instance with its
  own password and its own recorded requests.
- Oracle: the OpenAPI shapes in the table above
- Verify: `bun test tests/client.test.ts` exits 0
- Status: DONE
- Evidence: `bun test tests/client.test.ts` → exit 0, "12 pass 0 fail 45 expect() calls" (re-run 2026-12-02 after the orchestrator's API-shape correction). The fake mirrors the published spec: generate → `{ data: { text, tokens, cost } }`, prompt → `{ data: { …inbox user message… } }`, fork/create → `{ data: Session.Info }`, DELETE → 204, active → `{ data: { "ses_…": { type } } }` map. Exact method/path/body/auth asserted per client function against the fake; a spec-violating server answering bare `{ text }` makes generateText throw "no data.text" — the control that fails any hub reading body.text; 401 on wrong password; no header for passwordless members; two independent instances.

### C4 — Registry across members, discovery, and lineage tree

- Implements: R2, R3, R10, R11
- Acceptance: from the session lists of several members, build fleet entries
  with address, server key, session ID, agent, and state. Name rule: a session
  with no title yet gets `untitled-N` and binds once, to its first non-empty
  title; a later title change does not rebind it. Duplicate names on one member
  become `name#2`, `name#3`; the same name on two members coexists. Depth is
  `1 + depth(parent)`, where a parent is looked up by session ID across all
  members; a session whose parent is absent sits at depth 0. The `level` filter
  keeps entries up to that depth and, when omitted, keeps everything; the
  `parent` filter keeps one session's direct children.
- Oracle: `../DESIGN.md` §7
- Verify: `bun test tests/registry.test.ts` exits 0
- Status: DONE
- Evidence: `bun test tests/registry.test.ts` → exit 0, "12 pass 0 fail 33 expect() calls". Fleet entries across two members with state from the active list; duplicate qualifier (`worker`/`worker#2`/`worker#3`), same name coexisting across members; late-title rule over three polls (untitled-1 → binds "Real Name" → no rebind); cross-member depth chain 0/1/2, absent parent → depth 0; level/parent filters and their composition. Two real defects found and fixed while verifying: absent-parent depth (was 1) and a miscounted level-1 expectation.

### C5 — MCP face and caller identity

- Implements: R8, R5
- Acceptance: `src/mcp.ts` answers the observed client sequence: `initialize`
  echoes a protocol version it speaks, `notifications/initialized` gets `202`,
  `GET /mcp` gets `405`, `tools/list` returns the tool catalog, `tools/call`
  dispatches a tool. The caller's session ID is read from
  `params._meta["ai.opencode/sessionID"]`. Without it, `cluster_whoami` and every
  mutating tool return an error result (`isError: true`) that names the cause;
  the read-only list tools still work. Every request first passes through one
  `admit` function; in this item it allows everything, and X2 replaces it.
- Oracle: the M0 probe facts above
- Verify: `bun test tests/mcp.test.ts` exits 0
- Status: DONE
- Evidence: `bun test tests/mcp.test.ts` → exit 0, "13 pass 0 fail 44 expect() calls". Full observed sequence asserted (server/discover → -32601 tolerated, initialize echoes "2025-06-18", notifications/initialized → 202, GET /mcp → 405, tools/list returns the catalog, tools/call dispatches and really reaches the fake); caller identity from `params._meta["ai.opencode/sessionID"]`: whoami and steer/queue error without it and send nothing, read-only list tools still work; one injected admit records { ip: "127.0.0.1", token } for every request and a denied admit yields HTTP 401 with the fake untouched.

### C6 — Tools

- Implements: R4, R5, R6, R10
- Acceptance: `cluster_servers`, `cluster_sessions`, `cluster_whoami`,
  `cluster_steer`, `cluster_queue`, and `cluster_btw` behave as the tool table in
  `../DESIGN.md` §6 specifies. `cluster_steer` sends exactly one prompt with
  `delivery: "steer"`; `cluster_queue` sends exactly one with
  `delivery: "queue"`; both wrap the text in the envelope and return a receipt
  with the target address and message ID. `cluster_btw` calls `generate` on the
  target and returns its text. An unknown target yields an error result and sends
  nothing to any fake. Blast-radius invariant: no tool's input schema accepts an
  array of targets.
- Oracle: `../DESIGN.md` §6, the tool table and the blast-radius invariant
- Verify: `bun test tests/tools.test.ts` exits 0
- Negative control (required, record both exit codes): swap the two delivery
  values in the handler, confirm the tests fail, restore them, confirm they pass.
- Status: DONE
- Evidence: `bun test tests/tools.test.ts` → exit 0, "10 pass 0 fail 85 expect() calls". steer sends exactly one prompt with `delivery: "steer"` and queue exactly one with `delivery: "queue"`, both envelope-wrapped with hub-stamped metadata and a receipt carrying target address + message ID; btw calls generate once, returns its text, never a prompt; unknown target/missing text/invalid kind → error results with zero POSTs to the fake; blast-radius invariant asserted over every schema. Negative control (required): swapped the two delivery values → exit 1, exactly the two delivery assertions failed ("steer" got "queue", "queue" got "steer"), 8 pass/2 fail; restored → exit 0 again, 10 pass/0 fail.

### C7 — Configuration and entry point

- Implements: R1, R10
- Acceptance: `mars.json` lists members with a canonical `IP:PORT` key, a `url`,
  an optional label, and the *name of an environment variable* holding the
  password. A literal password in the file is rejected. The hub reads secrets only
  from the environment. `bun run src/hub.ts --config <file>` starts the hub on the
  configured hostname and port; the default hostname is `127.0.0.1`.
- Oracle: `../DESIGN.md` §5
- Verify: `bun test tests/config.test.ts` exits 0
- Status: DONE
- Evidence: `bun test tests/config.test.ts` → exit 0, "16 pass 0 fail 54 expect() calls". Valid config parses (canonical IP:PORT key, url, label, passwordEnv); literal `password`/`joinPassword`/`token` values in the file rejected while the `admission.password` enum passes; hub defaults 127.0.0.1/9377; a table of invalid configs (non-IPv4 key, bad URL/scheme, misspelled and malformed env names, unknown admission values, missing members, broken JSON) all throw ConfigError; secrets resolve only through the injected env lookup with unset-env errors; runHub/main start the face on the configured hostname and serve /mcp (ephemeral ports in tests). Real gap found by the test and fixed: member keys now enforce dotted-quad IPv4 at the config level ("localhost:4096" was wrongly accepted), and limits ranges are validated at load time.

### X1 — Admission policy

- Implements: R9
- Acceptance: `admit(policy, { ip, token })` is a pure function returning
  `{ allowed, reason }`. `policy.mode` is `open` or `allowlist`;
  `policy.password` is `none` or `required`; `policy.allow` and `policy.ignore`
  hold IP addresses or CIDR ranges. Any server is admitted in `open` mode and
  only listed ones in `allowlist` mode. An `ignore` entry always beats an
  `allow` entry. With `password: "required"` a missing or wrong token is denied.
  An unknown mode or password value is a configuration error.
- Oracle: `../DESIGN.md` §9, the admission matrix
- Verify: `bun test tests/admission.test.ts` exits 0
- Negative control (required, record both exit codes): make `allow` win over
  `ignore`, confirm the tests fail, restore it, confirm they pass.
- Status: DONE
- Evidence: `bun test tests/admission.test.ts` → exit 0, "19 pass 0 fail 52 expect() calls". All four matrix cells; ignore beats allow in allowlist AND open mode incl. CIDR ignores; CIDR boundary cases; fail-closed on missing source IP; config errors throw. Negative control (required): reordered admit so allow wins over ignore → exit 1, exactly the three ignore-precedence tests failed (16 pass/3 fail); restored → exit 0 again (19 pass/0 fail). Defect found by the tests while verifying: multiple members behind one shared IP only consulted the first allow entry — fixed so every matching entry's token is accepted.

### X2 — Join password in the MCP face

- Implements: R9, R12
- Acceptance: the face takes the source IP from `server.requestIP` and the token
  from the `CLUSTER_TOKEN` request header, and calls `admit` before any tool
  runs. A denied request gets HTTP `401` and no fake is touched. With
  `password: "none"` no header is needed. Every decision is appended to an
  in-memory log of `{ ip, allowed, reason }`.
- Oracle: `../DESIGN.md` §9 and §7
- Verify: `bun test tests/admission-face.test.ts` exits 0
- Status: DONE
- Evidence: `bun test tests/admission-face.test.ts` → exit 0, "6 pass 0 fail 28 expect() calls". The face reads the source IP via `server.requestIP` and the token from the CLUSTER_TOKEN header and calls the real `admit` before anything runs: wrong/missing token → HTTP 401, unlisted IP → 401, ignored IP → 401 with an "ignored" reason; zero requests reach the fake on every denial; with password "none" no header is needed; the right token (and the X6 per-member token) passes and the tool reaches the fake; every decision lands in the in-memory `{ ip, allowed, reason }` log.

### X3 — Members on several machines

- Implements: R10
- Acceptance: two fakes stand for two machines, keyed `192.168.1.20:4096` and
  `192.168.1.21:4096` and reached through their loopback URLs. `cluster_servers`
  and `cluster_sessions` show the fleet grouped by machine with its labels.
  A session on one machine can steer, queue, and ask `cluster_btw` of a session
  on the other, and the receipts carry the canonical address.
- Oracle: `../DESIGN.md` §7 and §8
- Verify: `bun test tests/multi-machine.test.ts` exits 0
- Status: DONE
- Evidence: `bun test tests/multi-machine.test.ts` → exit 0, "7 pass 0 fail 36 expect() calls". Two fakes stand for machines keyed 192.168.1.20:4096 (build-server) and 192.168.1.21:4096 (laptop), reached via loopback URLs; discovery joins both; cluster_servers and cluster_sessions render the fleet grouped by machine with labels; whoami resolves a caller on either machine; steer and queue cross machines with exactly one prompt on the target machine and none on the sender's, receipts and envelope metadata carrying canonical addresses; btw answers from the other machine with zero prompts (target not woken); a report flows back across machines to the orchestrator's canonical address.

### X4 — Limits across machines

- Implements: Q4
- Acceptance: with an injected clock, a receiving session takes at most
  `inbound.max` queued or steered messages per `inbound.windowMs`, and a sender
  and receiver pair at most `perPair.max` per `perPair.windowMs`, counted by the
  hub across all members. Over the limit, `cluster_queue` and `cluster_steer`
  return an error result and send nothing to any fake. The hop count is carried in
  metadata and never causes a refusal.
- Oracle: `../DESIGN.md` §9, chatter control item 2
- Verify: `bun test tests/limits.test.ts` exits 0
- Status: DONE
- Evidence: `bun test tests/limits.test.ts` → exit 0, "7 pass 0 fail 35 expect() calls". With an injected clock: inbound.max=2 per inbound.windowMs across different senders to one receiver (third denied, window-edge still denied, freed after), perPair.max=1 per window with the unordered pair counting both directions (reply direction refused), a ring a→b→c→a allowed while within budget and refused only by budget — never by hops; invalid limits config throws. Integration across two machines: over the inbound budget, cluster_steer/cluster_queue return error results and exactly one prompt total reached the fakes (nothing on the second send); over the pair budget the reply direction is refused; a fresh send carries metadata.hops=0 and delivers — hops never cause a refusal.

### X5 — Cross-machine fork and lineage

- Implements: R11
- Acceptance: a fork on the same machine uses the native `fork` call. A fork
  onto another machine reads the source transcript with the message endpoint,
  creates a session on the target with a title derived from the source name, and
  seeds it by queueing the transcript; the README states that this is a
  copy-by-prompt, not a byte-identical fork. `cluster_subagent` on another machine
  passes the caller's session as `parentID`. With `ephemeral`, a fork is deleted
  after a time to live, in seconds.
- Oracle: `../DESIGN.md` §8
- Verify: `bun test tests/cross-machine.test.ts` exits 0
- Status: DONE
- Evidence: `bun test tests/cross-machine.test.ts` → exit 0, "7 pass 0 fail 50 expect() calls" (written after the API-shape correction, so it exercises the spec shapes). Same-machine fork → exactly one POST /fork on the source server, target untouched, receipt names the deduped canonical address; cross-machine fork → source transcript read via the message endpoint, session created on the target with title "report-fork" and parentID = source session, transcript seeded by one queue delivery (both transcript lines present), source never modified, receipt says copy-by-prompt / not byte-identical; ephemeral forks schedule the drop at ttlSeconds×1000 and the fired drop issues DELETE on the target machine only (native ephemeral forks too); cluster_subagent on another machine passes the caller's session as parentID, never sends location, rejects a bare-string model with nothing sent and sends `{ model: { id, providerID, variant } }` when valid, and the cross-machine parent edge forms one global tree (child at depth 1).

### X6 — Per-member tokens

- Implements: R9
- Acceptance: an allowlist entry may be an IP with a token, so that members behind
  one shared address can be told apart. A request from that IP without the
  matching token is denied; with it, admitted.
- Oracle: `../DESIGN.md` §9, per-member tokens
- Verify: `bun test tests/admission.test.ts` exits 0
- Status: DONE
- Evidence: `bun test tests/admission.test.ts` → exit 0, "19 pass 0 fail 52 expect() calls" (the "per-member tokens (TODO X6)" block): an allow entry `{ ip, token }` (tokenEnv-resolved by the config loader) — a request from that IP without the matching token is denied ("per-member token required"), with it admitted, wrong token denied; either of a shared IP's tokens admits (members behind one address are told apart); the global join password also satisfies a tokened entry; untokened allow entries stay identity-only. Face-level proof in tests/admission-face.test.ts → exit 0, "6 pass 0 fail 28 expect() calls" (token rides the CLUSTER_TOKEN header, 401 without it, decision logged with ip/allowed/reason). The shared-IP multi-entry defect surfaced here first and was fixed in src/admission.ts (all matching entries' tokens are now consulted).

### X7 — Documentation and the whole gate

- Implements: documentation of everything above
- Acceptance: `README.md` states what this is, how to run it, which requirements
  are met, and what is not done. It documents that members are reached only over
  a tailnet, VPN, or TLS, how to run `opencode serve --hostname`, the admission
  matrix, and the open-mode tools-only caveat. Every item above has a final
  status and real evidence. `bun run verify` exits 0.
- Oracle: the code-quality-matrix, Markdown row
- Verify: `bun run verify` exits 0
- Status: DONE
- Evidence: `bun run verify` → exit 0 (2026-12-02, after the API-shape correction): `bun check` "✓ No type errors in 115 files", `bun test` "125 pass 0 fail, 517 expect() calls, 12 files", markdownlint "0 issues in 0 files". README.md documents what this is, how to run it (opencode serve --hostname, mars.json with env-named secrets, hub entry point, mcp add), the requirement table (R1–R12, Q4, Q6/Q7 with partials named), the admission matrix with the open-mode tools-only caveat, tailnet/VPN/TLS-only reachability, the copy-by-prompt fork note, the native parentID report-back semantics, and the NOT-verified list (blocked state, real machines, foreign parentID, TLS/NAT, SSE).

### X8 — Declared member platform and self-reported profile

- Implements: R13, R10
- Acceptance: every member in `mars.json` carries a required `platform` string
  (free-form and lower-case, e.g. `windows`, `wsl`, `cygwin`, `msys2`, `linux`);
  a member without one is a configuration error. The platform is never inferred
  from paths: a WSL or Cygwin instance looks POSIX while running on Windows. The
  hub also reads `GET /api/info` and `GET /api/config/shell` from each member
  and shows version, hostname, and shells as information only.
  `cluster_servers` lists platform, hostname, version, and shells per machine;
  every `cluster_sessions` entry shows `platform=`. `urls` is never shown.
- Oracle: `../DESIGN.md` §2 (R13) and §7
- Verify: `bun run verify` exits 0
- Status: DONE
- Evidence: `bun run verify` → exit 0: `bun check` "✓ No type errors in 115 files", `bun test` "140 pass 0 fail, 571 expect() calls, 13 files", markdownlint "0 issues in 0 files". `platform` is required on every member (missing → "platform is required … never infers it from paths"; non-lower-case rejected; free-form values incl. "windows"/"wsl"/"cygwin"/"msys2"/custom accepted; resolveMembers carries it onto the Member; a same-URL test pins that path shapes decide nothing). The fake serves `GET /api/info` (version/pid/hostname/urls/paths/capabilities) and `GET /api/config/shell` (bare array of {path,name,acceptable}); the hub's `cluster_servers` renders `platform=… hostname=… version=… shells=…` per machine and every `cluster_sessions` entry renders `platform=`; a test asserts the tunnel-looking default `urls` value never appears (not even the fragment "http" or "url"); a member with a broken shell endpoint still lists with health intact and a visible "profile unavailable … 500" note while the declared platform stays displayed.

### X8a — Safety fix: admission must be explicit off loopback

- Implements: R9 (hardening; found in round-two review)
- Acceptance: when `hub.hostname` is set to anything other than a loopback
  address (`127.0.0.1`, `localhost`, `::1`) and the config has no `admission`
  section, loading the config fails with a clear error and the hub refuses to
  start. Loopback binds (explicit or the default) without `admission` still
  start. An explicit `admission` section unlocks any hostname — even
  `{ "mode": "open", "password": "none" }`.
- Oracle: the round-two instruction; the admission-matrix default (`open`/`none`)
- Verify: `bun test tests/platform.test.ts` exits 0 (the "X8a" block)
- Status: DONE
- Evidence: `bun test tests/platform.test.ts` → exit 0, "15 pass 0 fail 54 expect() calls". Loopback without admission loads for unset hostname, `127.0.0.1`, `localhost`, and `::1`; non-loopback hostnames (`0.0.0.0`, `192.168.1.5`, `mars.tailnet`, `10.0.0.3`) without an admission section are rejected with a message naming the hostname, "not a loopback address", and the missing admission section; the same bind with an explicit open/none section loads; the exported `validateHubAdmission` is directly testable on hand-built configs. Enforced at the single load seam (`loadConfig` → `validateHubAdmission` in `src/config.ts`), so `main` and `runHub` inherit it.

### X8b — Fidelity fix: the fake rejects unknown delivery values

- Implements: test-oracle fidelity (found in round-two review)
- Acceptance: `tests/fake-opencode.ts` answers `POST /api/session/{id}/prompt`
  with an unknown `delivery` value — anything but `steer` or `queue`, e.g.
  `broadcast`, uppercase `STEER`, `queue` with a trailing space, or null —
  with HTTP 400 and records no delivery; `steer`, `queue`, and an omitted
  `delivery` still deliver.
- Oracle: the OpenAPI `delivery` enum (`"steer" | "queue"`)
- Verify: `bun test tests/platform.test.ts` exits 0 (the "X8b" block) and `bun test tests/client.test.ts` exits 0
- Status: DONE
- Evidence: `bun test tests/platform.test.ts` → exit 0 (X8b block: `broadcast`, uppercase `STEER`, `queue` with a trailing space, and null all yield OpenCodeError status 400 with zero recorded deliveries; `steer`, `queue`, omitted deliver 3 messages) and `bun test tests/client.test.ts` → exit 0, "13 pass 0 fail 49 expect() calls" (the fake's stricter prompt endpoint breaks no hub behavior). A hub regression that sends an unknown delivery value now fails loudly instead of silently riding steer.

### X8c — Cleanup: remove the unused `entry` variable in admission

- Implements: code hygiene (found in round-two review)
- Acceptance: `src/admission.ts` has no assigned-but-unused variable (`entry`);
  admission behavior is unchanged — the admission and admission-face suites
  pass with identical counts, and `bun check` reports no errors.
- Oracle: `bun check` + the unchanged admission suites
- Verify: `bun check` exits 0 and `bun test tests/admission.test.ts tests/admission-face.test.ts` exits 0
- Status: DONE
- Evidence: `bun check` → exit 0 ("✓ No type errors in 115 files"); `bun test tests/admission.test.ts` → exit 0, "19 pass 0 fail 52 expect() calls" (identical to round one); `bun test tests/admission-face.test.ts` → exit 0, "6 pass 0 fail 28 expect() calls" (identical to round one). The axis logic now computes the matching allow entries once (`matches`) and derives the token list from it; the dead `entry` assignment is gone.

### X9 — Harness-neutral split

Structure only: no behavior may change in this item, and it comes after X8 is
verified.

- Implements: the harness boundary of `../DESIGN.md` §5
- Acceptance: the layout, the `HarnessPort` verbs, and the rules in
  `../DESIGN.md` §5 under Harness boundary. Admission, declared platforms, the
  member registry, limits, and the tools are core and work only on neutral
  types; each member's OpenCode connection details live in that member's harness
  block. `tests/architecture.test.ts` fails when a file under `src/core/`
  imports from `src/harness/` and passes otherwise. The core tool tests run
  against an in-memory fake port with no HTTP. A port contract suite runs against
  the OpenCode adapter over the fake servers. The README explains how to add
  another harness.
- Oracle: `../DESIGN.md` §5 and milestone M3
- Verify: `bun run verify` exits 0, before and after
- Negative control (required, record both exit codes): add a harness import to
  one core file, confirm `tests/architecture.test.ts` fails, remove it, confirm
  it passes.
- Status: pending
- Evidence: —

### X10 — Discovery freshness

- Implements: R2 (a session created moments ago must be discoverable at once)
- Acceptance: the fleet in the registry is refreshed by a background poll, but no
  tool waits for it. A lookup that misses — an unknown caller, an unknown target,
  a `cluster_btw` source — refreshes the fleet once and is retried before it
  fails, and `cluster_sessions` refreshes before it answers. An unknown session
  still fails, and the error says a fresh discovery was tried.
- Oracle: live two-server run on 2026-12-02 — two sessions created moments
  earlier were invisible, and `cluster_whoami` failed for up to one poll interval
- Verify: `bun test tests/freshness.test.ts` exits 0
- Negative control (fail-to-pass): the same test file against the code without
  the fix → exit 1, 0 pass / 5 fail; with the fix → exit 0, 5 pass / 0 fail
- Status: DONE (2026-12-02)
- Evidence: `bun test tests/freshness.test.ts` → exit 0, 5 pass / 0 fail;
  `bun run verify` → exit 0, 145 pass / 0 fail across 14 files

### X11 — Native fork sends a JSON object body

- Implements: R7, R11
- Acceptance: `POST /api/session/{id}/fork` always carries a JSON object body. The
  real server answers 400 `Expected object` to an empty one. The fake mirrors
  that, so a hub that sends no body fails in tests as it would for real.
- Oracle: live two-server run on 2026-12-02 — HTTP 400 from a real OpenCode 2.4.3.
  An existing test had asserted the missing body (`toBeNull()`); its expectation
  was corrected.
- Verify: `bun test tests/live-regressions.test.ts` exits 0
- Negative control (fail-to-pass): code without the fix → exit 1; with the fix →
  exit 0
- Status: DONE (2026-12-02)
- Evidence: `bun test tests/live-regressions.test.ts` → exit 0; re-run against
  two real servers → "forked … via native fork", gone after its TTL

### X12 — `cluster_subagent` takes an optional task

- Implements: R7, the documented tool contract (create a session and hand it a
  task)
- Acceptance: with `task`, the task is queued to the new session in the caller's
  envelope; without it, nothing is queued; a task without the caller identity is
  refused before anything is created.
- Oracle: live two-server run on 2026-12-02 — a spawned child was never given work
- Verify: `bun test tests/live-regressions.test.ts` exits 0
- Status: DONE (2026-12-02)
- Evidence: `bun test tests/live-regressions.test.ts` → exit 0; re-run against
  two real servers → "task queued", the child replied, and so did a child
  spawned in the other direction

### Live evidence on 2026-12-02

Two real, private OpenCode 2.4.3 servers on one machine, this hub in front of
both as two members, after X10 to X12. Verified: `cluster_servers` for both
members; `cluster_whoami` immediately after session creation (0 s); queue, side
question, and steer across members, each with a reply; spawn with a task onto the
other member; a native fork and a cross-member fork, both dropped after their TTL.
Both servers shared one session store, so every session was listed under both
members, and `cluster_whoami` reported a session under the member that listed it
first.

## Not verifiable in this run

Record these as `NOT VERIFIED` in the README rather than claiming them:

- Behavior against real sessions or real second machines: the real server is
  read-only and only this machine is available, so only fakes exercise these
  paths.
- Whether `session.create` accepts a `parentID` belonging to a different server.
- Transport security (TLS, tailnet), address rotation, and NAT on a real network.
- The `blocked` session state, live title changes, and event-stream discovery.

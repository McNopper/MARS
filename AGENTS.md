# AGENTS.md

The working contract for AI coding agents in this repository. Read it before
changing anything.

## What this is

MARS (Multi Agent Runtime System) lets OpenCode agents in different sessions
discover each other and exchange messages. It is one product with two
components: local agent communication, which is sufficient on its own, and a
cluster add-on that builds on it. The design is in `docs/DESIGN.md`; read the
part your task touches before you start.

## Where things are

| Path | What lives there |
| --- | --- |
| `docs/DESIGN.md` | the design: requirements, architecture, decisions, and what is not built |
| `src/core/` | harness-neutral MARS: addresses, envelope, registry, scope, limits, admission, display text, session names, config, tools, MCP face, hub |
| `src/harness/opencode/` | the only code that knows OpenCode: the HTTP client, the adapter, caller identity, connection config |
| `src/local/hub.ts`, `src/cluster/hub.ts` | the two hubs: composition roots and commands |
| `tests/` | unit tests, an in-memory port, a fake OpenCode server, a port contract suite, the import-direction test |
| `docs/VERIFICATION.md` | what is verified, and how |
| `docs/history/` | verification records of the two earlier implementations |

The code is one base. The core is harness-neutral: `src/core/` imports nothing
from `src/harness/`, `src/local/`, or `src/cluster/`, and `src/local/` never
imports `src/cluster/`. `tests/import-direction.test.ts` enforces this; keep it
green when you add a file. Everything OpenCode-specific sits behind the port in
`src/core/port.ts`; another harness is added by writing an adapter, not by
changing the core.

## Hard rules

1. **Install nothing.** Never run `bun install`, `bun add`, `npm install`,
   `npx`, or `bunx`, and never add dependencies to a `package.json`. The project
   has zero third-party packages on purpose. Use relative TypeScript imports,
   web-standard globals, `Bun.serve`, and `bun:test`. Need another platform API
   or matcher? Add a small, accurate declaration to the `src/types/` shim files
   of the component. Never install types.
2. **The owner's OpenCode server is read-only.** Call it only with
   `opencode api get ...`. Never send a POST, PUT, PATCH, or DELETE to it, never
   run `opencode run` against it, and never change its MCP or plugin
   configuration. Real sessions on it are running the owner's work. Every
   mutating behavior is tested in `tests/`: the tools against an in-memory
   port, the OpenCode adapter against the fake OpenCode server.
3. **Tests stay local.** Start servers on `127.0.0.1` with port `0` only. No test
   may reach the internet or a real hostname. Stop every server you start, in a
   `finally` block.
4. **No secrets in files or output.** Configuration names environment variables.
   Never write a real password or token into a file, and never print one.
5. **Leave git alone unless asked.** No commits, pushes, branches, stashes, or
   history rewrites unless the owner asks for that specific action. Never
   force-push on your own.

## Verify before you claim

- `bun run verify`, run at the repository root, is the gate: type check,
  tests, Markdown lint, ESLint, and the Prettier format check. It must exit 0.
- No tests is not green. `bun test` with zero test files exits 1; keep it that
  way.
- A behavior change ships with a test that can fail. Break the behavior on
  purpose once, confirm the test goes red, restore it, and record both exit
  codes.
- "Done" means a command exited 0. Anything else is partial, blocked, or not
  verified, with the reason stated.
- ESLint with typescript-eslint and Prettier run in the gate, installed globally
  like the Markdown linter. Prettier formats the code and configuration files
  and leaves Markdown to the Markdown linter; run `prettier --write .` before you
  claim done. dependency-cruiser confirms the import rules on request. Semgrep
  runs by hand in WSL, not in the gate: `semgrep scan --config p/default
  --metrics off`, and the same with `p/javascript` and `p/typescript`. The
  Markdown reference check, `check-docs-refs`, runs by hand with `--strict`
  before a commit; `docs/history/` is exempt from it by
  `.check-docs-refs.toml`. The `check-arch` skill does not work on TypeScript.
  Say so when a check did not run; never imply that it did. The gate's output
  carries no warning and no error: a logged line from a test is captured and
  asserted there, never left in the output.

## The published API is the oracle

The fake OpenCode servers in the tests mirror the published OpenAPI
specification, <https://opencode.ai/docs/openapi.json>, not the hub's code. When
the hub and the fake disagree about a request or response shape, the hub is
wrong. Look the shape up in the specification (fetching it is read-only). Never
invent one, and never change a fake to match a bug in the hub.

## Design rules that are not yours to change

These are decided and recorded in `docs/DESIGN.md`. If a task seems to need one of
them broken, stop and ask.

- **One session per call.** No tool takes a list of targets and there is no
  broadcast. Reaching many agents is a loop the caller performs.
- **A mailbox, not channels.** A message is one delivery into a session's inbox.
  There are no conversation objects, nothing stays open, and the hub keeps no
  message store.
- **Platforms are declared, never inferred.** Every member configuration carries
  a required platform string. A WSL or Cygwin instance looks POSIX by its paths
  while running on Windows, so no detection can tell them apart.
- **Volume is bounded, not topology.** Budgets and rate limits bound chatter. A
  hop count is metadata only and never causes a refusal, because a ring of
  messages can be wanted.
- **Tool names follow OpenCode.** A tool is named `cluster_` plus the OpenCode
  name of what it extends. Only a genuinely new concept gets a descriptive name.
- **One dependency direction.** The cluster depends on the local component, the
  local component on the core, and OpenCode-specific code sits behind a single
  adapter that nothing else imports.
- **A caller is a session of its own machine.** The session ID in a request is
  a claim; the hub binds it to the address the request came from, and every
  tool but the two listings needs it.
- **A session carries its own name.** The hub records a bound name in the
  session's `metadata` and honors it only with the session's own suffix; the
  hub keeps no state of its own.
- **Governed by the design.** New requirements go into `docs/DESIGN.md` first,
  and what is not built yet into its "Not built" section.

## Facts verified on this setup

- OpenCode's MCP client sends the calling session's ID in a tool call as
  `_meta["ai.opencode/sessionID"]` (verified on OpenCode 2.4.3).
- `PATCH /api/session/{id}` with a `metadata` object replaces the whole object
  and answers 204 (verified on a private server, 2026-12-02). A partial object
  drops every key it lacks, so the hub writes the merged whole.
- `GET /api/session` returns one page of a server's sessions, across all
  directories: the newest 50 unless `limit` says otherwise, with a `cursor.next`
  for the rest (verified read-only on 2026-12-02). The hub follows the cursors;
  the message list pages the same way.
- Installed globally on this setup, and the only tools the gate relies on:
  `markdownlint-cli2`, ESLint with typescript-eslint, Prettier. Also installed:
  dependency-cruiser, `actionlint`, and Semgrep in WSL. The repository has none of them
  as a dependency.
- `markdownlint-cli2` reads `.markdownlint.yaml` from the working directory.
  Do not rely on its `-c` option: it did not apply the config here.
- Bun's type checker does not follow imports across packages through `tsconfig`
  paths, so a multi-package layout breaks the gate under the no-install rule.
- Bun fetches a missing package from the registry unless `bunfig.toml` disables
  it. Every component carries that file; keep it.

## Live tests

If a task needs a real OpenCode server, start a private one yourself: run
`opencode serve` on its own port with a throwaway password, in a scratch
directory; use only sessions you created; stop it afterwards. Never point a hub
at the owner's shared service for a test that sends messages. A hub can address
every session of its member.

- Give every session you create an explicit, inexpensive model
  (`model: { providerID, id }`). A test session never runs on the server's
  default.
- Two servers share one session store unless each runs with its own scratch
  `XDG_DATA_HOME`. Use separate stores when a test stands in for two machines.
- Nothing personal goes into the repository: no user names, paths, host names,
  session IDs, or model and provider choices from the machine you work on.

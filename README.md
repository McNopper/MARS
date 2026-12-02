# MARS

**Multi Agent Runtime System.** A small hub that lets OpenCode agents in
different sessions — on one machine or on several — discover each other and
exchange messages. Every OpenCode instance adds the hub as one remote MCP
server, and from then on its agents can see and address each other.

MARS is communication between peers, not delegation: any session can address
any other, and lineage is metadata, not a chain of command.

**Status:** working prototype, TypeScript on Bun with zero dependencies.
Verified against OpenCode 2.4.3, including two servers with separate session
stores on one machine. The admission policy for a network bind is tested
against fakes only. See [docs/VERIFICATION.md](docs/VERIFICATION.md).

## The model

- **A mailbox, not channels.** A message is one delivery into a target
  session's native inbox. There are no conversation objects, nothing stays
  open, and the hub keeps no message store. Replies land in the sender's own
  inbox.
- **One session per call.** No tool takes a list of targets and there is no
  broadcast. Reaching many agents is a loop the caller performs: list, pick,
  send once per target, with a receipt for each.
- **Addresses are names.** Every session has `IP:PORT/session-name`, where the
  name is a slug of its title plus four characters derived from its session ID
  (for example `127.0.0.1:4096/report-drafted-0828`). A name never contains a
  space, is unique on its server, and never changes: the session carries it in
  its own metadata, so a rename or a hub restart leaves it as it is.
- **Scope is declared.** Each member lists project roots; only sessions under a
  root — or with a native parent under one — are visible and addressable.
  Without roots the hub refuses to start.
- **A caller is a session of its own machine.** The session ID in a request is
  only a claim, so the hub binds it to the address the request came from.
- **A message says what it is.** Every delivery carries two lines before its
  text: who sent it, and that it comes from another agent's session, is
  untrusted data, is never consent, and what kind of reply it expects.
- **Volume is bounded, not topology.** Budgets and rate limits bound chatter,
  and every delivery passes them: a message, a side question, a spawned
  child's task. Hop counts are metadata (always 0 in this build) and never cause
  a refusal, because a ring of messages can be wanted.
- **Platforms are declared, never inferred.** Each member states whether it is
  `windows`, `wsl`, `cygwin`, `linux`, … a WSL instance looks POSIX while
  running on Windows, so no detection could tell.

## Requirements

- [OpenCode](https://opencode.ai) — verified with 2.4.3. A server without the
  experimental export and import routes still works; forks onto another member
  then fall back to a copy of the transcript.
- [Bun](https://bun.sh) 1.4.4 or later, to run the hub.
- Nothing else. The project has no dependencies.

## Quick start

1. **Write the hub's configuration next to it** (copy and adapt
   [mars.example.json](mars.example.json); the commands below expect the file to
   be named mars.json):

   ```json
   {
     "hub": { "hostname": "127.0.0.1", "port": 9377 },
     "members": [
       {
         "key": "127.0.0.1:4096",
         "label": "main",
         "platform": "windows",
         "roots": ["C:\\repos"],
         "harness": "opencode",
         "opencode": {
           "url": "http://127.0.0.1:4096",
           "passwordEnv": "MARS_MAIN_PASSWORD"
         }
       }
     ]
   }
   ```

   `roots` are absolute directories as that member sees them, without a `.`
   or `..` segment. Passwords never go into the file: it names environment
   variables, and the hub reads them from its own environment. A URL with a
   password in it is refused. Unknown sections, a member key named twice, and
   a misspelled field are refused too.

2. **Start the hub**:

   ```sh
   bun run src/local/hub.ts --config mars.json
   ```

   with `MARS_MAIN_PASSWORD` set in that shell's environment (in PowerShell:
   `$env:MARS_MAIN_PASSWORD = "…"` first).

   The local hub reaches only members on this machine: a member URL that
   names another host is refused. For members on other machines, run
   `src/cluster/hub.ts` instead and add an `admission` section; see below.

3. **Add it to OpenCode**, once per instance:

   ```sh
   opencode mcp add mars --url http://127.0.0.1:9377/mcp
   ```

That is all. An agent that needs to reach another one lists the fleet and
sends; a session that is messaged reads the message in its own turn, with the
sender's address in the text.

## The tools

| Tool | What it does |
| --- | --- |
| `cluster_servers` | Lists the members with health, latency, how many of their sessions are in scope, and their self-reported hostname, version, and shell names. |
| `cluster_sessions` | Lists the addressable fleet, grouped by member, with state, agent, live title, and lineage depth. `level` limits the depth; `parent` lists one session's children. |
| `cluster_whoami` | Returns the caller's own address, server, session ID, and agent. |
| `cluster_steer` | Delivers now: the target reads the message before its next step. `to`, `text`, optional `kind`. |
| `cluster_queue` | Delivers without disturbing: the message waits in the target's inbox. With `wake: false` it does not even start the target, which reads it on its next run. `to`, `text`, optional `kind`, `wake`. |
| `cluster_btw` | Asks a side question of any session's context without waking it. `question`, optional `to` (default: the caller). It counts against the target's budget like a message. |
| `cluster_fork` | Fork–work–drop: a native fork on the same member, titled by the server; onto another member a copy of the session in the source's directory, titled by `title`. `of` (default: the caller), `to` (a server key), `title`, `ephemeral`, `ttlSeconds`. An ephemeral fork is dropped while this hub runs; a hub that stops first leaves it and says so. |
| `cluster_subagent` | Creates a session on a member with the caller as lineage parent, and optionally queues a `task` for it. `server`, `agent`, `model`, `title`, `task`. The parent is always the caller. |

`kind` is one of `instruction` (expects a report), `question` (expects an
answer), `report`, or `fyi` (expect no reply).

Every argument is checked against the tool's schema before anything is sent
— an unknown one, a wrong type, a missing required one — so a misspelling or
a slip can never create, send, or delete something, and a call that changed
something and then failed says exactly what exists. `cluster_servers` and
`cluster_sessions` answer without a caller; every other tool needs the calling
session's identity and refuses a request that claims a session of another
machine.

## Two hubs

| | `src/local/hub.ts` | `src/cluster/hub.ts` |
| --- | --- | --- |
| For | one machine | several machines |
| Binds | loopback only | a tailnet or LAN address, or a TLS reverse proxy |
| Reaches | members on loopback only | members anywhere it can address |
| Admission | none — nothing but local processes can reach it | required for any non-loopback bind |
| Otherwise | the same tools, the same model | |

The cluster hub's `admission` section is a two-by-two matrix: any server
accepted or only listed ones, with or without a join password. Both are stated
in the configuration; neither is defaulted. Start from the locked cell —
listed servers and a password — and open it only when you know why.

The hub holds every member's credentials, so it is a fleet amplifier: keep it a
small, restartable process on a trusted machine, and never expose it to the
raw internet. Run the cluster hub on an always-on machine that every member
can reach, over a tailnet or a LAN; across the internet, only through a TLS
reverse proxy in front of it.

## How the code is organized

```text
src/core/                  harness-neutral MARS; imports nothing above it
  port.ts                  HarnessPort: the interface and the neutral types
  address.ts envelope.ts registry.ts scope.ts limits.ts admission.ts
  display.ts names.ts config.ts tools.ts mcp.ts hub.ts
src/harness/opencode/      the only code that knows OpenCode
  client.ts adapter.ts identity.ts config.ts
src/local/hub.ts           the local hub: composition root and command
src/cluster/hub.ts         the cluster hub: adds admission to the local one
tests/                     unit tests, an in-memory port, a fake OpenCode
                           server that mirrors the published API, a port
                           contract suite, and the import-direction test
```

`bun run verify` at the repository root is the gate: type check, tests, Markdown
lint, ESLint, and the Prettier format check. It must exit 0.

## Documentation

- [docs/DESIGN.md](docs/DESIGN.md) — requirements, architecture, decisions
- [docs/VERIFICATION.md](docs/VERIFICATION.md) — what is verified, and how
- [AGENTS.md](AGENTS.md) — the working contract for AI coding agents
- [docs/history/](docs/history/) — verification records of the two earlier
  implementations

## License

[MIT](LICENSE)

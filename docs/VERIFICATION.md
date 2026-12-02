# Verification

What is verified in this repository, how, and what is not. "Done" means a
command exited 0. Anything else is partial, blocked, or not verified, with the
reason stated.

## The gate

`bun run verify`, run at the repository root, must exit 0. It runs the type
check (`bun check`), the tests (`bun test`), the Markdown lint, ESLint with
typescript-eslint, and the format check of Prettier. The three tools are
installed globally, as on CI.
CI runs the same command on Ubuntu and on Windows (`.github/workflows/ci.yml`).

A test run with zero test files is not green: `bun test` exits 1 for it, and
that stays.

## A behavior ships with a test that can fail

Every behavior change is proven the same way. Its test is written first and run
against the unfixed code, where it must go red for the intended reason; then
the fix goes in and the test goes green. Both exit codes are recorded.

For a restructure, each behavior is removed once on purpose — a targeted
mutation of one line — and the tests that pin it must go red; then the
original is restored and checked byte-identical. The records of the two
earlier implementations are in [history/](history/); the table below is the
record for the converged code base. For the review round, every fix was
broken once by a targeted mutation of one or two lines and restored
byte-identical: 42 proofs, each red with the mutation and green after the
restore, with both exit codes recorded.

## Levels

| Level | Against | Tests |
| --- | --- | --- |
| Pure logic | nothing: no I/O | `address`, `address-names`, `envelope`, `registry`, `scope`, `limits`, `admission`, `display` |
| The tools | an in-memory port, no HTTP | `tools`, `delivery`, `scope`, `strict-arguments`, `cross-machine`, `limits`, `partial-failure`, `names` over `fake-port.ts` |
| The OpenCode adapter | a fake server that mirrors the published API, its paging and record shapes included | `adapter`, `platform` over `fake-opencode.ts` |
| The port contract | one suite, run against the in-memory port and against the adapter | `port-contract` |
| The whole hub | the MCP face and the fake server | `mcp`, `cluster-hub`, `freshness`, `config`, `admission-face`, `identity`, `identity-binding`, `lifecycle`, `local-hub`, `live-regressions`, `display`, `names` |
| The structure | every import under `src/` | `import-direction` |
| The example | `mars.example.json` | `example-config` |

The fake server mirrors what real servers do, not what the hub happens to send.
When the hub and the fake disagree, the hub is wrong: the shapes come from the
published OpenAPI specification and from what was observed on real servers.

## Proven by a planted violation

| Rule | Violation planted once | Tests that went red |
| --- | --- | --- |
| Import direction | core imports the harness; core imports local; local imports cluster by a dynamic import; the harness imports local | `import-direction`: 4 of 4 |
| Strict arguments | the dispatcher without its check | `strict-arguments`: 4 |
| Scope | the scope filter switched off; the loader without roots; the handlers without counts and hints | `scope`: 6, 3, and 3 |
| The envelope | the second line removed; the tool missing from the reply clause | `envelope` and `tools`: 6; `envelope`: 2 |
| Quiet delivery | `wake` ignored | `delivery`: 2 |
| Idempotent delivery | no message ID on the wire | `delivery`: 2 |
| Cross-member lineage | the native `parentID` sent again, which a server answers with 404 | `cross-machine`: 3 |
| The fork copy | import never used; the directory not checked; message IDs not remapped; a refused import an error again | `cross-machine`: 3, 1, 2, and 1 |
| The example config | a member without its harness; a member without roots | `example-config`: 3 of 3, twice |
| Tests bind port 0 only | the default port held by another listener while the suite runs, with the old fixed-port test restored once | the whole suite passes while the port is held; the restored test alone goes red |
| Caller identity | the claimed session no longer bound to the connection; the identity check of `cluster_btw` removed | `identity-binding`: 5; `limits`: 1 |
| Scope | a dot segment compared again; a lineage edge in metadata followed again; a UNC root stripped of its `//` | `scope`: 1, 1, and 1 |
| Typed arguments | the type check removed | `strict-arguments`: 5 |
| Pagination | one page only | `adapter`: 2 |
| Deadlines | no deadline on a request; the body read outside the request's error boundary | `adapter`: 1; `port-contract`: 1 |
| The fork fallback | the lookup after a failed import removed; a 5xx fallen back from; the seed woken; the rollback of an unseeded copy removed | `cross-machine`: 1, 1, and 1; `partial-failure`: 1 |
| Honest receipts | a failed task delivery thrown instead of reported | `partial-failure`: 1 |
| Rated deliveries | the limiter bypassed for a side question, a task, and a seed | `limits`: 1, 1, and 1 |
| Bounded work | the sweep removed; the admission log unbounded; poll ticks queued; drop timers left running at stop | `limits`: 1; `identity-binding`: 1; `freshness`: 1; `lifecycle`: 1 |
| Configuration | the root allowlist, the duplicate-key check, the user-info check, and the local hub's loopback check, each removed once | `local-hub`: 1, 1, 1, and 1 |
| Display | a title shown raw; a member's answer stringified into an error | `display`: 1 and 1 |
| The spawn arguments | `parentID` back as an argument; a cross-member child without a directory | `cross-machine`: 1 and 1 |
| Names | a carried name ignored; the suffix check removed; no write; a session outside the scope written; the merge dropped; the last failure not logged; the hub not recording after a refresh; the update sent as a POST | `names`: 1, 1, 1, 1, 1, 1, and 1; `port-contract`: 1 |
| Admission defaults | the check for both axes removed | `local-hub`: 1 |
| Quiet tests | the start-up line printed under the test runner | `local-hub`: 1 |

## Independent review

An independent review of the whole code base, by a second model in a fresh
session, reported 19 defects and verified the gate and six of the planted
violations by itself. Each defect was fixed with a test that fails without the
fix (the lower rows of the table above) or, where the fix was an owner's
decision, decided afterwards and recorded under Decisions: a session carries
its own name. The documentation was then read against the code, and a claim
for something that is not built was removed or marked so.

## Static analysis

Semgrep, run by hand in WSL with the default, the JavaScript, and the TypeScript
rulesets, reports no findings. Its first run found five issues in configuration:
four actions pinned only to a mutable tag in the workflows, and no minimum
release age in `bunfig.toml`. Both were fixed, and repeat runs found nothing,
the last one after the review fixes over 79 files, tests included (the tool
skips test directories by default; an empty ignore file lifted that for one
run). dependency-cruiser and `actionlint`, also run by hand, report nothing.
So does the Markdown reference check, `check-docs-refs`, in its strict mode;
`docs/history/` is exempt from it by `.check-docs-refs.toml`, because its
records name the files of implementations that no longer exist. None of the
four is part of the gate.

## Continuous integration

The same `bun run verify` passed on GitHub Actions on `ubuntu-latest` and on
`windows-latest` for the published commit; the runs are under "Actions" of the
repository. The on-request dependency-cruiser workflow (`lint-extra.yml`) ran
once on GitHub and passed. The actions are pinned to commit hashes, so a
repointed tag cannot change what runs.

## Verified live

Against OpenCode 2.4.3 on 2026-12-02, with private servers only: throwaway
passwords, scratch sessions on an inexpensive model, nothing in a shared
session store read or written, and everything stopped afterwards. Two servers,
each on its own scratch data directory so that they have separate session
stores, are the stand-in for two machines on one host. The run was repeated
after the fixes of the independent review, with the same observations; every
tool call in it went through the typed-argument check, the identity binding,
the limiter, and the paged session list.

| Behavior | What was observed |
| --- | --- |
| Caller identity | `params._meta["ai.opencode/sessionID"]` in a real tools/call names the calling session |
| Addresses | a slug plus suffix under the right member; `cluster_whoami` answers at once after a session is created |
| Scope | `cluster_servers` reports how many sessions are in scope |
| Quiet delivery | `wake: false` leaves the message in the inbox, the target inactive, its transcript unchanged; the next ordinary queue delivers it, and a side question is answered from the parked note |
| Messaging | a queue across members, and a reply back |
| Cross-member spawn | no 404; the lineage recorded in the child's metadata; the child answers its task |
| Fork copy | every record of the source in the copy, fresh session and message IDs, the lineage intact, the source's directory; a second copy of the same source succeeds; an ephemeral copy is dropped after its TTL |
| Platform facts the hub relies on | `resume: false`; the idempotent `id`; a `parentID` from another store is rejected with 404; `metadata` given to `create` is returned; export and import; a store holds each message ID once |
| Metadata update | PATCH on /api/session/{id} with a `metadata` object replaced the whole object, a partial one dropped the other keys, and the answer was 204; observed on a private server with a scratch store, stopped and removed afterwards |
| Pagination | read-only, through `opencode api get`: `GET /api/session?limit=3` and `?limit=500` each answered one page with a `cursor.next`, and no `limit` answered the newest 50; the hub had been reading one page as the whole server |
| Names | after the hub started, each session it had listed carried `mars.name` in its `metadata`, and a spawned child and a fork copy carried theirs next to the lineage edge the hub had recorded at creation |

Earlier runs on two servers that shared one session store verified the native
fork and cross-member messaging. The hub lists a session once when two members
report it.

## Not verified

- Real second machines: network paths, tailnet or TLS transport, address
  rotation, NAT.
- The admission policy against real peers; it is tested against fakes only.
- The `check-arch` skill does not work on TypeScript; it reads only C and
  C++ includes.

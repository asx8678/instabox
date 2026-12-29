# Reflex, Instabox and Pi Fabric: what actually runs where

**Decision after testing:** keep Reflex as the machine manager. If this must work in both the Pi UI and `pi-fabric -p`/RPC, start with ordinary Pi extension tools. A Fabric event provider alone worked in the full Pi runtime but was absent in the headless daemon. If only the full Pi runtime matters, `instabox.*` remains a good interface. Neither approach automatically makes an Instabox a tracked Fabric child.

This supplements the [feature map](INSTABOX-GROUND-TRUTH.md) and [lifecycle decision](INSTABOX-DECISION.md). The examples below are temporary test fixtures or proposals, **not installed commands or a shipped extension**.

**Evidence.** `R` = `monotykamary/reflex` at `847cec37` (0.1.379); `C` = `R/helpers/src/cli`; `A` = `R/app/Sources/Reflex`; `F` = `fabric-runtime/pi-fabric` at `961a20df` (0.154.5). Tested with the installed Reflex helper, Fabric 0.154.5, matching Pi worker SDK 1.12.0, Node 26.15.0 and Bun 1.5.0. Provider-specific defaults below are from **local help** for Instabox `0.8.957+32e23e6c3f` and hc `0.1.23`, not a live account or a promise about other versions. Neither source tree was edited.

## 1. Three jobs that look like “run on Instabox”

| Desired outcome | Who creates and owns the work? | What counts as success? |
|---|---|---|
| Give a Pi session machine controls | A local extension invokes `reflex` on the controller. Reflex owns the alias and directs Instabox and hc. | Correct machine, cloud state, connectivity and any requested provisioning verified independently. |
| Start or move a Pi session onto the box | Reflex creates an hc terminal; Pi and its extensions now execute **on the box**. The app coordinates a move through Home. | The expected harness, profile, project and session appear on the destination. A terminal ID or a move acknowledgment is not enough. |
| Delegate work and await it from the Mac | A Fabric runner on the Mac would have to track the remote job and report its result back. | A run ID with attachment, progress, result and confirmed stop semantics. Reflex does not supply this Fabric contract merely by starting a terminal. |

```text
Controlling Mac                                      Instabox
Pi extension → reflex-helper cli → instabox          provider allocates disk + VM
                                → hc machine add  →  remote hc over SSH / Reflex Link
Reflex app   ↔ reflex-helper supervise               machine clock, probes, session inventory
             → reflexd → hc terminal.run          →  reflex profile run → pi or pi-fabric
                                                              └─ tools run here now
```

Keep these identifiers separate: provider machine ID (`m_…`), Reflex/hc alias, hc terminal address, Pi profile plus session ID or path, headless daemon conversation ID, Fabric run ID, Git branch plus tip. None can be substituted for all the others. In particular, an alias is not proof of ownership and an existing Pi session ID is not proof that a cloud job is still running.

## 2. Pi Fabric has two different extension paths

### What worked in the offline test

A disposable extension registered a Fabric provider using the v1 registration/discovery events **and** an ordinary `pi.registerTool` named `instabox_list`. Both called the same real `reflex-helper cli machine ls` against a temporary Reflex data directory containing one synthetic record, `source`. The test daemon also received a separate explicit `grantedbox` provider as a positive control.

| Call or condition | Full Pi Fabric runtime | Headless daemon, full code mode |
|---|---|---|
| `instabox.list({prefix:"so"})` via events | Returned `["source"]`; one discovery callback. | `typeof instabox` was `undefined`; no discovery callback despite the loaded extension. |
| Lookup by reference | `tools.call({ref:"instabox.list",args:{}})` worked. | `fabric.tools.call({ref:"instabox.list",args:{}})` reported **provider not granted**. |
| Same ordinary Pi tool | `extensions.instabox_list({})` returned an envelope with `text`, `content`, `details`, `isError` and `source`. | `tools.instabox_list({})` returned the tool's text. Disabling Pi extensions removed it from the default tool set. |
| Server-supplied provider | Not needed. | `grantedbox.list({})` returned `["source"]` via `FabricDaemonServer.start({providers: …})`. |
| Invalid field / explicit deny / ask without UI | All three stopped before calling Rust. After withdrawal the generated global was gone. | Not the same policy or declaration system; do not infer these checks from the Pi test. |

These are **different runtimes**, not merely different spellings of the same tool. The full-runtime fixture used the installed `FabricRuntimeState`, real compiler and catalog, a stub Pi context/event bus and capture runner. The daemon test used the installed server/client, an in-process shard, the actual extension bridge and a scripted offline Pi model. It did not test package installation or launch the desktop UI.

### Why the calls differ

- **`pi` with the extension or interactive `pi-fabric`:** a bare TTY normally uses a shared interactive UI host; `--isolated` uses an in-process interactive host. The full runtime listens for provider registration and emits discovery at initialization. It generates guest declarations from descriptors, resolves calls, authorizes, prepares and validates inputs, requests approval, checks conflicting effects, then invokes. Keep discovery and argument preparation free of cloud effects: they can run before approval. Provider global results are declared `Promise<any>`; decode them explicitly.
- **Normal `pi-fabric -p`, `--mode json`, `--mode rpc` or non-TTY route:** the CLI talks to a sharded `pi-durable` daemon. The shard constructs `createFabricExtension` with `pi`, `mesh`, `state`, `agents` and explicitly granted providers. It separately bridges eligible Pi extensions and their tools. Pi's `registerProvider` registers a **model** provider, not a Fabric action namespace. A `pi.events` listener does not add a grant to the daemon. Full code mode exposes `fabric_exec` to the model and keeps eligible tools callable underneath it. Passthrough commands, `--compat-pi` and some unknown Pi-specific options can take a different CLI route.
- **Practical choice:** for both hosts, implement one Pi tool per operation with a small shared Rust command adapter. Start with `instabox_list`, `instabox_state`, `instabox_doctor` and `instabox_template_status`. Use a stable, bounded result and test both projections. If a typed `instabox.*` namespace is important in the UI, add a provider facade there. A matching namespace in an embedded daemon needs its own explicit provider grant. Do not expose a second route around the same authorization decision.
- **Approval is host-specific.** Ordinary captured tools default to `execute` unless configured; `extensions.instabox_list` and `instabox.list` are different action refs. The daemon has separate write and approval rules. Noninteractive print cannot answer an interactive prompt and declines it; RPC has explicit approval messages. Do not make a billable or destructive action depend solely on a risk label, tool name, or model-provided `confirmed: true`.

Sources: `F/src/cli/index.ts:103–169`, `src/cli/headless.ts:39–83,138–151,210–221,373,560`, `src/extension.ts:338–360`, `src/fabric-runtime-state.ts:1325–1334,1714–1752`, `src/core/action-registry.ts:1113–1220`, `src/runtime/dynamic-guest-types.ts:348–376`, `src/capture/catalog.ts:58–102`, `src/providers/captured-tools-provider.ts:233–258,282–345`, `src/config.ts:729–734`, `src/daemon/shard.ts:650–690,876–903,958–966`, `src/daemon/server.ts:109–120,1075–1116`, `src/daemon/policy-extension.ts:24,174–221`, `src/durable-extension.ts:33–73,351–363`. Fixture models: `F/tests/provider-globals-runtime.test.ts:36–135`, `tests/daemon-pi-extension-bridge.test.ts:320–461`.

## 3. What Reflex does before a remote agent can work

1. **Allocate.** `machine new --provider instabox` constructs `instabox create --json`, normally with `--auto-suspend 15m`, metadata, a generated or chosen display name and optional size/snapshot. It may retry without the idle flag for `spec_not_allowed` in stdout. `--template` reads the local snapshot field and overrides `--from` if both were supplied; a front end should reject that combination. A user-selected alias and cloud display name can differ when names are generated.
2. **Register.** The helper persists the ID and source in `$REFLEX_DATA/boat/machines/<alias>` before calling `hc machine add --via … --name … --temp --install --json`. The underlying command is `instabox ssh ID --`, optionally via `reflex-stream`. hc needs a noninteractive, byte-preserving command. `--temp` is a label, not auto-deletion. Four failed add attempts trigger conditional cleanup; a later connection timeout is a different failure. Avoid treating either as proof that nothing exists.
3. **Provision.** After connection, the clock write is best effort. Optional Link pairing may replace the route and reconnect. Remote skill/helper installation may warn rather than fail; mesh sync is best effort. `--no-link` does not disable these other steps. Remote skill installation copies Reflex instructions and helpers, not the full Pi Fabric environment.
4. **Prepare the project.** The app's `@instabox` path requires a template to exist, allocates, syncs the project, invokes the separate login-transfer operation, maps the working directory, refreshes machines and dispatches. **`reflex run --bg --on BOX …` does not do any of that setup.** The mock recorded `hc run --no-notify --bg --on … --cwd … --label reflex.feed=1 --label reflex.kind=pi-fabric -- reflex profile run pi-fabric[work] --session demo`.
5. **Check actual execution.** `machine ls` is local ownership data; `machine state` is normalized provider information; `hc machine ls --json` is connection information. None establishes that Pi Fabric can launch or that its extensions loaded. An unreachable provider host can be normalized from `running` to `error`. Verify the binary, profile, cwd, package load and expected tool from the target environment, not just on the Mac.

At minimum a proposed receipt should separate `providerId`, `alias`, `allocation`, `registration`, `connected`, `clock`, `link`, `helper`, `project`, `terminal`, `warnings` and `cleanup`. Mark unobserved phases **unknown**, not successful. `machine rm` can warn on provider failure, delete the local row and still exit zero. Do not infer deletion from an absent row.

Sources: `C/machine.rs:169–180,246–306,352–406,412–570`, `C/machine/lifecycle.rs:65–112`, `C/setup.rs:287–365`, `C/profile.rs:320–398`, `A/CommandBar.swift:1144–1187`, `hc machine add --help`.

## 4. Why environment and template checks must be stronger

### A package, a binary and a window are different things

On this machine `pi` resolved on the test shell's PATH. `pi-fabric` did **not**; `~/.pi/agent/npm/node_modules/.bin/pi-fabric --version` returned `0.154.5`. This is a local observation, not proof the app or remote login shell has the same PATH. Reflex launches the named harness. A package visible to `pi list` does not prove `pi-fabric` is a runnable command. The current Fabric package requires Node ≥24. Validate the chosen entry point and architecture in the target login environment; `pi` with the extension is distinct from the standalone CLI.

Named `pi` and `pi-fabric` profiles use separate `~/.reflex/profiles/<harness>/<profile>/<harness>` roots via `PI_CODING_AGENT_DIR`. Reflex links selected common files and directories such as settings, `fabric.json`, extensions, skills and npm, not the whole default agent directory. Check the actual profile, not just `~/.pi/agent`.

The app daemon sets `PI_FABRIC_WINDOW_ENV=HC_*,HERDR_*,REFLEX_*,PI_CLIPBOARD_OSC52` for `pi-fabric`. The CLI `reflex run` argv did not set that override itself. A shared UI host uses async-local window scopes; hc and Reflex variables are **not** in its built-in list. In a three-window simulation, two opting in gave child processes their respective `w1/data-w1` and `w2/data-w2`; an unlisted third window had no scoped hc ID and inherited the synthetic host's values. Host-wide coverage can also mask absent values.

**Integration rule:** read `getWindowEnv()` from `pi-fabric/window` at invocation time. `undefined` means outside the shared UI host; an object without the needed identity is not equivalent. Check the terminal/socket pair for terminal-specific work and the expected data root for machine operations. Fail closed on ambiguity; do not save the first window's environment in a singleton. Do not assume an explicitly supplied `env` receives automatic per-window correction.

Sources: `R/daemon/native/src/terminal.rs:981–1016`, `C/profile.rs:157–191,320–398`, `C/profile/files.rs:239–279`, `A/Daemon.swift:140–171`, `F/package.json:7–10,145–151`, `F/src/cli/host/window-scope.ts:11–67,152–182,231–236,325–345,516`, `F/src/cli/host/server.ts:683–690,850–851,985–1001`, `F/src/window.ts:1–20`.

### A clean builder has more than one source of state

| What Reflex does | Consequence |
|---|---|
| The tested blank builder request with `--no-link` sent `create --json --auto-suspend 15m --meta reflex=1 --name testbuilder`. | No explicit `--no-vault`, `--secrets none`, workspace, provider delete deadline or caller-chosen idempotency key. Instabox distinguishes legacy Vault delivery from Secret selection. This **does not prove anything was injected**; it means the flags alone do not establish a clean build. |
| `clean_identity` checks known Reflex credentials/Link markers and Tailscale state. | It is not a complete inventory of home files, provider-delivered items, environment variables or a project copied by hand. Use an approved clean provider context; do not build from a working agent box. |
| Capture writes remote `~/.reflex/template.json`, calls `snapshot save ID --name NAME` without `--root-only`, publishes the local baseline, then attempts old snapshot removal. | The provider describes snapshots as org-shared and `/data` as containing home and workspace. `--root-only` would also omit intended home-based tooling. Failure after any step can leave different remote, local and cloud state. Reconcile before retrying. |
| The local `snapshot` field is a timestamped **name**; the `sandbox` field is the builder ID. | Passing `--from NAME` avoids rereading a changed pointer but does not pin an immutable snapshot ID or workspace. Check provider existence, ownership and any `sizeLocked` constraint before promising reuse. |
| Status compares listed input hashes. `--keep` accepts current local hashes, not a new image. Credential transfer reads the **current provider manifest** for additional paths. | A fresh hash does not prove the remote tools run or the image exists. A worker created from an older explicit snapshot need not match the current manifest. Review these as separate decisions. |

**Proposed builder acceptance:** pin the controller and workspace; verify provider delivery settings; start blank with no pairing; install the intended Pi entry point, versions and non-secret packages; test the actual profile and tool discovery; review manifest and home contents; capture; verify a disposable worker separately; retire the builder only with confirmed cleanup. The installed provider advertises `--idempotency-key`, `--ready-timeout` and `--delete-after`. They solve different problems and are **not** current Reflex switches. A future helper can bind one key per identical allocation request; a changed fallback request is not an identical retry.

Sources: `C/machine.rs:246–306,352–395`, `C/machine/provision.rs:53–72`, `C/setup.rs:51–108,115–208`, `C/transfer/creds.rs:56–113`, `R/integrations/skills/reflex/references/templates.md:52–65,95–109`; local `instabox --help`, `create --help`, `snapshot save --help`.

## 5. Session migration is a staged handoff, not process migration

`reflex move --to …` requires an hc terminal. Home accepts a **request**, not a completed move. The app obtains the user's decision, copies the project, extra paths, permitted logins and first session pass. It checks readiness again. If work restarted, it queues the move. Otherwise it closes the source, waits up to 10 s, transfers the final session delta, requests resume and waits up to 60 s for arrival. A failed final copy or dispatch can trigger a best-effort source reopen. A missing arrival after dispatch is ambiguous; the app reports recovery via Recent sessions instead of blindly duplicating the session.

| State | What crosses | What does not follow automatically |
|---|---|---|
| Pi conversation | `session` selects a JSONL file by profile/cwd and ID, or accepts an absolute Pi session path. It transfers complete newline-terminated records, rewrites serialized `cwd` prefixes, preserves message text, and records Home/origin. | The command alone does not copy a project or an entire agent directory. The sent marker tracks source offset, a trailing digest and destination size; this is not a general two-way merge. |
| Interactive Fabric recovery | The target can open the Pi history and create its own journal. | `durable-sessions/<key>/session.sqlite`, the lease and `fabric-journals` are not selected by `session`. Same ID does not transfer an interrupted turn. A second simultaneous local opener can fall back to memory with a warning. |
| Project | Git sync archives tracked and nonignored untracked files, `.git` and explicit includes; unpacks over the destination and repairs selected Git paths. Non-Git sync instead archives the directory except `node_modules` and `.DS_Store`. | Not an exact mirror. Destination-only files can remain. Ignored files may be missing. Review `.git`, untracked files and runtime state for unintended inclusion. |
| Mesh, jobs, actors | The default full-runtime mesh root is `<project>/.pi/fabric/mesh` unless overridden. Some files can cross as ordinary project data. | Copying files does not transfer live ownership, IPC, leases, local processes or running actors. Default child run files are in a separate temporary run root. Do not treat copied mesh state as a live bridge. |
| Daemon conversation | Headless `--session` looks up a daemon conversation and can create one with that ID. | It does not open the copied interactive JSONL. A working `-p` invocation does not validate interactive migration. |

**Verified with two disposable homes:** the first pass omitted a partial last line. After completing it, a second pass yielded exactly two messages in the Pi SDK, with destination cwd but the original path preserved inside user text. No SQLite file or project file was transferred by `session`. Opening actual Fabric storage gave persistent → simultaneous memory fallback with warning → persistent after release. Separately, a real Git `sync` copied synthetic unignored mesh `state.json`, skipped ignored `events.jsonl`, included it with `--include`, and retained a destination-only file.

After a move, the Home mailbox can relay selected file/command operations to the Mac. `lane` also asks Home if neither supported provider is ready locally; the app uses the requester as `--from` by default and refuses remote force removal. This is not a general remote proxy for every `machine` command. Prefer keeping ownership and provider access on the controller.

Sources: `C/mailbox.rs:42–77,114–190,694–715`, `A/Mesh.swift:76–125`, `A/HerdrMove.swift:222–300`, `C/transfer/session.rs:38–143,201–288,299–307`, `C/transfer.rs:58–84,190–242,253–342`, `C/transfer/lanes.rs:89–112,644–663`, `F/src/cli/compat-pi.ts:425–505,905–924`, `src/durable/interactive-storage.ts:19–25,65–175`, `src/durable/session.ts:333–345,418–425`, `src/cli/headless.ts:39–83`, `src/fabric-runtime-state.ts:755–766,966–967`, `src/agents/manager.ts:840–847,1339–1347`.

## 6. Idle, pause and crash recovery have different owners

- **Instabox** controls actual power, idle pause and independent runtime limits. The installed CLI describes a 30-minute default and plan-specific restrictions. Reflex normally requests 15 minutes, or 10 for lanes. `--ttl` seeds a Reflex guest clock; it is not a provider deletion deadline. `machine extend` changes `~/.reflex/until`, not the provider's idle setting.
- **Reflex** samples work and input. Working/busy extends; an unanswered prompt alone does not hold an Instabox. The transition to idle starts a fresh interval. The normal probe interval is 180 s and lapse interval 60 s. The probe recognizes CPU activity from 0.75 busy cores and selected descendants, detached work and terminal jobs. Ordinary non-CPU background activity is capped at two hours; CPU activity is treated differently. Missing probe information is not proof of idleness. The Swift app acknowledges a pause barrier; one-shot CLI calls do not recreate that supervision loop.
- **Resume is not always harmless.** Suspended → `resume` retains processes; stopped → `start` boots them anew; normalized error → `restart` can destroy running processes. The helper polls cloud readiness, waits for hc, attempts to reset the default clock and probes Link. A late error need not mean the machine is off. The supervisor avoids replay for retained memory and restores only verified missing, eligible, nonduplicate sessions using harness, normalized profile and session identity.
- **Fabric** emits shell timing only for spilled `bash`/`powershell` jobs. The optional Reflex extension writes per-window files under `<agentDir>/reflex/sessions`. In the linked module test, foreground work gave no file; two spilled shells yielded counts 1 then 2; completion dropped to 1; a detached `fabric_exec` did not increment it; closing the bridge removed the marker. This proves marker production, **not** end-to-end VM keepalive. No remote marker consumer or automatic remote installation was established by this test.
- **Recovery of effects:** the full durable Pi path may ask about an unfinished effect; the lightweight durable extension stops rather than repeating an uncertain non-repeatable action. A completed journal entry can replay a result without another provider call. Neither mechanism establishes whether an unacknowledged cloud request succeeded. Do not automatically retry create, fork, capture or deletion. Return an indeterminate outcome and reconcile by stable ID and provider metadata.

Sources: `C/timing.rs:1–15`, `C/supervisor.rs:31–52,266–320,469–505`, `C/supervisor/policy.rs:1–76`, `C/machine/busy.rs:59–179`, `C/machine/lifecycle.rs:82–169,243–260`, `A/Boat.swift:588–685`, `A/Onboarding.swift:273–283`, `R/integrations/pi/reflex-shells.ts`, `F/src/core/shell-timing.ts`, `F/docs/durable-pi.md:63–104`, `F/docs/durable-extension.md:86–101`.

## 7. Lanes: the hardest failure can happen before registration

An eligible remote Instabox source takes the fork path; a local, desktop, incompatible or identity-bearing source takes creation plus sync. The provider's native fork copies disks, not memory. Its help says copies may inherit environment, metadata and the source's absolute deletion time; provider-side snapshot fallback differs. Reflex clears specific hc/Reflex state on the new child, not all application state. The helper's listing is best effort across ready providers, so its live-lane cap is not an authoritative cloud quota.

**Offline failures and Git tests:**

1. Fake provider returned `m_child` for a clean source; child cleanup then failed. The real helper exited 1, named `m_child`, never called provider removal, and created **no** local machine row for the child. The allocation may still exist. Recovery must look beyond `machine ls`. Adding a synthetic Reflex credential marker to the source selected fresh creation instead; the stub deliberately refused before allocating.
2. With a pre-seeded lane record and real Git repositories, a changed `main` was checked out at the destination. `lane fetch demo` kept local `main` unchanged, placed the tip in `refs/remotes/lane-demo/main` and wrote a `main <tip>` receipt. Uncommitted work produced a warning and did not transfer. A second fetch reported nothing new; ordinary `lane rm` refused the dirty lane.
3. A subsequent `fetch --into` another target **also** reported nothing new. Receipts track branch and tip, **not destination**. Verify the desired ref in the actual destination. The dirty baseline hashes `git status --porcelain`, not file contents, and “pushed” is inferred from local remote-tracking refs. Guarded retirement is useful but is not a backup guarantee.

Sources: `C/transfer/lanes.rs:36–76,119–185,225–375,391–530,564–663`, `C/machine/provision.rs:53–72`, local `instabox fork --help`.

## 8. Smallest implementation that follows the evidence

1. **No package if conversation alone is enough.** Use the existing Reflex skill and CLI on the controller. Do not send the cloud login to every worker.
2. **For packaged controls**, share one lazy, bounded subprocess adapter and one action table. For cross-host coverage register ordinary Pi tools; for full Pi only, use a Fabric event provider. Keep inventory distinct from live state and clearly label possible legacy writes during template inspection. No cloud probes at extension load. No independent supervisor. No second machine database.
3. **Before automated mutations**, improve the existing Rust helper: versioned results with partial phases, expected provider/ID and hc-target checks at execution, recovery records immediately after allocation (including fork before scrub), verified deletion, and an explicit builder policy. Bind confirmation to the actual target and operation. Test interrupted phases rather than assuming a successful local exit means a billable action is settled.
4. **For independent delegation**, start the remote session through Reflex and use a lane for committed work. Report the terminal/session address and collected Git tip separately. Running Fabric inside the box lets its normal children work there without building a new transport on the Mac.
5. **Only for Mac-side `agents.wait`, cancellation and structured results**, consider a hosted runner. Fabric's `herdr-core` transport uses the caller's socket and `terminal.run/get/kill`, with `outlive_parent:false` and no remote machine selector. `agents.launchWrapper` does not transfer task/status/event/steer files and conflicts with hosted or durable launches. A hosted adapter must persist a pure locator before starting, deduplicate by Fabric run ID, attach, check liveness, report results and confirm job-specific stop. Durable reattachment needs `residentModule`. Hosted adapters cannot claim persistent sessions, recursive Fabric, kernels or compaction; persistent actors would need a worker design. Never stop a shared VM to cancel a single agent.

Sources: `F/src/config.ts:695–696`, `src/agents/request.ts:23–32`, `src/agents/transports/herdr-core-transport.ts:24–72`, `src/agents/manager.ts:1183–1197,1339–1347,1847–1864`, `src/agents/runner-registry.ts:223–235,336–342,364–382`, `F/docs/agents.md:472–495,564–579,611–632`.

**Not verified:** a live cloud lifecycle, billing, provider-injected state, real SSH/Link, desktop routing, sign-in or credential transfer, an actual app-coordinated move, cross-machine recovery of background work, and production extension packaging. The highest-value authorized live check would be one disposable clean builder → worker → interactive profile/tool smoke test → pause/resume → verified cleanup, recording each cloud ID before the next step.

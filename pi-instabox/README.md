# Pi InstaBox

This checkout extends the 0.1.1 package. **[Coding jobs](#connected-coding-pilot)** use real Pi Fabric children on a Linux VM, with focused multi-file edits, optional isolated tests and independent review. By default your Mac handles model requests. [Autonomous jobs](#autonomous-jobs) instead use a dedicated proxy-enabled VM. [Session routing](#session-routing) is off by default. `run` and `workspace` are separate diagnostics. For local-only steps see [Offline job and review tests](#offline-job-and-review-tests).

Build and version Linux VM templates from Pi or Pi Fabric. Start a temporary VM from any saved version and manage its lifecycle from the same Pi session.

This is a standalone Pi package. It uses the installed InstaBox CLI and Pi's normal extension API. It adds one command, `/instabox`, and one tool, `instabox`. In Pi Fabric full code mode the tool is available through `extensions.instabox`. Loading the package creates no cloud resources.

## Install on the computer that manages InstaBox

Use Node.js 24+, Pi and the InstaBox CLI on your Mac or Linux machine. Pi Fabric is optional on the host. With the extracted folder in your current directory, run the following in a terminal.

```sh
pi install ./pi-instabox
instabox login
instabox whoami
```

If you already signed in, skip the login step. The CLI also supports `INSTABOX_API_KEY` in the environment instead of a stored login. Supply it through your secret manager, never in a prompt or project file. A negative `whoami` principal is accepted only with an explicit API key and matching `orgId` and `org.id`. It has a separate registry scope from a personal login; a change of principal does not transfer ownership.

The extension requires an unambiguous account and organization from `whoami --json` and pins `--org` explicitly for creates. The reported organization may differ from a CLI default workspace. Check the scope in the confirmation. Unknown or changing identity blocks operations. Keep the extracted directory in place. Pi references the folder directly. Use `/reload` in Pi or open a new session after installation. No npm install is needed for the extension itself.

For a one-session trial use `pi -e ./pi-instabox` instead of installing it.

## First run

Run these individually in Pi. The first two commands work locally.

```text
/instabox recipes
/instabox plan fabric
/instabox build fabric
/instabox check fabric
/instabox launch fabric 30
```

**Costs and data loss.** Build and launch require confirmation. A build uses one billable VM and creates a persistent snapshot. Each launch creates another VM. The example requests automatic deletion of the worker after 30 minutes, even when paused. Copy out your work before expiry. Saved snapshots can incur storage charges until deleted. A time limit does not enforce a dollar budget.

The launch result gives the VM ID, expiry and an SSH command. In that shell run `~/.local/bin/pi`. The Fabric recipe loads Pi Fabric automatically inside Pi. Log in to your chosen model provider only on the worker if you want to run model prompts. Manual `launch` does not transfer your repo, credentials, local settings or chat history. The separate `run` and `code` commands transfer approved, filtered inputs. Connected `code` uses your host Pi login. `--autonomous` instead requires a separately configured provider proxy.

## Commands

All commands use the `/instabox` prefix. For example, `/instabox list` shows the saved versions known to this installation.

| Command | Effect |
| --- | --- |
| `recipes` | Show built-in and personal recipes |
| `init NAME [pi\|fabric]` | Copy a starter recipe to a new local file. Defaults to Fabric |
| `plan NAME` | Preview the recipe, digest and cleanup policy offline |
| `build NAME` | Create a fresh builder, install, verify, save a version and attempt builder cleanup |
| `list` | Compare registered snapshots, stages, current and rollback pointers with InstaBox |
| `promote sn_ID` | Approve one disposable billable verification clone; approve changing the promoted pointer separately |
| `warm sn_ID` | Obtain or resume a manual VM; offer file preparation and one watch under separate approval |
| `sync ID` | Stage remote edits first, or offer an incremental upload to an unchanged manual warm VM |
| `diff ID` | Refresh the remote comparison and private merge worktree; never upload local files |
| `conflicts ID` | Reopen the pending review summary and numbered conflicts offline |
| `resolve ID N local\|remote\|edited` | Select one side or accept a manual edit in the private worktree |
| `merge ID`, `undo ID` | Confirm a local integration or restore its preimages, without touching the VM |
| `code NAME [flags] [TASK]` | Approve one job. Optional `--focus=src/,tests/`, `--test` and either `--warm` or `--autonomous` |
| `route auto NAME [flags]`, `route remote NAME [flags]` | Enable interactive routing in this session and checkout only; every job still needs approval |
| `route status`, `route local` | Inspect or disable routing; does not cancel jobs |
| `pickup J` | Approve continuing the same coding attempt from this host, without replaying a model call |
| `run NAME [TASK]` | Preview a tracked input and request approval for one controlled, billable diagnostic worker |
| `workspace NAME [TASK]` | Start a fresh multi-turn **diagnostic** with the same preview and approval |
| `continue J [TASK]`, `close J` | Submit a new prompt to the idle workspace, or end the session and package its files |
| `status J`, `resume J` | Read once without waking the VM, or resume it explicitly without submitting a prompt |
| `jobs`, `attach J`, `detach` | Show scoped records, follow one journal, or stop the viewer and all local automatic readers |
| `steer J TEXT`, `decisions J`, `cancel J` | Amend a live diagnostic, answer its one-time question, or request a confirmed stop |
| `fetch J`, `reconcile J` | Reconstruct a candidate in private staging, or compare job and provider evidence without restarting |
| `check NAME` | Check whether a ready version matches the recipe and builder script |
| `launch NAME [MINUTES]` | Launch the latest registered version matching the current recipe. Defaults to 60 minutes. Range 10–1440 |
| `launch sn_ID [MINUTES]` | Launch a specific managed version, including a historical one |
| `machines` | Show recorded workers and builders, state and expiry |
| `pause m_ID` | Suspend a managed running VM |
| `resume m_ID` | Resume an ordinary suspended VM or start a stopped VM. For workspaces use `warm sn_ID` or `resume J` |
| `remove m_ID` | Permanently delete a managed VM and its files |
| `delete sn_ID` | Delete one managed snapshot version unless pinned or active |
| `doctor NAME` | Validate a local pilot profile and show the exact dry-run configuration and outstanding blockers, without provider calls |
| `reconcile op_ID` | Inspect an operation in the current scope. Optionally record a positively identified create, save or workspace wake; never submit, resume or delete cloud resources |

Use the real IDs returned by `list` and `machines`. Existing InstaBox machines and external snapshots are outside this registry. Build again to create another version. Older snapshots stay available until you delete them. If the latest record is missing remotely, use a surviving ID or build a fresh version.

## Connected coding pilot

Connected `code` runs one task per Pi session. The Mac sends the approved task and filtered tracked tree to InstaBox, and the task and selected files to the approved models. Pi and Fabric run on the VM with loopback only. The Mac uses isolated, tool-free Pi RPC calls. No Pi login, management key, model key or local chat history goes to the VM. Keep local Pi connected for this mode. Model and VM charges are separate.

### Setup and first task

1. Use the current built-in `fabric` build and [promote it](#controlled-worker-diagnostic) in the same account and organization. Reuse the current promotion if it already matches. **Do not repoint an older profile**; keep it for rollback.
2. Log in to `openai-codex` in local Pi. Use a trusted local installation (`~/.pi/agent/bin/pi`, or an absolute `PI_BIN`), not a project executable. The pilot uses the OS user's normal Pi login, not project settings or arbitrary API endpoint overrides. Copy [connected.json](test/fixtures/connected.json) to `~/.pi/agent/instabox/profiles/connected.json` (or the configured private home) **only if absent**. Set `snapshotId` and `imageDigest` to the exact promoted values from `/instabox list`. Keep the directory owner-only and the profile mode `0600`. No credentials in profiles. If an installed profile matches the current promotion, use it. Otherwise use a new filename and matching `name`, e.g. `projects.json` and `projects`, and substitute that profile in the examples.
3. `/instabox doctor connected` validates the profile offline. `connectedPilot` describes the host-mediated path. The general direct-worker access blockers do not authorize or disable this path. Launch checks actual model availability and image identity. The [allowlist](remote/coding-contract.mjs) requires exact IDs, a distinct verifier and no fallback. One invocation per role, no repair loop, no cumulative spend cap.
4. From **`pi-instabox/`** create a disposable one-file Git project. This example uses the broken retry fixture; do not run `code` from the package checkout itself:

```sh
sample=$(mktemp -d)
cp test/fixtures/retry.mjs "$sample/"
git -C "$sample" init -q --template=
git -C "$sample" add retry.mjs
git -C "$sample" -c user.name=Pilot -c user.email=pilot@example.invalid commit -qm fixture
cd "$sample"
pi  # with pi-instabox installed; otherwise use pi -e /absolute/path/to/pi-instabox
```

```text
/instabox code connected --retry-pilot
```

Single-file tasks still work without flags. For example, use a simple root-level filename such as `delivery.mjs` or `example.py` (non-executable UTF-8, up to 12 KiB). The [workspace filter](#managed-checkpoints-and-limits) still applies. Working bytes, including uncommitted edits, are sent; untracked files are not. Check for sensitive data yourself. For example, start another disposable repo with [delivery.mjs](test/fixtures/delivery.mjs) instead of `retry.mjs` and run:

```text
/instabox code connected Count each shipmentId only when its highest numeric attempt was delivered. Last event wins ties. Add regression tests in this file.
```

### Multi-file projects, tests and warm workers

Run at the Git root. Use a connected profile pinned to the current image (`projects-v2` below is an example name). Flags precede the task. Omit the task for the editor.

```text
/instabox code projects-v2 --warm --test Fix the calculation in src/sum.mjs and the label in src/label.mjs
/instabox diff J
/instabox merge J
/instabox code projects-v2 --warm --test Update both modules to match my new local test cases
```

`J` is the job UUID. `diff` is only needed if automatic review was missed. Inspect the review before approving `merge`; that is how the first result becomes input to the next job. A pending review is **not** added to a subsequent upload.

- **Input:** the VM receives the **entire filtered tracked tree**, including working changes (up to 2,000 files / 32 MiB). No untracked files. `--focus=src/,spec/,README.md` limits model input, edits and tests, **not VM upload**. Use exact relative files or directories ending in `/`, no globs. Every entry must match; overlapping selections fail. Without focus all files are selected. The [workspace filter](#managed-checkpoints-and-limits) still applies outside focus. Inspect the upload preview for sensitive data.
- **Coding limits:** 1–128 existing, non-executable UTF-8 files, 48 KiB each and 128 KiB for the canonical JSON including paths and escaping. Use simple ASCII names and [supported extensions](remote/project.mjs). Files must be nonblank except for empty Python `__init__.py` markers. No new paths, deletions, renames, links, permission changes or edits outside focus. The VM checks the complete tree before sealing; the host repeats the check before review. Provider context or output limits can still stop a large job. Narrow the selection rather than silently truncating it.
- **`--test`:** lock 1–12 selected tests; leave at least one other file editable. Use `node:test` for `*.test.js`, `*.test.mjs`, `*.test.cjs` and strip-only `*.test.ts`, `*.test.mts`, `*.test.cts` (no type check, JSX or compiler transforms). Use `unittest` for `test_*.py` and `*_test.py` with the bundled Pyodide 0.29.3 standard library and local Python imports. Include the needed sources in focus. Mixed suites must all pass. No package installs, arbitrary scripts, pytest or host execution. To change tests, update tracked tests locally or review an untested change first.
- **Isolation:** a second, network-isolated Linux service runs only after independent approval and confirmed shutdown of the coding workload. It receives only a copy of the selected candidate files. Each Node file has its own process; Python suites share one WebAssembly interpreter. Node permissions deny writes and spawning further processes. Node and Python each have a 15-second and 256 KiB output limit within a 50-second, 256 MiB, 32-task service. Empty, failed, skipped, TODO, unconfirmed or excessive-output tests block integration. The receipt binds locked test names, runner, job and full candidate digest, not a later local merge. A passing test is evidence, not a guarantee of safety or coverage.
- **`--warm`:** reuse the VM, **not** the Pi session. Every approved task gets fresh files, job ID, epoch and session. The account, checkout identity, profile, promotion and release must match. The prior job must be sealed and successful. The VM may retain prior job data. A wake requires confirmation and uses no Vault. The provider pauses after 10 idle minutes and deletes at the original two-hour cutoff. At most eight jobs; more than 50 minutes must remain to start another. No replacement on a busy, expired, ambiguous or failed match. Inspect `status J`, reconcile uncertain operations, retrieve needed files, then explicitly remove the old VM or omit `--warm` for a fresh one. To retrieve an older job on a sleeping worker, resume the most recent job first. Reuse never extends expiry.

Offline checks from `pi-instabox/`: `node --test test/project*.test.js test/coding-warm.test.js test/test-receipt.test.js test/containment.test.js`. The lifecycle fixture replaces only the system manager at the test-service boundary; the runner suite uses fixed, local examples. The Linux clone check is separate and billable.

### Autonomous jobs

This is a separate, **opt-in** path. The current workflow uses a dedicated two-hour VM, never a warm or shared worker. No Mac-side model call, login forwarding, model fallback, remote shell selected by a model, or automatic merge. The VM and inference may continue billing while the Mac is offline. Retrieve the result before expiry.

1. A workspace owner/admin must create a dedicated, spend-limited DeepSeek API credential and configure an [InstaBox proxy Secret](https://instabox.sh/docs/security/secrets) in the same organization. Run `instabox secrets set PIIB_DEEPSEEK --host api.deepseek.com` interactively; enter the provider key only at the hidden prompt. **Do not use the InstaBox management key, a Pi login, a direct Secret, wildcard host or chat.** The sandbox receives a placeholder. This is an organization-level integration, not a new short-lived model key per job. The provider proxy can substitute the credential for requests sent to that exact host; anyone with VM access may be able to incur charges. Use a private workspace, restricted provider account, spending limit and prompt removal after retrieval.
2. Use [autonomous.json](test/fixtures/autonomous.json) as a profile template with the exact current promotion and private permissions. Do not put credentials in it. Main and implementer use `deepseek/deepseek-flash`; the verifier uses `deepseek/deepseek-v4-pro`. `doctor autonomous` is offline only. Before allocation the host checks the [public metadata contract](https://api.instabox.sh/v1/openapi.json) and pins the selected identity/version; before starting it checks egress, applied proxy and guest delivery and rejects Vault, direct references, extra selection or stale evidence. Do not rotate/revoke the integration during an active job unless required for safety; changes can block retrieval. The protected controller alone makes model calls. Both Pi and the test service stay isolated.
3. Example: `/instabox code autonomous --autonomous --test --focus=src/,spec/ Fix addition in both languages`. Approve the exact preview and wait until `status J` or `attach J` shows **Accepted — safe to detach**. You may then disconnect. Up to three provider calls; no interactive question, pickup, repair or automatic retry. The guest journals each intent before the call. If the VM or a request fails, use `status J`, `reconcile J` or `cancel J`, not blind resubmission.
4. Reconnect to the same project and account. Use `/instabox status J` and `/instabox diff J`; only `/instabox merge J` with approval writes to the checkout. A connected viewer can stage a review automatically. The Mac reconstructs the prompt and candidate hashes and checks the guest journal and test receipts. These are controller receipts, not independent provider attestations. See [validation and access limits](test/INSTABOX.md#autonomous-inference-gate).

### Session routing

```text
/instabox route auto projects-v2 --warm --test --focus=src/,spec/
/instabox route status
/instabox route local
```

`auto` proposes coding tasks based on the wording and filenames. It is a heuristic: a question or unclear task can stay local. `remote` proposes all eligible plain tasks. Use `route remote autonomous --autonomous` for the off-Mac profile. These are interactive terminal preferences, scoped to one checkout and reset on session changes or shutdown. Commands and noninteractive input are never routed. Attachments are refused in routed tasks. Once claimed, a declined or failed job is not silently run locally. Enabling routing does **not** authorize a job, wake, additional provider call, merge or cleanup. Use the explicit `code` command when you need certainty.

### What happens after approval

- Main plans the task. A native `pi-durable` implementer reads the approved files and writes changed files, then a different, read-only Pi child reviews the full candidate against the task. These roles are sequential. The remote adapter runs fixed Fabric programs; model text is data, not a shell command. The verifier sees the original and proposed files, not the implementation plan. Progress shows the job UUID, worker and role. Only explicit session routing changes how chat is dispatched.
- For connected tasks Main may ask **one clarification**. Treat it as untrusted. Only a separately confirmed plain-text answer (≤1,200 UTF-8 bytes) is shared with the VM and child models. Never supply secrets. Dismissing it sends nothing; use `/instabox pickup J` promptly to reopen it. The host retains the task, files, role results, approvals and usage privately under `jobs/<scope>/<J>/`. Protect this state like your source.
- In connected mode, if disconnected **between roles**, use `/instabox status J`, then `/instabox pickup J` in the same checkout, profile and account. `attach` and `status` observe only. Pickup needs a fresh approval and cannot replay a possibly billed call. If interrupted during an unresolved call, use `reconcile J` and `cancel J` if still active; do not automatically resubmit. `steer`, `decisions` and `continue` are not available for coding jobs. Use another `code NAME --warm` invocation with the same profile for a new task. Five minutes without observed progress stops the connected driver, not the worker. The [worker deadlines](#linux-and-time-requirements) still apply.
- **Review is not a merge.** On normal completion Pi retrieves the sealed files, verifies the journal and local receipts against the exact bytes, and prepares a [private three-way review](#sync-conflicts-and-rollback). `conflicts J` reopens it; `diff J` requests a fresh read if automatic return was disabled or missed. A rejection, mismatched digest or failed check blocks integration. `fetch J` is separate, for inspection only. The retry fixture must pass all 144 protected expression cases on the worker and host, with the broken control failing. Without `--test`, ordinary tasks get a model verdict only: **no project code runs**. Inspect and test the returned code and any local merge separately. Use `merge J` only after review, `undo J` to restore, and `remove m_ID` after retrieval and confirmed shutdown. Leaving a worker running may incur charges until expiry.

See [the live two-job project trial](test/INSTABOX.md#multi-file-coding-and-warm-reuse) and [single-file trials with offline replay](test/INSTABOX.md#connected-coding-pilots).

## Warm workspaces

Use **`warm` for manual Pi Fabric work** and **`workspace` for the controlled Pi RPC diagnostic**. Both are opt-in, interactive commands. Each requests a Linux VM with `--auto-suspend 10m --delete-after 120m --secrets none --no-vault`. A plan that cannot confirm the 600-second idle policy is refused, not silently downgraded to 30 minutes. The two-hour clock starts at creation and includes startup, tasks, waits and suspension. **Expiry deletes the files even while paused.** Reuse never extends it.

### Manual Pi Fabric work

```text
/instabox list
/instabox warm sn_ID
```

Choose a saved Fabric snapshot with a recorded builder size. From the local Git root, `warm` first opens the VM, then offers [file transfer and a short watch](#manual-warm-worker). VM approval alone **does not send files**. Use the returned `instabox ssh m_ID` command and change to the printed directory before working there. You can also decline the transfer and use the VM directly. Pi is not started automatically and logins are not transferred.

The lookup uses the provider scope, exact snapshot and canonical local directory. A different directory or snapshot requires separate creation approval. Identity, expiry or access drift, a stopped VM, or uncertain creation blocks reuse rather than silently starting over. After expiry or confirmed removal a new VM needs approval. To pause early use `pause m_ID`; to discard use `remove m_ID`. Use `launch` instead for unrelated or sensitive work.

### Same-session diagnostic

Use a fixture profile pinned to the current promoted protected image (see [setup](#controlled-worker-diagnostic)). `workspace` always requests a fresh worker. Only `continue` reuses it. Replace `daily` with your profile name and `J` with the job UUID, not the machine ID. Run these one at a time, waiting for the question or review notice:

```text
/instabox workspace daily Check the diagnostic marker
/instabox decisions J
/instabox merge J
/instabox continue J Check the same remote files again
/instabox close J
```

`merge` is optional: use it only after approving the marker and inspecting its review. If you keep a pending review, later automatic reads will not replace it. Wait for the idle review before each `continue` or `close`, then for the final archive notice. No `attach`, `sync`, `diff` or `fetch` is needed on the normal path. Omitting a task opens the editor. `continue` includes any necessary wake in its confirmation. It sends one new prompt to **the same Pi process, session and working files**; it does not resync local edits. The original checkout path, profile, release, worker identity, guard and session must still match. The initial acceptance stays fixed. Each follow-up has its own ID, digest, RPC receipt and settlement. `steer` amends an active turn instead. The fixed loopback fixture only asks its harmless question on the first turn. At most 16 ordinary controls, including answers and steering, are admitted; a final stop is reserved.

`attach` stops following at idle to avoid keeping the machine awake. `status`, `attach` and `reconcile` do not wake a sleeping VM. If it paused during a decision or before retrieval, use `resume J` then inspect the job. A missing wake acknowledgement requires `reconcile op_ID`, never an automatic retry. `close` stops Pi and seals one cumulative candidate; `cancel` interrupts and can produce a partial result. Neither removes the VM. After confirmed shutdown and retrieval, use `remove m_ID` for early deletion.

**Timing:** each clean turn records a new idle time. [InstaBox](https://instabox.sh/docs/machines/auto-pause) measures actual VM inactivity, not a local timer. Active tools, terminal traffic, CPU usage and extra status checks may delay suspension. The estimated pause time is not a guarantee. No Mac daemon or keepalive is needed. The diagnostic's existing work cutoff is **45 minutes before expiry**, adjusted for clock uncertainty; a new prompt also needs over a minute left before that cutoff. Close early and verify retrieval before expiry. The hard expiry is not two hours of usable task time or a promise of free storage.

## Sync, conflicts and rollback

Use the **local interactive Pi terminal at the Git root**. `ID` is the exact manual warm `m_ID` or managed job UUID `J`, not a snapshot. No GitHub or remote Git repository is required. The model tool and headless clients cannot start these transfers.

**Automatic review is on by default, not automatic merge.** Keep this Pi session open. A verified return puts a patch and proposed merge in a private worktree, never in your checkout or Git index. An existing review is preserved, including any conflict resolutions. `conflicts ID` reopens it; `diff ID` offers an explicit refresh if you need newer remote edits. The previous review is not updated in place.

`/instabox detach` stops the local viewer and all automatic readers, not the VM, job or expiry clock. Session shutdown or switching also ends monitoring. To stay manual, start Pi with `PI_INSTABOX_AUTO_SYNC=0` and use `sync m_ID` for upload and `diff ID` for return. No automatic reader can approve a transfer to a worker, answer a decision, wake a sleeping VM or merge.

### Manual warm worker

1. Run `/instabox warm sn_ID` and inspect the separate file preview. The first approved upload takes the current working bytes of indexed paths (including dirty changes and deletions), not just `HEAD`. It omits `.git`, history, your index and unrelated untracked files. The exact input remains on your computer. If no upload is needed, the watch gets its own confirmation.
2. On the VM, **work in the printed directory** under `/data/home/piib-sync/`. One guest file watch waits up to **five minutes** for edits and a **three-second pause**, then Pi checks the directory again before staging a review. Empty directories and timestamp-only changes do not consume the watch or extend its deadline. Monitoring can delay idle suspension. A pause is not proof that a task has finished. If more writes follow, the watch expires or Pi disconnects, stop writers and run `/instabox diff m_ID` before VM expiry. The review shows a binary-capable patch, a detached local worktree and any unresolved paths.
3. Inspect the review. `remote.patch` compares the last shared files to the VM. The separate worktree shows the proposed changes **on top of your local working files**. No Git commands run against returned project code. Remote results are untrusted; inspect them before running tests or builds, and keep new outputs outside this worktree.
4. Resolve conflicts, then run `/instabox merge m_ID`. The confirmation identifies the exact **local** patch, file operations and hashes. Approving updates working files only. It does not stage, commit, run tests or push. If you edit your checkout, Git index, branch or review during approval, refresh with `diff` rather than forcing a stale merge.
5. Before the next task, run the same `/instabox warm sn_ID` again from the same project. It reuses the running VM or asks before a billable wake. In manual mode, use `/instabox sync m_ID` once the VM is running. If the VM changed, review it first. Otherwise approve sending any remaining local differences. **Each upload prints a new directory**; change to it for the next task. Old directories are left intact, not overwritten or monitored. With no differences the current directory is reused. Only missing file content crosses the wire, plus manifests, the guest helper and protocol overhead. Repeated content, renames and mode-only edits need no new file bytes.

`sync` and `diff` never provision or wake a machine. If asleep, use `warm sn_ID` again first. A lost upload acknowledgement does not advance the baseline: do not work in the unconfirmed directory. Check the next successful `sync` result. `diff` asks before replacing a pending review; previous manual resolutions are not silently reused.

### Resolve and undo

Three inputs determine a merge: the **last accepted remote tree** (initially the upload), your **current local working files**, and the **new remote tree**. One-sided and identical edits combine directly. Git merges disjoint text edits. Overlaps, modify/delete, competing additions, and divergent binary or mode changes require a choice. An untracked or ignored local collision is a blocker, not permission to overwrite. Resolve structural or case collisions in the source trees and refresh.

```text
/instabox conflicts m_ID
/instabox resolve m_ID 1 local
/instabox resolve m_ID 2 remote
/instabox resolve m_ID 3 edited
/instabox merge m_ID
/instabox undo m_ID
```

These are examples for different conflict numbers. For `edited`, first edit the named file **in the printed review worktree** and remove conflict markers. Do not edit unrelated files there. Selecting a deleted side accepts deletion. A conflict decision alone never edits the project. `conflicts`, `resolve`, `merge` and `undo` work offline after retrieval, including after VM expiry. They operate on the captured version, not subsequent remote edits.

`undo` restores the last integration for that checkout and target, not the last remote prompt or upload. It checks the Git identity, index and each touched path before restoring, refuses to overwrite later edits and leaves unrelated working files alone. Pause local editors and other Git writers for apply and undo. Multi-file writes are journaled, not a single filesystem-atomic operation. If interrupted, inspect `conflicts ID` for recovery guidance and use `undo ID` for a pending transaction. Other workers are blocked until recovery. If preimages or local files no longer match, keep both the checkout and private transaction directory for manual inspection.

### Managed checkpoints and limits

After `code --autonomous`, `run`, `workspace`, a submitted `decisions` answer, `continue` or `close`, Pi follows the job for up to ten minutes per submission. It stops polling at a decision, sleep, failure or completion. A submitted command must match its journal receipt and a later completed revision. Pi checks the revision again before and after retrieval, skips duplicate completions and never automatically replaces a pending review. A clean idle turn transfers only missing content; a complete, guard-sealed result uses the whole archive. A busy, partial or ambiguous result cannot authorize a review.

Idle checkpoints require a snapshot built and promoted with the current protected release. The [Linux trial](test/INSTABOX.md#automatic-return-trial) verified this path. Reuse the matching profile; older images are not upgraded in place. `continue J` retains the remote job's files, **not** newer local edits. After detaching or a timeout, `attach J` resumes observation. Use `diff J` to retry a read at idle or after sealing, or `fetch J` for the separate sealed candidate. Reads do not wake a VM.

- Use a trusted local Git root with a commit, Node 24+, `/usr/bin/git` and a private InstaBox state directory outside the checkout on the **same filesystem**. The state retains baselines, patches, worktrees, and recovery files under `sync/<checkout hash>/<ID>/`. They do not expire with the VM. Protect the directory like the source and retain it while a review or rollback is needed.
- The workspace filter is deliberately strict: 2,000 files and 32 MiB per tree. Links, submodules, LFS, most dotfiles except `.gitignore`, dependency/build directories, ambiguous paths and suspected secrets can block the whole transfer. Keep artifacts outside the synchronized tree. Inspect files yourself: secret detection is heuristic. Files added by a previous approved merge are included in subsequent comparisons even if not yet staged. For a new local file, add it to the Git index yourself **before** refreshing the review.
- The [live trial](test/INSTABOX.md#incremental-sync-trial) used a small synthetic project. Provider payload, timeout and display limits can reject larger transfers. An isolated worktree is not a sandbox or an independent verification verdict.

## Controlled worker diagnostic

**Not a production coding service.** The interactive commands exercise a real provider worker with a fixed, loopback-only model, real Pi RPC and a single harmless decision. They do not offer external inference, model credentials, transparent routing, Fabric child jobs, mesh approvals, independent review or a Verified verdict. The diagnostic cannot fix a repository. Run it only on a disposable, non-sensitive fixture with separate approval for the charges and data transfer. These controls and promotion are not available through the captured tool.

1. Use a fresh built-in `fabric` build. The builder now installs a hashed, root-owned application and separate read-only runtime under `/opt/pi-instabox` using noninteractive `sudo` **on the builder only**. The protected entry also runs via `sudo` on the disposable clone and worker. It never runs pushed code. Old images or changed helpers require a rebuild. Plain Pi stays manual.
2. `promote sn_ID` restores the exact saved image and size with no Vault or Secret delivery. It rechecks provenance, GDP evidence, package inventory, Pi resources, actual Fabric host/loopback calls, a denial control, and the isolated service. An unpinned existing GDP skill, failed clone cleanup or incomplete evidence blocks promotion. The second confirmation moves the scoped pointer while keeping the previous ID. To roll back, promote that ID with a fresh clone check. A new digest never retargets existing profiles.
3. In a private home copy `test/fixtures/daily.json` to `profiles/daily.json`. Replace `snapshotId` and `imageDigest` with the exact promoted values from `list` and set `roles.main.model` to `fixture/mock`. Leave the two unused fixture role identifiers unchanged. `doctor daily` is still an offline preview of **general** model readiness, not approval for the diagnostic. A non-fixture model blocks `run` before allocation.
4. From a small cleanly understood Git root use `run daily <plain text>` or the editor. Check the complete tracked-file selection and task before approving. Untracked files are not sent. The retained bytes include staged and unstaged working changes. Filtering cannot identify every secret. Job inputs, prompt, lease, receipts and reviews stay private under `jobs/<scope key>/<J>/`; keep the entire state directory outside the repository and protect it like the files it contains.
5. A background launch receipt is **not** acceptance. `attach J` follows after the last successfully displayed sequence. It shows job and command status, not model tokens. Each follow read starts three seconds after the previous one completes; provider checks add latency. A quiet job does not repeat its last status just because earlier events were acknowledged. Only the persisted started/session/guard receipt allows the safe-to-detach message. `detach` does not cancel. `steer J TEXT` queues one amendment; check the later delivery status. `decisions J` allows once or denies creating `instabox-diagnostic.txt` inside the isolated candidate. A dismissal is not consent. `cancel J` requests queue clearing, abort and service stop. A submitted command is not a delivery or stop receipt.
6. If a control acknowledgement is missing or mismatched, the client reports `Delivery unknown` with the command ID and `/instabox reconcile J`. Check `jobs` and `reconcile J`; never resubmit because of a timeout or missing row. `fetch J` checks sealed chunks, reconstructs a binary patch against the retained input, and reports conflicts without applying anything. Watch for partial or unavailable results. Manual pause, resume and removal stay blocked while the VM has an active job pin. Wait for confirmed quiescence before separately approving `remove m_ID`. Cancellation and detaching do **not** remove the VM.

### Linux and time requirements

Requires a dedicated x86-64 Debian/Ubuntu-compatible Linux VM with `/data/home`, systemd as PID 1, cgroup v2, transient system services, private mount/network/user/IPC namespaces, seccomp, `flock`, passwordless sudo and reserved UID/GID 57193. Each single-use systemd service uses a transient account pinned to that numeric identity. After an admitted service has stopped, its attempt is fenced permanently; the reserved UID is released only on confirmed drain. A selected test run uses a new epoch and its own copied tree. The final guard is withheld until test shutdown. It mounts the runtime read-only, enables execution only for the required binaries and libraries, and uses a non-executable `/work` tree for both job data and `TMPDIR`. The usual temporary directories and control sockets are inaccessible. The private network permits loopback only. Before prompting, the controller checks real service properties, process credentials, mounts, cgroup membership and a denial canary. No same-user or process-group fallback exists on the managed path. Unsupported platforms or insufficient evidence must stop admission.

The worker requests 120 minutes including startup and waits. A runtime limit and an independent guard stop managed work by 45 minutes before the verified deletion instant, adjusted for clock uncertainty. Packaging is time-limited. Reserve the last 30 minutes for retrieval. No deadline extension, uninterrupted operation, later retrieval or dollar cap is promised. An idle pause, network loss or unsupported VM can interrupt work; a worker may still incur charges. A controller failure is not permission to restart. `stop-unconfirmed` needs operator investigation.

## Customize a template

Run `/instabox init lab fabric`. Edit the new JSON file at the returned path, then run `/instabox plan lab` and `/instabox build lab`.

```json
{
  "base": "agent-browser",
  "size": "4x8",
  "node": "24.24.0",
  "pi": "1.12.0",
  "fabric": "0.154.4",
  "gdpWired": "0.75.1",
  "packages": []
}
```

- `base` accepts `agent-browser`, `universal` or `minimal`. Pin a provider version with `@VERSION` from `instabox templates --all` for more reproducible rebuilds. Account availability varies.
- `size` is optional and sets vCPUs and GiB of RAM for both the builder and workers. Omit it for the provider default. An unsupported size fails without an automatic retry.
- `node` and `pi` are required. Omit `fabric` or `gdpWired` to leave them out. The built-in `pi` recipe omits both.
- `packages` is an array of up to 20 trusted public npm Pi packages, each in `name@x.y.z` or `@scope/name@x.y.z` form. Arbitrary scripts, filesystem paths and Git URLs are excluded. Keep secrets out of recipes. npm lifecycle scripts are disabled during installation, so packages that require them may be incompatible.

The offline recipe digest includes the normalized settings and generated scripts. During a build the manager resolves a moving template to one creatable version and shows the pinned base and resolved digest before approval. It checks that base again on the builder. The resolved digest **is not** a complete reproducible image digest: npm transitive dependencies can still change. Saved snapshots are not promoted images. Use an explicit saved ID for manual rollback.

## GDP-wired on the builder

Version 0.1.1 installs TypeScript 5.9.3 next to the requested `gdpWired` package with npm. The builder asks Pi to discover the skill after Pi packages are installed. It reuses an enabled, complete copy. If Pi finds none, the builder downloads the [pinned upstream skill](https://github.com/monotykamary/gdp-wired/tree/cf12bcd6fd2a68d0200040a2ab0567f8c2f69838/skills/gdp-wired) with curl and tar into `~/.pi/agent/skills/gdp-wired`. The fallback needs HTTPS access to GitHub’s archive host. It never overwrites an existing directory.

Before capture the builder checks the TypeScript law, requires a checked unconditional SDK proof and replays a counterexample against a broken version. It rehashes all 11 required files of the enabled skill. An existing skill is recorded with source `unknown`, not relabelled as the fallback revision. The manager validates the structured report before saving; a success marker alone is insufficient. None of this proves the contents of the VM or the correctness of a future task.

## Fabric example

Inside a Fabric TypeScript program, use the captured extension tool.

```ts
const preview = await extensions.instabox({ action: "plan", target: "fabric" })
return preview.details
```

The same API supports `{ action: "build", target: "fabric" }` and `{ action: "launch", target: "fabric", minutes: 30 }`. Cloud changes require a Pi context with a working confirmation UI. Unattended execution cannot approve itself through a tool parameter. Use slash commands for long builds if your Fabric execution timeout is short.

## Delegation example

`npm run test:delegate` starts real Pi and Pi Fabric processes with scripted model replies on loopback. It uses a disposable directory, not your checkout. Set `PI_BIN` and `FABRIC_EXTENSION` as in [Development and verification](#development-and-verification). No cloud account is required locally.

To run the same example on InstaBox, use `/instabox list`, then `/instabox launch sn_ID 20` for a fresh VM or `/instabox warm sn_ID` for a reusable one with the exact Fabric snapshot ID. This creates a **billable** manual worker. From `pi-instabox/` on the client, replace `m_ID` with that new worker’s ID:

```sh
instabox exec m_ID --timeout 150 --stdin -- /usr/bin/env -i \
  HOME=/data/home PATH=/usr/bin:/bin PI_OFFLINE=1 \
  PI_BIN=/data/home/.local/share/pi-instabox/node_modules/.bin/pi \
  FABRIC_EXTENSION=/data/home/.pi/agent/npm/node_modules/pi-fabric/dist/extension-bootstrap.js \
  /data/home/.local/share/pi-instabox/node_modules/node-linux-x64/bin/node \
  --input-type=module - < test/delegate.mjs
```

Expect two turns each for `main`, `billing` and `shipping`, `paidCents: 3543`, and `inclusive: true`. Two distinct `pi-durable` children each read one file through `fabric_exec`. Main writes the total and edits the shipping rule. The test checks the files and runs the rule at 4,999, 5,000 and 5,001 cents. If reusing a warm VM, repeat `warm sn_ID` before the next example. After the last task, even if it failed, use `/instabox remove m_ID` and check the removal receipt. This manual example does not enable child jobs in managed `run`.

### Concurrent communication check

With the same local `PI_BIN` and `FABRIC_EXTENSION`, run `npm run test:communication`. Two real Pi children work on different files. The test holds the first reply until the second child has finished, splits streamed tool arguments and Unicode bytes across writes, and checks the returned agent and tool IDs. A short wait times out without cancelling the first child. Expect `main: 3`, `stock: 2`, `triage: 2` and `東京/17`. The local test uses scripted answers and does not provision a VM. See the [live communication trace](test/INSTABOX.md#communication-follow-up).

## Build and recovery

1. The extension asks before provisioning and tags each VM with a unique ownership marker. It requests a 60-minute builder deletion deadline and disables Vault delivery for all machines. Builders, verification clones, diagnostics and connected workers also disable InstaBox Secrets. Only explicitly autonomous jobs select one host-restricted proxy.
2. The x86-64 Linux builder installs pinned Node and Pi versions locally under the VM user's home. Pi packages use `pi install`. The builder checks versions, expected commands, configured Fabric package and known login files. These checks cannot guarantee the absence of credentials in every possible file. Use only clean base images and trusted packages. A shared InstaBox workspace can make saved snapshots visible to its other members.
3. The local directory defaults to `~/.pi/agent/instabox`. It follows `PI_CODING_AGENT_DIR` unless overridden by `PI_INSTABOX_HOME`. Back up `registry.json`, `recipes/` and `profiles/`. Registry v2 partitions ownership by endpoint, account and organization. A legacy file requires confirmation that **all** old records belong to this scope. A matching `registry.json.v1.bak` is retained; conflicting backups block migration.
4. `operation.lock` protects only short registry writes. A reservation survives confirmation and provider calls without holding that lock. Each create has an explicit key; create, save and removal requests are durable before submission. After a crash, check the owner before clearing a stale lock. Removing the lock is not proof of resource state and does not clear a reservation.
5. Use `/instabox machines` to find unresolved operation IDs, then `/instabox reconcile op_ID`. Reconciliation may offer a local write after checking the matching name, organization, source or ownership tag. It never replays an operation. Missing, conflicting or ambiguous results stay unresolved and block new changes in that scope. An uncertain deletion needs independent provider evidence; there is no force-clear command.
6. A failed or pending save keeps the builder until reconciliation or provider expiry. A pre-save failure or successful save triggers the previously approved cleanup attempt. Check retained builders and expiry; removal after recovery requires a separate `/instabox remove m_ID`. A missing list row is never a removal receipt.

If a Fabric command fails, the client can report a fixed step such as `dependencies`, `gdp-skill`, `protected-release` or `gdp-verify` without relaying raw builder logs. A failed step never permits publication. Pi 1.12.0 warns about the pinned GDP skill’s 1,210-character description. The installer, verifier and clone probe accept only that single advisory at the expected path with the known `SKILL.md` digest. Collisions, a disabled skill or changed bytes still block the build.

## Offline job and review tests

Use Node 24+, Git, Bash and a POSIX host. From `pi-instabox/` run `npm ci --ignore-scripts`, then `npm test` and `npm run proof`. The runtime uses Node built-ins. The proof script checks the Boolean admission predicates against their complete truth tables and refutes each weakened variant; it does not prove the filesystem, OS or provider inputs.

- **Disconnect:** `npm run test:jobs` runs with a deterministic RPC simulator. Set `PI_BIN` to an absolute Pi executable for additional real `pi --mode rpc` trials using a dummy, loopback-only model and a fixed harmless confirmation tool. `test/fixtures/launch.mjs` starts an independent POSIX watchdog and controller. New viewer processes use a private file inbox, receipt journal and saved cursor, never the Pi pipes. A killed controller is not restarted. `settled` is a diagnostic result only.
- **Profile:** `test/fixtures/daily.json` illustrates the strict schema with fictitious identifiers. To try `doctor daily`, put a copy at `profiles/daily.json` in a private, owner-controlled `PI_INSTABOX_HOME`. The preview has no live promotion, remote model or restricted-access evidence, so it reports blockers. It cannot grant approval.
- **Review:** `test/pilot.test.js` demonstrates `retainInput` and `localReview` in `pilot.js`. Use a trusted checkout and a new retained directory under a private, quiescent parent outside the repo. The pilot exports working bytes of indexed files plus explicitly named, non-ignored untracked files, at most 2,000 files and 32 MiB. It rejects links, submodules, LFS, ambiguous names, most dotfiles, caches and sensitive paths. Secret detection is heuristic; inspect the selection yourself. Binary patches reconstruct in a new sibling review directory and report conflicts with current local bytes. A failed rescan yields `unknown`, not a clean comparison. Nothing applies to the original checkout.

The default suite uses a recording provider, fake systemd readback and a separate disposable POSIX harness. Simulated evidence does **not** validate a cloud image, sudo policy, service manager, kernel isolation, VM expiry or billing. The POSIX fallback is test-only. To exercise the real cgroup/orphan test use `PIIB_TEST_SYSTEMD=disposable-worker node --test test/containment.test.js` as root **only in a fresh expendable compatible Linux VM** meeting the test prerequisites. To test the isolated workload alone set `PIIB_PI_ENTRY` to Pi’s installed Node CLI JavaScript entry and run `node --test test/runner.test.js`. For the [real Linux trial record and replay instructions](test/LINUX.md), including three separate packaged-worker trials, see `test/LINUX.md`. None replaces an approved end-to-end cloud pilot.

- **Connected coding:** `node --test test/coding*.test.js test/retry.test.js test/pilot-replay.test.js` checks the provider protocol, single-call receipts, question handling, disconnection, rejection, tamper resistance and the inspected synthetic outputs of the live pilots. No live logins or billing required.
- **Automatic and incremental sync:** `node --test test/live.test.js test/auto-sync.test.js test/sync*.test.js` covers the command-to-archive workflow, opt-out, cancellation, the guest file watcher, managed idle and sealed retrieval, binary/Unicode content, conflicts, post-approval drift, cross-worker recovery, interrupted installation and undo. These tests do not bill an account.

## Development and verification

Optional tests use installed executables, isolated home directories and local fixtures. Set the environment variables to absolute paths on your system.

```sh
PI_BIN="$(command -v pi)" npm run test:jobs
PI_BIN="$(command -v pi)" npm run test:host
export FABRIC_EXTENSION="$HOME/.pi/agent/npm/node_modules/pi-fabric/dist/extension-bootstrap.js"
PI_BIN="$(command -v pi)" npm run test:host
PI_BIN="$(command -v pi)" npm run test:fabric
PI_BIN="$(command -v pi)" npm run test:delegate
PI_BIN="$(command -v pi)" npm run test:communication
INSTABOX_BIN="/absolute/path/to/native/instabox" npm run test:cli
```

The Fabric test uses a scripted loopback model. The CLI test uses a loopback HTTP service and the native InstaBox executable, with a dummy key. These tests do not exercise a live cloud account. Version 0.1.0 used InstaBox CLI 0.8.954 in its loopback test. Version 0.1.1 was checked locally with Node 24.24.0, Pi 1.12.0, Pi Fabric 0.154.4 and GDP-wired 0.75.1. Its offline builder checks used cached packages, a local Fabric dependency lock and the saved upstream archive. The [live InstaBox trial](test/INSTABOX.md) separately exercised a real build, restored clone, managed workers and manual Pi Fabric delegations. The managed `run` command remains a controlled diagnostic.

## References

[Pi packages](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/packages.md) · [Pi Fabric](https://github.com/fabric-runtime/pi-fabric) · [InstaBox CLI](https://instabox.sh/docs/reference/cli) · [Snapshot behavior](https://instabox.sh/docs/machines/snapshots) · [Reflex template workflow](https://github.com/monotykamary/reflex/blob/be4171d9ecb342aa09698b24ea261d72a4c3bcd2/integrations/skills/reflex/references/templates.md)


# Pi InstaBox — final implementation plan

**29 December 2026 · Design decision for v1 · Ready for implementation, not approved for live deployment**

**Run the whole job on one disposable InstaBox. Keep the controls on the Mac.** After the Mac sees a durable **Accepted** receipt, closing it must leave the same remote Pi Main working or waiting for a decision. Reopening Pi must let the operator inspect progress, steer that Main and retrieve a reviewable patch without changing the local checkout.

This is the implementation baseline for the remote-job product. It supersedes the earlier Reflex-first recommendation for this use case. The [comparison](INSTABOX-COMPARISON.md), [runtime investigation](INSTABOX-DEEP-DIVE.md) and [Reflex inventory](INSTABOX-GROUND-TRUTH.md) remain supporting evidence. **0.1.1 manages recipes, snapshots and machines. The remote controller, profiles and review workflow below are proposed work.**

## 1. Decisions and release scope

| Decision | Pilot default | Why |
|---|---|---|
| Product | Extend `pi-instabox` 0.1.1 in place. Keep the existing slash command, captured tool, manual confirmations and package format. | The package already checks ownership, records multiple snapshots and requires confirmed removal. Do not add a second manager. |
| Main | One real `pi --mode rpc` process owned by a detached VM controller. | The Mac can disappear without closing Pi's stdin. Reconnecting is a read operation, not a prompt or a session move. |
| Children | Native Fabric `pi-durable`, **process transport, shared daemon off**. One implementer, then a fresh verifier. At most two active children; first fixture uses one at a time. | The process path loads the exact-model guard. Two sequential roles do not require a daemon. Shared hosting worked locally but has different approval, model and shutdown behavior. |
| Operator | Explicit commands and one immutable, validated profile first. Configurator and opt-in ordinary input routing before general release. | Prove the disconnect path before adding implicit submission. |
| Evidence | The controller freezes a candidate and collects tests, applicable proofs and a structured independent verdict. Only a Mac reconstruction can mark it **Verified**. | A normal final answer, process exit or completed review run is insufficient. |
| Resources | One job per worker VM. 120 minutes requested; reserve the final 30 for retrieval. No automatic repair, extension, apply, publish or deletion on job completion. | Make loss, spend and rollback behavior predictable. Provider expiry still deletes the VM. |

**Not in v1:** moving an existing Mac session, a Reflex or hc dependency, a custom Fabric runner, a new scheduler, gateway or dashboard, multiple Mains, distributing work across VMs, GPU provisioning or backend selection. No upstream change is assumed. If the required controls cannot be enforced, block that configuration rather than weakening the guarantee.

## 2. System boundary

```mermaid
flowchart LR
  subgraph Mac[Mac]
    U[Pi conversation and profile picker] <--> M[Pi InstaBox extension]
    M <--> L[Resource intents, job pointers and retained input]
    M --> V[Separate local review tree]
  end
  subgraph VM[One managed InstaBox]
    C[Detached job controller] <--> J[Private journal, inbox and artifacts]
    C <--> P[Pi Main over RPC]
    P <--> F[Native Fabric and trusted extension]
    F --> W[Implementer worktree]
    W --> X[Frozen candidate]
    X --> T[Isolated checks and GDP-wired]
    X --> I[Fresh read-only verifier]
    T --> C
    I --> C
    G[Independent deadline guard] --> C
    G --> P
  end
  M <-->|InstaBox CLI: fixed commands, events and files| C
```

| Owner | Authoritative state | Must not do |
|---|---|---|
| Mac extension | Provider scope, approvals, profiles, resource operations, saved job bindings, input copy, viewer cursor, local review | Run the user's task locally, schedule individual workers or assume a lost connection stopped work |
| VM controller | Attempt owner, RPC pipes, command receipts, journal, deadlines, candidate and result packaging | Hold the cloud management login, accept arbitrary control scripts or replay an uncertain action |
| Pi Main + Fabric | Remote conversation, task plan, native child execution, run status, mesh and decisions | Create or remove cloud resources, declare their own output verified or override the profile |
| Independent VM guard | Absolute cutoffs and the owned process group or service scope, including descendants | Rely on Mac connectivity, Main's cooperation or a controller heartbeat alone |
| InstaBox | Actual machine identity, power, effective expiry and provider jobs | Treat a provider job ID as a Pi session ID or proof of prompt acceptance |

Keep the controller, private journal, evidence, verifier inputs and check definitions outside agent-writable paths. Use a verified OS isolation boundary for executing repository code. A Git worktree, a separate folder or a process under the same unrestricted account is not such a boundary. Give agents only the tools and roots needed. Do not run untrusted tests in the control process or with management access. If containment or evidence protection is unavailable, permit only an explicitly labelled diagnostic fixture; no unattended production job or verified verdict.

## 3. Operator contract

All commands have the `/instabox` prefix. `J` is a stable job ID. `daily` is a profile name, not an executable model alias.

| Stage | Commands | Contract |
|---|---|---|
| Keep | `help`, `recipes`, `init`, `plan`, `build`, `list`, `check`, `launch`, `machines`, `pause`, `resume`, `remove`, `delete` | Keep 0.1.1 syntax, the manual 60-minute launch default and the `instabox` tool. Prevent legacy operations from racing an active job or deleting a pinned image. |
| Image | `refresh fabric`, `promote sn_ID` | Preview exact updates without changing a live job. Promote only the named candidate after an approved disposable restore. |
| Pilot | `doctor daily`, `run daily <task>`, `jobs` | Explain blockers. Preview the complete input, profile, provider access, costs and deadlines before approval. `run` without task text opens an editor. |
| Pilot | `attach J`, `detach`, `steer J <text>`, `decisions J`, `cancel J`, `fetch J` | Reconnect, amend, resolve or stop the existing job. Fetch into staging only. Detaching has no effect on execution. |
| Recovery | `reconcile J` or `reconcile <operation-id>` | Compare local intent, provider facts and the remote journal. Display conflicts and permitted next actions. Never recreate on lookup failure. |
| General release | `configure`, `use daily`, `off` | Edit a revision, enable remote routing in this Pi session or stop forwarding future input. `off` never cancels a job. |

**Status panel:** destination, provider scope, profile revision, job/attempt and machine IDs, Main state, actual child transports and counts, open questions, last event, remaining work and retrieval time, provider deletion time, usage and cost estimates. Unknown prices or stale state stay visibly unknown. Show **Accepted — safe to detach** only after §6 succeeds.

**Input routing:** parse the command and identifiers only; preserve the untouched task suffix, quotes, newlines and spacing. Treat text as data, not shell or slash commands. Reject unsupported attachments or command-like input before submission. In remote mode, keep management commands local, forward only eligible interactive text and ignore extension-generated input. A new task requires preview and confirmation; during a live job make the choice to steer or queue explicit. Never start a replacement job on ambiguous state.

Pi runs registered commands before `input`. Once the router claims a message, catch failures in persistence, dispatch and reporting and return `{action:"handled"}` even on error. Record pending or failed, never fall through. Render a safe transcript with `pi.appendEntry` and `pi.registerEntryRenderer`; handled input does not become normal chat history. Keep sensitive content out of replay entries and local model context. Restore bindings on session start and close only the viewer on shutdown. Do not enable transparent mode until a recording local provider sees **zero** unwanted calls in the real TUI failure suite.

## 4. Image, ownership and approval before allocation

**Starting recipe:** `agent-browser` Linux x86-64, Node 24.24.0, Pi 1.12.0, Pi Fabric 0.154.4, GDP-wired 0.75.1, TypeScript 5.9.3 in GDP's npm tree, GDP skill source `cf12bcd6fd2a68d0200040a2ab0567f8c2f69838`. These are starting pins, not a claim about latest versions. Evaluate 0.154.5 separately. Keep plain Pi for manual use.

1. **Resolve and freeze.** Refresh compatible stable candidates only on request. Resolve the moving base to an immutable version. Record packages, dependency lock or resolved inventory, actual enabled skill file digests, install/verify scripts and helper versions. Hash the complete specification. Preserve a valid existing skill once, install only if absent, reject disabled, incomplete or conflicting copies. An unknown existing source cannot be labelled as the pinned revision.
2. **Reserve before calling the provider.** Scope records by endpoint, account and workspace under `PI_INSTABOX_HOME` or the existing Pi agent directory. Persist operation ID, revision, resource type, planned name/tag, exact request digest and stable create key **before** the side effect. Hold a short registry lock only to reserve or commit. Keep an in-flight reservation while unlocked. Obtain confirmation outside the lock; reread and compare the revision and approval digest before submitting. Reject conflicting operations. Use durable, atomic writes; detect interrupted migrations and preserve a backup.
3. **Build clean.** Use `--no-vault --secrets none`, no direct Secret references, repository, logins or personal state. Request explicit expiry and a readiness timeout. Verify ID, name, ownership tag, scope, future deletion time, readiness and delivery state. Require all existing install/verify checks, complete untruncated outputs, working executables, the enabled skill and a successful TypeScript law. Fail a deliberately broken control. Unknown required fields block automatic dispatch; obtain equivalent trustworthy evidence or stop.
4. **Save deliberately.** Persist snapshot intent before save. Match name, ID, ready state and source identity. A pending, interrupted or ambiguous save stays unresolved; do not unconditionally remove its builder. Reconcile before retry or cleanup and surface actual expiry. Distinguish `saved`, `clone-tested`, `promoted` and `retired`.
5. **Promote by ID.** Restore a disposable clone from `sn_ID`, verify the actual restored identity, size constraints, profile environment, Pi resource loader, CLI versions, skills, a real Fabric host call and scripted `fabric_exec`. Run policy denial and GDP controls. Require an explicit promotion decision, then atomically switch the promoted pointer. Keep the previous known-good ID. A profile pins its own ID; a newer matching digest must not silently replace it.

For builders, clones and workers, a repeated allocation may use the same `--idempotency-key` **only for an identical request**. Never blindly retry create, save, background start or delete. A missing row, missing list item, stale lock or CLI exit zero is not an ownership or cleanup receipt. On deletion recheck scope, ID, name, tag and active references; require matching removal evidence. Preserve unresolved records. Explicitly approve each billable resource and its planned cleanup; job VM removal requires a separate operator decision.

## 5. Profiles, provider access and native Fabric

`configure` has three screens: image, roles/limits, effective remote preview. Await `ctx.modelRegistry.refresh()`, then use `getAll()` and `getAvailable()` to distinguish known, locally available, remotely supported and selected models. Store exact `provider/id` keys. Only selected assignments are executable. A saved edit creates a new immutable revision. The pilot can use one validated file instead of the editor.

**Example profile — placeholders must be resolved before saving:**

```json
{
  "version": 1, "name": "daily", "revision": 1,
  "recipe": "fabric", "snapshotId": "sn_APPROVED", "imageDigest": "RESOLVED_DIGEST",
  "roles": {
    "main":        { "model": "PROVIDER/MAIN_ID", "limit": 1 },
    "implementer": { "model": "PROVIDER/IMPLEMENTER_ID", "limit": 1 },
    "worker":      { "limit": 0 },
    "verifier":    { "model": "OTHER_PROVIDER/REVIEW_ID", "limit": 1 }
  },
  "providerLimits": { "PROVIDER": { "totalJobs": null } },
  "maxChildren": 2, "fallback": "none", "verification": "independent",
  "lifetimeMinutes": 120, "retrievalMinutes": 30, "repairPasses": 0
}
```

`totalJobs: null` means no cumulative plugin quota for that provider, not unlimited simultaneous calls, spend or time. Bind each reservation to job, attempt, profile revision, assignment and role before launch; bind the returned run ID once. A single invocation or model can cover multiple runs. Reconcile abandoned reservations against live runs before release. Use native concurrency and mesh compare-and-swap for overlapping claims; no second scheduler.

**Minimum routing fragment, not a complete permissions policy:**

```json
{
  "agents": {
    "runner": "pi-durable", "transport": "process", "sharedDaemon": { "mode": "off" },
    "maxConcurrent": 2, "maxDepth": 1, "recursive": false, "childQuestions": "route"
  },
  "approvals": { "policyHooks": true },
  "mesh": { "enabled": true }
}
```

- Build a minimal agent directory from trusted image assets. Isolate the session directory, workspace and absolute `PI_FABRIC_MESH_ROOT`. Disable unapproved extensions, project runtime settings, alternate runners, recursive launches, handoffs, actors, durable residency, automatic classifiers and auxiliary model routes. Check effective configuration including environment overrides. Do not grant unrestricted shell access as a substitute for tool confinement.
- The Mac selects only approved host-scoped proxy Secret names after validating the clean worker. Verify delivery into a fresh process. Never copy Pi home, auth files, Mac OAuth sessions, provider key values or the InstaBox management key. Allow only validated endpoints and provider configuration; no arbitrary headers, scripts or local paths. A host restriction is not a model restriction. Require existing provider-side restrictions for hard limits; reject unsupported profiles rather than silently falling back.
- Before inference compare every enabled pair to RPC `get_available_models`; `set_model` for Main and check `get_state`. Check `get_commands`, actual enabled skills, trusted extension registration and a harmless denied-action canary. Refuse on mismatch. Use exact `modelMatch:"exact"` on `agents.run`/`spawn`. Validate normalized assignments and disallow agent-file indirection or unchecked overrides. The hook sees an action, not proof of a role. If a route cannot bind to an approved assignment, deny it.
- Keep Fabric's native workflow phases, worktrees and `agents.run` or `agents.spawn`/`wait`. Main chooses how to solve the task within the assignment set. The mandatory verifier is launched through a fixed host-owned program, not by trusting a model's self-report. No model-controlled code or arbitrary `programs.run` payload crosses the Mac control interface.

## 6. Submission, transport and recovery

### Minimum persisted records

| Record | Fields in addition to version and timestamps |
|---|---|
| Mac operation | Scope, operation ID, revision, immutable request, approval reference, tag, create idempotency key, phase, observed resource IDs and cleanup status |
| Job | `jobId`, attempt, controller epoch, machine ID/tag, provider job ID, Pi session ID and file, image/profile/input/helper/task digests, deadlines, execution state |
| Command | Job, attempt, command ID, expected revision, kind, payload reference and digest, RPC request ID, disposition, outcome |
| Event | Job, attempt, strictly increasing sequence, safe type/summary, linked run, decision or artifact reference |
| Result | Job/attempt, input and candidate tree digests, patch and artifact hashes, required assignments and receipts, tests, proof disposition, verifier verdict, usage, unresolved risks, retrieval deadline |

Keep execution, viewer connection, result verification and resource cleanup as **separate states**. A job can be running while detached, interrupted with a downloadable partial result, or verified with cleanup still outstanding.

### One initial prompt

1. Generate `J` before side effects. Freeze the task, profile and approved input. Reserve and validate the worker as in §4. Bind the provider job ID separately from the stable job ID and Pi session.
2. Stage a versioned controller, immutable envelope, filtered archive and manifest using `instabox push` as files. Verify their bytes before use. Start `instabox exec … --background --json -- <fixed entry> J` with no stdin, prompts or credentials in argv. A returned `{jobId,pid}` means a process was started, not that Main accepted the task.
3. The controller acquires an exclusive lifetime OS lock and durable attempt fence. Matching duplicate starts return existing status. Mismatched immutable input, stale epochs or an unaccounted old process block launch. A released lock alone is not proof of quiescence. Arm the independent guard **before** starting inference.
4. Launch Pi once with a private `--session-dir`, unique initial `--session-id` and only trusted extensions. Subscribe before sending `prompt`; only the controller owns stdin/stdout. Continuously drain bounded LF-delimited JSON, handle backpressure, distinguish stderr and never close stdin on viewer loss. Complete §5 preflight. Record `dispatching` before the RPC write.
5. Commit **Accepted** to the VM journal only after the initial `started` disposition, exact session binding and active guard. The Mac verifies and persists this receipt before displaying safe-to-detach. `queued` is pending delivery; `handled` requires an explicit command result and may never emit `agent_settled`. Neither alone qualifies as started. A missing reply is indeterminate, not permission to resubmit.

### When work is actually finished

Normal path: `preparing → staged → ready → dispatching → accepted/running ↔ waiting → checking → packaging → result-ready`. A delivery gap goes to `unknown` pending reconciliation. A dead controller goes to `interrupted`. Neither state authorizes relaunch. Journal every transition against the expected attempt, epoch and revision; reject late writes from superseded owners.

`agent_settled` ends automatic Pi continuation, **not** the job. Before freezing, confirm a successful final message, delivery or explicit disposition of all accepted amendments, no unresolved decisions, and terminal required writers. Block new writes atomically with the freeze. Keep Pi available for host-owned readback and the verifier until their receipts are collected. `result-ready` means downloadable, not necessarily successful.

### Reconnect and control

Use short `exec --stdin` commands into a private inbox, a bounded read after a cursor, and optional short `exec --stream --json` tails. Parse the outer CLI stream separately from the inner journal. Keep management JSON calls bounded; do not reuse the existing 4 MiB buffered single-JSON adapter for streams, files or all nonzero job exits.

- **Attach:** recheck scope, machine tag, job, attempt and session. Replay after the last durably displayed sequence, deduplicate, then follow live events. Compact UI deltas, not command receipts, unresolved decisions or terminal evidence. A gap needs an explicit marker and authoritative snapshot. Allow multiple viewers but one active control lease with revision fencing. Detach closes only the subscription.
- **Commands:** serialize through the controller. Same ID and digest returns the existing receipt; changed bytes reject. Persist intent → dispatching → acknowledged → observed outcome. A crash between sending and recording the answer is `unknown`. Reconcile, never infer exactly-once delivery. Show `steer`/`follow_up` acceptance separately from observed delivery. Reject changes after candidate freeze; start a new explicit job if needed.
- **Loss:** `jobs ls` is bounded; absence proves nothing. Parse `jobs wait --json` terminal records even on nonzero exit. A terminal `exited/124` is a job exit, not a wait timeout. A wait timeout or unknown response without conclusive evidence never starts a replacement. Reconcile the controller epoch, journal, Pi session and provider. A dead owner is `interrupted`; v1 never silently restarts Main or replays the task. A new attempt requires explicit approval and confirmed old-owner shutdown.

## 7. Human decisions and cancellation

| Channel | Truth and response |
|---|---|
| RPC dialog | `ctx.hasUI` is true in RPC. Persist pending `extension_ui_request` IDs, attempt and expiry. Answer on the original live pipe using `extension_ui_response`. There is no normal response acknowledgement; record the resulting observation or uncertainty. Notifications are not questions. |
| Fabric decision | Use `FABRIC_DECISIONS_CHANGED_EVENT` to wake the viewer; reread the exact record in the job mesh. Answer the open decision via the host answer event or scoped CLI. The first successful compare-and-swap wins. Mirror related UI and mesh requests once, not as two approvals. |
| Critical consent | Require an authenticated operator action bound to job, attempt, fresh nonce, normalized action and argument digest, target, displayed effect and deadline. Only **allow once** or **deny**. Reject unbound, expired, superseded or replayed replies. Labels such as `--answerer person` are not authentication. Machine mutations stay on the Mac. |

Use `childQuestions:"route"` and `holdQuestions:true` selectively for supported dialogs without an explicit timeout. A root-held question is not necessarily human-only. A human-required decision must remain operator-controlled. Do not assume `approvals.headless:"decision"` converts RPC UI into durable decisions. Native dialogs can omit arguments and offer session grants; the trusted hook must correlate a safe summary and digest or refuse the action. No approval by timeout, disconnect, automatic classification or ambiguous response. Check that a held action actually waits rather than returning a queued refusal.

**Cancel:** durably close admission, reject late controls, clear queued Pi input, abort Main, explicitly stop every owned queued or running child and verify terminal states. Caller abort can detach a progressing child. Escalate only to the exact owned job/scope after rechecking identity. Preserve partial evidence. Report `cancelled` only after quiescence, otherwise `stop-unconfirmed`. No automatic VM deletion. Block manual pause/resume or routine removal during active work; any emergency destructive override requires a fresh explicit warning and confirmation.

## 8. Deadlines that survive laptop loss

Use the verified provider deletion instant `D`, not “120 minutes after Main became ready”. **Proposed initial budgets** for the 120-minute profile:

| Absolute cutoff | Nominal minute after creation | Action |
|---|---:|---|
| `D − 45 min` | 75 | Stop new implementation and amendments; freeze or mark incomplete. Reserve 10 minutes for checks and review. |
| `D − 35 min` | 85 | Stop inference and checks. Drain owned processes and package complete or partial evidence within five minutes. |
| `D − 30 min` | 90 | Retrieval only. Offer automatic download while attached. No new work. |
| `D` | 120 | Provider may erase everything. Never promise later retrieval without a separately approved retention service. |

Staging, downtime and human decisions consume this budget. Finish early when possible. Refuse inadequate remaining time, uncertain clock skew or unverified effective settings. Use conservative absolute and monotonic timers; on wake recheck deadlines before more work. A separate VM watchdog or OS service scope must terminate the job's descendants on controller death or cutoff, leaving a protected path for partial packaging. Verify it with an actual orphaned child. Fabric defaults to a 24-hour child timeout; a per-call timeout can raise the configured floor, not lower it. Fabric timeouts and `jobs kill` alone are not the guard.

For unattended runs, offer explicit paid no-idle-pause only where supported and approved, with finite provider deletion and verified runtime limits. Explain ongoing charges during waits. If idle pause cannot be excluded, label the mode interruptible, not uninterrupted. Distinguish paused, stopped, lost and deleted. Resume does not imply a new prompt. No automatic deadline extension. End model access on the VM when checks finish or work stops. Bound any required hard cutoff independently of the Mac. Only the Mac changes the provider's Secret selection; if it is offline, mark that cleanup pending and reconcile on reconnect or confirmed provider deletion. Never put the management key on the VM for cleanup. Lifetime is not a hard dollar cap.

## 9. Workspace and verification contract

**Input `I`.** Preview tracked working-file bytes including staged and unstaged edits, deletions and separately approved untracked files. The effective working tree is one input; never stage, stash or alter the user's index. Retain the exact filtered copy and base commit on the Mac. Exclude repository metadata, secrets, local configuration, sessions, mesh, caches and dependencies unless specifically allowed and safe. Reject escaping paths, unsafe links, special files, case/normalization collisions and unsupported LFS or submodule content. Refuse a changing export. Define one canonical sorted manifest over normalized relative paths, file type, executable mode, length and content hash. Enforce file count and byte limits before extraction.

**Candidate `C`.** Recheck the manifest on the VM and create a clean synthetic input commit, without history. Give writers separate native worktrees from the intended commit; Main integrates. Stop writers before freezing the complete output tree. Account for new, binary, deleted and mode-changed files, not just Git summaries or committed tips. Keep evidence, build outputs and unapproved files out of the candidate. Freeze `C` read-only. Any change invalidates prior tests, proofs and verdicts.

**Evidence path.** Register run and decision listeners before dispatch. Run events provide IDs and status only, and can arrive before `spawn` returns. Bind by assignment and run ID, not label, model or invocation ID. Use versioned, package-owned TypeScript programs via `FABRIC_PROGRAM_RUN_EVENT` with a bounded reply timeout and typed inputs. Preflight and post-settlement `agents.list/status` require no model call. Keep replies short and non-sensitive: Fabric can record host-program output in history. Do not accept caller-supplied source. Collect the structured result directly; do not parse Main's prose.

1. The controller runs prescribed tests and applicable GDP checks in disposable copies of `C` with protected test definitions, bounded execution and no provider access. Record tool versions, commands, exit codes, results and artifact digests.
2. A fixed host program starts a fresh, read-only verifier via native `agents.run`, exact assigned model and a strict result schema. Supply the original task, accepted amendments, acceptance criteria and the frozen checkout, not the implementer's narrative. Require an explicit affirmative verdict on `C`. Record requested and observed models, run ID, transport and verdict. Missing attribution or a failed required child blocks success. No automatic repair in the pilot. A later authorized retry must explicitly supersede a failed assignment, never erase it.
3. GDP-wired is mandatory in the image. For changed checkable rules, state the law and assumptions, compare with real implementation behavior and refute a broken control. Report proved-and-checked, refuted with replay, unresolved or inapplicable with reason. For unconditional SDK proofs require `proven && checked && !assumes`. A bounded search is not proof. Report verification runs separately from solver calls and backend as observed or unknown. Ordinary tests remain mandatory.
4. Produce a binary-capable Git patch `I → C`, manifest, changed paths, modes, hashes, test/proof reports, verifier receipt, usage, status and retrieval deadline. Publish atomically only after all artifacts are closed and checked. The controller's ready result is **not yet locally verified**.
5. `fetch J` pulls to staging outside the checkout, validates identities, sizes, paths and hashes, reconstructs `I` in a fresh review tree, applies the patch there and recomputes `C`. Detect local divergence and report conflicts without altering either version. Never auto-reset, stash, merge, push or apply to the user's project. Apply, publish and cleanup are independent operator choices.

**Verified** requires receipts for the same job, attempt and candidate, all required child receipts, passing tests, satisfied proof obligations, affirmative independent review, confirmed quiescence, intact artifacts and a matching Mac reconstruction. An explicit failed check or rejection is **failed**; missing, untrusted, stale or uncertain evidence is **incomplete**. A cancelled or interrupted result may be fetched for diagnosis but never gains a verified badge merely through download.

## 10. Implementation sequence and exit tests

Work against `pi-instabox` 0.1.1. Paths below are relative to the package. Each step should be independently reviewable. Steps 2 and 3 can proceed in parallel after the job and evidence formats are fixed.

| PR | Code boundary | Required result before proceeding |
|---|---|---|
| 1. Prove the central promise offline | `test/`, disposable `remote/main.mjs` harness, `jobs.js` protocol | Scripted provider; close viewer during a decision, attach from a fresh process, answer, steer, settle. Same session and attempt, one initial prompt, no local fallback. Kill controller separately: interrupted, not restarted. |
| 2. Own resources durably | `manager.js`, `provider.js`, `recipes.js`, `recipes/`, `policy.js`, `proof.mjs` | Scope and migrate registry, short locks plus reservations, create key, save recovery, clone promotion, rollback. Inject crashes before/after every create/save/delete receipt. Preserve failed cleanup and legacy commands. |
| 3. Freeze profile and input | `profiles.js`, `workspace.js`, `test/` | One exact validated file profile, dry-run preview, retained input and deterministic binary round trip. Reject disabled models, unsupported access and unsafe or ambiguous exports. Preserve a dirty index and working tree. |
| 4. Run one managed job | `remote/main.mjs`, `remote/policy.mjs`, `provider.js`, `jobs.js` | Lifetime claim, guard, bounded journal and stdin controls, readiness receipt, timed replay, stop verification. Race duplicate launches, crash around RPC writes, lose viewer, fill journal, stall packaging and kill controller with descendants. |
| 5. Operator controls | `index.js`, `jobs.js`, `profiles.js` | `run/jobs/attach/detach/steer/decisions/cancel/fetch/reconcile`. Duplicate controls return receipts. Wrong profile, attempt, lease, action or expired consent cannot affect the job. Check both live RPC and durable mesh questions. |
| 6. Native roles and verdict | `remote/policy.mjs`, `remote/main.mjs`, `workspace.js`, `policy.js`, `proof.mjs` | Independent read-only reviewer and protected tests. Inject wrong model, alias, rejected verifier, failed child, stale proof, forged report and patched-after-review tree. None may yield Verified. |
| 7. Approved live pilot | One promoted Linux image and a small controlled fixture | Pass the complete checklist below, including interruption, retrieval and confirmed cleanup. An approved image/containment diagnostic may precede this; it does not authorize a live inference run. |
| 8. General release | `index.js`, `profiles.js`, operator docs and offline/live regression suite | Add configurator, opt-in transparent routing, cost/status UX and rollback. Repeat reconnect and cancellation on the shipped image. Require repeatable clean runs and all negative controls. |

Extend the existing GDP checks for publication and deletion with laws for unique ownership, stale-attempt rejection, exact role/capacity/deadline admission and same-candidate completion. Cross-check the actual JS predicates, replay counterexamples and test persistence faults separately. Proving Boolean inputs does not prove the provider, filesystem or process status supplied them truthfully.

## 11. First live acceptance and rollback

**Prerequisites:** operator approves workspace, exact promoted image, nonproduction fixture, provider restrictions, duration, charges and cleanup plan. Use a controlled pause point in the fixture so steering and the decision cannot race a rapidly completed task. No cloud deployment is authorized by this document.

- [ ] On a fresh worker verify identity, actual expiry, idle policy, guard, Pi, Fabric, skills, exact roles, denials and isolation. Record IDs before proceeding.
- [ ] Submit **“Fix retries so a timeout reuses the same event ID.”** Record the accepted session/attempt. Disconnect the Mac during work. Reopen from a new Pi process and verify missed progress and no duplicate initial prompt.
- [ ] Steer **“Also cover a second, genuinely new event.”** Observe acceptance and delivery. Disconnect during a deliberate harmless operator decision, reattach and answer once. Reject a stale or duplicate answer. Do not approve by timeout.
- [ ] Prove through deterministic tests that the retry retains its ID and a new event receives a different one. Reject a broken control. Require a candidate-bound review and applicable checked law. Change a Mac file during the run and confirm staged and unstaged edits survive retrieval.
- [ ] Verify reconstructed bytes, patch, mode changes and evidence. Measure first output, reconnect delay, runtime, peak memory, tokens, cost where known and remaining retrieval window. Confirm worker access removal and separately authorize and confirm VM removal.
- [ ] In separate approved fault trials verify quiet waits, pause/stop, deadline, controller death, orphan termination and interrupted cleanup. A normal success run cannot substitute for these trials.

**Rollback:** disable new remote submissions and transparent routing without executing pending work locally. Keep `jobs`, `attach`, `cancel`, `fetch` and `reconcile` available for existing versions through expiry. Restore the last promoted image/profile pair for future jobs. Never rewrite a live job, silently delete uncertain resources or drop recovery records. Block new dispatch after unauthorized inference, a duplicate owner, false verification, unexplained spend or a local overwrite until investigated and regression-tested.

**After v1:** evaluate shared hosting behind an explicit profile option. Require actual hosted locators, model attribution, child approvals, independent stop and multi-shard load tests on the pinned image. Only then consider multiple Mains with disjoint budgets, sessions, workspaces, meshes and compatible trust boundaries. Never share a VM across incompatible provider access. Retained results beyond expiry need a separately approved storage design.

## 12. Review record and confidence

All three independent perspectives support extending the package and keeping Main on the VM. **Reliability** added durable reservations, an independent guard and quiescence checks. **Fabric and verification** required controller-owned evidence, exact assignment checks and a separate verdict. **Architecture** prioritized the offline disconnect test and explicit commands. The supervisor accepted these changes. The prior shared-daemon-first default was rejected for the pilot, not because hosting failed, but because it adds a second lifetime and approval boundary before it is needed. The editor, transparent mode and scaling were moved later, not made prerequisites for the first disconnect test.

**Observed locally, not live:** 23 package tests, four integration paths, two checked GDP decisions and seven weakened variants refuted. Hosted and isolated scripted children ran on Fabric 0.154.4 and 0.154.5. On Pi 1.12.0 / Fabric 0.154.4, additional isolated tests confirmed a model-free host canary, child status reread after settlement, and a fixed process-backed verifier returning **approve → pass**, **completed/reject → block**, **failed → block**. A loopback CLI test confirmed an actual terminal exit 124 can be reported as 124 with terminal JSON. These tests used Node 26.15.0 on macOS and scripted responses, not the pinned Linux runtime, a protected real repository or live provider service.

**Confidence:** high in the software boundaries, conditional on the Linux containment, provider policy, unattended lifetime and end-to-end evidence gates. If those cannot be enforced without upstream changes, stop at the diagnostic pilot and revisit the relevant constraint. Do not relax the badge or the disconnect promise.

**Audit:** three high-thinking, session-default, read-only roles. Initial Fabric council: two fresh reviews completed; the branch-context architecture seat faulted (`5baec544ca8a417aa65555ff1afdd700`). Synthesis `bbacfdb739d94190a0e20f36eb1ed44d` covered reliability `768bee7abd714316a020f4980b7fc1bd` and Fabric/verification `34f6e097a31441c28d715a55d039e6da`. Only the missing seat was retried as a fresh Pi process (`2204f5ad6bc0483cba7200c880460009`); the supervisor incorporated it directly. Shared report keys: `council/2026-12-29-17-55-41/reports` and `council/2026-12-29-17-58-45/reports`.

**Source anchors:** package `manager.js:144–229,275–312,320–366`, `recipes.js:89–123,160–208`, `provider.js:5–56`, `proof.mjs:1–54`; Pi `docs/cli.md:92–99,198–211`, `docs/rpc.md:48–97`, `docs/rpc-commands.md:7–90,107–128`, `docs/extensions.md:1110–1143,1683–1698`; Fabric `src/protocol.ts:68–135,777–782`, `src/programs/host.ts:65–158`, `src/agents/manager.ts:223–237,1268–1273,2467–2482,2798–2831`, `src/worker.ts:392–408`, `src/core/approval-controller.ts:184–215,279–334`, `src/providers/agents-provider.ts:727–744`, `docs/decisions.md:110–141`. See the [comparison](INSTABOX-COMPARISON.md) for checkout paths, versions and prior test boundaries.

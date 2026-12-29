# Pi InstaBox vs. the Reflex-first plan

> **Implementation baseline:** [Pi InstaBox — final implementation plan](INSTABOX-FINAL-PLAN.md). The comparison below is the evidence record. For the first pilot, use process-backed children and reserve time for verification and packaging before retrieval.

**Recommendation for the 29 December 2026 brief: extend Pi InstaBox 0.1.1 in place. Run Main on the VM from the first prompt. Do not put Reflex, hc, a Mac-side Fabric runner, or a second machine registry on this path.** Keep Reflex as a separate option for people who want to move an existing desktop session, use Link or collect a Git lane.

The deciding test is: **what must stay alive when the Mac disappears?** In the new design only the VM, its job controller, Pi RPC and the required providers must remain available. The Mac can lose its viewer without losing the job. Reflex can also start remote processes, but a Reflex terminal or transferred Pi history does not implement this job's acceptance, control, replay or verification contract.

## What was compared

- The earlier [feature map](INSTABOX-GROUND-TRUTH.md), [decision](INSTABOX-DECISION.md) and [runtime investigation](INSTABOX-DEEP-DIVE.md). Those were plans and offline experiments, **not a shipped `fabric-delegate` extension**. Their goal was to expose Reflex capabilities with minimal new Rust.
- The Pi InstaBox package `pi-instabox` (`P`), version 0.1.1, plus the proposed architecture supplied in the conversation. The package manages recipes, snapshots and temporary VMs. There is no `jobs.js`, `profiles.js`, `workspace.js`, remote controller or session router in that version.
- Reflex `847cec37` (`R`, `monotykamary/reflex`) and Pi Fabric (`F`, `fabric-runtime/pi-fabric`) at the recipe release `358bfc0a` / 0.154.4 and local `961a20df` / 0.154.5. Fabric line references below use the local checkout unless noted. Pi SDK references use 1.12.0.

## Which design wins where?

| Requirement | Earlier Reflex path | 0.1.1 + proposed job design | Choice |
|---|---|---|---|
| Control machines already managed by Reflex | Native aliases, hc registration, Link, app supervision | Separate registry knows only its own resources | Reflex for that fleet. Never let both delete the same VM. |
| Disposable job with a hard end time | Guest clock and idle supervision; not a deletion guarantee | Already requests provider deletion, disables Vault/Secrets at create and checks tagged identity | Existing package. Require positive evidence before dispatch. |
| Reproducible Fabric image | Skill-led preparation, mutable local baseline and named snapshot | Exact package pins, script digest, saved snapshot IDs and versions; restore promotion still missing | Package with a disposable clone gate. |
| Leave a running Main and rejoin it | A move closes and resumes between turns. A remote terminal can keep running but has no job-level replay protocol. | Proposed VM process owns Pi RPC, command receipts and journal. Mac is a viewer. | New design. A process restart is recovery, not reconnect. |
| Delegate children | Mac runner would need remote status, result, liveness and cancellation | Main and children share one VM; native Fabric can already run them | Use native Fabric locally on the VM. No custom scheduler or runner. |
| Return work without touching a dirty Mac tree | `sync` includes `.git` and nonignored untracked files; lane fetch returns committed tips, not dirty edits | Proposed filtered input commit, binary patch and reconstructed review tree | New design. Retain the original input, not only its digest. |
| Independent verification | Not an earlier goal | Two Boolean policy proofs exist. Candidate verification is proposed. | Keep the proofs; separately require candidate-bound receipts. |

Reflex evidence: `R/helpers/src/cli/machine.rs:352–405,485–570`, `setup.rs:115–208`, `transfer.rs:321–342`, `transfer/lanes.rs:500–595`, `R/app/Sources/Reflex/HerdrMove.swift:6–12,222–300`. In particular, Reflex can forget a machine after a failed provider deletion. `P/manager.js:215–229` instead requires the matching ID and `deleted === true` before removing its row. Replacing that with the Rust command would regress recovery.

## What I reproduced locally

The tests used temporary homes, synthetic project data, an injected provider or loopback HTTP, and scripted model responses. Real executables: Node 26.15.0 on macOS, Pi 1.12.0, InstaBox CLI 0.8.957. The 0.154.4 run used the cached published bundle with the local dependency tree, not the Linux image's Node 24.24.0. The two versions declare the same dependencies. All temporary test daemons were stopped.

| Check | Result |
|---|---|
| Package regressions | **23/23** unit tests, bare Pi RPC, Pi RPC with Fabric, a scripted `fabric_exec` call to `extensions.instabox`, and the native InstaBox CLI against the package's loopback service passed. Repeated the Fabric host and captured-tool checks on 0.154.4 as well as 0.154.5. |
| Snapshot identity | The native CLI sent `--snapshot sn_…` as `snapshotId` to the fake service. Its help explicitly accepts ID or name. Prefer ID. This settles client serialization, not a real restore. |
| GDP-wired 0.75.1 | Reran `proof.mjs` in a disposable copy: two checked decisions without assumptions, 16 + 8 Boolean cases and 4 + 3 weakened variants refuted. This proves the Boolean predicates, **not** that their inputs accurately describe a machine. |
| Shared execution, previously blocked by socket binding | On **both** Fabric versions, the proposed pilot config launched two `pi-durable` children on `hosted` transport. Two conversation IDs matched the run IDs; one shard served both, with `maxShards: 2`. Turning sharing off produced two `process` children. The scripted endpoint received the expected worker and verifier models in both modes. |
| Negative model control | A registered policy hook denied a third, available but disallowed model on `agents.spawn`. Zero requests for that model reached the endpoint. This tests one admission path, not all provider traffic. |
| Held questions, 0.154.4 | With the proposed JSON, requesting `holdQuestions: true` failed **before any child inference**. Adding `agents.childQuestions: "route"` admitted both children. Separately, a fresh CLI process listed and answered a synthetic user-held mesh question; a second answer was rejected. This was not a real disconnected child dialog. |
| Failed verifier, 0.154.4 | A deliberate model error produced `worker: completed`, `verifier: failed` in both run events and daemon records. Main still returned a normal answer and `agent_settled`. **Main settlement cannot certify a patch.** |
| Local input failure, Pi 1.12.0 | Handling the input or catching a simulated dispatch error and returning `handled` caused zero local requests and zero ordinary history messages. An uncaught input-handler exception yielded `started` and **one local model request**. Tested via RPC with a temporary extension; the TUI still needs its own test. |

For the routing trial, a real `pi --mode rpc` process ran `get_available_models → set_model → get_state → prompt`. Its scripted first response called `fabric_exec`; the program used two exact-model `agents.spawn` calls and `agents.wait`. I correlated the Pi event bus with the returned locators, `pi-fabric daemon ls/status` and loopback request bodies. In the pinned success case both children had invocation `call_main` but distinct run IDs `54f91fff…` and `75abecca…`. The test verifier was a routing fixture, not a substantive code review.

## Changes to make before relying on the plan

### 1. Record intent before allocating, not after

`P/manager.js:56–68,144–213,405–407` holds `operation.lock` across confirmation and network work. It generates the name/tag inside `create` and saves the row only after receiving the response. I simulated a lost response after creation: the fake VM existed and no registry or recovery intent did. A second VM-side job claim cannot prevent a duplicate **VM**.

Persist the scoped job ID, planned name/tag, canonical request, snapshot ID and stable provider `--idempotency-key` before submission. Only reuse a key for identical flags. Use a short lock to reserve a revision and another to commit after rereading it. Revalidate after approval. Use a separate VM-side exclusive claim for the controller and a separate attempt/command ledger for Pi. Never resend an uncertain prompt or steer solely because its acknowledgment was lost.

### 2. Separate “saved”, “restored” and “promoted”

`P/recipes/fabric.json` pins packages but names a moving `agent-browser` base. `P/recipes.js:89–123,160–208` hashes the recipe and generated scripts; the existing-skill check tests enabled, nonempty files, not their exact bytes. `P/manager.js:275–312,320–366` inserts a ready save immediately, selects the first matching digest, and attempts builder removal even after an ambiguous save. In a synthetic pending-save test, the builder was removed and there was no registered snapshot. In another, launch accepted a parseable **past** expiry with missing restored snapshot ID, runtime readiness and delivery fields. These are fixture findings, not claims about the provider's normal responses.

Resolve and record the base and actual skill provenance. Reconcile ambiguous saves before cleanup, subject to the provider expiry. Keep `candidate` and `promoted` separate; remote jobs must use an exact promoted ID. Verify a disposable clone under the actual login environment, including Fabric discovery, one real `fabric_exec`, GDP positive and negative controls. For unattended dispatch, missing proof of identity, delivery or sufficient remaining lifetime is a blocker. Preserve manual rollback by ID.

### 3. Make the Mac a viewer, including when forwarding fails

`P/index.js:3–8,37–80` implements a fixed-token grammar, a command and one sequential tool. Keep it for legacy management. Parse only the prefix and identifiers for `run`/`steer`; preserve the remaining text. Start with explicit `/instabox run` before transparent routing. Once a remote input is claimed, even errors in persistence, dispatch or UI reporting must end in `handled`. Reject unsupported input explicitly. Do not accidentally route extensions' own messages back to the VM.

Handled input does not create a normal local transcript. Use `pi.appendEntry` + `pi.registerEntryRenderer` for a safe local view and durable job pointers, not `sendUserMessage` or an ordinary model-context message. Scope attachment to the local session. The authoritative Pi conversation stays on the VM; define what remains readable locally after deletion. Keep the management extension on the Mac, not in the agent image.

Pi sources: `dist/core/extensions/runner.js:1216–1253`, `dist/core/agent-session.js:1773–1842,1876–1888`, `docs/extensions.md:1110–1140,1627–1636,1683–1698`, `docs/rpc.md:56–69,93–97`.

### 4. Correct the approval and role contract

Add `"childQuestions": "route"` under `agents` if child dialogs must reach the operator. Use `holdQuestions: true` selectively for supported asks without their own timeout. Default routed dialogs time out after ten minutes. A held question can outlive the VM unless the controller enforces the job deadline.

- **Pi RPC UI:** the test reported `hasUI: true`. Keep the original process and its stdin alive. Journal pending request IDs with attempts, expiry and cancellation. `approvals.headless: "decision"` is for a genuinely no-UI context, not a conversion of every RPC dialog into durable state.
- **Fabric mesh:** consume `FABRIC_DECISIONS_CHANGED_EVENT` as a notification, reread the record on the job's absolute mesh root and answer once. A user approval is not the same as a root-held question. CLI answerer labels do not authenticate a person. Keep destructive Mac actions behind actual local confirmation.
- **Child policy:** routing dialogs does not generate them. The hosted runner passes `model`, not a separate `modelMatch` or `approvalMode`; shard approval mode defaults to `allow`. `policyHooks: true` does not register a hook or enforce a profile in every process. Require a startup denial test and verify observed requests. Use provider-side restrictions for hard guarantees, or refuse that profile.
- **Evidence:** use run ID, not invocation ID, label or model alone. Two roles may share a model. Bind each approved assignment and reservation to the resulting run; reconcile failed admissions and queued launches. `workflow.agent` returns text/value, not the full receipt; keep `agents.run` or `spawn`/`wait` results for required roles. Never derive a verified verdict solely from Main-authored text or files.

Fabric sources: `F/src/config.ts:127–132,371–377,665–667`, `src/agents/manager.ts:1268–1273,1505–1536,1870–1883`, `src/agents/hosted-run.ts:425–457`, `src/daemon/hosted-runner.ts:211–241,317–354`, `src/daemon/shard.ts:958–986`, `src/cli/decisions.ts:18–29`, `src/protocol.ts:68–97,738–754,777–782,856–878`, `src/runtime/quickjs-runtime.ts:689–705`, `docs/decisions.md:110–141`.

### 5. Put the deadline and result gate in the VM controller

`P/provider.js:5–56` buffers 4 MiB and treats nonzero exit as failure. Keep that adapter for small calls. Add a typed job-wait result and a separate bounded streaming reader. The CLI's `jobs wait` forwards the job's exit code too: use terminal JSON when present, not just 75/124. `jobs ls` only covers the newest 200. `exec --background` accepts no input. Stage an archive and envelope first, then launch with an opaque ID. A dropped viewer must never close Pi stdin.

Fabric's default child timeout is **24 hours**, and a per-call timeout can raise, not lower, the configured value (`F/src/agents/constants.ts:10–17`, `src/agents/manager.ts:223–237,1432–1435`). Compute absolute cutoffs from the verified `deleteAt`, including staging and time for packaging. With a 30-minute retrieval reserve, a worker that already spent 12 of its 120 minutes starting has at most 78 minutes left before retrieval, not 90. Enforce this even while blocked on a human. Stop admission, cancel owned work and verify terminal states; a detached daemon can outlive the controller's process group. A paid no-idle-pause choice is distinct from provider deletion and runtime caps.

Freeze the filtered input on the Mac outside the checkout. Build the patch from that synthetic input to the frozen candidate, including new and binary files. Require all mandatory run outcomes, tests, applicable checked proofs and independent verdict to refer to that candidate. Reconstruct it locally and verify the digest before offering review. If the user edits locally, preserve both trees. Explicit apply, publish and removal remain distinct. Transport hashes establish byte agreement, not that an independent reviewer actually ran.

## Recommended implementation order

1. **Harden the existing manager:** scoped intent, stable create key, short locks, positive restore checks, clone promotion and cleanup reconciliation. Preserve the current manual interface.
2. **Prove the central promise early:** one fixed validated profile, one filtered fixture, one detached Main, explicit `run/jobs/attach/fetch/cancel`, a VM deadline and a separate review tree. Kill the viewer after acceptance. Reattach from a new Pi process to the same session and attempt without re-prompting. A test-only milestone, not a verified release.
3. **Add operator controls:** profile editor and `doctor`, steering receipts, mediated decisions and only then transparent input mode. Test provider loss and a decision during disconnect. Expand the journal only as needed.
4. **Gate the release:** two child slots, exact role admission, separate worktrees, candidate-specific evidence, one bounded repair and mandatory negative controls. Run the proposed retry-ID task on a permitted live VM, including a genuinely new event, changed local files and confirmed cleanup. Defer multiple Mains, GPU work and a custom runner.

**Still untested:** real image build/restore, unattended Linux execution and idle behavior, real provider restrictions, laptop disconnect/reconnect, end-to-end child dialog delivery, a second active shard, a verified patch round trip and expiry/cleanup on a live VM. No live cloud, real model account or production repository was used for the trials.

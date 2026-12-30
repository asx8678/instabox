# InstaBox live trials — 2026-12-29 to 2026-12-30

**Passed for the tested image and synthetic tasks.** The managed `run` path is still a loopback diagnostic. The newer `code` path uses real host-connected models and managed Linux workers. Earlier model examples used separate, manually launched workers. This is not approval for arbitrary remote code, external credentials or production workloads.

## Focused projects, automatic routing and mixed tests

**2026-12-30 UTC.** A fresh builder installed protected release `add2463aec2c0ebb82167c9b5f87821f4bd7488d50c910d82fde2cebe4b82b1c`. A disposable Linux clone ran Pi Fabric and the isolated test probes (passing Node and mixed TypeScript/Python, failing Node, failing TypeScript and failing Python). The verifier removed the clone before promoting image `87a5def2be5d37451d667d93534de00536e897aa7183b1dfd8e3e742d1ed7870`, preserving the prior promotion.

A scripted interactive operator registered the actual Pi input handler in `route auto projects-v2 --warm --test --focus=src/,spec/` mode. It left an explanatory question local and delegated a coding task to one real VM. Of **146 tracked files**, 17 went to the models. The pilot checked all three real host-mediated prompts for a marker in the other 129 files; none contained it. The canonical candidate was **40,929 bytes**. The entire filtered tree went to the VM, not just the focused files.

GPT-6.3 Astra planned and implemented the change. A separate GPT-6.2 Astra verifier approved it. `src/sum.mts` and `src/mathops.py` changed; the two locked suites passed with a `node-python` receipt and the guard exited at revision 18. The host retrieved 52,086 bytes into a private review with zero conflicts. The working files and Git index remained unchanged. Builder, verification clone and coding worker were removed. No real customer repository, automatic merge, maximum-size capacity test or direct DeepSeek inference was involved.

## Live coding-worker suspension and recovery

A separate test used the previously promoted three-file image (`0084144102f3…`) and one new worker. After the first sealed review, the harness made **no guest calls** through the idle interval. The provider reported `suspended` at 641 seconds; this is the observation time, not the exact transition. `status J` did not wake the VM. A second, separately approved `--warm --test` request made exactly one resume, uploaded fresh working files and started a new job and session on the same VM. The new spec, new local comment and both independently reviewed edits were verified. Both isolated test runs passed; both reviews were accessible, the index was unchanged and expiry was not extended. One creation, two approvals, six real model calls, six delivered replies and confirmed removal. No VM was kept alive by a reader during the idle test.

## Autonomous inference gate

The workspace had no `PIIB_DEEPSEEK` proxy configured. The test key could read metadata but lacked workspace-admin permission to provision a disposable non-credential marker (`missing_scope`); no marker was created. No real DeepSeek credential was copied or issued. The [provider contract](https://api.instabox.sh/v1/openapi.json) and inactive delivery shape were checked. [Detached test](detached.test.js) covers real staging, journal, role admission, packaging and replay without a host read until sealing, using fixture provider responses. [Proxy checks](autonomous-access.test.js) and [live API fixtures](live.test.js) test approval, delivery and denial. **Real Mac-offline DeepSeek inference is not yet verified.**

## Multi-file coding and warm reuse

**2026-12-30 UTC.** A disposable builder installed protected release `56d38393b7c197ccba0337d91d15a848820c1539e7100af40fd15b9e5cc7ab5a`. An independent Linux clone ran native Pi Fabric with scripted responses, then ran a passing Node fixture and a failing control under separate admitted services. Promotion followed clone removal, preserving the previous image. The new image digest is `0084144102f3cbf8ea612d4f2b444ff1eceb4a42f9db0a98f357783d6a1dc851`.

A scripted operator used the real `code projects --warm --test` parser, connected client and `diff` path with a disposable three-file Git checkout. Both tasks used actual model calls via the Mac, two distinct native Pi child IDs, and a second Linux service for `spec/sum.test.mjs`. No provider credentials were sent to the guest. The test file was locked during each job.

| Job | Live result | Sealed download |
| --- | --- | ---: |
| Fix subtraction and a mislabeled operation | `src/sum.mjs` returned `a+b`; `src/label.mjs` exported `sum`. Independent approval and isolated tests passed. | 528 bytes |
| Change both modules for a newer local spec | Same VM, new input, epoch and Pi session. Returned `Math.max(a,b)` and `max`, preserving the new local comment. Independent approval and isolated tests passed. | 555 bytes |

Between jobs the harness explicitly copied the first two reviewed source files into the synthetic checkout, added a comment and replaced the local test cases. There was no automatic merge. Each download changed two files in a private review only; the working files and Git index remained unchanged by review. The original job remained accessible after the second completed. Two approvals, one worker creation, two starts, four input uploads, six model calls and six delivered replies. Both journals settled at revision 18 with exited guards, matching test receipts and the same VM expiry. Main and implementation used GPT-6.3 Astra; independent verification used GPT-6.2 Astra.

Three removals (builder, clone, coding VM) were confirmed in the scoped ledgers and checked against the provider list. Saved snapshots may still incur storage charges. This trial exercised **running** worker reuse; paused resume, a lost wake reply, test-evidence mismatches and refusal of a ninth job were tested offline. It did not wait for provider idle suspension or deletion. The [offline integration test](project-live.test.js) exercises both successful and failed tests without sending any real project files. The release checks do not establish that a test suite is complete or a locally merged result is correct.

## Connected coding pilots

**2026-12-30 UTC.** Built and promoted a new protected Fabric image after a disposable clone exercised the native three-role path with scripted replies. The previous promotion was retained. The following tasks used real Pi model calls from the Mac, actual Pi Fabric child processes inside separate guarded Linux workers, and scripted interaction with the extension's slash-command handler. Only synthetic one-file Git projects were transferred. No unrestricted network or credential delivery to the workload, no user checkout changes, no automatic chat routing. This is not a manual TUI usability test.

| Assignment | Observed evidence |
| --- | --- |
| [Broken retry helper](fixtures/retry.mjs) → [returned module](pilots/retry.mjs) | The launch client exited after Main, leaving a concurrent local edit. A fresh process ran `pickup`: no second VM, upload or Main call. The implementer preserved zero IDs; the independent verifier approved. Protected checks passed on the VM and host (144 each); the original failed. The 213-byte sealed download entered a private merge review. Separate merge and undo approvals preserved the concurrent edit and the exact staged index. |
| [Delivery counter](fixtures/delivery.mjs) → [returned fix and tests](pilots/delivery.mjs) | Free-text request, not the retry contract. Correctly distinguished latest numeric attempt from array order and broke ties by later position. The verifier approved the same file. Automatic review downloaded 2,793 archive bytes and explicitly reported that no project tests had run. Checkout and Git index unchanged. |
| Clarify delivery semantics | Main asked whether to count any delivery or only the latest attempt. Dismissing the editor submitted zero role commands. `pickup` reopened the same question without another Main call. The scripted operator separately approved “latest only”; both child prompts included that answer. The private review contained the approved fix. Both returned tests subsequently passed locally. |

Each job used exactly one `openai-codex/gpt-6.3-astra` call for Main and one for the implementer, then one `openai-codex/gpt-6.2-astra` call for the verifier. Two distinct native child IDs per job. All three journals settled at revision 18 with an exited guard. Builder, clone and all three workers were confirmed deleted. Saved images may incur storage charges. Byte counts exclude transport and metadata overhead.

After inspection, we ran the **exact** returned files locally with restricted Node permissions. All eight delivery tests passed; five failed against the original function. A separate oracle agreed on 22,621 frozen event sequences. We also checked 360 combinations against the returned retry JavaScript, including numeric versus string keys. Replay the first two inspected files offline from `pi-instabox/` with `node --test test/pilot-replay.test.js`. The test pins both SHA-256 receipts. New remote results are never loaded as tests automatically.

## Image and cleanup

- InstaBox CLI `0.8.959+64307d1435`, `agent-browser@2026-12-26.t4e5a40ad`, Linux x86-64, 4 vCPUs, 8 GiB. Node `24.24.0`, Pi `1.12.0`, Pi Fabric `0.154.4`, GDP-wired `0.75.1`.
- The initial builder stopped before saving. A clean-home reproduction found an advisory about the pinned GDP skill description. With the narrow warning check in place, the second live builder installed and verified the packages, proved the positive control and refuted the broken one. The saved snapshot was `ready`; its protected `SHA256SUMS` matched the local release.
- A fresh clone passed version and GDP checks, package inventory, Pi resource loading, isolated systemd startup/shutdown and the Fabric policy denial control. The clone was removed before switching the local promotion pointer.
- In the initial pilot across both build attempts: two builders, one verification clone and four workers. The final read-only audit matched all seven create receipts to seven confirmed removals, found no remaining trial VM or unresolved operation, and rechecked the promoted snapshot and its manifest. The saved snapshot remains billable storage. No expiry or price guarantee was tested.

| Evidence | SHA-256 |
| --- | --- |
| Recipe | `abdb5ab0e0b1bcd30cbd6e61f164b28eb2abebc299e01895dc76d3e2aafde4d3` |
| Protected release | `f49a338e528605715529b709404b59f6419346acb65d9eb3d06dd334f3326dde` |
| Promoted image evidence | `a59d3cdd34a9f247548a958aa81a144f5779b783bddc261d1ef2ae03737fb523` |

## Pi Fabric examples on manual workers

The [repeatable example](../README.md#delegation-example) sends only `test/delegate.mjs` to a fresh worker. It runs Pi with the installed Fabric extension, a private temporary home, separate read-only `pi-durable` children, process transport and shared daemon off. The default loopback replies are scripted. This checks real delegation, tool calls and resulting files, not model reasoning.

For the live trials, a temporary adapter connected the VM’s loopback model interface to **host-side** `openai-codex/gpt-6.3-astra` calls. Pi, Fabric and file operations ran on InstaBox. Only checked synthetic data and short answers or action choices crossed the private execution channel. Model output was never used as shell or TypeScript source. No public port, provider key, Pi login or InstaBox management key was sent to a worker. The adapter is not part of the shipping plugin.

| Task | Checked result |
| --- | --- |
| Paid orders | One child read `orders.json`. Main wrote `3543` cents: 2 × 1,599 + 345, excluding the void row. |
| Free shipping | A different child read `shipping.mjs`. Main changed `>` to `>=`. At 4,999, 5,000 and 5,001 cents the function returned `false`, `true`, `true`. |
| Retry report | A separate trial used five model choices: dispatch specialist, deliveries file, shipment ID, write report, final response. Main made three turns, the delivery child two and billing zero. Both `retry.txt` and the response were `TX9`. An independent calculation selected the highest attempt per shipment, not the last row. |

The first two tasks passed both the scripted control and a run using real answers from the host model. The last trial allowed only fixed actions and a small set of typed choices. It also repeated the documented stdin invocation on the installed image.

## Managed diagnostic on fresh workers

The [managed client](../README.md#controlled-worker-diagnostic) sent one synthetic tracked `sample.txt`, not the development checkout. Each trial recorded one started prompt, acceptance, a held decision and queued steering. Both provider jobs exited with code 0 and both guards reported `exited`. The fetched archives passed the client’s digest and reconstruction checks. Neither trial changed the source checkout.

| Trial | Journal and fetched evidence |
| --- | --- |
| Allow once | Steering delivered, answer observed, `settled`. Complete 174-byte archive. Only `instabox-diagnostic.txt` was added, with the expected approved-once text. |
| Cancel while waiting | Queued steering cleared, abort acknowledged, `cancelled`. Partial 76-byte archive. No marker and no changed paths. |

The two `run` trials used `fixture/mock`, not the live example adapter. These are application-level checks of expected behavior, not the product's independent verification verdict. See [local Linux trials](LINUX.md) for controller-crash and orphan-process tests.

## Warm workspace trial

This trial used a **new** protected release, a separate test registry and synthetic data. It did not repoint the earlier saved snapshot. Times are single observations, not service guarantees. Model replies in this trial were scripted on loopback; Pi and Fabric ran on real InstaBox workers.

- **Manual Pi Fabric:** `warm sn_ID` provisioned a VM in 29.1 s. The [billing and shipping example](delegate.mjs) returned `3543` and passed the 5,000-cent boundary. Repeating `warm` from the same project returned `reused` in 3.2 s. After an explicit provider pause, the same command resumed the VM in 11.5 s. Without another upload, the [two concurrent children](communication.mjs) returned `東京/17`. The machine ID and deletion instant stayed fixed. The worker was removed.
- **Managed Pi RPC:** one launch took 48.8 s and uploaded the single-file input and envelope once. The first turn obtained a one-time marker decision. The next prompt, including `東京`, took 11.2 s to submit and reached idle at revision 13. The controller and Pi PIDs, session ID and file, initial acceptance, epoch, VM, work cutoff and expiry all matched. There was no second upload or launch. The viewer then disconnected entirely.

**Automatic pause and wake.** With a reported idle policy of 600 seconds, provider-only `get` checks found the detached VM `running` after 9m19s, `suspending` after 10m36s and `suspended` after 11m51s. These are observations, not the precise transition times. There was no Mac-side suspend call. `status` did not resume it. `continue` made one no-Vault resume and submitted the third task in 24.2 s with zero new launches or uploads. The same Pi, controller, session, acceptance and deadlines were verified again at idle revision 17. `close` produced `settled`, an `exited` guard and revision 20. `fetch` reconstructed the first turn's approved marker and the unchanged synthetic input outside the original checkout.

The final audit matched **four creates to four confirmed removals** (builder, verification clone, manual worker and managed workspace), no remaining trial VM and no pending operation. The test-only snapshot was removed after identity and provenance checks. The original saved image was not changed. Later client hardening waits on a `suspending` readback before attempting a wake and rechecks the guest clock even on already-warm follow-ups. Those cases were exercised with the recording provider; timings above describe the live trial, not a benchmark of the extra checks.

## Incremental sync trial

One manual Linux worker from the existing promoted Fabric image, a separate local registry and a synthetic Git checkout. The trial used the real CLI, `warm`, the packaged sync program over stdin and local Git. Fixed test edits on the VM stood in for a task; no model or real project files were involved. No snapshot was built or repointed.

| Operation | Observed result |
| --- | --- |
| Initial `sync` | 45 file-content bytes; working text rather than the staged or committed version. No `.git` or unrelated untracked file on the VM. |
| Concurrent edits → `diff` → `merge` | 41 returned bytes. Git combined non-overlapping changes, including `東京`. Executable binary addition and deletion matched. `diff` left the local file unchanged. |
| Next `sync` → `diff` | 38 bytes for the one modified file in a fresh directory on the same VM. The unchanged comparison returned zero file-content bytes. |
| Both sides replaced the same text | One overlap; merge refused until `resolve … 1 remote`. Merge installed the remote version. `undo` restored the local version, with the index and unrelated file preserved. |
| Cleanup | One create, one confirmed removal, no remaining trial VM or unresolved operation. |

Byte counts exclude helper, metadata and encoding overhead. This was not a maximum-size transfer or a managed live checkpoint test. Additional stale-review, cross-target recovery, editor-race and raw-HEAD checks were tested offline after the trial.

## Automatic return trial

**2026-12-30 UTC.** Built a new protected Fabric snapshot, verified it on a disposable clone and promoted it, retaining the previous pointer. The tests used the actual command handler with a scripted interactive UI, the real provider CLI, Linux workers and disposable local Git projects. No user repository, model login or external inference was used. The managed job used real Pi RPC with the loopback fixture. This was not a production coding task or a manual TUI usability test.

| Action | Observed result |
| --- | --- |
| `workspace` → `decisions` | The observer stopped for the allow-once question. On approval, idle revision 9 returned 35 file-content bytes. The private review contained the diagnostic marker and a concurrent local change. No checkout change before approval. |
| Approved `merge` → `continue` | Idle revision 13 reused the worker and Pi session. No new content bytes, no changed files. One worker launch and only the original input and envelope uploads across both turns. |
| `close` → `undo` | The exited guard and complete archive at revision 16 triggered a 162-byte sealed read. Undo removed the approved marker, kept the concurrent local edit and preserved the Git index byte for byte. No `status`, `attach`, `sync`, `diff` or `fetch` command in this sequence. |
| `warm` on a separate worker | One command, two approvals (VM, then files and watch). Uploaded 31 working bytes, not the committed version. A fixed remote Unicode edit and a concurrent local edit combined in the review after one watch. Downloaded 33 content bytes; checkout and index untouched. |

The builder, clone and both workers were removed. The promoted and rollback images remain saved and may incur storage charges. Byte counts exclude metadata and transport overhead. The manual watch observed one edit, not proof of task completion. The command-to-archive sequence also runs offline in `test/live.test.js`. Additional receipt matching, timeout, cancellation and empty-directory watch cases were checked offline.

## Communication follow-up

Three further workers used the same promoted image. All three had confirmed removal receipts, with no trial VM or unresolved operation left. Times below are individual observations, not service guarantees.

**Managed status and recovery.** Two real jobs used the command handler with a recording UI, a synthetic UTF-8 file and the controlled Pi diagnostic. We deliberately hid the acknowledgement **after** the provider accepted a multiline steering command, then simulated a failed display. In the second run we also detached a viewer with a read outstanding. Neither that late response nor the failed display advanced the cursor. The next viewer saw the missing range without another submission.

| Successfully displayed sequence | Operator-visible progress (condensed) |
| --- | --- |
| 1–5 | `ready → dispatching → prompt-started → accepted → decision` |
| 6–8, after reattach | `command-intent → command-dispatching → command-queued` · `steer:queued` |
| 9–13, after denying the write | `command-intent → command-dispatching → command-observed → command-delivered → settled` · `steer:delivered answer:observed` |

Each job had one prompt start, one session, one steering action, one denial and 13 sequential events. The guard exited. The fetched report was byte-identical and no marker was created. The first run repeated the waiting **notice**, not the command, after acknowledging events 1–5. The corrected viewer emitted no idle duplicate. The later `Delivery unknown` wording and mismatched acknowledgements were tested with the recording provider. A follow read took 4.6–6.0 s including identity and delivery checks; with the three-second delay, idle refreshes were 7.6 and 9.0 s apart. This is a journal viewer, not a token stream.

**Parallel delegation.** On a separate manual worker, the [streaming test](communication.mjs) ran with loopback replies (7.0 s) and host-backed Astra replies (14.9 s), excluding provisioning. Pi Fabric launched stock first and triage second. Both read their own CSV before either answered. The first wait timed out without cancelling stock. Triage returned `東京` first. Main collected it, then resumed stock by its original handle in a second `fabric_exec` call. Stock returned `17`, calculated as `(19 − 4) + (8 − 6)`. The final response was `東京/17` in both trials. All seven model-interface requests had the expected tool-call history; neither split arguments nor split UTF-8 writes corrupted the result. The two live answers came from the private host adapter, not from model credentials on the VM.

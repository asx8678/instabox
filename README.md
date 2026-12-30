# Pi InstaBox

The implementation lives in [`pi-instabox/`](pi-instabox/README.md), extended from the original 0.1.1 package. [`INSTABOX-FINAL-PLAN.md`](INSTABOX-FINAL-PLAN.md) is the implementation plan. The other `INSTABOX-*.md` files are supporting investigations.

## Delegate a coding task

From your Git root, try `/instabox code projects-v2 --warm --test --focus=src/,spec/ Fix the calculation and related modules`. The [coding workflow](pi-instabox/README.md#multi-file-projects-tests-and-warm-workers) supports **128 selected files / 128 KiB JSON** in a filtered tracked tree of up to 2,000 files / 32 MiB. The VM receives that tree; only selected files go to models and isolated Node, TypeScript or Python tests. Use `/instabox diff J` to review. Merging is always explicit.

Default model calls use your Mac’s Pi login. [Autonomous jobs](pi-instabox/README.md#autonomous-jobs) require a separately configured DeepSeek proxy, not a copied Pi login. [Automatic routing](pi-instabox/README.md#session-routing) is session-only and opt-in. [Live results](pi-instabox/test/INSTABOX.md).

## Reuse an InstaBox

Run `/instabox warm sn_ID` from the same project before each manual Pi Fabric task. The first call requests a VM; later calls return the same machine or offer to wake it. InstaBox handles the **10-minute idle pause** and **two-hour deletion** even while disconnected. Use `launch` for a fresh machine. The separate controlled diagnostic can now run multiple tasks in one Pi session via `workspace` and `continue`. See [warm workspaces](pi-instabox/README.md#warm-workspaces) for usage, charges and limits.

## Bring remote edits home

From your project's Git root, `/instabox warm sn_ID` now offers a separate file-transfer preview and one five-minute watch. Work in the printed VM directory. After edits pause, Pi downloads changes to a private three-way review. For later edits or a missed event, use `/instabox diff m_ID`. Managed diagnostics automatically collect completed idle turns and the final sealed result. **Only `/instabox merge ID` with approval changes your checkout.** No GitHub or automatic commit. See [sync and recovery](pi-instabox/README.md#sync-conflicts-and-rollback) and the [automatic Linux trial](pi-instabox/test/INSTABOX.md#automatic-return-trial).

## Try the offline checkpoint

```sh
cd pi-instabox
npm ci --ignore-scripts
npm test
npm run proof
# Optional: add the installed Pi RPC trials using a scripted loopback model.
PI_BIN="$(command -v pi)" npm run test:jobs
```

The offline diagnostic tests a disposable Main, fresh viewer processes, a held decision, steering, and controller loss. The package also includes scoped resource reservations and recovery, a dry-run profile preview and an isolated binary-patch review path. See [what is and isn't tested](pi-instabox/README.md#offline-job-and-review-tests).

The [controlled worker diagnostic](pi-instabox/README.md#controlled-worker-diagnostic) adds explicit clone testing and promotion, a Linux systemd/cgroup isolation gate, and interactive job controls. **Build, promotion and run can incur real charges.** None are needed for the offline tests. Routing starts local. Only explicitly approved coding jobs can invoke live models. The [real Linux orphan test and offline worker trials](pi-instabox/test/LINUX.md) passed on disposable Debian VMs. A separate [live InstaBox trial](pi-instabox/test/INSTABOX.md) passed snapshot creation, clone verification, promotion, normal execution and cancellation. To exercise Pi Fabric child tasks without model credentials, see the [delegation example](pi-instabox/README.md#delegation-example).

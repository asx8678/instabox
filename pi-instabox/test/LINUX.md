# Linux containment acceptance

**2026-12-29 — passed locally, not a provider approval.** Fresh x86-64 Debian 13 guests under QEMU on macOS, kernel `6.12.122+deb13-cloud-amd64`, systemd `257.13-1~deb13u1` as PID 1, cgroup v2, Node `24.24.0`, Pi `1.12.0`. The virtual NIC was on an isolated hub without a host connection or default route. No host shares, real workspace, external inference or provider credentials were used.

The standalone orphan test reported **1 pass, 0 failures, 0 skips**. After controller `SIGKILL` the runner and its detached child were both live in distinct sessions under UID 57193, in the exact service cgroup with `populated 1`. A separate process stopped the unit and verified neither process survived, the cgroup was empty or gone, and a second stop succeeded.

Separately, the generated `releaseInstall()` script installed the protected application and staged Linux dependencies in a local disk overlay. A fresh clone ran `entry.mjs diagnose` successfully: it opened a real Pi RPC session with only the loopback model, made no prompt and confirmed shutdown. Three more fresh, disposable clones ran `linux-worker.mjs` against that same release. Each accepted exactly one initial prompt and reported two service processes at the held decision. The test read the journal from new processes and checked the candidate archive after shutdown.

| Trial | Observed result |
| --- | --- |
| `normal` | Duplicate steer produced one delivery, stale answer rejected, current answer observed. `settled`, guard `exited`, complete archive with exactly the expected marker. |
| `crash` | The test verified controller identity before sending `SIGKILL`. `interrupted`, guard `interrupted` with `SIGKILL`, partial archive without the marker. The start command’s nonzero exit is expected. |
| `cancel` | Queued steer cleared, abort acknowledged. `cancelled`, guard `exited`, partial archive without the marker. |

All three required no surviving workload and an empty or removed service cgroup. These results exercise the protected worker, **not** the full Fabric builder, cloud snapshot, provider transport, expiry, billing, pause/resume or cleanup. `settled` is not a verification verdict.

Selected guest output (separate boots):

```text
ok 1 - Linux systemd: controller death leaves the detached descendant bound for guard shutdown
# After controller SIGKILL: two live processes in distinct sessions, UID 57193, /system.slice/piib-6f051772-c07a-466a-be4d-474ca7617222-46e5fbc8-d778-4531-a7df-c82854d32cd7.service populated=1
# After independent stop: no surviving workload processes; cgroup empty or gone; repeated stop confirmed
# pass 1
# fail 0
# skipped 0
{"isolated":"f49a338e528605715529b709404b59f6419346acb65d9eb3d06dd334f3326dde"}
PASS normal settled exited empty cgroup, verified archive, partial: false
PASS crash interrupted interrupted empty cgroup, verified archive, partial: true
PASS cancel cancelled exited empty cgroup, verified archive, partial: true
```

## Reproduce

Only run as root in **fresh expendable Linux VMs** with the [worker prerequisites](../README.md#linux-and-time-requirements). Never run these commands on a shared system or on a VM with a real job. Destroy each guest regardless of outcome. Do not reset the single-use fence.

1. In one clean guest, use the standalone Linux x64 Node binary and the trusted package sources. From the package root:

   ```sh
   PIIB_TEST_SYSTEMD=disposable-worker node --test --test-reporter=tap \
     --test-name-pattern='^Linux systemd:' test/containment.test.js
   ```

   Require the named test, both `After …` diagnostics, `# pass 1` and `# skipped 0`. The default suite deliberately skips this test. Setting the flag on an incompatible host must fail rather than skip.

2. For the remaining trials, use a trusted offline installation of the built-in Fabric recipe’s protected release, with its pinned Linux Node and Pi packages. Bake the image **before** launching any worker. On the build source, get the expected helper digest from the package root:

   ```sh
   node --input-type=module -e "import { releaseDigest } from './release.js'; console.log(releaseDigest())"
   ```

   In one fresh disconnected clone, run `/opt/pi-instabox/runtime/node_modules/.bin/node /opt/pi-instabox/app/remote/entry.mjs diagnose`. Require the returned `isolated` value to equal the source digest. The current probe must also admit, drain and release two more isolated services with distinct epochs: a passing restricted Node test, then a failing control. A passing process exit alone does not attest to either service.

3. Use another fresh disconnected clone for **each** of `normal`, `crash` and `cancel`. Place the trusted `test/linux-worker.mjs` on the guest outside the installed release. Set `RELEASE` to the digest from step 2, not a value accepted from the guest. For example:

   ```sh
   PIIB_TEST_SYSTEMD=disposable-worker /opt/pi-instabox/runtime/node_modules/.bin/node \
     ./linux-worker.mjs normal "$RELEASE"
   ```

   Require `PASS <trial>`, the expected final state and a zero exit from the test. It generates its own synthetic input. Do not transfer a repo, keys or Pi home.

### Recorded SHA-256 fingerprints

```text
439392024a2d372cd83d32f115196f3eec70436ae98a5d3adbf3f9232b1b4369  Debian guest base (qcow2)
33a44002e9325102d5c6b62ded489d780fa5de598991538bc3c83187718ce48f  standalone Node executable
5c4c4db28a74801651fc7418ba263f0ca464be0d6b37266e09ebe0619db6b9c4  remote/containment.mjs
c0a22b510700ef733f3e9e1e69fc173a4cce8318887805380375b576a04d8733  test/containment.test.js
fface58e1b52f0a3dd2d2de5eb41060fcd2ee992148672b12aea7753000beb5c  test/linux-worker.mjs
f49a338e528605715529b709404b59f6419346acb65d9eb3d06dd334f3326dde  /opt/pi-instabox/SHA256SUMS (helper release only)
```

The helper digest is **not** a promoted image digest. For the next gate, follow [the controlled worker procedure](../README.md#controlled-worker-diagnostic) and [the operator approval checklist](../../INSTABOX-FINAL-PLAN.md#11-first-live-acceptance-and-rollback). An image diagnostic never authorizes live inference.

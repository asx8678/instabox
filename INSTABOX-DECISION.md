# Decision: reuse Reflex, narrow the first Fabric release

> **Follow-up:** [Offline cross-runtime tests](INSTABOX-DEEP-DIVE.md) confirmed the provider approach in the full Pi runtime, but not in the headless daemon. For both hosts, start with ordinary Pi tools backed by the same Rust CLI. The lifecycle restrictions below still apply.

**Verdict: keep the Rust executable boundary. Do not ship all the proposed mutations against the existing CLI.** This qualifies the rollout in [the earlier feature map](INSTABOX-GROUND-TRUTH.md), not the observed Reflex behavior. Scope: manage Instabox machines and templates with minimum new code, on a Mac that already has Reflex. No implementation or live provider access was requested.

## Smallest solution by requirement

1. **Use it now:** the existing Reflex skill and `reflex` CLI need no new code. Specify Instabox explicitly. The agent prepares the builder; Rust checks identity, captures the snapshot and manages the local baseline. For one repeated project recipe, a saved Fabric program is sufficient.
2. **If named Fabric actions are wanted:** ship a companion `instabox` provider using `pi-fabric/protocol`. Start with `doctor`, `list`, `state`, `template_status`. Explain that checking may migrate legacy hashes. Allow assisted creation only with confirmation, a known alias and a recovery plan. For template reuse, show changed inputs and pass the approved snapshot explicitly via `machine new --provider instabox --from SNAPSHOT`, rather than re-reading a mutable `--template` pointer. Never retry an uncertain create automatically.
3. **Before unattended lifecycle management:** add a small, backward-compatible contract in the existing Rust helper. Bind the approved provider, owned machine ID and, where applicable, snapshot revision to execution under coordinated mutation. Refuse mismatches between the hc target and the recorded box. Return versioned JSON separating allocation, registration, provisioning and cleanup. If deletion fails, retain a recovery record and distinguish local removal from provider deletion. Keep destructive actions operator-guided until tested.

## Why these changes matter

- **Rust operations:** `reflex/helpers/src/cli/machine.rs:169–180,485–524,546–571` resolves a name again at use time. A separate list check is not binding. The earlier offline mock confirmed that provider deletion can fail, the ownership record can disappear, and the CLI can exit 0. `setup.rs:134–176` checks a machine by alias but snapshots by stored ID. A better text parser cannot guarantee identity.
- **Fabric API:** `pi-fabric/src/runtime/dynamic-guest-types.ts:374` generates `Promise<any>` for provider globals. Validate results. Default approvals allow calls, and prior risk grants can satisfy `ask`; a provider-launched process is not a Bash tool call. Require a fresh target-specific decision for sensitive changes, enforce scopes and fail closed for restricted contexts. See `src/core/approval-controller.ts:135–150`, `docs/agents.md:599–609`, and `reflex/integrations/pi/reflex-gate.ts:195–197`.
- **Requirements:** direct Instabox calls would reimplement hc registration, provisioning, expiry and sharing. Crate extraction adds packaging and maintenance. Keep Reflex as the sole supervisor; a new Fabric runner is justified only for tracked remote children with attach, liveness and stop. For distribution without the desktop app, evaluate shipping the matching helper and assets first; that still does not provide the app's observation and restoration loop.

**Release checks:** fake alias replacement, stale template changes, cancellation after allocation, rejected approvals and partial cloud cleanup. Check one disposable live lifecycle only with explicit authorization. Confidence high for the local architecture, not a claim of live cloud validation.

## Council record

Three of three independent read-only Fabric seats completed on the session default model at high thinking, then one evidence synthesis. No failed seats. The oracle and Fabric reviewer allowed assisted creation early; the Rust reviewer stressed partial allocation. Resolution: assisted only, reconcile uncertainty; no unattended creation yet. The decision changes if independent deployment or fully automated management is mandatory.

| Seat | Context | Run |
|---|---|---|
| Oracle: least code | Branch, inherited discussion | `5fbecaff3c694b6a94271946fb2e6360` |
| Reviewer: Fabric API and policy | Fresh task | `92436de31db54760bbe80d588ae2ba34` |
| Rust lifecycle and operations | Fresh task | `7589f18e2b0b48f681af44fa4ed9f1f5` |

Reports: `council/2026-12-29-16-09-31/reports` in project mesh.

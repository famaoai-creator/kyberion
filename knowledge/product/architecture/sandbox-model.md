---
title: Sandbox model
tags: [sandbox, scope, isolation, promotion]
concepts: [sandbox, grant, tenant, tier, mission, work-item, lease, promotion, scope-envelope]
last_updated: 2026-11-30
---

# Sandbox

A sandbox is a principal-bound execution unit with an authority envelope, an execution substrate, and a governed promotion boundary.

## Responsibilities

| Part                   | Responsibility                                                                                                                                                                                                                                                |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Envelope               | Reuse the minted [ScopeEnvelope](./scope-governance-plane.md#the-two-layer-envelope) for scope and runtime policy. A child may only narrow the effective authority, including filesystem and network access. Grants remain the source of operation authority. |
| Substrate              | Run the work and report which restrictions it can enforce. A required restriction that cannot be enforced prevents startup.                                                                                                                                   |
| Promotion              | Verify and record a boundary crossing using the existing commit, held-effect apply, publish, adopt, or discard operation. Each operation retains its own authorization and evidence rules.                                                                    |
| Ownership and lifetime | Reference the owning mission, task, or session and the existing workspace and lease records where applicable.                                                                                                                                                 |

The reference monitor at the governed I/O boundary enforces the applicable policy. At the external operation boundary, the gateway checks the actual resource, destination and payload. A matching Accountability Charter can satisfy the delegation condition for an operation. A specific Approval can satisfy the applicable human decision requirement. Both operate inside the grant and envelope. The sandbox identifier correlates promotion and denial with the existing audit trail.

## Enforcement

| Declaration   | Meaning                                                                                                                                                                                                  |
| ------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `cooperative` | In-process checks at governed call sites, as with a scratch directory or worktree.                                                                                                                       |
| `process`     | A separate process with declared runtime restrictions. For example, Node permissions constrain supported I/O for trusted code. An isolated configuration directory alone describes filesystem placement. |
| `os`          | A host or provider isolation mechanism enforcing the declared restrictions.                                                                                                                              |
| `remote`      | Execution in a separate runtime. The boundary and enforced restrictions must still be recorded.                                                                                                          |

The declaration identifies the mechanism. The existing `SandboxPolicy.enforcement` (`full` / `partial`) describes whether the adapter can satisfy its requested policy. Neither a remote location nor a provider label establishes which individual restrictions hold.

Satisfaction is not symmetric. `os` also satisfies `process`, and every declaration satisfies `cooperative`; `remote` satisfies only `remote` or `cooperative`. No in-repo substrate declares `os` — a workload whose minimum is `os` cannot start until one does. A denied admission reports `requires <shape minimum> and <risk minimum>` — compare each against the offered level to see which minimum failed.

The [enforcement policy](../governance/sandbox-enforcement-policy.json) declares minimum levels by execution shape and risk. Admission enforces both and records the classification, offered level, required levels, Sandbox ID, and decision before execution. The trusted evaluation probe uses the medium-risk task-session policy. Existing substrate observation paths retain their current admission behavior.

## Existing boundaries

Dispatch boundaries can mint file and network restrictions under `ScopeEnvelope.policy.execution`. Governed I/O applies those restrictions together with any legacy adapter policy. Pipeline approval continuation carries the original restrictions into the resumed process.

The network actuator's HTTP fetch and exposure check, and the service actuator's direct API mode, supply the resolved destination to external operation admission. The active execution policy checks it before approval, reservation, and dispatch. The approval binds a digest of the destination, and commit rechecks the binding and active execution policy. Pending approvals created before this destination binding require a new decision for these paths. Network allowlist entries match exactly, `*` matches every host, and `*.example.com` matches subdomains only — covering the apex too requires both `example.com` and `*.example.com`.

| Execution                                     | Scope and exit                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Mission worktree and scratch workspace        | Mission scope and the [workspace ledger](./workspace-isolation.md#ws-05--workspace-ledger) govern ownership. The mission owner commits changes. Managed scratch work promotes files through the scoped artifact boundary.                                                                                                                                                                                                                                    |
| Held effect                                   | Scope and disclosure checks govern the proposed effect. The existing approval and journal path governs apply and revert.                                                                                                                                                                                                                                                                                                                                     |
| Governed Code Mode, provider CLI, plugin view | Record each runtime's actual restrictions and retain its existing result boundary.                                                                                                                                                                                                                                                                                                                                                                           |
| Actuator playground session                   | An interactive `task_session` whose steps are `actuator_action`s, on a `cooperative` substrate: the `actuator_playground_worker` role narrows authority to the session's tenant-partitioned scratch. Promotion is the existing `--emit-adf` → project-trust approval → verified engine run → `pipeline:promote` path; an operation whose risk requires `process` or `os` enforcement is denied at its governed boundary rather than inside a weaker session. |
| Evaluation probe                              | Pilot a restricted Node process for trusted scenarios. Adopt only through the existing manifest verification path.                                                                                                                                                                                                                                                                                                                                           |

Tenant and tier identify data scope. Lease governs ownership lifetime. A mission or WorkItem may own multiple executions. ViewerContext supplies trusted viewer scope for applicable HTTP entry points. Co-Session and peer messaging carry communication under their existing authorization rules.

## Mission settlement

A held effect can bind to a recorded mission Git checkpoint with `sandboxCheckpoint`. At mission finish, the held-effect journal and the affected Git paths must agree. The checkpoint stays retained while it is in the mission history and none of its paths has returned to the pre-checkpoint content; later commits may keep editing those paths. Retained checkpoint files require an applied effect. Reverted checkpoint files, where every path is back at the pre-checkpoint content, require an effect that was rejected, failed, cancelled before apply, or successfully reverted. A checkpoint that changed no files settles with any terminal effect. A partial or uncommitted rollback, or an unregistered checkpoint, blocks finish. The finish check reads the mission tenant's journal regardless of the caller's ambient envelope.

Apply defers a coupled effect whose checkpoint is not currently retained and continues with the mission's other approved effects.

A mission gadget invocation can supply this binding in its trusted invocation context. The boundary verifies that the active minted Envelope matches the mission, tenant, and task. Held-effect approval includes the checkpoint in its payload fingerprint.

## Existing substrate audit

Governed Code Mode and browser plugin frames report `process` with the specific Node permission or browser CSP mechanism. The isolated Claude tenant home and Codex sandbox requests report `cooperative`. The actuator playground reports an `in-process` `cooperative` substrate on each invocation — its enforcement is the worker role plus the tenant-partitioned scratch, not host isolation. A provider request alone does not verify host enforcement. These observation records carry a Sandbox ID and preserve the existing execution admission behavior.

The audit chain validates the caller and serializes the record before entering its existing store writer context. Audit-owned persistence can append while the caller's sandbox is read-only. The caller still cannot write workspace files or gain the audit writer context by acquiring the public audit lock.

## Scratch promotion

Work entered through `withScratchWorkspace` uses the live workspace's owner and a minted scope envelope. Governed file writes and copies must stay inside that workspace. Call `withPromotedScratchFile` to route a file through the scoped artifact store. Promotion reads one regular file of at most 1024 MB from the workspace and derives the artifact destination from the owner and tier. A failed store write records a denied promotion. `discardScratchWorkspace` releases the workspace for ledger reclamation. Both actions record the workspace ID in the audit chain.

Video recut uses this boundary for the automatically allocated workspace of a public mission. Its renderer verifies the MP4 before promotion and returns the scoped artifact path. Explicit scratch bundle destinations and runs outside a public mission retain the local scratch workflow.

## Evaluation probe pilot

Run the checked-in pilot through the standard harness CLI:

```sh
node --import ./scripts/ts-loader.mjs scripts/contrastive_probe.ts \
  --scenario-spec eval/sandbox-probe/probe.json \
  --run-root "active/shared/tmp/sandbox-probe-pilot-$(date +%s)-$$" \
  --candidate same=eval/sandbox-probe
```

On a runtime that enforces network denial, both probes should show `delivered: true`, `exit_code: 0` and `sandbox_enforcement: process` in the CLI's `sandbox` list. On Node 24 the probes are refused at admission with `unsupported_runtime`; see below. The identical candidate enters the human gate under the default decision rule. `human_gate` is a review decision and can occur after successful execution.

For a missing output or a failed launch, open the JSON file printed on the `report:` line and inspect the affected outcome's `error`. The CLI can exit successfully after writing a report with `delivered: false`. Use the outcome's `sandbox_id` to correlate sandbox admission with the audit chain. An outcome rejected before admission can have no Sandbox ID. For recursive and resumed runs, the CLI summarizes the last executed round and the report retains the round details.

To rehearse the human gate locally, add `--rounds 2` to the pilot command. After reviewing the halted report, repeat the command with a fresh run root and add `--resume <halted-report.json> --adopt same`. The new report should list `resume:r1:same` under `adopted_overlays` and include the next round's Sandbox IDs.

Trusted evaluation scenarios can opt in with `"command": ["node", "--permission", "probe.mjs"]`. The launcher runs its own Node binary, allows file access to the staged run directory, and starts the child without inheriting the parent environment. The runtime denies child process creation and network access. Network denial requires a Node runtime that recognizes `--allow-net`; Node 24 does not, and there `process.permission.has('net')` returns `false` while `fetch` still connects. Admission therefore refuses the restricted probe with `unsupported_runtime` on such runtimes and records the denial, rather than declaring `process` enforcement that the child cannot hold. A refused probe reports `delivered: false` and no exit code. The recursive session verifies the staged candidate manifest before adoption, and the probe outcome reports the process enforcement mode.

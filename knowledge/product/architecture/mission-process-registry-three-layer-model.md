---
title: Mission Process Registry Three-Layer Model
tags: [mission, process-registry, governance, verification, knowledge]
last_updated: 2026-08-01
---

# Mission Process Registry: three layers

Kyberion separates process definitions into three deliberately different layers:

- **Runtime (R)**: machine-readable classification, workflow, and gate policy consumed by runtime code.
- **Verification (V)**: golden and controlled-failure scenario packs that execute the runtime chain and detect drift.
- **Knowledge (K)**: playbooks and lifecycle phase runbooks for people and context packs; they are not executable ADF and are not parsed into runtime steps.

`knowledge/product/governance/mission-process-registry.json` declares each artifact's layer, consumer, and validator. The binding checker verifies paths and vocabulary references across the layers. This keeps runbook guidance discoverable without turning prose into frozen execution logic.

## Monthly close Work prototype

The monthly close prototype reads the existing Mission catalog to obtain the variance review's predecessor and the evidence required by the execution exit gate. Work readiness requires both a completed reconciliation and a reconciliation report in the current run. Changing the report path in the Mission definition also changes the Work input. The adapter admits a single unconditional predecessor and an unconditional review in the immediately following phase. A separate review entry gate, an additional prerequisite, or a mismatch between the deliverable and the gate stops planning.

The integration tests exercise the same planner for monthly close and vendor procurement using actual files and the Work Coordination store. Evidence in another run, a directory in place of the report, and an unfinished predecessor each prevent creation. Replaying the same intake creates one review WorkItem per run. Production adoption still requires wiring the intake and enforcing tenant scope using product authorization. Evidence presence establishes readiness for review. Approval and deliverable quality remain separate checks.

## Evaluating a process revision

Record the predecessor state and evidence available at review intake, then record a separately judged outcome and its reason. Replay the same cases against the current and proposed gates. A candidate must correct at least one case without regressing any case, and the comparison must include cases that should proceed and cases that should wait. Review the identified cases alongside the totals before proposing a catalog change.

The monthly close rehearsal adds supporting variance evidence to the execution exit gate. The replay checks whether a report without support is held and whether a complete report still advances. A second candidate adds an unnecessary form to show how a stricter gate can make a correct case regress. The candidate is a rehearsal, with sample outcomes. For adoption, submit the catalog change and the affected producer instructions through the existing PR review. Evaluate later cases using the same criteria and record the gate revision digest so follow-up findings can be traced to the adopted rule.

Run the rehearsal from the repository root:

```sh
node --import ./scripts/ts-loader.mjs scripts/eval/process-review-replay.ts --json \
  --cases scripts/eval/fixtures/monthly-close-review-cases.json \
  --candidate-evidence evidence/reconciliation-report.md evidence/variance-basis.md
```

The comparison report includes the proposed gate check as `proposedGate` for catalog review. Keep its output alongside the supporting cases in the appropriate evidence tier. For follow-up, pass the new cases and `--expected-revision <proposed.revision>` in place of `--candidate-evidence`. The command checks the current catalog gate against that digest before reporting. Replay measures agreement with the supplied outcomes on the supplied cases. Timing, real-world adoption effects, and the consequences of requests that never reached a reviewer require separate observations.

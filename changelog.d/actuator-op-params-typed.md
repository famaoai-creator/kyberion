---
category: Fixed
---

- **code / system / browser ops parse their params from `unknown`** — the op entries of the code (`opCapture` / `opTransform` / `opApply` / `opControl`), system (`opTransform` / `opApply`) and browser (`opTransform`) actuators reject params that are not an object and context keys (`export_as`, `from`, `*_from`) that are not text. Inputs that were unsafe or wrote garbage now fail at the op:
  - system `open_url`: a `file://` URL must name a path inside the repository, as `open_file` already required — the URL form opened any local file.
  - code `json_update`: an update key `__proto__` / `constructor` / `prototype` (it rewrote the object's prototype instead of a field) and `updates` that is not a list.
  - code `semgrep_scan`: a `config` starting with `-` (semgrep read it as another flag) and a rules-file `config` outside the repository. Registry ids and URLs still pass; note that `auto`, `p/…` and URL configs fetch rules over the network.
  - code `if` / `while`: `then` / `else` / `pipeline` that is not a list of steps; a non-numeric `max_iterations` falls back to 100.
  - system / browser `regex_extract`, `json_query`: a missing `export_as` (the result was written under the key `"undefined"`).
  - system `window_focus` / `window_maximize`: a `match_policy` other than `strict` / `prefix` / `contains`.
  - browser `export_playwright` / `export_adf`: the session id in the default output path is reduced to one file-name segment, as `export_failure_bundle` already did.
  - code `run_js`: the sandbox `console` writes through the shared logger instead of raw stdout.
- **Agentic source review egress value is checked** — `buildAgenticSourceReviewParticipants` rejects an `externalEgress` other than `allow` / `deny`. A near-miss such as `ALLOW` skipped the approval check and landed in the participants' security scope, where egress preflight blocks only `deny`.

# Spike P6 — driving the opencode v2 user service

**Question:** can a client drive the opencode v2 **user service** — the
daemon registered by `opencode service start` — from a clean machine,
the way the official v2 client does, and can it run a real prompt on a
free model with no account configured?

The legacy `opencode serve` embed path is deliberately **not** used.
Everything here goes through the service: discovery from its
registration file, then plain HTTP against the service's own API.

## What it proves

- **Discovery works like the official client's**: read
  `<XDG_STATE_HOME>/opencode/service.json` (default
  `~/.local/state/opencode/service.json`), take `{url, pid, version,
  id}`, authenticate with the file's private password (HTTP Basic,
  user `opencode`), and probe `GET /api/info` — healthy means the body
  decodes to `{version, pid}` and the pid matches the registration.
- **The wire contract works end to end**: catalog (`/api/provider`,
  `/api/model`), session create bound to a directory, prompt admission,
  the SSE event stream (`/api/event`), session re-read (persistence),
  and session delete.
- **The free-tier auth question gets a measured answer** instead of a
  guess — see the run classification below.

What it does **not** prove: anything about a specific user's opencode
configuration, providers, or models. The runner starts from a vanilla
home directory; per-user acceptance happens separately.

## Files

- `spike-client.ts` — the staged probe (Bun + `fetch` only, no new
  dependencies). Writes `report.json` next to this README (override
  with `SPIKE_REPORT`) and prints a one-line verdict per stage.
- `../../../.github/workflows/odbun-opencode-spike.yml` — the
  dispatch-only workflow that installs the pinned binary, starts
  the service, runs the client, cleans up, and uploads the report.

## Targeted mode (OpenRouter)

The workflow runs the client in targeted mode against OpenRouter —
the spike's only mode:

- **Built-in provider, no config file:** OpenRouter is a built-in
  opencode provider, so the workflow installs no global opencode
  config; there is nothing to copy into `~/.config/opencode`.
- **Secret by name only:** in Actions the value lives in the repo
  secret `OPENROUTER_API_KEY` and is passed as env to the *Start
  the opencode user service* step **only**, so the daemon process
  inherits it and the provider resolves it directly — mirroring
  local export-then-restart usage. That step fails fast with an
  `::error::` if the secret is unset, and never echoes the value.
  No other step, the spike client, the report, or any artifact
  ever sees or records it.
- **Targeting:** the workflow runs the client with
  `SPIKE_PROVIDER=openrouter` and `SPIKE_MODEL=openrouter/free`,
  with no variant. In this targeted mode the catalog stage polls
  up to 180 s for the exact target model, records `targetModels`
  plus the target's variant ids, and session-create sends the
  model ref `{providerID, id}`. The run stage is named `run-model`
  (free mode keeps `run-free-model`) and the report gains top-level
  `targetProvider` / `targetModel` / `targetVariant` fields.

Free mode is unchanged when the `SPIKE_*` envs are absent: the
client picks a free model of the built-in `opencode` provider as
before, with the 90 s catalog poll and the `run-free-model` stage.

## How to run

**GitHub Actions (the intended venue):** Actions → *odbun-opencode-spike*
→ Run workflow. The repo secret `OPENROUTER_API_KEY` must be set —
the service-start step fails fast without it. Download the
`opencode-service-spike` artifact for the full `report.json` plus
service logs.

**Local dry run:** start your own service first (`opencode service
start`), then from the repo root:

```bash
bun port/spikes/opencode-service/spike-client.ts
```

For targeted mode locally, set the same envs the workflow sets
(and have the provider's credential exported in the *service's*
environment before it starts — the client itself never needs it):

```bash
SPIKE_PROVIDER=openrouter \
SPIKE_MODEL=openrouter/free \
  bun port/spikes/opencode-service/spike-client.ts
```

With **no service registered**, the client still writes a report: the
`discover` stage fails with the missing-file detail, every later stage
is recorded as skipped, and the exit code is 1. That is the correct
behaviour for a broken stage 1 — the reporting path works even when
there is nothing to talk to.

## Stages and exit semantics

| # | Stage | What it does |
|---|-------|--------------|
| 1 | `discover` | Parse the registration file (honours `XDG_STATE_HOME`). |
| 2 | `health` | `GET /api/info`; mirrors the official probe's ready/waiting/failed/incompatible classification, including the pid match. |
| 3 | `catalog` | `GET /api/provider` + `GET /api/model`, polled up to 90 s in free mode / 180 s in targeted mode (the snapshot may precede initial plugin settlement). Records provider/model counts, the built-in `opencode` provider's free models (id/name contains `free`), and variant ids for a sample of models. Free mode picks the run model: a DeepSeek Flash free model if present, else the first free one. Targeted mode records `targetModels` (providerID === `SPIKE_PROVIDER` and modelID or id === `SPIKE_MODEL`) and picks the target. |
| 4 | `session-create` | `POST /api/session` with `location: {directory}` (a fresh temp dir) and the chosen model ref `{providerID, id}` — plus `variant: SPIKE_VARIANT` in targeted mode when set. |
| 5 | `run-free-model` / `run-model` | Opens `GET /api/event` (SSE), then `POST /api/session/:id/prompt` with `Reply with exactly: SPIKE_OK`. Settles on `session.execution.succeeded/failed/interrupted`, `session.status` → idle, or `session.idle` for the session; 120 s cap. Records event type names + counts and the final assistant text (from the messages endpoint). Named `run-free-model` in free mode, `run-model` in targeted mode. |
| 6 | `session-reread` | `GET /api/session/:id` + `GET /api/session/:id/message`; records message/content counts only. |
| 7 | `cleanup` | `DELETE /api/session/:id`. |

**Exit code:** 0 iff stages 1–4 and 6 pass — i.e. the wire contract
works. Stage 5's classification is *data*, never pass/fail; stage 7 is
reported but does not gate. A red workflow therefore means the service
machinery itself broke, not that a model run failed.

## Run classification

Exactly one of:

- **`RUN_OK`** — the run settled successfully and/or produced assistant
  text. (`spikeOkSeen` in the report records whether the text contains
  the exact `SPIKE_OK` marker.) The free tier is usable anonymously;
  P6 can rely on free models for wire-level tests.
- **`AUTH_REQUIRED`** — the prompt or the execution failed with an
  authentication-shaped error (HTTP 401/403, or an error mentioning
  auth/login/credentials). The wire contract still works, but real
  model runs need an opencode account credential — in CI that becomes
  an explicit secret decision, never a silent default.
- **`RUN_ERROR`** — anything else: no free model (free mode) or no
  target model (targeted mode) in the catalog, a transport failure,
  an execution error, or the 120 s timeout. The report carries the
  error shape and the event sequence for diagnosis.

## Endpoints used (grounded in the v2.2.5 reference tree)

| Call | Grounding |
|------|-----------|
| Registration file `<state>/opencode/service.json` → `{id?, version?, url, pid, password?}` | `packages/client/src/service.ts`, `service-probe.ts` (`fallback()`) |
| `GET /api/info` (health; Basic `opencode:<password>`) | `packages/client/src/service-probe.ts` (`probeResult`) |
| `GET /api/provider` → `{location, data: Provider.Info[]}` | `packages/protocol/src/groups/provider.ts` |
| `GET /api/model` → `{location, data: Model.Info[]}` | `packages/protocol/src/groups/model.ts` |
| `POST /api/session` `{title?, model?, location: {directory}}` → `{data: Session.Info}` | `packages/protocol/src/groups/session.ts`; `Location.PublicRef` in `packages/schema/src/location.ts` |
| `POST /api/session/:id/prompt` `{text}` | `packages/protocol/src/groups/session.ts`; `PromptInput.Prompt` in `packages/schema/src/prompt-input.ts` |
| `GET /api/event` (SSE; first event `server.connected`) | `packages/protocol/src/groups/event.ts` |
| Settle events `session.execution.*`, `session.status`, `session.idle` | `packages/schema/src/session-event.ts`, `session-status-event.ts` |
| `GET /api/session/:id`, `DELETE /api/session/:id` | `packages/protocol/src/groups/session.ts` |
| `GET /api/session/:id/message` → `{data: Session.Message[]}`; assistant text in `content[]` items tagged `text` | `packages/protocol/src/groups/message.ts`; `packages/schema/src/session-message.ts` |
| `Model.Ref {providerID, id}` matches `Model.Info.id` | `packages/schema/src/model.ts`; `packages/core/src/model-resolver.ts` |

The service password is only ever used to build the `Authorization`
header. It is never written to the report, the logs, or the uploaded
artifact (the workflow uploads a password-stripped copy of the
registration file).

## Pinned binary

From the `anomalyco/opencode` **v2.5.1** GitHub release:

- Asset: `opencode-linux-x64.tar.gz` (Linux x86-64, glibc — the
  `ubuntu-latest` runner shape), 134,247,627 bytes.
- URL: https://github.com/anomalyco/opencode/releases/download/v2.5.1/opencode-linux-x64.tar.gz
- SHA-256: `44fb9fb3de611c98ea42a1f5b5fc016952044f69afafd392b86f867b64291def`
  — taken from the release asset digest served by the GitHub API and
  cross-checked against the `SHA256SUMS` file published in the same
  release and the downloaded tarball itself (all three identical).

**Pin status:** v2.5.1 is spike-verified — the 2026-12-13 OpenRouter
run (49117554654) classified `RUN_OK` with the wire gate OK (see
Results below), and `PINNED_SERVICE_VERSION` in the daemon followed
to 2.5.1 the same day. The pin moved to v2.5.1 on 2026-12-13 as part
of the update-to-latest program; the previously verified line was
v2.2.6 (2026-11-07 OpenRouter run 42353229039, `RUN_OK`).

## Results

Local verification (free checks only — no model run, no opencode
install on the dev VM), 2026-11-06:

- Workflow YAML parses; `workflow_dispatch` is the only trigger.
- `bun build port/spikes/opencode-service/spike-client.ts --target bun`
  succeeds.
- Client run with **no service registered**: `discover` fails
  gracefully (`ENOENT … service.json`), all later stages recorded as
  skipped, report written, exit 1 — as specified.
- Client run against a **shape-faithful local stub** of the service API
  (built from the same protocol sources, in /tmp, not committed): all
  seven stages pass; the run stage settles on
  `session.execution.succeeded`, records the event sequence
  `server.connected → session.status → session.execution.succeeded`,
  extracts the assistant text `SPIKE_OK`, classifies `RUN_OK`, exit 0.
  This validates the client's wire handling (data wrappers, pid match,
  SSE parsing, settle logic) — not the real service.
- First real-service result (free mode): the wire stages all passed
  on a clean runner, but the run stage classified `RUN_ERROR` —
  the free tier answered 429 "Free usage limit reached" before any
  assistant text was produced. That is what motivated the
  custom-provider (Baseten) mode above.
- First Baseten (custom-provider) result — Actions run
  [42171815258](https://github.com/yukiproz/odbun/actions/runs/42171815258),
  2026-11-06, workflow conclusion `success`, classification
  **`RUN_OK`**: all seven stages passed on a clean runner. Discovery
  found opencode 2.2.5 (pid 2247, `http://127.0.0.1:49374`); health
  `ready`; the catalog carried 3 providers (`opencode`, `baseten`,
  `baseten-muse`) and 23 models, with the target model
  `meta-models/muse-spark-open-1026` present under `baseten-muse`
  exposing exactly the configured variants `low, medium, high,
  xhigh`. Session `ses_e508d64e8ffeiYokLvoxDyg2QK` was created with
  variant `low`; the run settled on `session.execution.succeeded`
  in 1,722 ms with assistant text `SPIKE_OK`; re-read showed outcome
  `succeeded` with 3 messages; cleanup deleted the session (204) and
  the job log verified `no opencode processes remain`. This proves
  the full service-client loop with a *custom* provider and a real
  model — the P6 integration surface — not just the free tier.
- First OpenRouter result (v2.2.6 verified line) — Actions run
  [42353229039](https://github.com/yukiproz/odbun/actions/runs/42353229039),
  2026-11-07, workflow conclusion `success`, classification
  **`RUN_OK`**: all seven stages passed on a clean runner against the
  pinned opencode v2.2.6 binary. Discovery found the v2.2.6 service;
  health `ready`; the catalog carried 2 providers (`opencode`,
  `openrouter`) and 360 models, with the target model
  `openrouter/free` (Free Models Router) present under `openrouter`.
  The session was created without a variant; the run settled on
  `session.execution.succeeded` (prompt admitted, streamStatus 200)
  with assistant text `SPIKE_OK`; re-read showed outcome `succeeded`;
  cleanup passed. This proves the full service-client loop against
  the v2.2.6 service with a built-in provider and a real model
  execution — the P6 integration surface on the current verified
  line. (The spike is OpenRouter-only since 2026-11-07: Baseten was
  dropped; the earlier v2.2.6 Baseten-mode run 42352025134 passed
  the wire gate but classified `RUN_ERROR` on the dead event model.)
- OpenRouter result on v2.5.1 (update-to-latest re-verification) —
  Actions run
  [49117554654](https://github.com/yukiproz/odbun/actions/runs/49117554654),
  2026-12-13, workflow conclusion `success`, classification
  **`RUN_OK`**, wire gate OK: all seven stages passed on a clean
  runner against the pinned opencode v2.5.1 binary (install step
  verified the tarball SHA-256; `opencode --version` reported
  v2.5.1). Discovery found the v2.5.1 service; health `ready`
  (version 2.5.1); the catalog carried 2 providers (`openrouter`,
  `opencode`) and 347 models — on the second poll attempt, the first
  landing inside the provider-settlement window — with the target
  model `openrouter/free` (Free Models Router) present under
  `openrouter`. The session was created without a variant; the run
  settled on `session.execution.succeeded` (prompt admitted,
  streamStatus 200) with assistant text `SPIKE_OK`; re-read showed
  outcome `succeeded` with 3 messages; cleanup deleted the session
  (204). This re-proves the full service-client loop against the
  v2.5.1 service — the P6 integration surface on the current verified
  line — and gated the `PINNED_SERVICE_VERSION` bump to 2.5.1.

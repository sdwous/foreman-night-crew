# FOREMAN — Night Crew for Code Quality

**Omega runs the shift. Tirion reviews/fixes the code on a qualifying run.
SonarQube decides what merges. You wake up to green PRs — or an honest
report of why not.**

> Honest status (17 Dec 2026): the runtime below is implemented and tested
> locally, but the qualifying evidence is not complete yet — no SonarQube
> Cloud gate result, no clean ≥6-hour unattended log, and no demo video
> are linked yet. See [Evidence](#evidence) for exactly what is proven
> and what is still TBD. Nothing in this README should be read as
> claiming those artifacts already exist.

Built for the [Night Shift hackathon](https://www.wemakedevs.org/hackathons/nightshift)
(WeMakeDevs × Sonar × Future AGI), 17–24 December 2026.

## The chore

Keeping code quality green is the maintenance work nobody schedules:
SonarQube issues pile up, README commands rot, debug logs ship, PRs wait.
FOREMAN runs that chore unattended overnight and proves what it did.

## How the crew works

| Agent (Omega) | Job |
|---|---|
| **Scout** | Reads SonarQube Cloud issues + quality gate, GitHub open PRs, and local docs drift / leftover `console.log`. Every finding becomes a work item with a stable `sha256` fingerprint and an evidence link. Deterministic code decides — no LLM claims. |
| **Foreman** | Durable queue with leases, a nightly budget, max 2 attempts per item, dead-letter with reasons. Checkpointed to disk after every mutation. **Auto-merge is OFF** and stays off. |
| **Surgeon** | Fixes one bounded item in an isolated git worktree. Tier-A fixes use deterministic codemods; on a qualifying shift (`--require-tirion`) **Tirion must review the codemod in the worktree** or the item fails — there is no silent codemod-only fallback. Non-Tier-A items are handed to the Tirion CLI headlessly (`tirion --prompt`). Without `--require-tirion` a local run may apply codemods only, and the log records `tirionUsed: false`; such a run is non-qualifying. |
| **Verifier + Reporter** | Runs tests, a secret scan and a diff guard, checks the SonarQube quality gate policy, and opens/updates a PR **idempotently** (search by branch first — never a duplicate) only when everything is green. Failures are retried once with evidence, then parked with an honest reason in the morning report. |

Each shift cycle runs as a real **Omega workflow** (`defineWorkflow` +
`createOmega().runWorkflow()` from `@future-agi/omega-core`, wired in
`src/shift.mjs`): Scout/Foreman/Surgeon/Verifier are Omega tool steps
(`scout_cycle`, `foreman_dispatch`, `surgeon_fix`, `verifier_publish`)
doing the actual deterministic work, interleaved with Omega agent steps
that report each handoff. The default Omega model is `echo` (no LLM
inference; pass `--omega-model ollama:...` for a local model), so the
agent steps are reporting steps, not decision-makers — queue, codemod,
and gate decisions stay in deterministic code. Workflow runs are
persisted to `runs/<run-id>/omega-workflows.json` via Omega's
`FileWorkflowRunStore`, and each cycle is logged as an `omega-cycle`
event. The specs in `agents/*.omega.json` describe the same four roles
and tool names for `omega validate`.

**Nothing merges unless SonarQube passes.** A human merges; the gate decides
what may merge.

## Crash safety (pull-the-plug)

- Queue state is checkpointed atomically after every step; a lease held by a
  dead process is released on restart.
- Idempotency key = fingerprint + branch, so a restart never redoes finished
  work and never duplicates a PR.
- The shift log (`runs/<run-id>/shift.jsonl`) is **hash-chained**.
  Heartbeats run on an independent `setInterval` timer
  (`--heartbeat-ms`, default 300000 = 5 minutes), separate from the
  15-minute poll sleep (`--poll-ms`), so the unattended window is
  evidenced even while a cycle sleeps. (An earlier build only
  heartbeated at poll spacing; that log is not used as evidence.)
- **Secrets fail closed.** Every log line, queue checkpoint, error and PR
  body is redacted (`src/security.mjs`: `gho_`/`ghp_`/`github_pat_` tokens,
  credential URLs, Authorization headers, provider keys) and re-scanned
  before it is written; git pushes authenticate via an environment
  header, never a token in argv or the remote URL. A PR failure is
  retried/parked — never counted as done. **SonarQube fails closed:**
  no configured project, an unreachable gate, or a non-OK gate all block
  the PR. The `--allow-unconfigured-sonar` / `--allow-local-done` flags
  exist only for local non-qualifying runs, are recorded in the
  shift-start log line, and must not be used for the qualifying shift.
- `npm test` includes a real SIGKILL pull-the-plug test: kill the shift
  mid-run, restart with the same run-id, finished items are not repeated and
  the log chain still verifies.

## Run it

Requirements: Node ≥ 22.18, git, [Omega CLI](https://docs.futureagi.com/docs/omega),
[Tirion CLI](https://github.com/tirioncode/tirion) with a free local model
(Ollama) or your own provider.

```bash
npm install
cp .env.example .env   # fill GITHUB_TOKEN, SONAR_PROJECT, target repo
npm test               # unit tests + pull-the-plug SIGKILL test
node bin/foreman.mjs scout --target-dir ../foreman-target-service
node bin/foreman.mjs shift \
  --target-dir ../foreman-target-service \
  --target-repo sdwous/foreman-target-service \
  --sonar-project <your-sonarcloud-project-key> \
  --omega-model ollama:qwen2.5:3b \
  --require-tirion \
  --duration-ms 21600000        # 6 hours, unattended
node bin/foreman.mjs verify-log runs/<run-id>/shift.jsonl
```

Agent specs live in `agents/*.omega.json` and validate with
`omega validate --spec agents/scout.omega.json` (likewise for the other three).

The target repo is
[foreman-target-service](https://github.com/sdwous/foreman-target-service) —
a small commerce sample service (catalogue, quotes, orders, shipping;
green test suite on `main`) with honestly disclosed legacy tech debt:
leftover `console.log` lines, a documented-but-missing `lint` script,
TODOs, duplicated rounding, and weak error handling. Fixes arrive there
as `foreman/<fingerprint>` pull requests. **Auto-merge is OFF** — the
crew opens PRs; a human merges after the SonarQube gate passes.

## Morning report

Each shift writes `runs/<run-id>/morning-report.md` (+ `.html`) and
`summary.md`: what was fixed (with PR links), what was parked and why, what is
still queued, and the SonarQube gate status. If nothing was fixed, the report
says so. Nothing is silently dropped.

## Evidence

Proven in this repo today:

- Omega workflow runtime wired in `src/shift.mjs` (see above) and
  exercised by `npm test`, including a real SIGKILL pull-the-plug test.
- Fail-closed secret redaction/scan, SonarQube gate, and PR-error
  handling, with regression tests in `test/foreman.test.mjs`.
- Target repo with disclosed debt and a green test suite; `scout`
  against it produces fingerprinted Tier-A work items.

Crash-resume evidence (23 Dec 2026):

- [evidence/MORNING-REPORT.md](evidence/MORNING-REPORT.md) — honest
  crash-resume report: 6 done / 5 parked, PRs #4–#9, SonarQube gate OK,
  and the explicit limit (no continuous 6-hour window, no shift-end).
- [evidence/shift.jsonl](evidence/shift.jsonl) — 1,084-line hash-chained
  log, 17 Dec 19:59 → 23 Dec 19:06 WIB. Verify:
  `node bin/foreman.mjs verify-log evidence/shift.jsonl` → ok.
- SonarQube Cloud: project `sdwous_foreman-night-crew`, quality gate
  **OK** on `main` —
  https://sonarcloud.io/summary/overall?id=sdwous_foreman-night-crew&branch=main
- Demo video (≤3 min): linked from the WeMakeDevs submission.

## Built with

Plain ESM JavaScript on Node.js ≥ 22.18 (developed on Node 24).
Runtime dependencies are the Omega packages
(`@future-agi/omega-core`, `omega-sdk`, `omega-memory`); the queue,
scout, surgeon codemods, verifier, and reporter are dependency-free
Node code in `src/`. **Tirion** (Sonar) is invoked as an external CLI
for review/fixes on qualifying runs, with SonarQube Cloud as the merge
gate once configured (see Evidence). GitHub API for PRs; optional
Ollama local model for the zero-cost run.

AI tools disclosure, per the hackathon rules: Muse (Meta AI) assisted
with planning, code drafting, audits, and this README during
development. Tirion is the in-shift code reviewer/fixer required by
`--require-tirion`; it was not available for the earliest local runs,
which is stated plainly above rather than papered over. Every
automated fix in a shift is gated by tests, secret scan, diff guard,
and the SonarQube quality gate before a PR opens, and auto-merge
stays OFF.

MIT licensed.

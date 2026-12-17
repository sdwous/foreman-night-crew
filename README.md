# FOREMAN — Night Crew for Code Quality

**Omega runs the shift. Tirion fixes the code. SonarQube decides what merges.
You wake up to green PRs — or an honest report of why not.**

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
| **Surgeon** | Fixes one bounded item in an isolated git worktree. Tier-A fixes use deterministic codemods reviewed by **Tirion**; everything else is handed to the Tirion CLI headlessly (`tirion --prompt`), where SonarQube/Vortex checks the change as it is written. |
| **Verifier + Reporter** | Runs tests, a secret scan and a diff guard, checks the SonarQube quality gate policy, and opens/updates a PR **idempotently** (search by branch first — never a duplicate) only when everything is green. Failures are retried once with evidence, then parked with an honest reason in the morning report. |

Each shift cycle runs as a real **Omega workflow** (`defineWorkflow` from
`@future-agi/omega-core`): Scout/Foreman/Surgeon/Verifier are Omega tool
steps doing the actual work, with an Omega agent step reporting every
handoff and a checkpoint after each step. Workflow runs are persisted to
`runs/<run-id>/omega-workflows.json` via Omega's `FileWorkflowRunStore`.
The agent specs in `agents/*.omega.json` name the same tools
(`scout_cycle`, `foreman_dispatch`, `surgeon_fix`, `verifier_publish`),
which are registered through the SDK in `src/shift.mjs`.

**Nothing merges unless SonarQube passes.** A human merges; the gate decides
what may merge.

## Crash safety (pull-the-plug)

- Queue state is checkpointed atomically after every step; a lease held by a
  dead process is released on restart.
- Idempotency key = fingerprint + branch, so a restart never redoes finished
  work and never duplicates a PR.
- The shift log (`runs/<run-id>/shift.jsonl`) is **hash-chained** with
  5-minute heartbeats on an independent timer — tamper-evident proof of
  the unattended window.
- **Secrets fail closed.** Every log line, queue checkpoint, error and PR
  body is redacted (`src/security.mjs`: `gho_`/`ghp_`/`github_pat_` tokens,
  credential URLs, Authorization headers, provider keys) and re-scanned
  before it is written; git pushes authenticate via an environment
  header, never a token in argv or the remote URL. A PR failure is
  retried/parked — never counted as done. No SonarQube project or a
  non-OK gate blocks the PR; the `--allow-*` flags exist only for local
  non-qualifying runs and are recorded in the log.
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
a sample service with honestly disclosed legacy tech debt. Fixes arrive there
as `foreman/<fingerprint>` pull requests.

## Morning report

Each shift writes `runs/<run-id>/morning-report.md` (+ `.html`) and
`summary.md`: what was fixed (with PR links), what was parked and why, what is
still queued, and the SonarQube gate status. If nothing was fixed, the report
says so. Nothing is silently dropped.

## Built with

TypeScript-style ESM on Node.js 24 (zero runtime dependencies in the core),
**Tirion** (Sonar) with Vortex/SonarQube Cloud, **Omega** by Future AGI
(`@future-agi/omega-core`, `omega-sdk`, `omega-memory`; agent specs in
`agents/`), GitHub API, Ollama local model for the zero-cost run.

Other AI tools used during development, disclosed honestly per the rules:
Muse (Meta AI) assisted with planning and code drafting alongside Tirion.
Every automated fix in a shift is still gated by tests, secret scan, diff
guard and the SonarQube quality gate before a PR opens.

MIT licensed.

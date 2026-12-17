// Shift supervisor, run as an Omega workflow every cycle:
// Scout -> Foreman -> Surgeon (Tirion) -> Verifier/Reporter, with real
// Omega tool steps doing the work and agent steps reporting each handoff.
// Checkpoint after every step; SIGKILL mid-job resumes without repeating
// finished work. Heartbeat runs on its own timer, independent of polling.
import { mkdirSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { join, resolve } from 'node:path';
import {
  defineWorkflow,
  inputStep,
  toolStep,
  agentStep,
  outputStep,
  tool,
  createOmega,
  createProviderFromModel,
  FileWorkflowRunStore,
} from '@future-agi/omega-core';
import { ShiftLog, verifyLog } from './log.mjs';
import { Queue } from './queue.mjs';
import { scoutLocal, scoutSonar, scoutGitHub, sonarGate } from './scout.mjs';
import { applyFix, git, gitPush, makeWorktree, dropWorktree } from './surgeon.mjs';
import { verify, openPrIdempotent } from './verifier.mjs';
import { morningReport } from './report.mjs';
import { redactSecrets, safeError } from './security.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function roleAgent(id, name, instructions, model) {
  return { id, name, instructions, model, tools: [], memory: 'off' };
}

export async function runShift(config) {
  let {
    targetDir,
    targetRepo, // owner/repo or null
    sonarProject = null,
    githubToken = process.env.GITHUB_TOKEN ?? null,
    runsDir,
    durationMs = 6 * 60 * 60 * 1000,
    pollMs = 15 * 60 * 1000,
    heartbeatMs = 5 * 60 * 1000,
    budget = 12,
    runId = new Date().toISOString().slice(0, 10) + '-' + randomBytes(4).toString('hex'),
    omegaModel = process.env.FOREMAN_OMEGA_MODEL ?? 'echo',
    requireTirion = false,
    allowLocalDone = false,
    allowUnconfiguredSonar = false,
  } = config;
  targetDir = resolve(targetDir);
  const runDir = join(resolve(runsDir), runId);
  mkdirSync(runDir, { recursive: true });
  const log = new ShiftLog(join(runDir, 'shift.jsonl'), runId);
  const queue = new Queue(join(runDir, 'queue.json'), { budget });
  const omegaStore = new FileWorkflowRunStore(join(runDir, 'omega-workflows.json'));
  const startedAt = new Date().toISOString();
  const deadline = Date.now() + durationMs;
  let baseSha = 'HEAD';
  try {
    baseSha = git(targetDir, ['rev-parse', 'HEAD']);
  } catch { /* target may not be a git repo yet; overlap keys use HEAD */ }
  log.write('shift-start', {
    targetRepo, sonarProject, durationMs, budget, autoMerge: false,
    omegaModel, requireTirion, allowLocalDone, allowUnconfiguredSonar, baseSha,
  });

  // Independent heartbeat: proves the unattended window even while a
  // long poll sleep or a slow tool step is in flight.
  const heartbeatTimer = setInterval(() => {
    try {
      log.write('heartbeat', { queue: queue.summary(), remainingMs: Math.max(0, deadline - Date.now()) });
    } catch { /* a failed heartbeat must not kill the shift */ }
  }, heartbeatMs);
  heartbeatTimer.unref?.();

  const app = createOmega(
    omegaModel === 'echo' ? {} : { providers: [createProviderFromModel(omegaModel)] },
  );
  let cycle = 0;

  try {
    while (Date.now() < deadline) {
      cycle += 1;
      const state = { item: null, branch: null, worktree: null, fix: null, outcome: 'idle' };

      const scoutTool = tool({
        name: 'scout_cycle',
        description: 'Scout SonarQube, GitHub and the local target for evidence-backed work items.',
        inputSchema: { cycle: 'number' },
        execute: async () => {
          let found = [];
          try {
            found = scoutLocal(targetDir, targetRepo ?? targetDir, baseSha);
          } catch (err) {
            log.write('scout-error', { source: 'local', error: safeError(err, 200) });
          }
          for (const [name, fn] of [
            ['sonarqube', () => scoutSonar(sonarProject, targetRepo ?? targetDir)],
            ['github', () => scoutGitHub(targetRepo, githubToken, targetRepo ?? targetDir)],
          ]) {
            try {
              found.push(...(await fn()));
            } catch (err) {
              log.write('scout-error', { source: name, error: safeError(err, 200) });
            }
          }
          let added = 0;
          let overlaps = 0;
          for (const item of found) {
            const res = queue.add(item);
            if (res.added) added += 1;
            if (res.overlap) overlaps += 1;
          }
          log.write('scout', { cycle, found: found.length, added, overlaps, queue: queue.summary() });
          return { found: found.length, added, overlaps, queue: queue.summary() };
        },
      });

      const foremanTool = tool({
        name: 'foreman_dispatch',
        description: 'Lease the next bounded work item from the durable queue.',
        inputSchema: { cycle: 'number' },
        execute: () => {
          state.item = queue.next();
          if (!state.item) {
            log.write('idle', { cycle, reason: 'queue empty or budget reached', queue: queue.summary() });
            return { dispatched: false, queue: queue.summary() };
          }
          log.write('handoff', {
            cycle, from: 'foreman', to: 'surgeon',
            fingerprint: state.item.fingerprint, title: state.item.title, tier: state.item.tier,
          });
          return { dispatched: true, fingerprint: state.item.fingerprint, title: state.item.title };
        },
      });

      const surgeonTool = tool({
        name: 'surgeon_fix',
        description: 'Fix the leased item in an isolated worktree via Tirion.',
        inputSchema: { cycle: 'number' },
        execute: () => {
          if (!state.item) return { skipped: true };
          state.branch = `foreman/${state.item.fingerprint}`;
          state.worktree = join(runDir, 'wt-' + state.item.fingerprint);
          makeWorktree(targetDir, state.branch, state.worktree);
          state.fix = applyFix(state.item, state.worktree, { requireTirion });
          log.write('fix-applied', { cycle, fingerprint: state.item.fingerprint, ...state.fix });
          log.write('handoff', { cycle, from: 'surgeon', to: 'verifier', fingerprint: state.item.fingerprint });
          return { fingerprint: state.item.fingerprint, summary: state.fix.summary, tirionUsed: !!state.fix.tirionUsed };
        },
      });

      const verifierTool = tool({
        name: 'verifier_publish',
        description: 'Verify tests, secret scan, diff guard and SonarQube gate; open the PR idempotently.',
        inputSchema: { cycle: 'number' },
        execute: async () => {
          if (!state.item) return { skipped: true };
          const item = state.item;
          try {
            const verdict = await verify(item, state.worktree, { sonarProject, allowUnconfiguredSonar });
            log.write('verify', { cycle, fingerprint: item.fingerprint, ok: verdict.ok, checks: verdict.checks });
            if (!verdict.ok) {
              const failed = verdict.checks.filter((c) => !c.ok).map((c) => c.name).join(', ');
              const after = queue.fail(item.fingerprint, `verifier failed: ${failed}`);
              log.write('item-failed', { cycle, fingerprint: item.fingerprint, attempts: after.attempts, status: after.status });
              state.outcome = 'verify-failed';
              return { ok: false, failed };
            }
            git(state.worktree, ['add', '-A']);
            git(state.worktree, ['-c', 'user.name=FOREMAN Night Crew', '-c', 'user.email=foreman@users.noreply.github.com',
              'commit', '-m', `fix: ${item.title}`, '-m', `Evidence: ${redactSecrets(item.evidence)}\nFingerprint: ${item.fingerprint}\nVerified: tests, secret scan, diff guard, SonarQube gate.`]);
            if (targetRepo && githubToken) {
              try {
                gitPush(state.worktree, targetRepo, githubToken, state.branch);
                const opened = await openPrIdempotent(targetRepo, githubToken, {
                  branch: state.branch,
                  title: `fix: ${item.title}`,
                  body: redactSecrets(`Opened by FOREMAN night crew.\n\nEvidence: ${item.evidence}\nFingerprint: \`${item.fingerprint}\`\n\nVerifier checks:\n${verdict.checks.map((c) => `- ${c.ok ? '✅' : '❌'} ${c.name}: ${c.detail}`).join('\n')}\n\nNothing merges unless the SonarQube quality gate passes on this branch. Auto-merge is OFF.`),
                });
                log.write('pr', { cycle, fingerprint: item.fingerprint, ...opened });
                queue.complete(item.fingerprint, { status: 'done', summary: state.fix.summary, pr: opened.url, branch: state.branch, tirionUsed: !!state.fix.tirionUsed });
                log.write('item-done', { cycle, fingerprint: item.fingerprint, pr: opened.url });
                state.outcome = 'pr-opened';
                return { ok: true, pr: opened.url };
              } catch (err) {
                // A PR failure is NOT done work. Fail the item so it is
                // retried or parked with the reason, never silently counted.
                const reason = `pr-error: ${safeError(err, 200)}`;
                log.write('pr-error', { cycle, fingerprint: item.fingerprint, error: reason, branch: state.branch });
                const after = queue.fail(item.fingerprint, reason);
                log.write('item-failed', { cycle, fingerprint: item.fingerprint, attempts: after.attempts, status: after.status });
                state.outcome = 'pr-error';
                return { ok: false, error: reason };
              }
            }
            if (allowLocalDone) {
              log.write('pr-skipped', { cycle, fingerprint: item.fingerprint, reason: 'explicit local non-qualifying run; verified branch kept locally', branch: state.branch });
              queue.complete(item.fingerprint, { status: 'done', summary: state.fix.summary, pr: null, branch: state.branch, localOnly: true, tirionUsed: !!state.fix.tirionUsed });
              log.write('item-done', { cycle, fingerprint: item.fingerprint, pr: null, localOnly: true });
              state.outcome = 'local-done';
              return { ok: true, localOnly: true };
            }
            const reason = 'pr-not-opened: no target repo/token configured and local completion not allowed';
            log.write('pr-error', { cycle, fingerprint: item.fingerprint, error: reason, branch: state.branch });
            const after = queue.fail(item.fingerprint, reason);
            log.write('item-failed', { cycle, fingerprint: item.fingerprint, attempts: after.attempts, status: after.status });
            state.outcome = 'pr-error';
            return { ok: false, error: reason };
          } finally {
            if (state.worktree) dropWorktree(targetDir, state.worktree);
          }
        },
      });

      const workflow = defineWorkflow({
        name: `FOREMAN night shift cycle`,
        steps: [
          inputStep(),
          toolStep('scout', scoutTool, { arguments: { cycle: '{{input.cycle}}' } }),
          agentStep('scout-report', roleAgent('foreman-scout', 'FOREMAN Scout',
            'Report the Scout findings with evidence. Never invent findings.', omegaModel),
            { input: 'Scout found {{nodes.scout.content.found}} item(s), added {{nodes.scout.content.added}}. Hand off to Foreman.' }),
          toolStep('foreman', foremanTool, { arguments: { cycle: '{{input.cycle}}' } }),
          agentStep('foreman-report', roleAgent('foreman-foreman', 'FOREMAN Foreman',
            'Report the dispatch decision. Auto-merge stays OFF.', omegaModel),
            { input: 'Foreman dispatched={{nodes.foreman.content.dispatched}}. Hand one bounded item to Surgeon.' }),
          toolStep('surgeon', surgeonTool, { arguments: { cycle: '{{input.cycle}}' } }),
          agentStep('surgeon-report', roleAgent('foreman-surgeon', 'FOREMAN Surgeon',
            'Report the Tirion fix. Never weaken tests or the quality gate.', omegaModel),
            { input: 'Surgeon result: {{nodes.surgeon.content.summary}}. Hand off to Verifier.' }),
          toolStep('verifier', verifierTool, { arguments: { cycle: '{{input.cycle}}' } }),
          agentStep('verifier-report', roleAgent('foreman-verifier-reporter', 'FOREMAN Verifier + Reporter',
            'Report verification honestly, including failures. Nothing merges unless SonarQube passes.', omegaModel),
            { input: 'Verifier ok={{nodes.verifier.content.ok}}. Write the honest cycle report.' }),
          outputStep('final', { inputFrom: 'nodes.verifier-report.content' }),
        ],
      });

      try {
        const run = await app.runWorkflow(workflow, { cycle });
        log.write('omega-cycle', {
          cycle,
          status: run.status,
          steps: run.steps.map((s) => s.nodeId),
          checkpoints: run.checkpoints?.length ?? 0,
          outcome: state.outcome,
          // Honest failure detail: a failed cycle must say why, not just fail.
          error: run.status === 'succeeded' ? null
            : safeError(run.error ?? run.steps.find((s) => s.error)?.error ?? 'workflow failed without error detail', 300),
        });
        try {
          await omegaStore.save({ workflow: workflow.workflow, input: { input: { cycle } }, run });
        } catch (err) {
          log.write('omega-store-error', { cycle, error: safeError(err, 200) });
        }
        if (run.status !== 'succeeded' && state.item && state.item.status === 'leased') {
          const after = queue.fail(state.item.fingerprint, `omega workflow ${run.status}`);
          log.write('item-failed', { cycle, fingerprint: state.item.fingerprint, attempts: after.attempts, status: after.status });
        }
      } catch (err) {
        log.write('omega-error', { cycle, error: safeError(err, 300) });
        if (state.item && state.item.status === 'leased') {
          const after = queue.fail(state.item.fingerprint, safeError(err, 300));
          log.write('item-error', { cycle, fingerprint: state.item.fingerprint, attempts: after.attempts, status: after.status });
        }
        if (state.worktree) dropWorktree(targetDir, state.worktree);
      }
      await sleep(Math.min(pollMs, Math.max(0, deadline - Date.now())));
    }
  } finally {
    clearInterval(heartbeatTimer);
  }

  let gate = { status: 'UNKNOWN' };
  try {
    gate = await sonarGate(sonarProject);
  } catch { /* recorded as UNKNOWN in report */ }
  const endedAt = new Date().toISOString();
  const check = verifyLog(join(runDir, 'shift.jsonl'));
  const { md, html } = morningReport({
    runId, startedAt, endedAt, items: queue.all(), gate, logLines: check.lines ?? 0,
  });
  writeFileSync(join(runDir, 'morning-report.md'), redactSecrets(md));
  writeFileSync(join(runDir, 'morning-report.html'), redactSecrets(html));
  writeFileSync(join(runDir, 'summary.md'), redactSecrets(md));
  log.write('shift-end', { queue: queue.summary(), gate: gate.status, logVerified: check.ok, cycles: cycle });
  return { runId, runDir, queue: queue.summary(), gate: gate.status, logVerified: check.ok, cycles: cycle };
}

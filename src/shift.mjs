// Shift supervisor: Scout -> Foreman queue -> Surgeon (Tirion) -> Verifier.
// Checkpoint after every step; SIGKILL mid-job resumes without repeating
// finished work. Heartbeat every 5 minutes proves the unattended window.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { ShiftLog, verifyLog } from './log.mjs';
import { Queue } from './queue.mjs';
import { scoutLocal, scoutSonar, scoutGitHub, sonarGate } from './scout.mjs';
import { applyFix, git, makeWorktree, dropWorktree } from './surgeon.mjs';
import { verify, openPrIdempotent } from './verifier.mjs';
import { morningReport } from './report.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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
    runId = new Date().toISOString().slice(0, 10) + '-' + Math.random().toString(36).slice(2, 8),
  } = config;
  targetDir = resolve(targetDir);
  const runDir = join(resolve(runsDir), runId);
  mkdirSync(runDir, { recursive: true });
  const log = new ShiftLog(join(runDir, 'shift.jsonl'), runId);
  const queue = new Queue(join(runDir, 'queue.json'), { budget });
  const startedAt = new Date().toISOString();
  const deadline = Date.now() + durationMs;
  log.write('shift-start', { targetRepo, sonarProject, durationMs, budget, autoMerge: false });

  let lastHeartbeat = 0;
  const heartbeat = () => {
    if (Date.now() - lastHeartbeat >= heartbeatMs) {
      lastHeartbeat = Date.now();
      log.write('heartbeat', { queue: queue.summary(), remainingMs: Math.max(0, deadline - Date.now()) });
    }
  };

  while (Date.now() < deadline) {
    heartbeat();
    // Scout (deterministic). Failures are logged, never fatal.
    let found = [];
    try {
      found = scoutLocal(targetDir, targetRepo ?? targetDir);
    } catch (err) {
      log.write('scout-error', { source: 'local', error: err.message });
    }
    for (const [name, fn] of [
      ['sonarqube', () => scoutSonar(sonarProject, targetRepo ?? targetDir)],
      ['github', () => scoutGitHub(targetRepo, githubToken, targetRepo ?? targetDir)],
    ]) {
      try {
        found.push(...(await fn()));
      } catch (err) {
        log.write('scout-error', { source: name, error: err.message.slice(0, 200) });
      }
    }
    let added = 0;
    for (const item of found) if (queue.add(item).added) added += 1;
    log.write('scout', { found: found.length, added, queue: queue.summary() });

    const item = queue.next();
    if (!item) {
      log.write('idle', { reason: 'queue empty or budget reached', queue: queue.summary() });
      await sleep(Math.min(pollMs, Math.max(0, deadline - Date.now())));
      continue;
    }
    log.write('handoff', { from: 'foreman', to: 'surgeon', fingerprint: item.fingerprint, title: item.title, tier: item.tier });
    const branch = `foreman/${item.fingerprint}`;
    const worktree = join(runDir, 'wt-' + item.fingerprint);
    try {
      makeWorktree(targetDir, branch, worktree);
      const fix = applyFix(item, worktree);
      log.write('fix-applied', { fingerprint: item.fingerprint, ...fix });
      log.write('handoff', { from: 'surgeon', to: 'verifier', fingerprint: item.fingerprint });
      const verdict = await verify(item, worktree, { sonarProject });
      log.write('verify', { fingerprint: item.fingerprint, ok: verdict.ok, checks: verdict.checks });
      if (!verdict.ok) {
        const failed = verdict.checks.filter((c) => !c.ok).map((c) => c.name).join(', ');
        const after = queue.fail(item.fingerprint, `verifier failed: ${failed}`);
        log.write('item-failed', { fingerprint: item.fingerprint, attempts: after.attempts, status: after.status });
        dropWorktree(targetDir, worktree);
        continue;
      }
      git(worktree, ['add', '-A']);
      git(worktree, ['-c', 'user.name=FOREMAN Night Crew', '-c', 'user.email=foreman@users.noreply.github.com',
        'commit', '-m', `fix: ${item.title}`, '-m', `Evidence: ${item.evidence}\nFingerprint: ${item.fingerprint}\nVerified: tests, secret scan, diff guard, SonarQube gate policy.`]);
      let pr = null;
      if (targetRepo && githubToken) {
       try {
        git(worktree, ['push', '-u', `https://x-access-token:${githubToken}@github.com/${targetRepo}.git`, branch]);
        const opened = await openPrIdempotent(targetRepo, githubToken, {
          branch,
          title: `fix: ${item.title}`,
          body: `Opened by FOREMAN night crew.\n\nEvidence: ${item.evidence}\nFingerprint: \`${item.fingerprint}\`\n\nVerifier checks:\n${verdict.checks.map((c) => `- ${c.ok ? '✅' : '❌'} ${c.name}: ${c.detail}`).join('\n')}\n\nNothing merges unless the SonarQube quality gate passes on this branch. Auto-merge is OFF.`,
        });
        pr = opened.url;
        log.write('pr', { fingerprint: item.fingerprint, ...opened });
       } catch (err) {
        // Network failure must not park a verified fix: branch stays local,
        // morning report shows it, next shift retries the push/PR.
        log.write('pr-error', { fingerprint: item.fingerprint, error: err.message.slice(0, 200), branch });
       }
      } else {
        log.write('pr-skipped', { fingerprint: item.fingerprint, reason: 'no target repo/token configured; verified branch kept locally', branch });
      }
      queue.complete(item.fingerprint, { status: 'done', summary: fix.summary, pr, branch });
      log.write('item-done', { fingerprint: item.fingerprint, pr });
    } catch (err) {
      const after = queue.fail(item.fingerprint, err.message.slice(0, 300));
      log.write('item-error', { fingerprint: item.fingerprint, error: err.message.slice(0, 300), attempts: after.attempts, status: after.status });
    } finally {
      dropWorktree(targetDir, worktree);
    }
    await sleep(Math.min(pollMs, Math.max(0, deadline - Date.now())));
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
  writeFileSync(join(runDir, 'morning-report.md'), md);
  writeFileSync(join(runDir, 'morning-report.html'), html);
  writeFileSync(join(runDir, 'summary.md'), md);
  log.write('shift-end', { queue: queue.summary(), gate: gate.status, logVerified: check.ok });
  return { runId, runDir, queue: queue.summary(), gate: gate.status, logVerified: check.ok };
}

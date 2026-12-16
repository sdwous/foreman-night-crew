#!/usr/bin/env node
// FOREMAN — Night Crew for Code Quality
// Omega runs the shift. Tirion fixes the code. SonarQube decides what merges.
import { runShift } from '../src/shift.mjs';
import { verifyLog } from '../src/log.mjs';
import { scoutLocal } from '../src/scout.mjs';

const [cmd, ...rest] = process.argv.slice(2);
const arg = (name, fallback = null) => {
  const i = rest.indexOf('--' + name);
  return i >= 0 ? rest[i + 1] : fallback;
};

if (cmd === 'shift') {
  const result = await runShift({
    targetDir: arg('target-dir', process.env.FOREMAN_TARGET_DIR ?? '../foreman-target-service'),
    targetRepo: arg('target-repo', process.env.FOREMAN_TARGET_REPO ?? null),
    sonarProject: arg('sonar-project', process.env.SONAR_PROJECT ?? null),
    runsDir: arg('runs-dir', 'runs'),
    durationMs: Number(arg('duration-ms', 6 * 60 * 60 * 1000)),
    pollMs: Number(arg('poll-ms', 15 * 60 * 1000)),
    heartbeatMs: Number(arg('heartbeat-ms', 5 * 60 * 1000)),
    budget: Number(arg('budget', 12)),
    runId: arg('run-id', undefined),
  });
  console.log(JSON.stringify(result, null, 2));
} else if (cmd === 'scout') {
  const items = scoutLocal(arg('target-dir', '../foreman-target-service'), 'local');
  console.log(JSON.stringify(items, null, 2));
} else if (cmd === 'verify-log') {
  console.log(JSON.stringify(verifyLog(rest[0]), null, 2));
} else {
  console.log(`FOREMAN — Night Crew for Code Quality

Usage:
  foreman shift [--target-dir DIR] [--target-repo owner/repo]
                [--sonar-project KEY] [--duration-ms N] [--poll-ms N]
                [--heartbeat-ms N] [--budget N] [--run-id ID]
  foreman scout [--target-dir DIR]
  foreman verify-log runs/<run-id>/shift.jsonl

Env: GITHUB_TOKEN, FOREMAN_TARGET_DIR, FOREMAN_TARGET_REPO, SONAR_PROJECT
Auto-merge is OFF by default and is never enabled by this CLI.`);
  process.exit(cmd ? 1 : 0);
}

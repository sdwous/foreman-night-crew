import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { ShiftLog, verifyLog } from '../src/log.mjs';
import { Queue, fingerprint } from '../src/queue.mjs';
import { scoutLocal } from '../src/scout.mjs';
import { morningReport } from '../src/report.mjs';

const tmp = () => mkdtempSync(join(tmpdir(), 'foreman-'));

test('hash-chained log verifies and detects tampering', () => {
  const dir = tmp();
  const path = join(dir, 'shift.jsonl');
  const log = new ShiftLog(path, 'test-run');
  log.write('shift-start', {});
  log.write('heartbeat', { queue: {} });
  log.write('shift-end', {});
  assert.equal(verifyLog(path).ok, true);
  const lines = readFileSync(path, 'utf8').split('\n');
  lines[1] = lines[1].replace('heartbeat', 'fake-beat');
  writeFileSync(path, lines.join('\n'));
  assert.equal(verifyLog(path).ok, false);
});

test('queue is idempotent, leases release on restart, dead-letters after 2 attempts', () => {
  const dir = tmp();
  const path = join(dir, 'queue.json');
  const item = { fingerprint: fingerprint('r', 'f', 'c', 't'), title: 'x', tier: 'A', severity: 3 };
  let q = new Queue(path);
  assert.equal(q.add(item).added, true);
  assert.equal(q.add(item).added, false); // no duplicates
  assert.equal(q.next().fingerprint, item.fingerprint);
  q = new Queue(path); // restart: lease released, work not lost
  assert.equal(q.next().fingerprint, item.fingerprint);
  q.fail(item.fingerprint, 'boom');
  q.next();
  const after = q.fail(item.fingerprint, 'boom again');
  assert.equal(after.status, 'parked');
  assert.match(after.result.reason, /dead-letter/);
});

test('scout finds docs drift and console.log debt with evidence', () => {
  const dir = tmp();
  mkdirSync(join(dir, 'src'));
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ scripts: { start: 'node src/a.mjs' } }));
  writeFileSync(join(dir, 'README.md'), 'Run `npm run test` and `npm run lint`.');
  writeFileSync(join(dir, 'src/a.mjs'), "console.log('debug');\nexport const x = 1;\n");
  const items = scoutLocal(dir, 'target');
  assert.equal(items.filter((i) => i.rule === 'docs-drift-script').length, 2);
  assert.equal(items.filter((i) => i.rule === 'no-console-log').length, 1);
  assert.ok(items.every((i) => i.evidence && i.fingerprint));
});

test('morning report is honest about parked items', () => {
  const { md } = morningReport({
    runId: 'r1', startedAt: 'a', endedAt: 'b', logLines: 10, gate: { status: 'ERROR' },
    items: [{ status: 'parked', title: 'Hard thing', evidence: 'link', result: { reason: 'verifier failed' } }],
  });
  assert.match(md, /Parked: \*\*1\*\*/);
  assert.match(md, /Nothing was fixed/);
  assert.match(md, /Auto-merge stayed OFF/);
});

// Pull-the-plug: SIGKILL a shift mid-run, restart it with the same run-id,
// and prove finished items are not repeated and the log chain still verifies.
test('pull-the-plug: SIGKILL mid-shift resumes without repeating finished work', async () => {
  const dir = tmp();
  const target = join(dir, 'target');
  mkdirSync(join(target, 'src'), { recursive: true });
  mkdirSync(join(target, 'test'), { recursive: true });
  writeFileSync(join(target, 'package.json'), JSON.stringify({ name: 't', type: 'module', scripts: { start: 'node src/a.mjs', test: 'node --test' } }, null, 2));
  writeFileSync(join(target, 'README.md'), 'Run `npm run lint`.');
  writeFileSync(join(target, 'src/a.mjs'), "console.log('debug');\nexport const x = 1;\n");
  writeFileSync(join(target, 'test/a.test.mjs'), "import {test} from 'node:test';\nimport assert from 'node:assert/strict';\ntest('x',()=>assert.equal(1,1));\n");
  const { execFileSync } = await import('node:child_process');
  const git = (args) => execFileSync('git', args, { cwd: target, encoding: 'utf8' });
  git(['init', '-b', 'main']);
  git(['add', '-A']);
  git(['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-m', 'init']);

  const runsDir = join(dir, 'runs');
  const cli = new URL('../bin/foreman.mjs', import.meta.url).pathname;
  const args = [cli, 'shift', '--target-dir', target, '--runs-dir', runsDir,
    '--duration-ms', '60000', '--poll-ms', '200', '--heartbeat-ms', '200', '--run-id', 'plug-test'];
  const first = spawn('node', args, { stdio: 'ignore' });
  await new Promise((r) => setTimeout(r, 4000));
  first.kill('SIGKILL');
  await new Promise((r) => first.on('exit', r));

  const second = spawn('node', [...args.slice(0, -4), '--duration-ms', '3000', '--poll-ms', '200', '--heartbeat-ms', '200', '--run-id', 'plug-test'], { stdio: 'ignore' });
  await new Promise((r) => second.on('exit', r));

  const logPath = join(runsDir, 'plug-test', 'shift.jsonl');
  assert.equal(verifyLog(logPath).ok, true);
  const lines = readFileSync(logPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const done = lines.filter((l) => l.type === 'item-done').map((l) => l.fingerprint);
  assert.equal(new Set(done).size, done.length, 'no finished item repeated after SIGKILL');
  assert.ok(lines.filter((l) => l.type === 'shift-start').length >= 2, 'shift restarted');
  assert.ok(lines.some((l) => l.type === 'heartbeat'));
});

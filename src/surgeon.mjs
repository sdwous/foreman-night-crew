// Surgeon: one bounded item at a time, in an isolated worktree.
// Tier-A items have deterministic codemods (reviewed by Tirion when available);
// everything else is handed to the Tirion CLI headlessly. A fix is only
// accepted after the Verifier passes — this module never merges anything.
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';

export function tirionAvailable() {
  try {
    execFileSync('tirion', ['--version'], { stdio: 'pipe', timeout: 15000 });
    return true;
  } catch {
    return false;
  }
}

export function runTirion(prompt, cwd, timeoutMs = 10 * 60 * 1000) {
  const out = execFileSync('tirion', ['--prompt', prompt], {
    cwd,
    encoding: 'utf8',
    timeout: timeoutMs,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return out.slice(-4000);
}

const codemods = {
  'docs-drift-script'(item, worktree) {
    const pkgPath = join(worktree, 'package.json');
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
    pkg.scripts = pkg.scripts ?? {};
    // Point the documented script at the real test entry if that is the intent,
    // otherwise add a harmless placeholder that fails loudly instead of silently.
    pkg.scripts[item.script] = item.script.includes('test')
      ? 'node --test'
      : item.script.includes('lint')
        ? 'for f in src/*.mjs; do node --check "$f" || exit 1; done'
        : `echo "TODO: implement ${item.script}" && exit 1`;
    writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + '\n');
    return `added missing "${item.script}" script to package.json`;
  },
  'no-console-log'(item, worktree) {
    const path = join(worktree, item.file);
    const lines = readFileSync(path, 'utf8').split('\n');
    const kept = lines.filter((l) => !/^\s*console\.log\(.*\);?\s*$/.test(l));
    if (kept.length === lines.length) throw new Error('console.log line not safely removable');
    writeFileSync(path, kept.join('\n'));
    return `removed ${lines.length - kept.length} console.log line(s) from ${item.file}`;
  },
};

export function applyFix(item, worktree, { useTirion = true } = {}) {
  const codemod = codemods[item.rule];
  if (codemod) {
    const summary = codemod(item, worktree);
    let tirionNote = 'tirion not available on this host; deterministic codemod only';
    if (useTirion && tirionAvailable()) {
      try {
        runTirion(
          `Review this automated fix for "${item.title}". Evidence: ${item.evidence}. ` +
            'If the change in the working tree is wrong or incomplete, correct it. ' +
            'Do not weaken tests. Do not commit secrets. Keep SonarQube checks passing.',
          worktree,
        );
        tirionNote = 'tirion reviewed the codemod in the worktree';
      } catch (err) {
        tirionNote = `tirion review failed (${err.message.slice(0, 120)}); codemod kept for verifier`;
      }
    }
    return { summary, tirionNote };
  }
  if (useTirion && tirionAvailable()) {
    runTirion(
      `Fix exactly this issue and nothing else: ${item.title}. Evidence: ${item.evidence}. ` +
        `Only touch files related to ${item.file ?? 'the issue'}. Do not weaken tests or the ` +
        'quality gate. Do not commit secrets. Keep SonarQube checks passing.',
      worktree,
    );
    return { summary: 'tirion headless fix applied', tirionNote: 'tirion --prompt' };
  }
  throw new Error(`no deterministic codemod for ${item.rule} and tirion unavailable`);
}

export function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

export function makeWorktree(targetDir, branch, dest) {
  if (existsSync(dest)) {
    git(targetDir, ['worktree', 'remove', '--force', dest]);
  }
  try {
    git(targetDir, ['branch', '-D', branch]);
  } catch { /* branch may not exist */ }
  git(targetDir, ['worktree', 'add', '-b', branch, dest, 'HEAD']);
  return dest;
}

export function dropWorktree(targetDir, dest) {
  try {
    git(targetDir, ['worktree', 'remove', '--force', dest]);
  } catch { /* already gone */ }
}

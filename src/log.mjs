// Hash-chained JSONL shift log: every line commits to the previous line,
// so a 6-hour unattended run log is tamper-evident.
import { appendFileSync, existsSync, readFileSync, mkdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname } from 'node:path';
import { redactDeep, assertNoSecrets } from './security.mjs';

export function hashLine(prevHash, body) {
  return createHash('sha256').update(prevHash + JSON.stringify(body)).digest('hex');
}

export class ShiftLog {
  constructor(path, runId) {
    this.path = path;
    this.runId = runId;
    this.seq = 0;
    this.prevHash = 'GENESIS';
    mkdirSync(dirname(path), { recursive: true });
    if (existsSync(path)) {
      const lines = readFileSync(path, 'utf8').trim().split('\n').filter(Boolean);
      if (lines.length) {
        const last = JSON.parse(lines[lines.length - 1]);
        this.seq = last.seq;
        this.prevHash = last.hash;
      }
    }
  }
  write(type, data = {}) {
    const body = redactDeep({
      seq: this.seq + 1,
      ts: new Date().toISOString(),
      runId: this.runId,
      type,
      ...data,
    });
    const hash = hashLine(this.prevHash, body);
    const line = { ...body, prevHash: this.prevHash, hash };
    // Fail closed: never persist a line that still carries a secret.
    appendFileSync(this.path, assertNoSecrets(JSON.stringify(line), 'shift log line') + '\n');
    this.seq = body.seq;
    this.prevHash = hash;
    return line;
  }
}

export function verifyLog(path) {
  const lines = readFileSync(path, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
  let prev = 'GENESIS';
  for (const line of lines) {
    const { hash, prevHash, ...body } = line;
    if (prevHash !== prev) return { ok: false, atSeq: line.seq, reason: 'prevHash mismatch' };
    if (hashLine(prev, body) !== hash) return { ok: false, atSeq: line.seq, reason: 'hash mismatch' };
    prev = hash;
  }
  return { ok: true, lines: lines.length, head: prev };
}

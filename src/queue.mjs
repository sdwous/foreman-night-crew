// Durable work queue: checkpointed to disk after every mutation.
// Idempotency key = fingerprint + baseSHA, so a restart never redoes
// finished work and never duplicates a side effect.
import { existsSync, readFileSync, writeFileSync, renameSync, mkdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname } from 'node:path';
import { redactDeep } from './security.mjs';

export function fingerprint(rule, file, context, target) {
  return createHash('sha256').update([rule, file, context, target].join('|')).digest('hex').slice(0, 16);
}

export class Queue {
  constructor(path, { maxAttempts = 2, budget = 12 } = {}) {
    this.path = path;
    this.maxAttempts = maxAttempts;
    this.budget = budget;
    mkdirSync(dirname(path), { recursive: true });
    this.state = existsSync(path)
      ? JSON.parse(readFileSync(path, 'utf8'))
      : { items: {}, processedThisShift: 0 };
    // A lease held by a dead process must not block the resumed shift.
    for (const item of Object.values(this.state.items)) {
      if (item.status === 'leased') item.status = 'queued';
    }
    this.save();
  }
  save() {
    const tmp = this.path + '.tmp';
    writeFileSync(tmp, JSON.stringify(this.state, null, 2));
    renameSync(tmp, this.path); // atomic checkpoint
  }
  add(item) {
    const key = item.fingerprint;
    if (this.state.items[key]) return { added: false, item: this.state.items[key] };
    // Dedupe overlapping fixes: same rule + file + base SHA is one job,
    // even when line-level fingerprints differ.
    if (item.overlapKey) {
      const overlap = Object.values(this.state.items).find(
        (i) => i.overlapKey === item.overlapKey && ['queued', 'leased', 'done'].includes(i.status),
      );
      if (overlap) return { added: false, item: overlap, overlap: true };
    }
    this.state.items[key] = { ...redactDeep(item), status: 'queued', attempts: 0, history: [] };
    this.save();
    return { added: true, item: this.state.items[key] };
  }
  next() {
    if (this.state.processedThisShift >= this.budget) return null;
    const queued = Object.values(this.state.items)
      .filter((i) => i.status === 'queued')
      .sort((a, b) => (b.severity ?? 0) - (a.severity ?? 0));
    if (!queued.length) return null;
    const item = queued[0];
    item.status = 'leased';
    item.leasedAt = new Date().toISOString();
    this.save();
    return item;
  }
  complete(fp, outcome) {
    const item = this.state.items[fp];
    outcome = redactDeep(outcome);
    item.status = outcome.status; // 'done' | 'parked'
    item.result = outcome;
    item.history.push({ at: new Date().toISOString(), ...outcome });
    this.state.processedThisShift += 1;
    this.save();
    return item;
  }
  fail(fp, reason) {
    const item = this.state.items[fp];
    reason = redactDeep(String(reason));
    item.attempts += 1;
    item.history.push({ at: new Date().toISOString(), status: 'failed', reason });
    if (item.attempts >= this.maxAttempts) {
      item.status = 'parked';
      item.result = { status: 'parked', reason: `dead-letter after ${item.attempts} attempts: ${reason}` };
      this.state.processedThisShift += 1;
    } else {
      item.status = 'queued';
    }
    this.save();
    return item;
  }
  summary() {
    const counts = {};
    for (const i of Object.values(this.state.items)) counts[i.status] = (counts[i.status] ?? 0) + 1;
    return counts;
  }
  all() {
    return Object.values(this.state.items);
  }
}

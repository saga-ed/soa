/**
 * vitest globalSetup: FAIL the run if any suite created, modified or removed
 * anything under the real slot state root (`/tmp/sds-synthetic`, and
 * `/tmp/sds-synthetic-s<N>`). Snapshots every entry (path → size + mtime) before
 * the first suite and compares after the last; a difference throws from the
 * teardown, which fails `vitest run` and names every changed path.
 */
import { existsSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = '/tmp';
const STATE = /^sds-synthetic(-s\d+)?$/;

function walk(path: string, out: Map<string, string>): void {
  let st;
  try {
    st = statSync(path);
  } catch {
    return;
  }
  out.set(path, `${st.isDirectory() ? 'dir' : st.size}@${st.mtimeMs}`);
  if (st.isDirectory()) for (const e of readdirSync(path)) walk(join(path, e), out);
}

export function snapshotRealStateRoot(): Map<string, string> {
  const out = new Map<string, string>();
  if (!existsSync(ROOT)) return out;
  for (const d of readdirSync(ROOT).filter((n) => STATE.test(n))) walk(join(ROOT, d), out);
  return out;
}

export function diffSnapshots(before: Map<string, string>, after: Map<string, string>): string[] {
  const changed: string[] = [];
  for (const [p, v] of after) if (before.get(p) !== v) changed.push(`${before.has(p) ? 'modified' : 'created'} ${p}`);
  for (const p of before.keys()) if (!after.has(p)) changed.push(`removed ${p}`);
  return changed.sort();
}

export default function setup(): () => void {
  const before = snapshotRealStateRoot();
  return () => {
    const changed = diffSnapshots(before, snapshotRealStateRoot());
    if (changed.length > 0) {
      throw new Error(`the test run touched the REAL slot state root:\n  ${changed.join('\n  ')}`);
    }
  };
}

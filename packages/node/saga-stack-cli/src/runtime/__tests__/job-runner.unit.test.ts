/**
 * The job process seam (soa#605). `node:child_process` is replaced: NO process
 * is spawned — what is asserted is how the child is started and how its end
 * becomes an exit code.
 */

import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';

interface FakeChild extends EventEmitter {
  kill: ReturnType<typeof vi.fn>;
}
const spawned: { command: string; args: string[]; opts: { cwd: string; env: Record<string, string>; stdio: unknown[] }; child: FakeChild }[] = [];

vi.mock('node:child_process', () => ({
  spawn: (command: string, args: string[], opts: never) => {
    const child = new EventEmitter() as FakeChild;
    child.kill = vi.fn();
    spawned.push({ command, args, opts, child });
    return child;
  },
}));

const { makeRealJobRunner } = await import('../job-runner.js');

afterEach(() => {
  spawned.length = 0;
});

describe('makeRealJobRunner', () => {
  it('spawns argv with no shell, in the cwd, attached to the terminal, plan env over the shell env', async () => {
    process.env.JOB_RUNNER_AMBIENT = 'from-shell';
    const done = makeRealJobRunner().run({ command: ['node', 'dist/x.js', '--mode', 'plan'], cwd: '/co/svc', env: { A: '1', JOB_RUNNER_AMBIENT: 'from-plan' } });
    const s = spawned[0]!;
    expect([s.command, s.args]).toEqual(['node', ['dist/x.js', '--mode', 'plan']]);
    expect(s.opts.cwd).toBe('/co/svc');
    expect(s.opts.stdio).toEqual(['inherit', 'inherit', 'inherit']);
    expect(s.opts.env.A).toBe('1');
    expect(s.opts.env.JOB_RUNNER_AMBIENT).toBe('from-plan');
    expect(s.opts.env.PATH).toBe(process.env.PATH);
    expect('shell' in s.opts).toBe(false);
    s.child.emit('close', 0, null);
    expect(await done).toBe(0);
    delete process.env.JOB_RUNNER_AMBIENT;
  });

  it("resolves with the job's own exit code, and 128+n when a signal ended it", async () => {
    const runner = makeRealJobRunner();
    const failed = runner.run({ command: ['node', 'x.js'], cwd: '/c', env: {} });
    spawned[0]!.child.emit('close', 2, null);
    expect(await failed).toBe(2);
    const killed = runner.run({ command: ['node', 'x.js'], cwd: '/c', env: {} });
    spawned[1]!.child.emit('close', null, 'SIGTERM');
    expect(await killed).toBe(143);
  });

  it('an abort sends SIGTERM and still waits for the child to exit', async () => {
    const controller = new AbortController();
    let settled = false;
    const run = makeRealJobRunner().run({ command: ['node', 'x.js'], cwd: '/c', env: {}, signal: controller.signal }).then((c) => {
      settled = true;
      return c;
    });
    controller.abort();
    expect(spawned[0]!.child.kill).toHaveBeenCalledWith('SIGTERM');
    await Promise.resolve();
    expect(settled).toBe(false);
    spawned[0]!.child.emit('close', null, 'SIGTERM');
    expect(await run).toBe(143);
  });

  it('--json: the job stdout goes to our stderr; a spawn failure rejects', async () => {
    const run = makeRealJobRunner().run({ command: ['nope'], cwd: '/c', env: {}, stdoutToStderr: true });
    expect(spawned[0]!.opts.stdio).toEqual(['inherit', 2, 'inherit']);
    spawned[0]!.child.emit('error', new Error('spawn nope ENOENT'));
    await expect(run).rejects.toThrow(/ENOENT/);
    await expect(makeRealJobRunner().run({ command: [], cwd: '/c', env: {} })).rejects.toThrow(/empty command/);
  });
});

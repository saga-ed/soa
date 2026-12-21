/**
 * The job process seam (soa#605) — the one place `ss stack run-job` spawns.
 *
 * A job runs ONCE, in the foreground, attached to the caller's terminal: no pid
 * file, no log file, no detach, nothing recorded. Its env is the caller's shell
 * env with the plan's env layered on top — the same layering a service launch
 * gets (runtime/launcher.ts).
 *
 * An abort (the caller was interrupted) sends the child SIGTERM; the promise
 * still resolves only when the child has EXITED, so a caller that awaits it can
 * never start a second run over a live one.
 */

import { spawn } from 'node:child_process';
import { constants } from 'node:os';

export interface JobInvocation {
  /** argv[0] and the rest — no shell. */
  command: readonly string[];
  cwd: string;
  /** Layered over `process.env`. SECRET-BEARING: a runner never logs it. */
  env: Record<string, string>;
  /** Abort ⇒ SIGTERM to the child. */
  signal?: AbortSignal;
  /** Send the job's stdout to OUR stderr (so `--json` keeps stdout for JSON alone). */
  stdoutToStderr?: boolean;
}

export interface JobRunner {
  /** Resolves with the job's exit code once it has exited (128 + signal number when killed by a signal). */
  run(spec: JobInvocation): Promise<number>;
}

export function makeRealJobRunner(): JobRunner {
  return {
    run(spec: JobInvocation): Promise<number> {
      return new Promise<number>((resolve, reject) => {
        const [command, ...args] = spec.command;
        if (command === undefined) {
          reject(new Error('job has an empty command'));
          return;
        }
        const child = spawn(command, args, {
          cwd: spec.cwd,
          env: { ...process.env, ...spec.env },
          stdio: ['inherit', spec.stdoutToStderr ? 2 : 'inherit', 'inherit'],
        });
        const onAbort = (): void => {
          child.kill('SIGTERM');
        };
        if (spec.signal?.aborted) onAbort();
        spec.signal?.addEventListener('abort', onAbort, { once: true });
        child.on('error', (err) => {
          spec.signal?.removeEventListener('abort', onAbort);
          reject(err);
        });
        child.on('close', (code, sig) => {
          spec.signal?.removeEventListener('abort', onAbort);
          resolve(code ?? 128 + (sig ? (constants.signals[sig] ?? 0) : 0));
        });
      });
    },
  };
}

/** What a job command needs to know about an interruption (Ctrl-C / SIGTERM). */
export interface Interrupt {
  /** Aborted once the caller was interrupted. */
  signal: AbortSignal;
  /** Remove the handlers. */
  dispose(): void;
}

/** Production: SIGINT / SIGTERM abort the signal instead of killing `ss` mid-run. */
export function makeProcessInterrupt(): Interrupt {
  const controller = new AbortController();
  const onSignal = (): void => controller.abort();
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);
  return {
    signal: controller.signal,
    dispose(): void {
      process.off('SIGINT', onSignal);
      process.off('SIGTERM', onSignal);
    },
  };
}

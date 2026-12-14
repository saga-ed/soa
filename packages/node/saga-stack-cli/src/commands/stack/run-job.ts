/**
 * `saga-stack stack run-job <service> <job> [-- <job args>]` — run one of a
 * service's JOBS once, in the foreground, against a slot that is already up
 * (soa#605, docs/jobs.md).
 *
 * A job is work a service does as a short-lived task instead of in its
 * long-running process (deployed: a scheduled task from the same image with a
 * different command). The stack launches each service as one process and never
 * runs these; this command does, with nothing hand-assembled:
 *
 *  - ENV: the env the service's own process gets in that slot — the same
 *    `resolveLaunchEnv` a launch uses (per-slot URLs, the mock service identity
 *    switch, forced empty when the tunnel is attached), the slot's sessions read
 *    secret for a holder (read, never generated here), plus the job's few keys.
 *  - CHECKOUT: the service's checkout as this command resolves it (`--set`, the
 *    per-repo pins, `--dev`). `--slot N` alone resolves the set BOUND to slot N,
 *    so the slot is enough. If the slot's running service is serving from a
 *    DIFFERENT checkout, the run is refused rather than run from the wrong code.
 *  - PRECONDITIONS: the service and everything it depends on must answer their
 *    health checks. A job NEVER starts, restarts or stops a service.
 *  - EXIT: the job's exit code is this command's exit code.
 *
 * `--dry-run` prints the command and env KEY NAMES only — no value is printed,
 * secret-backed keys are marked. `--every <duration>` repeats in the foreground
 * until interrupted, one run at a time; nothing is scheduled or persisted.
 */

import { Args, Flags } from '@oclif/core';
import { BaseCommand } from '../../base-command.js';
import type { NativeRuntimeFlags } from '../../base-command.js';
import { deriveInstance } from '../../core/derive-instance.js';
import type { InstanceProfile } from '../../core/derive-instance.js';
import { describeJobPlan, findJob, manifestJobSource, parseEvery, planJob, repeatJob } from '../../core/jobs.js';
import type { JobPlan, JobRun, JobSource } from '../../core/jobs.js';
import { manifest } from '../../core/manifest/index.js';
import type { JobDef, ServiceId } from '../../core/manifest/index.js';
import { healthProbes } from '../../core/probe-plan.js';
import { READ_SECRET_ENV_KEYS } from '../../core/sessions-read-secret.js';
import { SERVICE_IDENTITY_ENV_KEY, SERVICE_IDENTITY_MOCK } from '../../core/service-identity.js';
import type { HealthProber } from '../../runtime/index.js';

/** Exit code when `--every` was ended by an interruption (the shell's SIGINT convention). */
const INTERRUPTED_EXIT = 130;

/** Which of `services` do not answer their health check at this slot (never throws). */
export async function unhealthyServices(
  prober: HealthProber,
  services: ServiceId[],
  profile: InstanceProfile,
): Promise<ServiceId[]> {
  const probes = healthProbes(manifest, services, profile.portOverrides);
  const results = await Promise.all(probes.map(async (p) => ({ id: p.id, ok: (await prober.probe(p.url)).ok })));
  return results.filter((r) => !r.ok).map((r) => r.id);
}

/** Why a job cannot start, or null. Never starts anything. */
export function notReadyMessage(slot: number, needed: ServiceId[], down: ServiceId[]): string | null {
  if (down.length === 0) return null;
  const upHint = `ss stack up${slot > 0 ? ` --slot ${slot}` : ''}`;
  if (down.length === needed.length) {
    return `slot ${slot} is not up: none of ${needed.join(', ')} answers its health check. Bring it up first (\`${upHint}\`); a job never starts services.`;
  }
  return `slot ${slot} is not ready: ${down.join(', ')} ${down.length === 1 ? 'does' : 'do'} not answer ${down.length === 1 ? 'its' : 'their'} health check. Bring ${down.length === 1 ? 'it' : 'them'} up first (\`${upHint}\`); a job never starts or restarts services.`;
}

export default class StackRunJob extends BaseCommand {
  static description =
    "Run one of a service's jobs once, in the foreground, in a slot that is already up — same env and checkout as the service; exits with the job's exit code. Never starts services.";

  static examples = [
    '<%= config.bin %> <%= command.id %> ads-adm-api attendance-sweep-plan --slot 8',
    '<%= config.bin %> <%= command.id %> ads-adm-api attendance-sweep --slot 8',
    '<%= config.bin %> <%= command.id %> ads-adm-api attendance-sweep --slot 8 --dry-run',
    '<%= config.bin %> <%= command.id %> ads-adm-api attendance-sweep --slot 8 --every 15m',
    '<%= config.bin %> <%= command.id %> ads-adm-api attendance-sweep --slot 8 -- --orphan-since 2026-11-01',
  ];

  // Explicit: the generated manifest sorts arguments by name, which would print them reversed.
  static usage = 'stack run-job <service> <job> [--slot N | --set <name>] [--dry-run] [--every <duration>] [--json] [-- <job args>]';

  // Tokens after `--` are the job's own arguments.
  static strict = false;

  static args = {
    service: Args.string({ description: 'the service the job belongs to (see `stack jobs`)', required: true }),
    job: Args.string({ description: 'the job id (see `stack jobs`)', required: true }),
  };

  static flags = {
    ...BaseCommand.baseFlags,
    'dry-run': Flags.boolean({
      default: false,
      description:
        'print the resolved command, checkout and env KEY NAMES (no values; secret-backed keys are marked) and exit without checking health or running anything',
    }),
    every: Flags.string({
      description:
        'repeat in the foreground until interrupted, e.g. 15m (units s, m, h). One run at a time: the next starts only after the previous has exited. Nothing is scheduled or persisted.',
    }),
    json: Flags.boolean({
      default: false,
      description: 'same as --output-json. On a real run the job\'s own stdout is sent to stderr so stdout carries the JSON alone.',
    }),
  };

  protected slotAware(): boolean {
    return true;
  }

  protected setAware(): boolean {
    return true;
  }

  /** `--slot N` alone runs from the checkouts of the set bound to slot N. */
  protected resolvesSetFromSlot(): boolean {
    return true;
  }

  /** Today's one job source — the manifest. A test (or a composed manifest) swaps it here. */
  protected getJobSource(): JobSource {
    return manifestJobSource();
  }

  /** Wait `ms`, or until interrupted — the timer is cleared, so an interrupted wait holds nothing open. */
  protected waitOrInterrupt(ms: number, signal: AbortSignal): Promise<void> {
    return new Promise<void>((resolve) => {
      if (signal.aborted) return resolve();
      const done = (): void => {
        clearTimeout(timer);
        signal.removeEventListener('abort', done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      signal.addEventListener('abort', done, { once: true });
    });
  }

  async run(): Promise<void> {
    const { args, argv, flags } = await this.parse(StackRunJob);
    const json = flags.json || flags['output-json'];
    const extraArgs = (argv as string[]).slice(2).filter((a, i) => !(i === 0 && a === '--'));

    let everyMs: number | undefined;
    let job: JobDef;
    try {
      everyMs = flags.every === undefined ? undefined : parseEvery(flags.every);
      job = findJob(this.getJobSource(), args.service, args.job);
    } catch (err) {
      this.error((err as Error).message);
    }

    const profile = deriveInstance({ slot: flags.slot });
    const { ctx, stateDir } = this.jobLaunchContext(flags as unknown as NativeRuntimeFlags, profile);

    // The slot's EXISTING read secret only: a value generated now would be one
    // the slot's sessions-api does not hold.
    const holdsSecret = READ_SECRET_ENV_KEYS[job.service] !== undefined;
    let plan: JobPlan;
    try {
      const readSecret = holdsSecret ? this.getSlotSecretStore()(stateDir, { create: false }) : undefined;
      plan = planJob({ job, extraArgs, ctx, readSecret, excludedServices: profile.excludedServices });
    } catch (err) {
      this.error((err as Error).message);
    }

    const mock = plan.env[SERVICE_IDENTITY_ENV_KEY] === SERVICE_IDENTITY_MOCK;
    const notes: string[] = [];
    if (this.slotResolvedSet !== undefined) {
      notes.push(`checkout: slot ${profile.slot} is bound to set '${this.slotResolvedSet}' — running from its checkouts.`);
    }
    if (plan.identityOffByJob) {
      notes.push(
        `service identity: ${plan.service}/${plan.job} runs WITHOUT the mock switch (${SERVICE_IDENTITY_ENV_KEY} and its bind key empty) — the job declares it; it serves nothing and verifies no caller.`,
      );
    } else if (!mock) {
      notes.push(
        `service identity: the tunnel is attached to slot ${profile.slot}, so the job runs WITHOUT the mock switch (${SERVICE_IDENTITY_ENV_KEY} empty), as its service does — service-only calls into mock-verifying services will be refused.`,
      );
    }
    if (holdsSecret && plan.readSecretId === null && plan.dependsOn.includes('sessions-api')) {
      notes.push(
        `sessions read secret: none for slot ${profile.slot} (opted out, or sessions-api was started without one) — ${READ_SECRET_ENV_KEYS[job.service]} stays unset, as for the service.`,
      );
    }

    const summary = {
      service: plan.service,
      job: plan.job,
      slot: profile.slot,
      set: this.slotResolvedSet ?? (flags as { set?: string }).set ?? null,
      command: plan.command,
      cwd: plan.cwd,
      // Key names only. No env value is ever part of the output.
      env: plan.envReport,
      sessionsReadSecretId: plan.readSecretId,
      serviceIdentity: mock ? 'mock' : 'off',
      dependsOn: plan.dependsOn,
      switches: plan.switches,
    };

    if (flags['dry-run']) {
      if (json) {
        this.log(JSON.stringify({ ...summary, dryRun: true, notes }, null, 2));
      } else {
        for (const line of describeJobPlan(plan, process.env)) this.log(line);
        this.log(`  slot: ${profile.slot} · service identity: ${mock ? 'mock' : plan.identityOffByJob ? 'off (this job runs without the mock)' : 'off (tunnel attached)'}`);
        for (const n of notes) this.log(n);
      }
      return;
    }

    // ── preconditions: refuse, never fix ─────────────────────────────────────
    const exists = this.getRepoDirCheck();
    if (!exists(plan.cwd)) {
      this.error(`${plan.service}'s checkout is not present at ${plan.cwd} — nothing to run the job from.`);
    }
    const down = await unhealthyServices(this.getProber(), plan.dependsOn, profile);
    const refusal = notReadyMessage(profile.slot, plan.dependsOn, down);
    if (refusal !== null) this.error(refusal);

    const expectedRoot = ctx.repoRoots[manifest.services[plan.service].repo];
    const [origin] = await this.getProvenance().assess({
      manifest,
      services: [plan.service],
      portOverrides: profile.portOverrides,
      expectedRoots: new Map([[plan.service, expectedRoot]]),
    });
    if (origin?.verdict === 'wrong-checkout') {
      this.error(
        `${plan.service} in slot ${profile.slot} is serving from ${origin.actualRoot ?? 'another checkout'}, but this command resolves its checkout to ${expectedRoot}. ` +
          (this.slotResolvedSet !== undefined
            ? `(That is set '${this.slotResolvedSet}', bound to slot ${profile.slot}.) The slot was started from other code: restart the service from the set, or pass the repo pin that points at what it runs.`
            : 'Run the job from the checkout the slot runs: pass the slot\'s --set, or the repo pin that points there.'),
      );
    }
    const missing = plan.requires.filter((p) => !exists(p));
    if (missing.length > 0) {
      this.error(
        `${plan.service}/${plan.job} needs ${missing.join(', ')}, which does not exist — the checkout is not built. A running service's dev watcher builds it; a job never builds.`,
      );
    }

    // ── run ──────────────────────────────────────────────────────────────────
    const say = (line: string): void => {
      if (json) process.stderr.write(`${line}\n`);
      else this.log(line);
    };
    for (const n of notes) say(n);

    const runner = this.getJobRunner();
    const interrupt = this.getInterrupt();
    const runOnce = (): Promise<number> =>
      runner.run({ command: plan.command, cwd: plan.cwd, env: plan.env, signal: interrupt.signal, stdoutToStderr: json });

    let runs: JobRun[];
    let exitCode: number;
    try {
      if (everyMs === undefined) {
        const startedAt = Date.now();
        const code = await runOnce();
        runs = [{ run: 1, exitCode: code, durationMs: Date.now() - startedAt }];
        exitCode = code;
      } else {
        say(`${plan.service}/${plan.job}: every ${flags.every} in slot ${profile.slot} until interrupted (Ctrl-C).`);
        runs = await repeatJob(everyMs, {
          runOnce,
          interrupted: () => interrupt.signal.aborted,
          wait: (ms) => this.waitOrInterrupt(ms, interrupt.signal),
          onRun: (r) => say(`${plan.service}/${plan.job}: run ${r.run} exited ${r.exitCode} (${Math.round(r.durationMs / 1000)}s)`),
        });
        exitCode = INTERRUPTED_EXIT;
      }
    } finally {
      interrupt.dispose();
    }

    if (json) {
      this.log(JSON.stringify({ ...summary, runs, exitCode, interrupted: everyMs !== undefined }, null, 2));
    } else if (everyMs === undefined && exitCode !== 0) {
      this.log(`${plan.service}/${plan.job}: exited ${exitCode}`);
    }
    // The job's exit code is the command's. `--every` ends only by interruption.
    if (exitCode !== 0) this.exit(exitCode);
  }
}

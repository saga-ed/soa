/**
 * Jobs (soa#605) — the PURE half of `ss stack run-job` / `ss stack jobs`.
 *
 * A job is a short-lived task of a service (manifest/jobs.ts). Running one
 * locally means: the service's OWN launch env for the slot, plus the little the
 * job adds, from the service's checkout, once, in the foreground.
 *
 *  - The env is `resolveLaunchEnv(service)` — the same function the launch plan
 *    uses — so a job gets the per-slot URLs, the mock service identity switch
 *    (forced empty when the tunnel is attached, exactly as for the service) and,
 *    for a holder, the slot's sessions read secret. Nothing here re-derives any
 *    of that.
 *  - A job is not a listener. It binds no port and no mock verifier, so the
 *    post-launch exposure check does not apply to it. The static rule still
 *    does: the env is re-checked after the job's own additions, and a job may
 *    not set the identity switch, the bind key or a secret-backed key itself.
 *  - Everything takes a `JobSource` (a job list). The manifest is today's one
 *    source; a composed mesh manifest can supply another.
 *
 * No IO: the command layer probes health, reads the slot secret and spawns.
 */

import { computeClosure } from './closure.js';
import { expandLaunchTokens, resolveLaunchEnv } from './launch-plan.js';
import type { LaunchContext } from './launch-plan.js';
import { getService, manifest as defaultManifest } from './manifest/index.js';
import type { JobDef, Manifest, ServiceId } from './manifest/index.js';
import { BIND_HOST_ENV_KEY, SERVICE_IDENTITY_ENV_KEY, identityOffEnv, mockBindProblem } from './service-identity.js';
import { READ_SECRET_ENV_KEYS, READ_SECRET_ID_KEY, readSecretEnv, readSecretHolders } from './sessions-read-secret.js';
import type { SlotReadSecret } from './sessions-read-secret.js';

// ── the source ───────────────────────────────────────────────────────────────

/** Where jobs come from. One method, so a second source is a one-line swap. */
export interface JobSource {
  list(): readonly JobDef[];
}

/** Today's one source: the manifest's `jobs`. */
export function manifestJobSource(m: Manifest = defaultManifest): JobSource {
  return { list: () => m.jobs ?? [] };
}

/** A source over a plain list (tests; a composed manifest). */
export function listJobSource(jobs: readonly JobDef[]): JobSource {
  return { list: () => jobs };
}

/** Jobs of `source`, optionally leaving out services a slot does not run. */
export function listJobs(source: JobSource, excludedServices: readonly ServiceId[] = []): JobDef[] {
  return source.list().filter((j) => !excludedServices.includes(j.service));
}

/** Look one job up; the error names what IS available. */
export function findJob(source: JobSource, service: string, id: string): JobDef {
  const all = source.list();
  const job = all.find((j) => j.service === service && j.id === id);
  if (job) return job;
  const ofService = all.filter((j) => j.service === service).map((j) => j.id);
  if (ofService.length > 0) {
    throw new Error(`unknown job '${id}' for ${service}. Jobs of ${service}: ${ofService.join(', ')}`);
  }
  const services = [...new Set(all.map((j) => j.service))];
  throw new Error(
    `no jobs are defined for '${service}'. Services with jobs: ${services.join(', ') || '(none)'} — see \`ss stack jobs\`.`,
  );
}

// ── arguments ────────────────────────────────────────────────────────────────

/**
 * Check the arguments typed after `--` against the job's allowed list and return
 * them unchanged. Accepts `--flag value` and `--flag=value`. Anything else —
 * an unlisted flag, a stray positional, a missing or malformed value, a repeat —
 * throws before the job starts.
 */
export function validateJobArgs(job: JobDef, extra: readonly string[]): string[] {
  const allowed = job.args ?? [];
  const usage =
    allowed.length === 0
      ? `${job.id} takes no arguments`
      : `${job.id} accepts: ${allowed.map((a) => (a.value ? `${a.flag} <${a.value.hint}>` : a.flag)).join(', ')}`;
  const seen = new Set<string>();
  for (let i = 0; i < extra.length; i++) {
    const token = extra[i] as string;
    const eq = token.indexOf('=');
    const flag = token.startsWith('--') && eq > 0 ? token.slice(0, eq) : token;
    const def = allowed.find((a) => a.flag === flag);
    if (!def) throw new Error(`argument '${token}' is not allowed. ${usage}`);
    if (seen.has(flag)) throw new Error(`argument '${flag}' given twice. ${usage}`);
    seen.add(flag);
    if (!def.value) {
      if (flag !== token) throw new Error(`argument '${flag}' takes no value. ${usage}`);
      continue;
    }
    const value = flag !== token ? token.slice(eq + 1) : extra[++i];
    if (value === undefined || !new RegExp(`^(?:${def.value.pattern})$`).test(value)) {
      throw new Error(`argument '${flag}' needs a value like ${def.value.hint} (got ${JSON.stringify(value ?? null)}). ${usage}`);
    }
  }
  return [...extra];
}

// ── the plan ─────────────────────────────────────────────────────────────────

/** Where one env key of a job run comes from. */
export type JobEnvSource = 'service' | 'job' | 'slot-secret';

/** One env key of a job run, as it may be SHOWN: never a value. */
export interface JobEnvEntry {
  key: string;
  source: JobEnvSource;
  /** True for a secret-backed value. (No value is ever printed; this marks which keys are secrets.) */
  masked: boolean;
}

/** One fully resolved job run: ready for the runtime to spawn. */
export interface JobPlan {
  service: ServiceId;
  job: string;
  description: string;
  /** Absolute dir the job runs in — the service's checkout dir. */
  cwd: string;
  /** argv: the job's command plus the validated extra arguments. No shell. */
  command: string[];
  /** The env layered over the caller's shell env (as a service launch is). SECRET-BEARING — never print. */
  env: Record<string, string>;
  /** What may be shown about `env`: key names, their source, which are secrets. */
  envReport: JobEnvEntry[];
  /** Short digest of the slot's sessions read secret when the job holds it; else null. */
  readSecretId: string | null;
  /** The service plus everything it depends on, and the job's `alsoNeeds` — what must be healthy first (launch order). */
  dependsOn: ServiceId[];
  /** True when the JOB turns the mock service identity off for itself (`JobDef.serviceIdentity: 'off'`). */
  identityOffByJob: boolean;
  /** Absolute paths that must exist before the job starts. */
  requires: string[];
  /** Optional switches the job reads from the caller's shell (names only). */
  switches: string[];
}

export interface PlanJobInputs {
  job: JobDef;
  /** The extra arguments typed after `--` (validated here). */
  extraArgs?: readonly string[];
  /** The slot's launch context — the SAME one a launch of the service resolves against. */
  ctx: LaunchContext;
  /**
   * The slot's sessions read secret, or undefined (opted out / none in this
   * slot). Handed to the job only when its service is a holder and sessions-api
   * is among its dependencies — the rule a service launch follows.
   */
  readSecret?: SlotReadSecret;
  /** Services the slot does not run (slot > 0 exclusions); dropped from `dependsOn`. */
  excludedServices?: readonly ServiceId[];
  manifest?: Manifest;
}

/** Keys a job's own env may never set: they are decided for the slot, not per job. */
function reservedEnvKeys(): Set<string> {
  return new Set<string>([
    SERVICE_IDENTITY_ENV_KEY,
    BIND_HOST_ENV_KEY,
    READ_SECRET_ID_KEY,
    ...(Object.values(READ_SECRET_ENV_KEYS) as string[]),
  ]);
}

const joinPath = (root: string, sub: string): string => `${root.replace(/\/+$/, '')}/${sub.replace(/^\/+/, '')}`;

/** Resolve one job run. Throws on bad arguments, a reserved env key, or a mock switch without its bind. */
export function planJob(inputs: PlanJobInputs): JobPlan {
  const m = inputs.manifest ?? defaultManifest;
  const { job, ctx } = inputs;
  const def = getService(job.service, m);
  const excluded = inputs.excludedServices ?? [];
  if (excluded.includes(job.service)) {
    throw new Error(`${job.service} is not part of this slot, so its jobs cannot run here.`);
  }

  const serviceEnv = resolveLaunchEnv(job.service, 'stack', ctx, m);

  const dependsOn = computeClosure(m, [job.service, ...(job.alsoNeeds ?? [])]).services.filter((id) => !excluded.includes(id));
  const holds = inputs.readSecret !== undefined && readSecretHolders(dependsOn).includes(job.service);
  const secretEnv = holds && inputs.readSecret ? readSecretEnv(job.service, inputs.readSecret) : {};

  const reserved = reservedEnvKeys();
  const jobEnv: Record<string, string> = {};
  for (const [key, template] of Object.entries(job.env ?? {})) {
    if (reserved.has(key)) {
      throw new Error(`job ${job.service}/${job.id} may not set ${key}: it is decided for the slot, not per job.`);
    }
    jobEnv[key] = expandLaunchTokens(template, ctx.tokens as unknown as Record<string, string | undefined>, `${job.service}/${job.id}.env.${key}`);
  }

  // A job that cannot carry the mock drops BOTH keys (set empty), after everything else.
  const identityOffByJob = job.serviceIdentity === 'off';
  const offEnv = identityOffByJob ? identityOffEnv() : {};

  const env = { ...serviceEnv, ...secretEnv, ...jobEnv, ...offEnv };
  // The same final-env rule a launch is held to (the mock switch never without the loopback bind).
  const problem = mockBindProblem(job.service, def.bind, env);
  if (problem !== null) throw new Error(`job ${job.service}/${job.id}: ${problem}`);

  const sourceOf = (key: string): JobEnvSource => (key in jobEnv || key in offEnv ? 'job' : key in secretEnv ? 'slot-secret' : 'service');
  const envReport = Object.keys(env)
    .sort()
    .map((key) => ({ key, source: sourceOf(key), masked: key in secretEnv && key !== READ_SECRET_ID_KEY }));

  const cwd = joinPath(ctx.repoRoots[def.repo], def.subpath);
  return {
    service: job.service,
    job: job.id,
    description: job.description,
    cwd,
    command: [...job.command, ...validateJobArgs(job, inputs.extraArgs ?? [])],
    env,
    envReport,
    readSecretId: holds && inputs.readSecret ? inputs.readSecret.id : null,
    dependsOn,
    identityOffByJob,
    requires: (job.requires ?? []).map((r) => joinPath(cwd, r)),
    switches: [...(job.switches ?? [])],
  };
}

/** The dry-run lines for a plan: the command, the checkout, and env KEY NAMES — never a value. */
export function describeJobPlan(plan: JobPlan, shellEnv: Readonly<Record<string, string | undefined>> = {}): string[] {
  const names = (source: JobEnvSource): string =>
    plan.envReport
      .filter((e) => e.source === source)
      .map((e) => (e.masked ? `${e.key} (masked)` : e.key))
      .join(', ') || '(none)';
  const lines = [
    `job: ${plan.service}/${plan.job} — ${plan.description}`,
    `  command: ${plan.command.join(' ')}`,
    `  cwd: ${plan.cwd}`,
    `  needs healthy: ${plan.dependsOn.join(', ')}`,
    `  env from the service launch: ${names('service')}`,
    `  env from the slot secret: ${names('slot-secret')}${plan.readSecretId ? ` (id ${plan.readSecretId})` : ''}`,
    `  env added by the job: ${names('job')}`,
  ];
  if (plan.switches.length > 0) {
    const set = plan.switches.filter((k) => (shellEnv[k] ?? '') !== '' && !(k in plan.env));
    lines.push(
      `  optional switches (export in your shell): ${plan.switches.join(', ')}`,
      `  set in this shell: ${set.join(', ') || '(none)'}`,
    );
  }
  return lines;
}

// ── --every ──────────────────────────────────────────────────────────────────

/** Parse `--every`: a whole number with a unit — `30s`, `15m`, `1h`. Returns milliseconds. */
export function parseEvery(input: string): number {
  const match = /^(\d+)(s|m|h)$/.exec(input.trim());
  const n = match ? Number.parseInt(match[1] as string, 10) : 0;
  if (!match || n <= 0) throw new Error(`--every needs a duration like 30s, 15m or 1h (got '${input}')`);
  return n * { s: 1000, m: 60_000, h: 3_600_000 }[match[2] as 's' | 'm' | 'h'];
}

/** One finished run of a job. */
export interface JobRun {
  /** 1-based. */
  run: number;
  exitCode: number;
  durationMs: number;
}

export interface RepeatDeps {
  /** Run the job once; resolves with its exit code when the process has exited. */
  runOnce: () => Promise<number>;
  /** Wait up to `ms`; resolves early when interrupted. */
  wait: (ms: number) => Promise<void>;
  /** True once the caller was interrupted: no further run starts. */
  interrupted: () => boolean;
  now?: () => number;
  /** Called after each run (prints its exit code). */
  onRun?: (run: JobRun) => void;
}

/**
 * Run a job repeatedly, one run at a time, until interrupted. Runs never
 * overlap: the next one is started only after the previous has exited, at
 * `everyMs` after the previous START — or at once when a run outlasted the
 * interval. A failed run does not stop the loop. Nothing is persisted.
 */
export async function repeatJob(everyMs: number, deps: RepeatDeps): Promise<JobRun[]> {
  const now = deps.now ?? Date.now;
  const runs: JobRun[] = [];
  while (!deps.interrupted()) {
    const startedAt = now();
    const exitCode = await deps.runOnce();
    const run: JobRun = { run: runs.length + 1, exitCode, durationMs: now() - startedAt };
    runs.push(run);
    deps.onRun?.(run);
    if (deps.interrupted()) break;
    const remaining = everyMs - (now() - startedAt);
    if (remaining > 0) await deps.wait(remaining);
  }
  return runs;
}

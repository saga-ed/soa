/**
 * `saga-stack stack jobs` — list the jobs `stack run-job` can run (soa#605,
 * docs/jobs.md), and whether the slot is ready for each. READ-ONLY: it probes
 * health and nothing else, and never exits non-zero for a job that is not ready.
 */

import { BaseCommand } from '../../base-command.js';
import { computeClosure } from '../../core/closure.js';
import { deriveInstance } from '../../core/derive-instance.js';
import { listJobs, manifestJobSource } from '../../core/jobs.js';
import type { JobSource } from '../../core/jobs.js';
import { manifest } from '../../core/manifest/index.js';
import type { ServiceId } from '../../core/manifest/index.js';
import { unhealthyServices } from './run-job.js';

export default class StackJobs extends BaseCommand {
  static description =
    'List the jobs `stack run-job` can run in a slot, with their arguments and whether the services each needs are healthy (read-only).';

  static examples = ['<%= config.bin %> <%= command.id %>', '<%= config.bin %> <%= command.id %> --slot 8 --output-json'];

  static flags = { ...BaseCommand.baseFlags };

  protected slotAware(): boolean {
    return true;
  }

  protected setAware(): boolean {
    return true;
  }

  /** Today's one job source — the manifest. */
  protected getJobSource(): JobSource {
    return manifestJobSource();
  }

  async run(): Promise<void> {
    const { flags } = await this.parse(StackJobs);
    const profile = deriveInstance({ slot: flags.slot });
    const excluded = profile.excludedServices;
    const jobs = listJobs(this.getJobSource(), excluded);

    // One health pass over every service any job needs.
    // Per job: its service's closure plus what the job itself also needs (`JobDef.alsoNeeds`).
    const needs = new Map<string, ServiceId[]>();
    const keyOf = (j: { service: string; id: string }): string => `${j.service}/${j.id}`;
    for (const j of jobs) {
      needs.set(
        keyOf(j),
        computeClosure(manifest, [j.service, ...(j.alsoNeeds ?? [])]).services.filter((id) => !excluded.includes(id)),
      );
    }
    const all = [...new Set([...needs.values()].flat())];
    const down = new Set(await unhealthyServices(this.getProber(), all, profile));

    const rows = jobs.map((j) => {
      const notHealthy = (needs.get(keyOf(j)) ?? []).filter((id) => down.has(id));
      return {
        service: j.service,
        job: j.id,
        description: j.description,
        command: [...j.command],
        args: (j.args ?? []).map((a) => ({ flag: a.flag, value: a.value?.hint ?? null, description: a.description })),
        switches: [...(j.switches ?? [])],
        schedule: j.schedule ?? null,
        ready: notHealthy.length === 0,
        notHealthy,
      };
    });

    if (flags['output-json']) {
      this.log(JSON.stringify({ slot: profile.slot, jobs: rows }, null, 2));
      return;
    }
    if (flags.porcelain) {
      for (const r of rows) this.log(`${r.service}/${r.job}=${r.ready ? 'ready' : 'not-ready'}`);
      return;
    }
    if (rows.length === 0) {
      this.log('no jobs are defined.');
      return;
    }
    const slotFlag = profile.slot > 0 ? ` --slot ${profile.slot}` : '';
    for (const r of rows) {
      this.log(`${r.ready ? '✓' : '✗'} ${r.service} ${r.job}${r.schedule ? `  (${r.schedule})` : ''}`);
      this.log(`    ${r.description}`);
      for (const a of r.args) this.log(`    -- ${a.flag}${a.value ? ` <${a.value}>` : ''}: ${a.description}`);
      if (!r.ready) this.log(`    not ready in slot ${profile.slot}: ${r.notHealthy.join(', ')} not healthy`);
      this.log(`    ss stack run-job ${r.service} ${r.job}${slotFlag}`);
    }
  }
}

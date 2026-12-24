/**
 * `saga-stack stack restart` — NATIVE clean bounce of the stack (M9).
 *
 * A faithful port of up.sh's `restart` verb (~2293-2306): a clean bounce with NO data
 * wipe. The native path composes the pieces the CLI already owns —
 *   down  (native kill-by-pidfile — NOT a host-global `pkill`/`fuser`)
 *   → vite-clear (up.sh `nuke_vite` — drop the stale optimized-bundle caches)
 *   → up   (the SAME native bring-up: mesh + prep + launch + M9 auto-pull + AV)
 * — via `StackApi.restart`. Crucially `reset_data` NEVER fires (restart = no wipe).
 *
 * DELIBERATE DIVERGENCE (documented, strictly safer): up.sh's `services_down` also
 * reaps host-global `pkill -f tsup` + `fuser -k <port>`; the native teardown is
 * dir-scoped kill-by-pidfile, so it never crosses a peer slot. The vite cache paths
 * ARE byte-faithful to `nuke_vite` (else the stale-bundle trap returns).
 *
 *   node bin/dev.js stack restart            # native down → vite-clear → up
 *
 * `--only <service>[,<service>]` is the PER-SERVICE restart, and the one form that
 * works in slots 1-9: stop and relaunch just those services, with the env the
 * slot's bring-up would hand them, leaving every other service and all data alone.
 *
 * WHY THE WHOLE-STACK BOUNCE STAYS SLOT-0 ONLY, and how `--only` keeps each reason
 * satisfied rather than waving it away:
 *  1. It takes no `--set`, so in a slot it would relaunch every service from the
 *     primary checkouts — the wrong code for a set-bound slot. `--only` IS set
 *     aware: `--slot N` resolves the set bound to slot N (or pass `--set`), and a
 *     service found serving from a different checkout than the one resolved is
 *     refused, not silently moved.
 *  2. It builds no `--with` overlay, so an overlay-configured service would come
 *     back misconfigured. `--only` reads which overlay services the slot is
 *     running (authz-sync, the janus mock) and rebuilds the same overlay; it
 *     refuses authz-sync itself, and refuses under the tunnel (whose env it
 *     cannot rebuild).
 *  3. Its reap is dir-wide (every pidfile), then it clears the vite caches and
 *     ff-pulls the sibling checkouts — all shared state. `--only` reaps the named
 *     services' pidfiles and ports only, clears no cache and pulls nothing.
 */

import { Flags } from '@oclif/core';
import { BaseCommand } from '../../base-command.js';
import type { NativeRuntimeFlags } from '../../base-command.js';
import { AUTHZ_IDS, JANUS_MOCK_IDS, bundleForService, closureOptsForIds, parseOnly } from '../../core/bundles.js';
import { computeClosure } from '../../core/closure.js';
import { deriveInstance } from '../../core/derive-instance.js';
import type { InstanceProfile } from '../../core/derive-instance.js';
import { manifest } from '../../core/manifest/index.js';
import type { ServiceId } from '../../core/manifest/index.js';
import { TUNNEL_ATTACHED_NOTICE } from '../../core/service-identity.js';
import { makeStackApi } from '../../stack-api.js';
import type { NativeOverlays } from '../../base-command.js';
import type { Runtime } from '../../stack-api.js';
import { unhealthyServices } from './run-job.js';
import { describeUpFailure, exposureLines, resolveFlagOverlays } from './up.js';

/** Services whose launch env needs an overlay a restart cannot rebuild for them. */
const NOT_RESTARTABLE_ALONE: Partial<Record<ServiceId, string>> = {
  'authz-sync': 'its launch env is the authz overlay itself — re-run `ss stack up --with authz`',
};

export default class StackRestart extends BaseCommand {
  static description =
    'Cleanly bounce the stack NATIVELY (down → clear vite caches → up; no data wipe; slot 0). ' +
    'With --only <service>: stop and relaunch just that service in any slot, leaving the others and all data alone.';

  static examples = [
    '<%= config.bin %> <%= command.id %>',
    '<%= config.bin %> <%= command.id %> --slot 8 --only ads-adm-api',
    '<%= config.bin %> <%= command.id %> --slot 8 --only sessions-api,ads-adm-api --dry-run',
  ];

  static flags = {
    ...BaseCommand.baseFlags,
    only: Flags.string({
      description:
        'restart JUST these services (comma-separated ids), in any slot: stop each, relaunch it with the env the slot gives it. ' +
        'No other service is stopped or started; no seed, reset, cache clear or pull happens (the service\'s own launch prep and migrations run as on any launch). `--slot N` resolves the set bound to slot N.',
    }),
    'dry-run': Flags.boolean({
      default: false,
      description: 'with --only: print what would be stopped and relaunched, and from which checkout; change nothing',
    }),
  };

  // NOTE: the WHOLE-STACK restart is SLOT-0 ONLY — see the header for why. Only the
  // per-service form (`--only`) is slot- and set-aware. The teardown is dir-scoped/
  // slot-safe either way (launcher kill-by-pidfile, never a host-global `pkill`).

  /** Was the per-service form asked for? Read off argv: the central guards run inside `parse`. */
  private perService(): boolean {
    return this.argv.some((a) => a === '--only' || a.startsWith('--only='));
  }

  protected slotAware(): boolean {
    return this.perService();
  }

  protected setAware(): boolean {
    return this.perService();
  }

  /** `--slot N --only <service>` relaunches from the checkouts of the set bound to slot N. */
  protected resolvesSetFromSlot(): boolean {
    return this.perService();
  }

  /** Slot claims: a bounce DRIVES the (slot-0) stack — record the advisory claim on entry. */
  protected claimsSlot(): boolean {
    return true;
  }

  /** It launches services, so its claim is the slot's launch record (what `stack status` compares against). */
  protected launchesServices(): boolean {
    return true;
  }

  async run(): Promise<void> {
    const { flags } = await this.parse(StackRestart);

    if (flags.only !== undefined) {
      await this.runOnly(flags, parseOnly(flags.only));
      return;
    }
    if (flags['dry-run']) this.error('--dry-run applies to the per-service form: `ss stack restart --only <service> --dry-run`.');

    // ── NATIVE: down → vite-clear → up over the full non-optional closure. ──
    const profile = deriveInstance({ slot: flags.slot });

    const requested = Object.values(manifest.services)
      .filter((s) => !s.optional)
      .map((s) => s.id);
    const services = computeClosure(manifest, requested, {}).services;

    const runtime = this.buildRuntime(flags, profile);
    // soa#605: restart never passes --tunnel, but frpc outlives the bounce — a
    // relaunch while it is running gets the mock service verifier switch off.
    if (runtime.launchContext.tunnelAttached) this.warn(TUNNEL_ATTACHED_NOTICE);
    const api = makeStackApi(manifest, runtime);
    const outcome = await api.restart(services);

    // Report the three phases.
    const stopped = outcome.down.stopped.filter((s) => s.stopped).map((s) => s.id);
    // Surface any server that SURVIVED SIGTERM+SIGKILL (an under-kill leak) — it would
    // keep holding its port and let the fresh `up` serve STALE code.
    for (const r of outcome.reaped ?? []) {
      if (r.outcome === 'alive') {
        this.log(
          `⚠ ${r.id} STILL ALIVE after SIGTERM+SIGKILL${r.pid !== undefined ? ` (pid ${r.pid})` : ''} — restart may serve stale code`,
        );
      }
    }
    // Orphans the pidfile reap could not see, because they had no pidfile. Worth a
    // line even when the kill succeeded: a process holding a stack port that `ss` did
    // not launch is a fact the operator wants, and a survivor means the fresh `up`
    // below will adopt stale code.
    for (const f of outcome.reapedForeign ?? []) {
      this.log(
        f.killed
          ? `⚠ reaped FOREIGN ${f.id} :${f.port} (pid ${f.pid}, pgid ${f.pgid}) — held the port with no pidfile`
          : `⚠ FOREIGN ${f.id} :${f.port} (pid ${f.pid}) SURVIVED the reap — restart will serve stale code`,
      );
    }
    const up = outcome.up;
    if (up.autoPull) {
      this.log(`sibling sync (ff-only — ${up.autoPull.mode}):`);
      for (const r of up.autoPull.repos) this.log(`  ${r.message}`);
    }
    if (up.av) this.log(up.av.message);
    for (const s of up.skipped) this.log(`⚠ ${s.message}`);
    // Overlay-bound optionals were stopped by the reap but deliberately not
    // relaunched (restart builds no overlay — relaunching would misconfigure
    // them). Say so loudly: a silent drop here is what makes an operator think
    // authz is still live after a bounce.
    for (const id of outcome.notRelaunched ?? []) {
      // Print the BUNDLE name, not the service id — `--with authz-sync` is not a
      // valid bundle. Derived from the registry so a second overlay-bound service
      // cannot silently start printing an uninvokable command.
      const bundle = bundleForService(id);
      this.log(
        `⚠ ${id} was stopped but NOT relaunched — it needs its overlay.` +
          (bundle ? ` Re-run: ss stack up --with ${bundle}` : ''),
      );
    }

    this.emit(
      flags,
      {
        native: true,
        stopped,
        reapedForeign: (outcome.reapedForeign ?? []).map((f) => ({
          id: f.id,
          port: f.port,
          pid: f.pid,
          killed: f.killed,
        })),
        viteCleared: outcome.vite?.removed ?? [],
        launched: up.launched.map((r) => ({ id: r.id, ok: r.ok, alreadyUp: r.alreadyUp ?? false })),
        mesh: { ok: up.mesh.ok },
        ok: up.ok,
      },
      [
        `restart (native): stopped ${stopped.length} service(s), cleared ${outcome.vite?.removed.length ?? 0} vite cache(s)`,
        `stopped: ${stopped.join(', ') || '(none running)'}`,
        `relaunched: ${up.launched.map((r) => `${r.id}${r.alreadyUp ? ' (already up)' : ''}`).join(', ') || '(none)'}`,
        `mesh: ${up.mesh.units.map((u) => `${u.id}=${u.ok ? 'ready' : 'DOWN'}`).join(', ') || '(none)'}`,
        up.ok ? 'restart: OK' : 'restart: FAILED (a service never became healthy)',
      ],
    );

    if (!up.ok) this.exit(1);
  }

  /**
   * The per-service restart: refuse everything that cannot be done correctly
   * BEFORE anything is stopped, then stop + relaunch just `ids`.
   */
  private async runOnly(
    flags: NativeRuntimeFlags & { slot: number; 'dry-run': boolean; porcelain: boolean; 'output-json': boolean },
    ids: ServiceId[],
  ): Promise<void> {
    const profile = deriveInstance({ slot: flags.slot });
    const slotHint = profile.slot > 0 ? ` --slot ${profile.slot}` : '';

    // ── what may be restarted ────────────────────────────────────────────────
    if (ids.length === 0) this.error('--only needs at least one service id.');
    const known = new Set(Object.keys(manifest.services));
    const unknown = ids.filter((id) => !known.has(id));
    if (unknown.length > 0) this.error(`unknown service id(s): ${unknown.join(', ')}\nknown: ${[...known].join(', ')}`);
    const excluded = ids.filter((id) => profile.excludedServices.includes(id));
    if (excluded.length > 0) {
      this.error(`slot ${profile.slot} does not run ${excluded.join(', ')} (literal ports that would collide with slot 0) — nothing to restart.`);
    }
    for (const id of ids) {
      const why = NOT_RESTARTABLE_ALONE[id];
      if (why !== undefined) this.error(`${id} cannot be restarted on its own: ${why}.`);
    }

    // ── the env the slot's bring-up gave it ──────────────────────────────────
    // A restart takes no `--with`, so the overlay is read off the slot: an overlay
    // service that answers there means the slot was brought up with that overlay.
    const prober = this.getProber();
    const overlayIds = [...AUTHZ_IDS, ...JANUS_MOCK_IDS].filter((id) => !profile.excludedServices.includes(id));
    const overlayDown = new Set(await unhealthyServices(prober, overlayIds, profile));
    const overlayOpts = closureOptsForIds(overlayIds.filter((id) => !overlayDown.has(id)));
    const overlays: NativeOverlays = resolveFlagOverlays(overlayOpts.withAuthz, overlayOpts.withJanusMock);
    // A dry run builds NO runtime: `buildNativeRuntime` generates the slot's fleet
    // file into its state dir. The side-effect-free context `run-job` uses gives the
    // same checkouts and tunnel state.
    const dryRun = flags['dry-run'];
    const runtime = dryRun ? undefined : this.buildNativeRuntime(flags, profile, overlays);
    const launchContext = runtime?.launchContext ?? this.jobLaunchContext(flags, profile).ctx;
    if (launchContext.tunnelAttached) {
      this.error(
        'the tunnel is attached to slot 0: its services run with the tunnel env, which a restart cannot rebuild. ' +
          'Re-run `ss stack up --tunnel` to relaunch them, or `ss stack tunnel down` first.',
      );
    }

    // ── preconditions: refuse, never fix ─────────────────────────────────────
    const exists = this.getRepoDirCheck();
    const rootOf = (id: ServiceId): string => launchContext.repoRoots[manifest.services[id].repo];
    for (const id of ids) {
      if (!exists(rootOf(id))) this.error(`${id}'s checkout is not present at ${rootOf(id)} — nothing to relaunch it from.`);
    }
    // Everything a restarted service depends on must already answer: a restart
    // starts no other service.
    const needed = computeClosure(manifest, ids, overlayOpts)
      .services.filter((id) => !ids.includes(id) && !profile.excludedServices.includes(id));
    const depsDown = await unhealthyServices(prober, needed, profile);
    // A dry run previews a slot that is down too: it names what would refuse.
    if (depsDown.length > 0 && !dryRun) {
      this.error(
        `slot ${profile.slot} is not ready: ${depsDown.join(', ')} ${depsDown.length === 1 ? 'does' : 'do'} not answer ` +
          `${depsDown.length === 1 ? 'its' : 'their'} health check, and ${ids.join(', ')} ${ids.length === 1 ? 'depends' : 'depend'} on ` +
          `${depsDown.length === 1 ? 'it' : 'them'}. A per-service restart starts nothing else — bring the slot up first (\`ss stack up${slotHint}\`).`,
      );
    }
    // A running service serving from another checkout than the one resolved here
    // would be silently moved onto different code. Refuse, as `run-job` does.
    const origins = await this.getProvenance().assess({
      manifest,
      services: ids,
      portOverrides: profile.portOverrides,
      expectedRoots: new Map(ids.map((id) => [id, rootOf(id)])),
    });
    for (const origin of origins) {
      if (origin.verdict !== 'wrong-checkout') continue;
      this.error(
        `${origin.id} in slot ${profile.slot} is serving from ${origin.actualRoot ?? 'another checkout'}, but this command resolves its checkout to ${rootOf(origin.id)}. ` +
          (this.slotResolvedSet !== undefined
            ? `(That is set '${this.slotResolvedSet}', bound to slot ${profile.slot}.) `
            : '') +
          'A restart relaunches from the resolved checkout: pass the slot\'s --set, or the repo pin that points at what it runs, to keep it on the same code.',
      );
    }

    const overlayNames = [overlayOpts.withAuthz ? 'authz' : '', overlayOpts.withJanusMock ? 'janus-mock' : ''].filter((n) => n !== '');
    const planLines = [
      `restart --only (slot ${profile.slot}): ${ids.join(', ')}`,
      ...(this.slotResolvedSet !== undefined ? [`checkout: slot ${profile.slot} is bound to set '${this.slotResolvedSet}'`] : []),
      ...ids.map((id) => `  ${id}: ${rootOf(id)}`),
      `overlay (read off the running slot): ${overlayNames.join(', ') || '(none)'}`,
      `left running, untouched: ${needed.join(', ') || '(none)'}`,
    ];
    if (dryRun || runtime === undefined) {
      this.emit(
        flags,
        { native: true, dryRun: true, slot: profile.slot, set: this.slotResolvedSet ?? null, only: ids, overlays: overlayNames, untouched: needed,
          depsDown, checkouts: Object.fromEntries(ids.map((id) => [id, rootOf(id)])) },
        [
          ...planLines,
          ...(depsDown.length > 0
            ? [`would REFUSE: ${depsDown.join(', ')} ${depsDown.length === 1 ? 'does' : 'do'} not answer its health check (bring the slot up first: \`ss stack up${slotHint}\`)`]
            : []),
          'dry-run: nothing stopped, nothing launched, nothing written',
        ],
      );
      return;
    }

    // ── stop + relaunch just these ───────────────────────────────────────────
    const api = makeStackApi(manifest, runtime);
    const outcome = await api.restartOnly(ids);

    const stopped = outcome.reaped.filter((r) => r.outcome === 'term' || r.outcome === 'kill').map((r) => r.id);
    for (const f of outcome.reapedForeign) {
      this.log(
        f.killed
          ? `⚠ reaped FOREIGN ${f.id} :${f.port} (pid ${f.pid}, pgid ${f.pgid}) — held the port with no pidfile`
          : `⚠ FOREIGN ${f.id} :${f.port} (pid ${f.pid}) SURVIVED the reap`,
      );
    }
    const up = outcome.up;
    if (up) {
      for (const s of up.skipped) this.log(`⚠ ${s.message}`);
      if (!up.ok) for (const line of describeUpFailure(up)) this.log(line);
      for (const w of up.prep?.warnings ?? []) this.log(`⚠ prep: ${w.repo} ${w.kind} failed (non-fatal, continued)`);
    }
    // `already up` on a relaunch means the old process was never stopped (it held
    // the port through the reap): that is not a restart.
    const notRestarted = (up?.launched ?? []).filter((r) => r.alreadyUp).map((r) => r.id);
    const ok = outcome.survivors.length === 0 && up !== undefined && up.ok && up.skipped.length === 0 && notRestarted.length === 0;

    this.emit(
      flags,
      {
        native: true,
        slot: profile.slot,
        set: this.slotResolvedSet ?? null,
        only: ids,
        overlays: overlayNames,
        stopped,
        survivors: outcome.survivors,
        launched: (up?.launched ?? []).map((r) => ({ id: r.id, ok: r.ok, alreadyUp: r.alreadyUp ?? false, pid: r.pid ?? null })),
        exposure: up?.mockExposure ?? [],
        ok,
      },
      [
        ...planLines,
        `stopped: ${stopped.join(', ') || '(none was running)'}`,
        ...(outcome.survivors.length > 0
          ? [`STILL ALIVE after SIGTERM+SIGKILL: ${outcome.survivors.join(', ')} — nothing was relaunched (it would have adopted the old process)`]
          : []),
        `relaunched: ${(up?.launched ?? []).map((r) => `${r.id}${r.alreadyUp ? ' (already up — NOT restarted)' : ''}`).join(', ') || '(none)'}`,
        ...exposureLines(up?.mockExposure ?? []),
        ok ? 'restart --only: OK' : 'restart --only: FAILED',
      ],
    );
    if (!ok) this.exit(1);
  }

  /** Assemble the in-process native `Runtime` (shared BaseCommand wiring). */
  private buildRuntime(flags: NativeRuntimeFlags, profile: InstanceProfile): Runtime {
    return this.buildNativeRuntime(flags, profile);
  }
}

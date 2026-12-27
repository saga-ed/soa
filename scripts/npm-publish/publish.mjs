#!/usr/bin/env node
// Copies @saga-ed packages from CodeArtifact to npmjs.com, byte for byte, so the
// integrity hashes in existing lockfiles stay valid. packages.json is the allowlist
// and the versions to backfill. Checks only, unless --publish is passed.
//
//   node scripts/npm-publish/publish.mjs backfill [--only <name>[@<version>],...] [--publish]
//   node scripts/npm-publish/publish.mjs release <package-path> [--publish]
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, relative } from 'node:path';
import { parseArgs } from 'node:util';

const SOURCE =
  process.env.SOURCE_REGISTRY ??
  'https://saga-531314149529.d.codeartifact.us-west-2.amazonaws.com/npm/saga_js/';
const TARGET = process.env.TARGET_REGISTRY ?? 'https://registry.npmjs.org/';
const REPO_URL = 'https://github.com/saga-ed/soa.git';
const allowlist = JSON.parse(readFileSync(new URL('./packages.json', import.meta.url), 'utf8'));

const SECRET =
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b|-----BEGIN [A-Z ]*PRIVATE KEY|\bgh[pousr]_[A-Za-z0-9]{30,}|\bgithub_pat_\w{30,}|\bnpm_[A-Za-z0-9]{36}\b|\bxox[abprs]-[0-9A-Za-z-]{10,}|\beyJ[\w-]{20,}\.eyJ[\w-]{20,}\./;
const FORBIDDEN_FILE = /^(?:\.npmrc|\.env(?!\.defaults$|\.example$).*|.*\.(?:pem|key|p12|pfx))$/;

// Run outside the repo: its .npmrc points @saga-ed at CodeArtifact.
const work = mkdtempSync(join(tmpdir(), 'npm-publish-'));
process.on('exit', () => rmSync(work, { recursive: true, force: true }));

function npm(registry, args, options = {}) {
  return spawnSync('npm', [...args, `--registry=${registry}`, `--@saga-ed:registry=${registry}`], {
    cwd: work,
    encoding: 'utf8',
    ...options,
  });
}

function compareVersions(a, b) {
  const [mainA, preA] = splitVersion(a);
  const [mainB, preB] = splitVersion(b);
  const main = compareParts(mainA, mainB);
  if (main !== 0) return main;
  if (!preA || !preB) return (preA ? -1 : 0) - (preB ? -1 : 0);
  return compareParts(preA, preB);
}

function splitVersion(version) {
  const dash = version.indexOf('-');
  if (dash === -1) return [version.split('.'), null];
  return [version.slice(0, dash).split('.'), version.slice(dash + 1).split('.')];
}

function compareParts(a, b) {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    if (a[i] === b[i]) continue;
    if (a[i] === undefined || b[i] === undefined) return a[i] === undefined ? -1 : 1;
    const numeric = /^\d+$/.test(a[i]) && /^\d+$/.test(b[i]);
    return numeric ? Number(a[i]) - Number(b[i]) : a[i] < b[i] ? -1 : 1;
  }
  return 0;
}

/** Versions already on the target registry; empty when the package is new. */
function publishedVersions(name) {
  const result = npm(TARGET, ['view', name, '--json', 'versions']);
  if (result.status === 0) {
    return [JSON.parse(result.stdout)].flat();
  }
  if (/E404/.test(result.stdout + result.stderr)) return [];
  throw new Error(`cannot read ${name} from ${TARGET}: ${result.stderr.trim()}`);
}

function integrityOf(registry, spec) {
  const result = npm(registry, ['view', spec, 'dist.integrity']);
  const integrity = result.stdout.trim();
  if (result.status !== 0 || !integrity) {
    throw new Error(`cannot read ${spec} from ${registry}: ${result.stderr.trim()}`);
  }
  return integrity;
}

function download(spec) {
  const result = npm(SOURCE, ['pack', spec, '--json', '--ignore-scripts']);
  if (result.status !== 0) throw new Error(`cannot download: ${result.stderr.trim()}`);
  const tarball = join(work, basename(JSON.parse(result.stdout)[0].filename));
  const integrity = `sha512-${createHash('sha512').update(readFileSync(tarball)).digest('base64')}`;
  if (integrity !== integrityOf(SOURCE, spec))
    throw new Error('tarball does not match its integrity');
  return { tarball, integrity };
}

function inspect(tarball, name, version, { release }) {
  const dir = mkdtempSync(join(work, 'x-'));
  const untar = spawnSync('tar', ['-xzf', tarball, '-C', dir], { encoding: 'utf8' });
  if (untar.status !== 0) throw new Error(`cannot unpack: ${untar.stderr.trim()}`);

  const problems = [];
  for (const entry of readdirSync(dir, { recursive: true })) {
    const path = join(dir, entry);
    if (!statSync(path).isFile()) continue;
    const shown = relative(join(dir, 'package'), path);
    if (FORBIDDEN_FILE.test(basename(path))) problems.push(`forbidden file ${shown}`);
    if (SECRET.test(readFileSync(path, 'latin1'))) problems.push(`possible secret in ${shown}`);
  }

  const manifest = JSON.parse(readFileSync(join(dir, 'package/package.json'), 'utf8'));
  if (manifest.name !== name || manifest.version !== version) {
    problems.push(`tarball is ${manifest.name}@${manifest.version}`);
  }
  if (manifest.private) problems.push('package is private');
  const deps = {
    ...manifest.dependencies,
    ...manifest.peerDependencies,
    ...manifest.optionalDependencies,
  };
  for (const [dep, range] of Object.entries(deps)) {
    if (dep.startsWith('@saga-ed/') && !allowlist[dep])
      problems.push(`${dep} is not in packages.json`);
    if (/^(?:workspace|file|link):/.test(range)) problems.push(`${dep} has local range ${range}`);
  }
  // npm rejects provenance when repository.url is not the publishing repository.
  if (release && manifest.repository?.url !== REPO_URL) {
    problems.push(`repository.url must be ${REPO_URL}`);
  }
  if (release && manifest.license !== 'MIT') problems.push('license must be MIT');
  rmSync(dir, { recursive: true });
  if (problems.length > 0) throw new Error(problems.join('; '));
}

/** `latest` never moves backwards, and never moves to a prerelease. */
function tagFor(version, published) {
  if (version.includes('-')) return 'dev';
  const stable = published.filter(v => !v.includes('-'));
  return stable.every(v => compareVersions(v, version) < 0) ? 'latest' : 'backfill';
}

function processVersion(name, version, published, { publish, release }) {
  const spec = `${name}@${version}`;
  const { tarball, integrity } = download(spec);
  if (published.includes(version)) {
    if (integrityOf(TARGET, spec) !== integrity) throw new Error('npm has different contents');
    return 'already on npm';
  }
  inspect(tarball, name, version, { release });
  const tag = tagFor(version, published);
  if (publish) {
    // Inherit stdio so npm can show its 2FA prompt. The flags override publishConfig.registry.
    const args = ['publish', tarball, '--access=public', `--tag=${tag}`, '--ignore-scripts'];
    if (npm(TARGET, args, { stdio: 'inherit' }).status !== 0) throw new Error('npm publish failed');
  }
  published.push(version);
  return `${publish ? 'published' : 'ready'} (${tag})`;
}

function backfillTargets(only) {
  const targets = Object.entries(allowlist).flatMap(([name, versions]) =>
    [...versions].sort(compareVersions).map(version => ({ name, version }))
  );
  if (!only) return targets;
  const wanted = only.split(',');
  const matches = (t, w) => w === t.name || w === `${t.name}@${t.version}`;
  const unknown = wanted.filter(w => !targets.some(t => matches(t, w)));
  if (unknown.length > 0) throw new Error(`not in packages.json: ${unknown.join(', ')}`);
  return targets.filter(t => wanted.some(w => matches(t, w)));
}

function releaseTarget(path) {
  const { name, version } = JSON.parse(readFileSync(join(path, 'package.json'), 'utf8'));
  if (!allowlist[name]) throw new Error(`${name} is not in packages.json`);
  return [{ name, version }];
}

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { publish: { type: 'boolean', default: false }, only: { type: 'string' } },
});
const [mode, path] = positionals;
if (mode !== 'backfill' && !(mode === 'release' && path)) {
  console.error(
    'usage: publish.mjs backfill [--only a,b@1.0.0] [--publish] | release <path> [--publish]'
  );
  process.exit(2);
}

const targets = mode === 'backfill' ? backfillTargets(values.only) : releaseTarget(path);
const options = { publish: values.publish, release: mode === 'release' };
const published = {};
let failures = 0;
for (const { name, version } of targets) {
  try {
    published[name] ??= publishedVersions(name);
    console.log(`${name}@${version}: ${processVersion(name, version, published[name], options)}`);
  } catch (error) {
    failures++;
    console.error(`${name}@${version}: FAILED: ${error.message}`);
    // A failed publish is usually auth or rate limiting; the rest would fail too.
    if (error.message === 'npm publish failed') break;
  }
}
console.log(
  `${targets.length} version(s), ${failures} failure(s)${values.publish ? '' : ', nothing published'}`
);
process.exit(failures > 0 ? 1 : 0);

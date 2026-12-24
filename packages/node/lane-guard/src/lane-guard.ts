import type { EnvIdentity } from '@saga-ed/soa-env';

export type Env = Record<string, string | undefined>;

export interface LaneViolation {
    check:
        | 'lane-identity'
        | 'dd-env'
        | 'prod-secret-path'
        | 'prod-host'
        | 'prod-public-host'
        | 'prod-bucket'
        | 'ses'
        | 'partner-egress'
        | 'aws-account'
        | 'amqp-vhost'
        | 'arn-account';
    message: string;
}

export interface LaneGuardOptions {
    /** Host patterns treated as prod. Replaces the default. */
    prodHostPatterns?: RegExp[];
    /** S3 bucket-name patterns treated as prod. Replaces the default (`DEFAULT_PROD_HOST_PATTERNS`). */
    prodBucketPatterns?: RegExp[];
    /** Caller-resolved account id (ECS task metadata or STS). Omitted on a lane = fail closed. */
    accountId?: string;
    /** Accounts a lane may run in. Default: dev only. */
    allowedAccountIds?: string[];
    /** soa-env's resolved identity; cross-checked against the raw env, never trusted over it. */
    identity?: EnvIdentity;
    /** Prod public apex domains; a host equal to or under one is rejected. Replaces the default. */
    prodPublicApexes?: string[];
    /** Domain suffixes exempt from `prodPublicApexes` (dev-VPC private zones). Replaces the default. */
    allowedHostSuffixes?: string[];
    /** Env var names whose values are inbound or identity strings, not egress. Replaces the default. */
    nonEgressVarPatterns?: RegExp[];
    /** LANE=twin only: replaces the default vhost rule (decoded vhost contains the lane name as a delimited token). Never read from env. */
    amqpVhostPattern?: RegExp;
}

export const DEV_ACCOUNT_ID = '396913734878';

export const DEFAULT_PROD_HOST_PATTERNS: RegExp[] = [/(^|[.\-_])(prod|production)([.\-_]|$)/i];

/** Prod-only public apexes. Dev uses wootdev.com / wootops.org. */
export const DEFAULT_PROD_PUBLIC_APEXES: string[] = ['saga.org', 'sagaops.org'];

/** Dev-VPC private zones a lane uses to reach twins (twin-lane-contract rules 5-6). */
export const DEFAULT_ALLOWED_HOST_SUFFIXES: string[] = ['internal.saga.org', 'dbs.internal'];

/** Names of vars that hold CORS origins, token issuers or a SAML entity id: compared or emitted, never dialled. */
export const DEFAULT_NON_EGRESS_VAR_PATTERNS: RegExp[] = [
    /CORS_?ORIGINS?$/i,
    /ALLOWED_?ORIGINS?$/i,
    /ISSUER$/i,
    /^SAML_SP_ENTITY_?ID$/i,
];

export type Lane = 'twin' | 'mirror' | 'none';

const PROD_SSM_PATH_RE = /(?:^|parameter|[\s,;=:])\/(?:shared\/infra\/)?prod\//;
const OTEL_ENV_RE = /(?:^|,)\s*deployment\.environment(?:\.name)?\s*=\s*([^,]*)/gi;
const URL_RE = /\b(amqps?|rediss?|mongodb(?:\+srv)?|postgres(?:ql)?):\/\/([^\s/?#]*)/gi;
const HOST_VAR_RE = /^(PGHOST|(POSTGRES|PG|REDIS|MONGO|MONGODB|RABBITMQ|AMQP)_?[A-Z0-9_]*HOST)$/i;
// Any scheme. The authority ends at the next URL, so comma-separated URL lists split cleanly; `{}` stays so templated hosts match.
const ANY_URL_RE = /\b[a-z][a-z0-9+.-]*:\/\/((?:(?![a-z][a-z0-9+.-]*:\/\/)[^\s/?#"'`<>\\])*)/gi;
const BARE_HOST_VAR_RE = /(HOST|HOSTNAME|DOMAIN|ENDPOINT)$/i;
const PARTNER_VAR_RES = [/^CLEVER_/i, /PARTNER.*WEBHOOK|WEBHOOK.*URL/i];

// Account-less ARNs (arn:aws:s3:::bucket) carry no account id and are not checked.
const ARN_ACCOUNT_RE = /\barn:aws[a-z-]*:[a-z0-9*-]+:[a-z0-9*-]*:(\d{12}):/gi;

const AMQP_URL_RE = /\bamqps?:\/\/[^\s]*/gi;

const BUCKET_REF_RES = [
    /\bs3[an]?:\/\/(?:[^\s/@]*@)?([a-z0-9.-]+)(?![a-z0-9._-])/gi,
    /\barn:aws[a-z-]*:s3:::([a-z0-9.-]+)/gi,
    // virtual-hosted and path-style S3 URLs
    /\/\/(?:[^\s/@]*@)?([a-z0-9.-]+)\.s3(?:[.-][a-z0-9]+)*\.amazonaws\.com/gi,
    /\/\/s3(?:[.-][a-z0-9]+)*\.amazonaws\.com(?::\d+)?\/([a-z0-9.-]+)/gi,
];
const BUCKET_VAR_RE = /BUCKET/i;
const NON_NAME_BUCKET_VAR_RE = /_(ENV|STAGE|PREFIX|REGION|PATH|PARAM|PARAM_NAME)$/i;
const BUCKET_NAME_RE = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/;

const isSet = (v: string | undefined): v is string => v !== undefined && v.trim() !== '';

function normalizeHost(piece: string): string {
    return piece
        .slice(piece.lastIndexOf('@') + 1)
        .trim()
        .replace(/[;)|}>]+$/, '')
        .replace(/^\[|\]$/g, '')
        .replace(/:\d*$/, '')
        .replace(/^(\*?\.)+/, '')
        .replace(/\.+$/, '')
        .toLowerCase();
}

function hostsOfAuthority(authority: string): string[] {
    return authority
        .slice(authority.lastIndexOf('@') + 1)
        .split(',')
        .map(normalizeHost)
        .filter(Boolean);
}

/** Global/sticky regexes keep lastIndex between calls; reset so repeated tests are stable. */
function testAny(patterns: RegExp[], value: string): boolean {
    return patterns.some((p) => {
        p.lastIndex = 0;
        return p.test(value);
    });
}

/** Hosts of every URL in the value (any scheme), plus the value itself when the var name marks it as a bare host. */
function egressHosts(name: string, value: string): string[] {
    const hosts: string[] = [];
    const hasUrl = value.includes('://');
    if (hasUrl) {
        for (const m of value.matchAll(ANY_URL_RE)) {
            for (const piece of (m[1] ?? '').split(',')) hosts.push(normalizeHost(piece));
        }
    }
    if (BARE_HOST_VAR_RE.test(name)) {
        for (const token of value.split(/[\s,;]+/)) {
            if (token.includes('@') || token.includes('://')) continue;
            hosts.push(normalizeHost(token.split('/')[0] ?? ''));
        }
    }
    return hosts.filter(Boolean);
}

const normalizeDomains = (list: string[]): string[] => list.map((d) => d.trim().replace(/^\.+|\.+$/g, '').toLowerCase()).filter(Boolean);
const underDomain = (host: string, domain: string): boolean => host === domain || host.endsWith(`.${domain}`);

/** Bucket names referenced by S3 URLs/ARNs in the value, plus bare names when the var name marks it as a bucket. */
function bucketNames(name: string, value: string): string[] {
    const names = BUCKET_REF_RES.flatMap((re) => [...value.matchAll(re)].map((m) => m[1] ?? ''));
    if (BUCKET_VAR_RE.test(name) && !NON_NAME_BUCKET_VAR_RE.test(name)) {
        const tokens = value.replace(/"[^"]*"\s*:/g, ' ').split(/[\s,;"'[\]{}]+/);
        names.push(...tokens.map((t) => (t.split('/')[0] ?? '').toLowerCase()).filter((t) => BUCKET_NAME_RE.test(t)));
    }
    return names.map((n) => n.toLowerCase()).filter(Boolean);
}

/** AMQP vhost per the amqp-uri spec: no path = default "/", otherwise the percent-decoded path after the first "/". undefined = undecodable. */
function amqpVhost(url: string): string | undefined {
    const rest = url.slice(url.indexOf('://') + 3);
    const slash = rest.search(/[/?#]/);
    if (slash === -1 || rest[slash] !== '/') return '/';
    const path = rest.slice(slash + 1).split(/[?#]/, 1)[0] ?? '';
    try {
        return decodeURIComponent(path);
    } catch {
        return undefined;
    }
}

function vhostAllowed(vhost: string, lane: Lane, pattern: RegExp | undefined): boolean {
    if (vhost === '' || vhost === '/') return false;
    if (pattern) return testAny([pattern], vhost);
    return new RegExp(`(^|[^a-z0-9])${lane}([^a-z0-9]|$)`, 'i').test(vhost);
}

export interface LaneResolution {
    /** `invalid` = LANE set to an unknown value, or contradicting EXEC_ENV. */
    lane: Lane | 'invalid';
    /** Lane inferred from the deprecated EXEC_ENV=mirror alias. */
    viaDeprecatedAlias: boolean;
    reason?: string;
}

/** LANE (infra-set) is authoritative. EXEC_ENV=mirror is honoured only when LANE is unset (removal pending). */
export function resolveLane(env: Env): LaneResolution {
    // eslint-disable-next-line @saga-ed/soa-env/no-env-identity -- independent raw-env cross-check of soa-env (DESIGN §3)
    const raw = env.LANE?.trim().toLowerCase();
    // eslint-disable-next-line @saga-ed/soa-env/no-env-identity -- independent raw-env cross-check of soa-env (DESIGN §3)
    const execMirror = env.EXEC_ENV?.trim().toLowerCase() === 'mirror';
    if (!raw) {
        return execMirror ? { lane: 'mirror', viaDeprecatedAlias: true } : { lane: 'none', viaDeprecatedAlias: false };
    }
    // eslint-disable-next-line @saga-ed/soa-env/no-env-identity -- independent raw-env cross-check of soa-env (DESIGN §3)
    if (raw !== 'twin' && raw !== 'mirror' && raw !== 'none') {
        return { lane: 'invalid', viaDeprecatedAlias: false, reason: 'LANE is not one of twin|mirror|none' };
    }
    if (raw === 'none' && execMirror) {
        return { lane: 'invalid', viaDeprecatedAlias: false, reason: 'LANE=none contradicts EXEC_ENV=mirror' };
    }
    return { lane: raw, viaDeprecatedAlias: false };
}

function telemetryEnvViolations(env: Env, lane: Lane): LaneViolation[] {
    const v: LaneViolation[] = [];
    const isProd = (x: string) => x === 'prod' || x === 'production';
    // eslint-disable-next-line @saga-ed/soa-env/no-env-identity -- independent raw-env cross-check of soa-env (DESIGN §3)
    const dd = env.DD_ENV?.trim().toLowerCase();
    if (!dd) {
        v.push({ check: 'dd-env', message: `DD_ENV is unset/empty; LANE=${lane} requires a non-prod value (e.g. "${lane}")` });
    } else if (isProd(dd)) {
        v.push({ check: 'dd-env', message: `DD_ENV is a prod value; LANE=${lane} requires a non-prod value (e.g. "${lane}")` });
    }
    for (const name of ['OTEL_RESOURCE_ATTRIBUTES', 'OTEL_DEPLOYMENT_ENVIRONMENT']) {
        const value = env[name];
        if (!isSet(value)) continue;
        const candidates =
            name === 'OTEL_RESOURCE_ATTRIBUTES' ? [...value.matchAll(OTEL_ENV_RE)].map((m) => m[1] ?? '') : [value];
        if (candidates.some((c) => isProd(c.trim().toLowerCase()))) {
            v.push({ check: 'dd-env', message: `${name} sets deployment.environment to a prod value; LANE=${lane} requires a non-prod value` });
        }
    }
    return v;
}

function identityMismatch(raw: Lane, identity: EnvIdentity | undefined): LaneViolation | undefined {
    if (!identity || identity.lane === raw) return undefined;
    return { check: 'lane-identity', message: `soa-env lane "${identity.lane}" disagrees with raw env lane "${raw}"` };
}

/** Returns [] when LANE is none/unset and any identity agrees. Otherwise runs every lane check. */
export function checkLaneSafety(env: Env, opts: LaneGuardOptions = {}): LaneViolation[] {
    const { lane, reason } = resolveLane(env);
    if (lane === 'invalid') return [{ check: 'lane-identity', message: reason ?? 'invalid lane identity' }];
    const mismatch = identityMismatch(lane, opts.identity);
    if (lane === 'none') return mismatch ? [mismatch] : [];

    const v: LaneViolation[] = mismatch ? [mismatch] : [];
    const accountId = opts.accountId ?? opts.identity?.account.id;
    const allowed = opts.allowedAccountIds ?? [DEV_ACCOUNT_ID];
    const accountOk = accountId !== undefined && allowed.includes(accountId);
    const patterns = opts.prodHostPatterns ?? DEFAULT_PROD_HOST_PATTERNS;
    const isProdHost = (host: string): boolean => testAny(patterns, host);

    const bucketPatterns = opts.prodBucketPatterns ?? DEFAULT_PROD_HOST_PATTERNS;

    const apexes = normalizeDomains(opts.prodPublicApexes ?? DEFAULT_PROD_PUBLIC_APEXES);
    const allowedSuffixes = normalizeDomains(opts.allowedHostSuffixes ?? DEFAULT_ALLOWED_HOST_SUFFIXES);
    const nonEgress = opts.nonEgressVarPatterns ?? DEFAULT_NON_EGRESS_VAR_PATTERNS;
    const isNonEgressVar = (name: string): boolean => testAny(nonEgress, name);
    const isProdPublicHost = (host: string): boolean =>
        apexes.some((a) => underDomain(host, a)) && !allowedSuffixes.some((a) => underDomain(host, a));

    v.push(...telemetryEnvViolations(env, lane));

    for (const [name, value] of Object.entries(env)) {
        if (!isSet(value)) continue;

        if (!accountOk && PROD_SSM_PATH_RE.test(value)) {
            v.push({ check: 'prod-secret-path', message: `${name} references a prod-named SSM path and the account is not a verified dev account` });
        }

        for (const m of value.matchAll(URL_RE)) {
            for (const host of hostsOfAuthority(m[2] ?? '')) {
                if (isProdHost(host)) {
                    v.push({ check: 'prod-host', message: `${name} has a ${m[1]!.toLowerCase()}:// URL with prod-matching host "${host}"` });
                }
            }
        }

        for (const m of value.matchAll(ARN_ACCOUNT_RE)) {
            if (!allowed.includes(m[1]!)) {
                v.push({ check: 'arn-account', message: `${name} has an ARN in an account that is not in the allowed set for LANE=${lane}` });
            }
        }

        if (lane === 'twin') {
            for (const m of value.matchAll(AMQP_URL_RE)) {
                const vhost = amqpVhost(m[0]);
                if (vhost === undefined || !vhostAllowed(vhost, lane, opts.amqpVhostPattern)) {
                    v.push({ check: 'amqp-vhost', message: `${name} has an amqp(s):// URL whose vhost is not lane-scoped; LANE=${lane} requires a dedicated vhost (default rule: contains "${lane}" as a delimited token)` });
                }
            }
        }

        if (HOST_VAR_RE.test(name) && !value.includes('://') && isProdHost(value.trim())) {
            v.push({ check: 'prod-host', message: `${name} has prod-matching host "${value.trim()}"` });
        }

        if (!isNonEgressVar(name)) {
            for (const host of new Set(egressHosts(name, value))) {
                if (isProdPublicHost(host)) {
                    v.push({ check: 'prod-public-host', message: `${name} references prod public host "${host}"` });
                }
            }
        }

        for (const bucket of new Set(bucketNames(name, value))) {
            if (testAny(bucketPatterns, bucket)) {
                v.push({ check: 'prod-bucket', message: `${name} references prod-named S3 bucket "${bucket}"` });
            }
        }

        if (name.toUpperCase().startsWith('MAIL_SES_')) {
            v.push({ check: 'ses', message: `${name} is set; LANE=${lane} uses the capture or stub mailer, not SES` });
        }

        if (PARTNER_VAR_RES.some((re) => re.test(name))) {
            v.push({ check: 'partner-egress', message: `${name} is set; partner/webhook config must be absent on LANE=${lane}` });
        }
    }

    if (env.MAIL_PROVIDER?.trim().toLowerCase() === 'ses') {
        v.push({ check: 'ses', message: `MAIL_PROVIDER=ses; LANE=${lane} uses the capture or stub mailer, not SES` });
    }

    if (accountId === undefined) {
        v.push({ check: 'aws-account', message: `AWS account id was not resolved; LANE=${lane} fails closed` });
    } else if (!accountOk) {
        v.push({ check: 'aws-account', message: `AWS account id is not in the allowed set for LANE=${lane}` });
    }

    return v;
}

export class LaneGuardError extends Error {
    constructor(
        readonly violations: LaneViolation[],
        lane: string = 'unresolved',
    ) {
        super(
            `Lane guard: refusing to start on LANE=${lane} (${violations.length} violation${violations.length === 1 ? '' : 's'}):\n` +
                violations.map((x) => `  - [${x.check}] ${x.message}`).join('\n'),
        );
        this.name = 'LaneGuardError';
    }
}

let aliasWarned = false;

/** No-op unless LANE is twin|mirror (or the deprecated EXEC_ENV=mirror alias). Throws on unknown LANE. Call before creating any client. */
export function assertLaneSafe(env: Env = process.env, opts: LaneGuardOptions = {}): void {
    const res = resolveLane(env);
    if (res.lane === 'none' && (!opts.identity || opts.identity.lane === 'none')) return;
    if (res.viaDeprecatedAlias && !aliasWarned) {
        aliasWarned = true;
        process.emitWarning('soa-lane-guard: EXEC_ENV=mirror as a lane trigger is deprecated; set LANE=mirror (removal pending)', 'DeprecationWarning');
    }
    const violations = checkLaneSafety(env, opts);
    if (violations.length > 0) throw new LaneGuardError(violations, res.lane);
}

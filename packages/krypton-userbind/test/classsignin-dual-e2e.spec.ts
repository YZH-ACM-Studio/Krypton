import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { createHash, X509Certificate } from 'node:crypto';
import { existsSync, mkdtempSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import tls from 'node:tls';
import { after, before, describe, it } from 'node:test';
import * as framework from '@hydrooj/framework';
import { PERM, PRIV } from '@hydrooj/common';
import { expect } from 'chai';
import { MongoClient, ObjectId, type Collection, type Db } from 'mongodb';
import { MongoMemoryServer } from 'mongodb-memory-server';
import type {
    BindingRequest,
    ClassSigninConflict,
    ClassSigninGroupPushTombstone,
    StudentRecord,
    UserGroup,
} from '../src/types';

const CS_REPO = (() => {
    if (process.env.CLASSSIGNIN_REPO_DIR) return path.resolve(process.env.CLASSSIGNIN_REPO_DIR);
    const siblingRepo = path.resolve(__dirname, '../../../../ClassSigninSystem/ClassSigninSystem');
    if (existsSync(siblingRepo)) return siblingRepo;
    return '/Users/motricseven/ClassSigninSystem/ClassSigninSystem';
})();
const CS_TSX_BIN = path.join(CS_REPO, 'node_modules/.bin/tsx');
const CS_TSCONFIG = path.join(CS_REPO, 'tsconfig.json');
const PG_BIN = process.env.CLASSSIGNIN_TEST_PG_BIN || '/opt/homebrew/opt/postgresql@17/bin';
const HAS_DUAL_E2E_ENV = existsSync(CS_TSX_BIN) && existsSync(path.join(PG_BIN, 'initdb'));

const UUID_INSTANCE = '11111111-1111-4111-8111-111111111111';
const UUID_EPOCH = '22222222-2222-4222-8222-222222222222';
const UUID_SCHOOL_A = '60000000-0000-4000-8000-000000000001';
const UUID_DEPT_A = '60000000-0000-4000-8000-000000000011';
const UUID_ADMIN_CS = '60000000-0000-4000-8000-000000000101';
const UUID_TEACHER_CS = '60000000-0000-4000-8000-000000000102';
const UUID_USER_CS_1 = '60000000-0000-4000-8000-000000000201';
const UUID_USER_CS_2 = '60000000-0000-4000-8000-000000000202';
const UUID_STU_CS_1 = '60000000-0000-4000-8000-000000001201';
const UUID_STU_CS_2 = '60000000-0000-4000-8000-000000001202';
const UUID_STU_CS_3 = '60000000-0000-4000-8000-000000001203';
const UUID_STU_CS_4 = '60000000-0000-4000-8000-000000001204';
const UUID_COURSE_1 = '60000000-0000-4000-8000-000000000301';
const UUID_COURSE_DEF_GROUP = '60000000-0000-4000-8000-000000000401';
const UUID_CS_GROUP_1 = '60000000-0000-4000-8000-000000000501';

const PULL_TOKEN = 'e2e_pull_bearer_secret_token_min_32_bytes_a';
const PUSH_TOKEN = 'e2e_push_bearer_secret_token_min_32_bytes_b';

const DOMAIN_ID = 'system';
const ADMIN_UID = 2;
const TEACHER_UID = 7;

function buildCsHarnessScript(): string {
    return `
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { getRequestListener } from '@hono/node-server';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { Pool } from 'pg';
import { userGroupRouter } from ${JSON.stringify(path.join(CS_REPO, 'src/server/api/routers/userGroup.ts'))};
import type { Context } from ${JSON.stringify(path.join(CS_REPO, 'src/server/api/trpc.ts'))};
import { dbSchema } from ${JSON.stringify(path.join(CS_REPO, 'src/server/db/schema-object.ts'))};
import { readConsistentExport } from ${JSON.stringify(path.join(CS_REPO, 'src/server/integration/export.ts'))};
import { createPgOjGroupPushStore, isOjGroupPushEnvEnabled } from ${JSON.stringify(path.join(CS_REPO, 'src/server/integration/oj-groups.ts'))};
import { publishOnce } from ${JSON.stringify(path.join(CS_REPO, 'src/server/integration/publisher.ts'))};
import { createIntegrationRoutes } from ${JSON.stringify(path.join(CS_REPO, 'src/server/integration/routes.ts'))};
import { createSqlFeedReader, createSqlSnapshotCache } from ${JSON.stringify(path.join(CS_REPO, 'src/server/integration/snapshot.ts'))};
import { digestToken } from ${JSON.stringify(path.join(CS_REPO, 'src/shared/integration-v1.ts'))};
import { PERMISSION_PRESETS } from ${JSON.stringify(path.join(CS_REPO, 'src/shared/permissions.ts'))};

async function main() {
const pgBin = process.env.CLASSSIGNIN_E2E_PG_BIN!;
const certPem = readFileSync(process.env.CLASSSIGNIN_E2E_CERT!, 'utf8');
const keyPem = readFileSync(process.env.CLASSSIGNIN_E2E_KEY!, 'utf8');
const migrationsFolder = ${JSON.stringify(path.join(CS_REPO, 'src/server/db/migrations'))};

const pgDir = realpathSync(mkdtempSync(path.join(tmpdir(), 'cs-dual-e2e-pg-')));
const pgData = path.join(pgDir, 'data');
execFileSync(path.join(pgBin, 'initdb'), ['-D', pgData, '-U', 'local_test', '-A', 'trust', '--no-locale', '--encoding=UTF8'], { stdio: 'pipe' });
const quotedDir = pgDir.replaceAll('\\\\', '\\\\\\\\').replaceAll("'", "''");
writeFileSync(path.join(pgData, 'postgresql.auto.conf'), [
  \`unix_socket_directories = '\${quotedDir}'\`,
  "listen_addresses = ''",
  'port = 5432',
  "timezone = 'UTC'",
  '',
].join('\\n'));
execFileSync(path.join(pgBin, 'pg_ctl'), ['-D', pgData, '-l', path.join(pgDir, 'server.log'), '-w', 'start'], { stdio: 'pipe' });

const pool = new Pool({
  host: pgDir,
  port: 5432,
  user: 'local_test',
  password: 'unused-unix-trust',
  database: 'postgres',
  ssl: false,
  max: 6,
});
const db = drizzle(pool, { schema: dbSchema });

await migrate(db, { migrationsFolder });

const queryable = {
  query: <T>(sqlText: string, params?: readonly unknown[]) =>
    pool.query(sqlText, params ? [...params] : undefined) as unknown as Promise<{ rows: T[]; rowCount: number | null }>,
};

function configuredSyncSchoolIds(): string[] {
  const raw = process.env.CLASS_SIGNIN_SYNC_SCHOOL_IDS || '';
  return [...new Set(raw.split(',').map((s) => s.trim()).filter(Boolean))].sort();
}

const integrationLogs: unknown[] = [];
const integrationApp = createIntegrationRoutes({
  credentials: {
    findByDigest: async (digest) => {
      const { rows } = await pool.query<{
        token_digest: string;
        purpose: string;
        expires_at: Date | null;
        revoked_at: Date | null;
      }>('SELECT token_digest, purpose, expires_at, revoked_at FROM integration_credentials WHERE token_digest = $1 LIMIT 1', [digest]);
      const row = rows[0];
      if (!row) return null;
      return {
        digest: row.token_digest,
        purpose: row.purpose,
        schoolIds: configuredSyncSchoolIds(),
        expiresAt: row.expires_at ? new Date(row.expires_at).toISOString() : null,
        revokedAt: row.revoked_at ? new Date(row.revoked_at).toISOString() : null,
      };
    },
  },
  generation: {
    current: async () => {
      const { rows } = await pool.query<{ source_instance_id: string; epoch: string; enabled: boolean }>(
        "SELECT source_instance_id::text, epoch::text, enabled FROM integration_config WHERE id = 'default' LIMIT 1",
      );
      const row = rows[0];
      if (!row?.enabled) return null;
      return { sourceInstanceId: row.source_instance_id, epoch: row.epoch };
    },
  },
  exportSource: {
    read: (schoolIds) => readConsistentExport(queryable, schoolIds),
  },
  feed: createSqlFeedReader(queryable),
  cache: createSqlSnapshotCache(queryable),
  cursorKey: createHash('sha256').update('dual-e2e-cursor-secret-32-bytes').digest(),
  ojGroupPushEnabled: isOjGroupPushEnvEnabled,
  ojGroupPush: createPgOjGroupPushStore(db),
  log: (evt) => integrationLogs.push(evt),
});

const requestListener = getRequestListener(integrationApp.fetch);
let httpsRequestCount = 0;
let httpsActive = false;
let httpsPort = 0;

function makeHttpsServer() {
  return https.createServer({ key: keyPem, cert: certPem }, (req, res) => {
    httpsRequestCount += 1;
    requestListener(req, res);
  });
}

let httpsServer = makeHttpsServer();
await new Promise<void>((resolveListen) => {
  httpsServer.listen(0, '127.0.0.1', () => {
    const addr = httpsServer.address();
    httpsPort = typeof addr === 'object' && addr ? addr.port : 0;
    httpsActive = true;
    resolveListen();
  });
});

async function callerFor(actorId: string) {
  const { rows } = await pool.query<{
    id: string;
    name: string;
    email: string;
    school_id: string | null;
    department_id: string | null;
    perm: string;
    auth_revision: number;
  }>('SELECT id, name, email, school_id, department_id, perm, auth_revision FROM users WHERE id = $1', [actorId]);
  const actor = rows[0]!;
  const perm = BigInt(actor.perm);
  const context: Context = {
    db,
    req: new Request('http://fixture.invalid/trpc'),
    session: null,
    user: {
      id: actor.id,
      schoolId: actor.school_id,
      departmentId: actor.department_id,
      name: actor.name,
      email: actor.email,
      emailVerified: true,
      perm: actor.perm,
      createdAt: new Date(),
      updatedAt: new Date(),
    },
    principal: {
      userId: actor.id,
      schoolId: actor.school_id,
      departmentId: actor.department_id,
      perm,
      authRevision: actor.auth_revision,
      credentialSetupRequired: false,
    },
    userPerm: perm,
    getFinalPerm: async () => perm,
    userSchoolId: actor.school_id,
    userDepartmentId: actor.department_id,
    requestId: '60000000-0000-4000-8000-000000000999',
    batchSize: 1,
    requestTiming: { receivedAt: new Date().toISOString(), receivedMonotonicMs: 1 },
  };
  return userGroupRouter.createCaller(context);
}

let shuttingDown = false;
async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  try {
    if (httpsActive) {
      httpsServer.closeAllConnections?.();
      await new Promise<void>((r) => httpsServer.close(() => r()));
      httpsActive = false;
    }
  } catch {}
  try { ctrlServer.closeAllConnections?.(); ctrlServer.close(); } catch {}
  try { await pool.end(); } catch {}
  try {
    if (lstatSync(pgDir).isDirectory()) {
      execFileSync(path.join(pgBin, 'pg_ctl'), ['-D', pgData, '-m', 'fast', '-w', 'stop'], { stdio: 'pipe' });
      rmSync(pgDir, { recursive: true, force: true });
    }
  } catch {}
}

const ctrlServer = http.createServer(async (req, res) => {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const payload = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
  const send = (status: number, body: unknown) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  };
  try {
    if (req.url === '/seed-base') {
      const p = payload as {
        schoolId: string; deptId: string; adminId: string; teacherId: string;
        instanceId: string; epoch: string; pullToken: string; pushToken: string;
      };
      process.env.CLASS_SIGNIN_SYNC_SCHOOL_IDS = p.schoolId;
      process.env.CLASS_SIGNIN_OJ_GROUP_PUSH_ENABLED = 'false';
      await pool.query("INSERT INTO schools(id, name, code, is_active) VALUES ($1, '示范大学计算机学院', 'CS', true)", [p.schoolId]);
      await pool.query("INSERT INTO departments(id, school_id, name) VALUES ($1, $2, '计算机系')", [p.deptId, p.schoolId]);
      await pool.query(
        "INSERT INTO users(id, name, email, school_id, department_id, perm) VALUES ($1, 'School Admin', 'admin@cs.test', $3, $4, $5), ($2, 'Teacher A', 'ta@cs.test', $3, $4, $6)",
        [p.adminId, p.teacherId, p.schoolId, p.deptId, PERMISSION_PRESETS.SCHOOL_ADMIN.toString(), PERMISSION_PRESETS.TEACHER.toString()],
      );
      await pool.query("INSERT INTO integration_config(id, source_instance_id, epoch, enabled) VALUES ('default', $1, $2, false)", [p.instanceId, p.epoch]);
      await pool.query(
        "INSERT INTO integration_credentials(id, purpose, token_digest) VALUES ('60000000-0000-4000-8000-000000000951', 'sync_bearer', $1), ('60000000-0000-4000-8000-000000000952', 'oj_group_push', $2)",
        [digestToken(p.pullToken), digestToken(p.pushToken)],
      );
      send(200, { ok: true });
      return;
    }
    if (req.url === '/set-toggles') {
      const p = payload as { pushEnvEnabled?: boolean; integrationEnabled?: boolean };
      if (typeof p.pushEnvEnabled === 'boolean') {
        process.env.CLASS_SIGNIN_OJ_GROUP_PUSH_ENABLED = p.pushEnvEnabled ? 'true' : 'false';
      }
      if (typeof p.integrationEnabled === 'boolean') {
        await pool.query("UPDATE integration_config SET enabled = $1 WHERE id = 'default'", [p.integrationEnabled]);
      }
      send(200, { ok: true });
      return;
    }
    if (req.url === '/sql') {
      const p = payload as { text: string; params?: unknown[] };
      const r = await pool.query(p.text, p.params || []);
      send(200, { rows: r.rows, rowCount: r.rowCount });
      return;
    }
    if (req.url === '/publish-once') {
      const events: unknown[] = [];
      await publishOnce(pool, { observe: (e) => events.push(e) });
      send(200, { ok: true, events });
      return;
    }
    if (req.url === '/trpc-usergroup') {
      const p = payload as { actorId: string; proc: string; input: unknown };
      const caller = await callerFor(p.actorId);
      const fn = (caller as unknown as Record<string, (arg: unknown) => Promise<unknown>>)[p.proc];
      if (!fn) throw new Error(\`Unknown userGroup proc: \${p.proc}\`);
      try {
        const result = await fn(p.input);
        send(200, { ok: true, result });
      } catch (err: unknown) {
        const e = err as { code?: string; message?: string; reason?: string; cause?: { reason?: string } };
        send(200, {
          ok: false,
          error: {
            code: e.code || 'INTERNAL_SERVER_ERROR',
            message: e.message || String(err),
            reason: e.reason || e.cause?.reason || null,
          },
        });
      }
      return;
    }
    if (req.url === '/metrics') {
      const reset = Boolean((payload as { reset?: boolean })?.reset);
      const count = httpsRequestCount;
      const logsSnapshot = [...integrationLogs];
      if (reset) {
        httpsRequestCount = 0;
        integrationLogs.length = 0;
      }
      send(200, { httpsRequestCount: count, httpsActive, integrationLogs: logsSnapshot });
      return;
    }
    if (req.url === '/https-down') {
      if (httpsActive) {
        httpsServer.closeAllConnections?.();
        await new Promise<void>((r) => httpsServer.close(() => r()));
        httpsActive = false;
      }
      send(200, { ok: true, httpsActive });
      return;
    }
    if (req.url === '/https-up') {
      if (!httpsActive) {
        httpsServer = makeHttpsServer();
        await new Promise<void>((r) => httpsServer.listen(httpsPort, '127.0.0.1', () => r()));
        httpsActive = true;
      }
      send(200, { ok: true, httpsActive, httpsPort });
      return;
    }
    if (req.url === '/shutdown') {
      send(200, { ok: true });
      await shutdown();
      process.exit(0);
    }
    send(404, { error: 'not_found' });
  } catch (err: unknown) {
    send(500, { error: err instanceof Error ? err.message : String(err) });
  }
});

let ctrlPort = 0;
await new Promise<void>((resolveListen) => {
  ctrlServer.listen(0, '127.0.0.1', () => {
    const addr = ctrlServer.address();
    ctrlPort = typeof addr === 'object' && addr ? addr.port : 0;
    resolveListen();
  });
});

process.on('SIGTERM', () => {
  shutdown().finally(() => process.exit(0));
});
process.on('SIGINT', () => {
  shutdown().finally(() => process.exit(0));
});

process.stdout.write(JSON.stringify({ ready: true, httpsPort, ctrlPort, pgDir }) + '\\n');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
`;
}

function errorDetail(error: unknown): string {
    const params = (error as { params?: unknown[] })?.params || [];
    return [String((error as Error)?.message || ''), ...params.map((v) => String(v))].join(' ');
}

async function expectValidationError(promise: Promise<unknown>, textSnippet?: string): Promise<Error> {
    try {
        await promise;
    } catch (error) {
        expect(error).to.be.instanceOf(framework.ValidationError);
        if (textSnippet) expect(errorDetail(error)).to.include(textSnippet);
        return error as Error;
    }
    throw new Error('Expected ValidationError, but resolved');
}

describe('Stage 5: Dual-service local E2E (PostgreSQL 17 + ClassSignin HTTPS/SPKI <-> MongoDB + Krypton userbind)', { skip: !HAS_DUAL_E2E_ENV }, () => {
    let e2eTmpDir = '';
    let nodeModulesLink = '';
    let csProc: ChildProcess | null = null;
    let csOutput = '';
    let csHttpsUrl = '';
    let csCtrlUrl = '';
    let spkiPin = '';
    let origCas: string[] = [];

    let mongoServer: MongoMemoryServer;
    let mongoClient: MongoClient;
    let db: Db;
    let usersColl: Collection<any>;
    let recordsColl: Collection<any>;
    let documentsColl: Collection<any>;
    let userGroupsColl: Collection<UserGroup>;
    let studentsColl: Collection<StudentRecord>;
    let bindingRequestsColl: Collection<BindingRequest>;
    let conflictsColl: Collection<ClassSigninConflict>;
    let tombstonesColl: Collection<ClassSigninGroupPushTombstone>;

    let dbMod: typeof import('../src/db');
    let migrationMod: typeof import('../src/migration');
    let modelMod: typeof import('../src/model');
    let bindingMod: typeof import('../src/binding');
    let storeMod: typeof import('../src/classsignin/store');
    let schedulerMod: typeof import('../src/classsignin/scheduler');

    const sysSettings = new Map<string, unknown>();
    let previousHydro: unknown;
    let schoolAId!: ObjectId;
    let legacyLocalStudentId!: ObjectId;

    async function ctrlPost<T = any>(pathname: string, body: unknown = {}): Promise<T> {
        const res = await fetch(`${csCtrlUrl}${pathname}`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body),
        });
        const data = (await res.json()) as { error?: string } & T;
        if (!res.ok) {
            throw new Error(`ClassSignin control ${pathname} failed (${res.status}): ${data.error || JSON.stringify(data)}`);
        }
        return data;
    }

    async function csSql<T = Record<string, unknown>>(text: string, params: unknown[] = []): Promise<T[]> {
        const res = await ctrlPost<{ rows: T[] }>('/sql', { text, params });
        return res.rows;
    }

    async function waitUntil(predicate: () => Promise<boolean>, timeoutMs = 5000): Promise<void> {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
            if (await predicate()) return;
            await new Promise((r) => setTimeout(r, 40));
        }
        throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
    }

    before(async () => {
        // 1. Prepare temp dir with loopback HTTPS cert + ClassSignin child harness (zero files written to ClassSigninSystem repo)
        e2eTmpDir = realpathSync(mkdtempSync(path.join(tmpdir(), 'krypton-cs-dual-e2e-')));
        nodeModulesLink = path.join(e2eTmpDir, 'node_modules');
        symlinkSync(path.join(CS_REPO, 'node_modules'), nodeModulesLink);

        const certPath = path.join(e2eTmpDir, 'cs.crt');
        const keyPath = path.join(e2eTmpDir, 'cs.key');
        execFileSync(
            'openssl',
            [
                'req',
                '-x509',
                '-newkey',
                'ec',
                '-pkeyopt',
                'ec_paramgen_curve:P-256',
                '-nodes',
                '-keyout',
                keyPath,
                '-out',
                certPath,
                '-days',
                '2',
                '-subj',
                '/CN=127.0.0.1',
                '-addext',
                'subjectAltName=IP:127.0.0.1,DNS:localhost',
            ],
            { stdio: 'pipe' },
        );

        const certPem = execFileSync('cat', [certPath], { encoding: 'utf8' });
        const x509 = new X509Certificate(certPem);
        spkiPin = createHash('sha256')
            .update(x509.publicKey.export({ type: 'spki', format: 'der' }))
            .digest('hex');

        origCas = tls.getCACertificates('default');
        tls.setDefaultCACertificates([...origCas, certPem]);

        writeFileSync(path.join(e2eTmpDir, 'package.json'), '{"type":"module"}\n', 'utf8');
        const harnessPath = path.join(e2eTmpDir, 'cs-harness.mts');
        writeFileSync(harnessPath, buildCsHarnessScript(), 'utf8');

        csProc = spawn(CS_TSX_BIN, ['--tsconfig', CS_TSCONFIG, harnessPath], {
            cwd: CS_REPO,
            env: {
                ...process.env,
                NODE_ENV: 'test',
                DATABASE_URL: 'postgresql://fixture:fixture@127.0.0.1:1/unused',
                BETTER_AUTH_SECRET: 'dual-e2e-synthetic-auth-secret-min-32-bytes',
                AUTH_SECRET: 'dual-e2e-synthetic-auth-secret-min-32-bytes',
                CLASS_SIGNIN_OAUTH_ENABLED: 'false',
                CLASSSIGNIN_E2E_PG_BIN: PG_BIN,
                CLASSSIGNIN_E2E_CERT: certPath,
                CLASSSIGNIN_E2E_KEY: keyPath,
                CLASS_SIGNIN_OJ_GROUP_PUSH_ENABLED: 'false',
            },
            stdio: ['ignore', 'pipe', 'pipe'],
        });

        const ready = await new Promise<{ httpsPort: number; ctrlPort: number }>((resolveReady, rejectReady) => {
            const timer = setTimeout(() => {
                rejectReady(new Error(`ClassSignin harness failed to start within 30s:\n${csOutput}`));
            }, 30_000);
            csProc!.stdout?.on('data', (chunk: Buffer) => {
                csOutput += chunk.toString('utf8');
                for (const line of csOutput.split('\n')) {
                    if (!line.startsWith('{')) continue;
                    try {
                        const parsed = JSON.parse(line) as { ready?: boolean; httpsPort?: number; ctrlPort?: number };
                        if (parsed.ready && parsed.httpsPort && parsed.ctrlPort) {
                            clearTimeout(timer);
                            resolveReady({ httpsPort: parsed.httpsPort, ctrlPort: parsed.ctrlPort });
                            return;
                        }
                    } catch {}
                }
            });
            csProc!.stderr?.on('data', (chunk: Buffer) => {
                csOutput += chunk.toString('utf8');
            });
            csProc!.once('exit', (code) => {
                clearTimeout(timer);
                rejectReady(new Error(`ClassSignin harness exited prematurely (${code}):\n${csOutput}`));
            });
        });

        csHttpsUrl = `https://127.0.0.1:${ready.httpsPort}`;
        csCtrlUrl = `http://127.0.0.1:${ready.ctrlPort}`;

        await ctrlPost('/seed-base', {
            schoolId: UUID_SCHOOL_A,
            deptId: UUID_DEPT_A,
            adminId: UUID_ADMIN_CS,
            teacherId: UUID_TEACHER_CS,
            instanceId: UUID_INSTANCE,
            epoch: UUID_EPOCH,
            pullToken: PULL_TOKEN,
            pushToken: PUSH_TOKEN,
        });

        // 2. Start isolated MongoMemoryServer & wire krypton-userbind
        mongoServer = await MongoMemoryServer.create({ binary: { version: '8.2.1' } });
        mongoClient = await MongoClient.connect(mongoServer.getUri());
        db = mongoClient.db('classsignin_dual_e2e');
        usersColl = db.collection('user');
        recordsColl = db.collection('record');
        documentsColl = db.collection('document');

        previousHydro = (global as any).Hydro;
        const sysCache: Record<string, unknown> = {};
        (global as any).Hydro = {
            model: {
                system: {
                    cache: sysCache,
                    get: (key: string) => (sysSettings.has(key) ? sysSettings.get(key) : sysCache[key]),
                    set: async (key: string, value: unknown) => {
                        sysSettings.set(key, value);
                        sysCache[key] = value;
                        return value;
                    },
                },
            },
        };

        const hydroojMock = {
            ...framework,
            db,
            ObjectId,
            PERM,
            PRIV,
            DocumentModel: { TYPE_CONTEST: 30, coll: documentsColl },
            UserModel: {
                coll: usersColl,
                getById: async (_d: string, uid: number) => usersColl.findOne({ _id: uid }),
            },
            OplogModel: { log: async () => undefined },
            SettingModel: {
                FLAG_SECRET: 4,
                Setting: (family: string, key: string, value: any, type: any, name: string, desc: string, flag = 0) => ({
                    family,
                    key,
                    value,
                    type,
                    name,
                    desc,
                    flag,
                }),
            },
            registerStudentDirectory: () => undefined,
            resolveStaffSchoolScope: async () => [],
            isSchoolInStaffScope: async () => false,
            oncePerSetting: async (flag: string, fn: () => Promise<void>): Promise<boolean> => {
                if (sysSettings.get(flag)) return false;
                await fn();
                await (global as any).Hydro.model.system.set(flag, Date.now());
                return true;
            },
        };

        const Module = require('node:module');
        const originalLoad = Module._load;
        Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
            if (request === 'hydrooj') return hydroojMock;
            if (request === 'hydrooj/src/model/record') return { __esModule: true, default: { coll: recordsColl }, coll: recordsColl };
            if (request === 'hydrooj/src/lib/collect-signing-return') {
                return {
                    collectSigningReturnFromPath: () => null,
                    parseCollectSigningReturn: () => null,
                    withCollectSigningReturn: (p: string) => p,
                };
            }
            if (request === './binding-notification' || String(request).endsWith('/binding-notification')) {
                return {
                    notifyBindingRequest: async () => true,
                    sweepPendingBindingNotifications: async () => undefined,
                };
            }
            return originalLoad.call(this, request, parent, isMain);
        };
        try {
            const sep = path.sep;
            for (const key of Object.keys(require.cache)) {
                if (key.includes(`${sep}krypton-userbind${sep}`)) {
                    delete require.cache[key];
                }
            }
            dbMod = require('../src/db');
            migrationMod = require('../src/migration');
            modelMod = require('../src/model');
            bindingMod = require('../src/binding');
            storeMod = require('../src/classsignin/store');
            schedulerMod = require('../src/classsignin/scheduler');

            userGroupsColl = dbMod.userGroupsColl;
            studentsColl = dbMod.studentsColl;
            bindingRequestsColl = dbMod.bindingRequestsColl;
            conflictsColl = dbMod.classSigninConflictsColl;
            tombstonesColl = dbMod.classSigninPushTombstonesColl;

            await dbMod.ensureIndexes(true);
            await migrationMod.migrateV5();
        } finally {
            Module._load = originalLoad;
        }
    });

    after(async () => {
        try {
            schedulerMod?.stopClassSigninScheduler();
            await new Promise((r) => setTimeout(r, 30));
            await schedulerMod?.runPushPassNow(DOMAIN_ID).catch(() => undefined);
        } catch {}
        try {
            if (csCtrlUrl) {
                await fetch(`${csCtrlUrl}/shutdown`, { method: 'POST' }).catch(() => undefined);
            }
            if (csProc && csProc.exitCode === null) {
                csProc.kill('SIGTERM');
                await new Promise<void>((resolveExit) => {
                    const timer = setTimeout(() => {
                        try { csProc?.kill('SIGKILL'); } catch {}
                        resolveExit();
                    }, 3000);
                    csProc!.once('exit', () => {
                        clearTimeout(timer);
                        resolveExit();
                    });
                });
            }
        } catch {}
        if (origCas.length > 0) tls.setDefaultCACertificates(origCas);
        (global as any).Hydro = previousHydro;
        try { await mongoClient?.close(); } catch {}
        try { await mongoServer?.stop(); } catch {}
        try {
            if (nodeModulesLink) unlinkSync(nodeModulesLink);
        } catch {}
        try {
            if (e2eTmpDir) rmSync(e2eTmpDir, { recursive: true, force: true });
        } catch {}
    });

    it('1) Default-off gates: ClassSignin 503 oj_group_push_disabled, OJ zero network requests & full legacy flows', async () => {
        // Confirm ClassSignin DB ran all 15 migrations cleanly
        const migRows = await csSql<{ cnt: number }>('SELECT count(*)::int AS cnt FROM drizzle.__drizzle_migrations');
        expect(migRows[0]?.cnt).to.equal(15);

        // ClassSignin default-off rejects OJ group push with 503 oj_group_push_disabled before mutating DB
        const pushRes = await fetch(`${csHttpsUrl}/api/integration/v1/oj-groups/65f0a0000000000000000001`, {
            method: 'PUT',
            headers: {
                authorization: `Bearer ${PUSH_TOKEN}`,
                'content-type': 'application/json',
            },
            body: JSON.stringify({
                schemaVersion: 1,
                externalSourceInstance: UUID_INSTANCE,
                externalGroupId: '65f0a0000000000000000001',
                schoolId: UUID_SCHOOL_A,
                name: 'Blocked Group',
                archived: false,
                revision: 1,
                memberSourceStudentIds: [],
                skippedLocalCount: 0,
            }),
        });
        expect(pushRes.status).to.equal(503);
        const pushErr = (await pushRes.json()) as { error?: { code?: string; retryable?: boolean } };
        expect(pushErr.error?.code).to.equal('upstream_unavailable');
        expect(pushErr.error?.retryable).to.equal(false);
        const disabledMetrics = await ctrlPost<{
            httpsRequestCount: number;
            integrationLogs: Array<{ stage?: string; reason?: string; httpStatus?: number }>;
        }>('/metrics', { reset: true });
        expect(disabledMetrics.integrationLogs.at(-1)).to.include({
            stage: 'oj_group_push',
            reason: 'oj_group_push_disabled',
            httpStatus: 503,
        });
        const csOjGroups = await csSql('SELECT id FROM user_groups WHERE source_system = $1', ['oj']);
        expect(csOjGroups).to.have.length(0);

        // Verify OJ disabled mode triggers ZERO network requests
        const schoolA = await modelMod.createSchool(DOMAIN_ID, '示范大学计算机学院', ADMIN_UID);
        schoolAId = schoolA._id;

        // Even with mapping row inserted, mode='disabled' keeps isSchoolSynced=false & zero HTTP calls
        await storeMod.upsertSchoolMapping(DOMAIN_ID, {
            sourceInstanceId: UUID_INSTANCE,
            sourceSchoolId: UUID_SCHOOL_A,
            sourceSchoolName: '示范大学计算机学院',
            localSchoolId: schoolAId,
            enabled: true,
        });
        expect(await storeMod.isSchoolSynced(DOMAIN_ID, schoolAId)).to.equal(false);

        const syncDisabledRes = await schedulerMod.runSyncNow(DOMAIN_ID);
        expect(syncDisabledRes.status).to.equal('disabled');
        const pushDisabledRes = await schedulerMod.runPushPassNow(DOMAIN_ID);
        expect(pushDisabledRes.status).to.equal('disabled');
        const metricsAfter = await ctrlPost<{ httpsRequestCount: number }>('/metrics', { reset: true });
        expect(metricsAfter.httpsRequestCount).to.equal(0);

        // Existing OJ local create/import/bind/group flows work 100% normally under default-off
        await usersColl.insertMany([
            { _id: 901, uname: 'legacy_stu', realName: '本地旧生', studentId: 'L9001', priv: PRIV.PRIV_USER_PROFILE },
            { _id: 902, uname: 'queued_stu', priv: PRIV.PRIV_USER_PROFILE },
        ]);
        const importRes = await modelMod.importStudents(DOMAIN_ID, schoolAId, [{ studentId: 'L9001', realName: '本地旧生' }], ADMIN_UID);
        expect(importRes.inserted).to.equal(1);
        const legacyStu = await studentsColl.findOne({ domainId: DOMAIN_ID, schoolId: schoolAId, studentId: 'L9001' });
        expect(legacyStu).to.not.equal(null);
        legacyLocalStudentId = legacyStu!._id;

        const legacyGroup = await modelMod.createUserGroup(DOMAIN_ID, schoolAId, '本地历史组', ADMIN_UID);
        await modelMod.assignStudentsToGroup(DOMAIN_ID, legacyGroup._id, [legacyLocalStudentId]);
        const queuedReq = await bindingMod.bindByRosterOrQueue(DOMAIN_ID, schoolAId, 902, 'Q9002', '待审学生');
        expect(queuedReq.kind).to.equal('queued');
        expect(await bindingRequestsColl.countDocuments({ domainId: DOMAIN_ID, status: 'pending' })).to.equal(1);

        // Clean up temporary queued request so later scenarios assert synced-school zero-request behavior cleanly
        await bindingRequestsColl.deleteMany({});
        await modelMod.removeStudentsFromGroup(DOMAIN_ID, legacyGroup._id, [legacyLocalStudentId]);
        await modelMod.archiveUserGroup(DOMAIN_ID, legacyGroup._id);
        await modelMod.deleteUserGroup(DOMAIN_ID, legacyGroup._id);
    });

    it('2) Shadow dry-run: pulls ClassSignin snapshot over loopback HTTPS+SPKI, produces full shadowReport, writes ZERO business rows', async () => {
        // Seed ClassSignin entities & enable integration pull (keep OJ push disabled)
        await ctrlPost('/set-toggles', { integrationEnabled: true, pushEnvEnabled: false });
        await csSql(
            "INSERT INTO users(id, name, email, school_id, department_id, perm) VALUES ($1, '张三', 's1@cs.test', $3, $4, '0'), ($2, '李四', 's2@cs.test', $3, $4, '0')",
            [UUID_USER_CS_1, UUID_USER_CS_2, UUID_SCHOOL_A, UUID_DEPT_A],
        );
        await csSql(
            "INSERT INTO students(id, user_id, school_id, department_id, student_id_number, full_name) VALUES ($1, $2, $3, $4, '20260001', '张三'), ($5, $6, $3, $4, '20260002', '李四'), ($7, NULL, $3, $4, '20260003', '王五'), ($8, NULL, $3, $4, '20260004', '赵六')",
            [UUID_STU_CS_1, UUID_USER_CS_1, UUID_SCHOOL_A, UUID_DEPT_A, UUID_STU_CS_2, UUID_USER_CS_2, UUID_STU_CS_3, UUID_STU_CS_4],
        );
        await csSql(
            "INSERT INTO user_groups(id, school_id, department_id, created_by_user_id, name, is_default) VALUES ($1, $2, $3, $4, '信安2601', false)",
            [UUID_CS_GROUP_1, UUID_SCHOOL_A, UUID_DEPT_A, UUID_TEACHER_CS],
        );
        await csSql(
            'INSERT INTO user_group_members(school_id, group_id, student_user_id) VALUES ($1, $2, $3), ($1, $2, $4)',
            [UUID_SCHOOL_A, UUID_CS_GROUP_1, UUID_USER_CS_1, UUID_USER_CS_2],
        );
        await csSql(
            "INSERT INTO courses(id, school_id, department_id, created_by_user_id, teacher_user_id, course_name, semester) VALUES ($1, $2, $3, $4, $4, '程序设计', '2026-2027-1')",
            [UUID_COURSE_1, UUID_SCHOOL_A, UUID_DEPT_A, UUID_TEACHER_CS],
        );
        await csSql('INSERT INTO course_roster_revisions(course_id, school_id) VALUES ($1, $2)', [UUID_COURSE_1, UUID_SCHOOL_A]);
        await csSql(
            'INSERT INTO user_groups(id, school_id, department_id, created_by_user_id, name, is_default) VALUES ($1, $2, $3, $4, $5, true)',
            [UUID_COURSE_DEF_GROUP, UUID_SCHOOL_A, UUID_DEPT_A, UUID_TEACHER_CS, `default:${UUID_COURSE_1}`],
        );
        await csSql(
            'INSERT INTO course_groups(school_id, course_id, group_id, is_default) VALUES ($1, $2, $3, true)',
            [UUID_SCHOOL_A, UUID_COURSE_1, UUID_COURSE_DEF_GROUP],
        );
        await csSql(
            'INSERT INTO user_group_members(school_id, group_id, student_user_id) VALUES ($1, $2, $3)',
            [UUID_SCHOOL_A, UUID_COURSE_DEF_GROUP, UUID_USER_CS_1],
        );
        await ctrlPost('/publish-once');

        // Seed OJ candidate users:
        // - uid 1001 matches studentId+realName for 20260001 张三
        // - uid 1099 has uname='20260001' ONLY (different studentId/realName) -> must NOT match
        // - uid 1002 & 1003 have no studentId yet (for self-bind tests)
        // - uid 1004 & 1005 both match 20260004 赵六 -> triggers ambiguous_oj_users conflict
        await usersColl.insertMany([
            { _id: 1001, uname: 'zs_1001', studentId: '20260001', realName: '张三', priv: PRIV.PRIV_USER_PROFILE },
            { _id: 1099, uname: '20260001', studentId: 'WRONG', realName: '冒充者', priv: PRIV.PRIV_USER_PROFILE },
            { _id: 1002, uname: 'ls_1002', priv: PRIV.PRIV_USER_PROFILE },
            { _id: 1003, uname: 'ww_1003', priv: PRIV.PRIV_USER_PROFILE },
            { _id: 1004, uname: 'zl_a', studentId: '20260004', realName: '赵六', priv: PRIV.PRIV_USER_PROFILE },
            { _id: 1005, uname: 'zl_b', studentId: '20260004', realName: '赵六', priv: PRIV.PRIV_USER_PROFILE },
        ]);

        // Verify wrong SPKI pin fails loudly (pin actually enforced on real TLS)
        await storeMod.saveClassSigninConfig({
            mode: 'shadow',
            pushEnabled: false,
            baseUrl: csHttpsUrl,
            pullToken: PULL_TOKEN,
            pushToken: PUSH_TOKEN,
            sourceInstanceId: UUID_INSTANCE,
            epoch: UUID_EPOCH,
            tlsSpkiSha256: '0'.repeat(64),
        });
        const badPinSync = await schedulerMod.runSyncNow(DOMAIN_ID);
        expect(badPinSync.status).to.equal('failed');
        expect(badPinSync.error?.message).to.include('SPKI pin mismatch');

        // Configure matching SPKI pin and run shadow sync
        await storeMod.saveClassSigninConfig({ tlsSpkiSha256: spkiPin });
        const shadowRes = await schedulerMod.runSyncNow(DOMAIN_ID);
        expect(shadowRes.status).to.equal('completed');
        expect(shadowRes.mode).to.equal('shadow');
        expect(shadowRes.shadowReport).to.not.equal(null);

        const report = shadowRes.shadowReport!;
        expect(report.willCreateStudents.map((s) => s.studentId).sort()).to.deep.equal([
            '20260001',
            '20260002',
            '20260003',
            '20260004',
        ]);
        expect(report.willAutoBind.map((b) => ({ studentId: b.studentId, uid: b.uid }))).to.deep.equal([
            { studentId: '20260001', uid: 1001 },
        ]);
        expect(report.conflicts.some((c) => c.studentId === '20260004' && c.kind === 'ambiguous_oj_users')).to.equal(true);
        expect(report.unmatchedLegacyCount).to.equal(1); // L9001

        // Default course group must NOT appear as sourceKind='group'; cohort MUST appear
        expect(report.willUpsertGroups.some((g) => g.sourceKind === 'group' && g.name === '信安2601')).to.equal(true);
        expect(report.willUpsertGroups.some((g) => g.sourceKind === 'cohort' && g.courseName === '程序设计')).to.equal(true);
        expect(report.willUpsertGroups.some((g) => g.sourceKind === 'group' && g.sourceId === UUID_COURSE_DEF_GROUP)).to.equal(false);

        // Verify ZERO writes to OJ business tables or ClassSignin user_groups
        expect(await studentsColl.countDocuments({ domainId: DOMAIN_ID })).to.equal(1); // only pre-existing L9001
        expect(await userGroupsColl.countDocuments({ domainId: DOMAIN_ID })).to.equal(0);
        const u1001 = await usersColl.findOne({ _id: 1001 });
        expect(u1001?.boundStudentRecordId).to.equal(undefined);
        expect(await storeMod.isSchoolSynced(DOMAIN_ID, schoolAId)).to.equal(false);
        expect(await csSql('SELECT id FROM user_groups WHERE source_system = $1', ['oj'])).to.have.length(0);
    });

    it('3) Enabled full bidirectional closed loop, anti-loop outbox check, outage recovery & bidirectional soft-archive', async () => {
        await ctrlPost('/set-toggles', { integrationEnabled: true, pushEnvEnabled: true });
        await storeMod.saveClassSigninConfig({ mode: 'enabled', pushEnabled: true });
        expect(await storeMod.isSchoolSynced(DOMAIN_ID, schoolAId)).to.equal(true);

        // ─── 3A. Initial pull, auto-bind (studentId+realName only), cohort+group projection, readonly & copy ───
        const initRes = await schedulerMod.runSyncNow(DOMAIN_ID, { forceFullSnapshot: true });
        expect(initRes.status).to.equal('completed');
        expect(initRes.autoBoundStudents).to.equal(1);
        expect(initRes.conflictsCreated).to.equal(1);

        const s1 = await studentsColl.findOne({ domainId: DOMAIN_ID, schoolId: schoolAId, studentId: '20260001' });
        const s2 = await studentsColl.findOne({ domainId: DOMAIN_ID, schoolId: schoolAId, studentId: '20260002' });
        const s3 = await studentsColl.findOne({ domainId: DOMAIN_ID, schoolId: schoolAId, studentId: '20260003' });
        expect(s1?.boundUserId).to.equal(1001);
        expect((await usersColl.findOne({ _id: 1099 }))?.boundStudentRecordId).to.equal(undefined); // uname did NOT match
        expect(s2?.boundUserId).to.equal(null);
        expect(s3?.boundUserId).to.equal(null);

        const conflict = await conflictsColl.findOne({ domainId: DOMAIN_ID, sourceStudentNumber: '20260004', status: 'open' });
        expect(conflict?.kind).to.equal('ambiguous_oj_users');
        expect(conflict?.candidateUserIds.sort()).to.deep.equal([1004, 1005]);
        await schedulerMod.resolveStudentConflict({
            domainId: DOMAIN_ID,
            conflictId: conflict!._id,
            action: 'bind_uid',
            actorUid: ADMIN_UID,
            targetUid: 1004,
        });
        expect((await studentsColl.findOne({ domainId: DOMAIN_ID, studentId: '20260004' }))?.boundUserId).to.equal(1004);

        const csGroup = await userGroupsColl.findOne({
            domainId: DOMAIN_ID,
            'sourceBinding.sourceKind': 'group',
            'sourceBinding.sourceId': UUID_CS_GROUP_1,
        });
        const csCohort = await userGroupsColl.findOne({
            domainId: DOMAIN_ID,
            'sourceBinding.sourceKind': 'cohort',
            'sourceBinding.sourceId': UUID_COURSE_1,
        });
        expect(csGroup?.origin).to.equal('classsignin');
        expect(csGroup?.teacherAttachable).to.equal(true);
        expect(csCohort?.origin).to.equal('classsignin');
        expect(csCohort?.teacherAttachable).to.equal(true);
        expect(csCohort?.sourceBinding?.courseName).to.equal('程序设计');
        expect(csCohort?.sourceBinding?.semester).to.equal('2026-2027-1');
        expect(
            await userGroupsColl.findOne({ domainId: DOMAIN_ID, 'sourceBinding.sourceKind': 'group', 'sourceBinding.sourceId': UUID_COURSE_DEF_GROUP }),
        ).to.equal(null);

        // Readonly guards & copyToLocal on synced groups
        await expectValidationError(modelMod.updateUserGroup(DOMAIN_ID, csGroup!._id, { name: '篡改' }), '只读');
        await expectValidationError(modelMod.archiveUserGroup(DOMAIN_ID, csGroup!._id), '只读');
        await expectValidationError(modelMod.assignStudentsToGroup(DOMAIN_ID, csCohort!._id, [s3!._id]), '只读');
        await expectValidationError(modelMod.removeStudentsFromGroup(DOMAIN_ID, csGroup!._id, [s1!._id]), '只读');
        await expectValidationError(modelMod.importStudentsToGroup(DOMAIN_ID, csGroup!._id, [{ studentId: '20260003', realName: '王五' }], ADMIN_UID), '只读');
        await expectValidationError(modelMod.setGroupTeacherAttachable(DOMAIN_ID, csGroup!._id, false), '只读');
        await expectValidationError(bindingMod.generateUserGroupInviteToken(DOMAIN_ID, csGroup!._id, ADMIN_UID), '只读');
        await expectValidationError(modelMod.importStudents(DOMAIN_ID, schoolAId, [{ studentId: '20269998', realName: '绕过新建' }], ADMIN_UID), '签到系统');
        await expectValidationError(modelMod.updateStudent(DOMAIN_ID, s3!._id, { realName: '私改姓名' }), '只读');
        await expectValidationError(modelMod.deleteStudent(DOMAIN_ID, s3!._id), '不可在 OJ 删除');

        const copiedGroup = await modelMod.copyGroupToLocal(DOMAIN_ID, csGroup!._id, ADMIN_UID, { name: 'OJ本地复制组' });
        expect(copiedGroup.origin).to.equal('local');
        expect((await studentsColl.findOne({ _id: s1!._id }))?.groupIds.map((g) => g.toHexString())).to.include(copiedGroup._id.toHexString());
        await modelMod.removeStudentsFromGroup(DOMAIN_ID, copiedGroup._id, [s1!._id, s2!._id]);
        await modelMod.archiveUserGroup(DOMAIN_ID, copiedGroup._id);
        await modelMod.deleteUserGroup(DOMAIN_ID, copiedGroup._id);

        // ─── 3B. Self-bind via bindByRosterOrQueue: instant bind + inherits synced group; miss refuses BindingRequest ───
        const instantBind = await bindingMod.bindByRosterOrQueue(DOMAIN_ID, schoolAId, 1002, '20260002', '李四');
        expect(instantBind.kind).to.equal('bound');
        const u1002 = await usersColl.findOne({ _id: 1002 });
        expect((u1002.parentUserGroupId as ObjectId[]).map((id) => id.toHexString())).to.include(csGroup!._id.toHexString());

        await expectValidationError(
            bindingMod.bindByRosterOrQueue(DOMAIN_ID, schoolAId, 1003, '20260003', '错名王五'),
            '未在签到系统名册中找到匹配学号和姓名',
        );
        expect(await bindingRequestsColl.countDocuments({ domainId: DOMAIN_ID })).to.equal(0);

        // ─── 3C. ClassSignin updates studentId/realName & disables student -> incremental feed sync ───
        await csSql("UPDATE students SET student_id_number = '20260022', full_name = '李四改' WHERE id = $1", [UUID_STU_CS_2]);
        await csSql('UPDATE students SET disabled_at = now() WHERE id = $1', [UUID_STU_CS_1]);
        await ctrlPost('/publish-once');

        const incRes = await schedulerMod.runSyncNow(DOMAIN_ID);
        expect(incRes.status).to.equal('completed');
        expect(incRes.pullKind).to.equal('changes');

        const s2Updated = await studentsColl.findOne({ _id: s2!._id });
        expect(s2Updated?.studentId).to.equal('20260022');
        expect(s2Updated?.realName).to.equal('李四改');
        const u1002Updated = await usersColl.findOne({ _id: 1002 });
        expect(u1002Updated?.studentId).to.equal('20260022');
        expect(u1002Updated?.realName).to.equal('李四改');

        const s1Disabled = await studentsColl.findOne({ _id: s1!._id });
        expect(s1Disabled?.sourceBinding?.sourceDisabled).to.equal(true);
        expect(s1Disabled?.groupIds).to.deep.equal([]);
        const u1001AfterDisable = await usersColl.findOne({ _id: 1001 });
        expect(u1001AfterDisable?.priv).to.equal(PRIV.PRIV_USER_PROFILE); // OJ login/priv untouched
        expect(u1001AfterDisable?.parentUserGroupId).to.deep.equal([]);

        // ─── 3D. OJ local school group + opt-in teacher group -> async push + placeholder users + ZERO outbox loop ───
        const beforeOutboxRows = await csSql<{ max_id: string }>('SELECT coalesce(max(id), 0)::text AS max_id FROM integration_outbox');
        const beforeOutboxId = Number(beforeOutboxRows[0]?.max_id || '0');

        const ojSchoolGroup = await modelMod.createUserGroup(DOMAIN_ID, schoolAId, 'OJ 集训队', ADMIN_UID);
        await modelMod.assignStudentsToGroup(DOMAIN_ID, ojSchoolGroup._id, [s2Updated!._id, s3!._id, legacyLocalStudentId]);

        const ojTeacherGroup = await modelMod.createUserGroup(DOMAIN_ID, schoolAId, '张老师提高组', TEACHER_UID, new ObjectId(), {
            ownerUid: TEACHER_UID,
            syncToClassSignin: false,
        });
        await modelMod.assignStudentsToGroup(DOMAIN_ID, ojTeacherGroup._id, [s3!._id]);

        // Wait briefly for enqueueGroupPush async push to land for ojSchoolGroup, and verify ojTeacherGroup is NOT pushed until enabled
        await waitUntil(async () => {
            const g = await userGroupsColl.findOne({ _id: ojSchoolGroup._id });
            return g?.lastSyncStatus === 'synced';
        });
        expect(await csSql('SELECT id FROM user_groups WHERE external_group_id = $1', [ojTeacherGroup._id.toHexString()])).to.have.length(0);

        await modelMod.setGroupSyncToClassSignin(DOMAIN_ID, ojTeacherGroup._id, true);
        await waitUntil(async () => {
            const g = await userGroupsColl.findOne({ _id: ojTeacherGroup._id });
            return g?.lastSyncStatus === 'synced';
        });

        const ojSchoolStored = await userGroupsColl.findOne({ _id: ojSchoolGroup._id });
        expect(ojSchoolStored?.lastSyncSkippedLocalCount).to.equal(1); // legacyLocalStudentId skipped

        const csPushedSchool = await csSql<{
            id: string; name: string; source_system: string; skipped_member_count: number; created_by_user_id: string | null; archived_at: string | null;
        }>('SELECT id::text, name, source_system, skipped_member_count, created_by_user_id::text, archived_at::text FROM user_groups WHERE external_group_id = $1', [
            ojSchoolGroup._id.toHexString(),
        ]);
        expect(csPushedSchool).to.have.length(1);
        expect(csPushedSchool[0]).to.include({
            name: 'OJ 集训队',
            source_system: 'oj',
            skipped_member_count: 1,
            created_by_user_id: null,
            archived_at: null,
        });

        // Verify unbound ClassSignin student s3 (王五) received a placeholder users row & joined both OJ groups
        const s3CsRows = await csSql<{ user_id: string | null }>('SELECT user_id::text FROM students WHERE id = $1', [UUID_STU_CS_3]);
        expect(s3CsRows[0]?.user_id).to.be.a('string');
        const csSchoolMembers = await csSql<{ student_user_id: string }>(
            'SELECT student_user_id::text FROM user_group_members WHERE group_id = $1 ORDER BY student_user_id',
            [csPushedSchool[0]!.id],
        );
        expect(csSchoolMembers.map((m) => m.student_user_id).sort()).to.deep.equal([UUID_USER_CS_2, s3CsRows[0]!.user_id!].sort());

        // Anti-loop check: ZERO group/group_member outbox rows produced by source_system='oj' writes!
        const loopOutbox = await csSql<{ id: string; entity_kind: string }>(
            "SELECT id::text, entity_kind FROM integration_outbox WHERE id > $1 AND entity_kind IN ('group', 'group_member')",
            [beforeOutboxId],
        );
        expect(loopOutbox).to.have.length(0);

        // ─── 3E. ClassSignin addManager -> importMembersToCourseDefault + userGroupRouter readonly & copy ───
        const csOjGroupId = csPushedSchool[0]!.id;
        const csPushedTeacher = await csSql<{ id: string }>('SELECT id::text FROM user_groups WHERE external_group_id = $1', [
            ojTeacherGroup._id.toHexString(),
        ]);
        expect(csPushedTeacher).to.have.length(1);
        const csOjTeacherGroupId = csPushedTeacher[0]!.id;

        // Teacher not in user_group_managers cannot import OJ group yet
        const ungrantedImport = await ctrlPost<{ ok: boolean; error?: { code: string } }>('/trpc-usergroup', {
            actorId: UUID_TEACHER_CS,
            proc: 'importMembersToCourseDefault',
            input: { groupId: csOjGroupId, courseId: UUID_COURSE_1 },
        });
        expect(ungrantedImport.ok).to.equal(false);
        expect(ungrantedImport.error?.code).to.equal('FORBIDDEN');

        // School admin authorizes teacher on both OJ groups
        for (const gid of [csOjGroupId, csOjTeacherGroupId]) {
            const grantRes = await ctrlPost<{ ok: boolean }>('/trpc-usergroup', {
                actorId: UUID_ADMIN_CS,
                proc: 'addManager',
                input: { groupId: gid, managerUserId: UUID_TEACHER_CS },
            });
            expect(grantRes.ok).to.equal(true);
        }

        // First import adds s2 + s3 (2), second import is idempotent (0 added, 2 alreadyInCourse)
        const firstImport = await ctrlPost<{ ok: boolean; result: { added: number; alreadyInCourse: number; total: number } }>('/trpc-usergroup', {
            actorId: UUID_TEACHER_CS,
            proc: 'importMembersToCourseDefault',
            input: { groupId: csOjGroupId, courseId: UUID_COURSE_1 },
        });
        expect(firstImport.ok).to.equal(true);
        expect(firstImport.result).to.deep.equal({ added: 2, alreadyInCourse: 0, total: 2 });

        const secondImport = await ctrlPost<{ ok: boolean; result: { added: number; alreadyInCourse: number; total: number } }>('/trpc-usergroup', {
            actorId: UUID_TEACHER_CS,
            proc: 'importMembersToCourseDefault',
            input: { groupId: csOjGroupId, courseId: UUID_COURSE_1 },
        });
        expect(secondImport.ok).to.equal(true);
        expect(secondImport.result).to.deep.equal({ added: 0, alreadyInCourse: 2, total: 2 });

        // Copy OJ group to editable ClassSignin local group works cleanly
        const csCopied = await ctrlPost<{ ok: boolean; result: { id: string; sourceSystem: string } }>('/trpc-usergroup', {
            actorId: UUID_TEACHER_CS,
            proc: 'copy',
            input: { sourceGroupId: csOjGroupId, name: '签到本地复制组' },
        });
        expect(csCopied.ok).to.equal(true);
        expect(csCopied.result.sourceSystem).to.equal('classsignin');

        for (const [proc, input] of [
            ['update', { id: csOjGroupId, name: '非法改名' }],
            ['delete', { id: csOjGroupId }],
            ['addMembers', { groupId: csOjGroupId, studentUserIds: [UUID_USER_CS_1] }],
            ['removeMembers', { groupId: csOjGroupId, studentUserIds: [UUID_USER_CS_2] }],
            ['setMembers', { groupId: csOjGroupId, studentUserIds: [UUID_USER_CS_2] }],
        ] as const) {
            const res = await ctrlPost<{ ok: boolean; error?: { code: string; reason: string | null } }>('/trpc-usergroup', {
                actorId: UUID_ADMIN_CS,
                proc,
                input,
            });
            expect(res.ok).to.equal(false);
            expect(res.error?.code).to.equal('FORBIDDEN');
            expect(res.error?.reason).to.equal('oj_group_readonly');
        }

        // ─── 3F. Outage degradation -> recovery + deletion tombstone + bidirectional soft-archive ───
        // Drain any background enqueueGroupPush before simulating outage
        await new Promise((r) => setTimeout(r, 30));
        await schedulerMod.runPushPassNow(DOMAIN_ID);

        await ctrlPost('/https-down');

        // Local edits & archived deletion succeed immediately during outage without blocking
        await modelMod.updateUserGroup(DOMAIN_ID, ojSchoolGroup._id, { name: 'OJ 集训队-断网改名' });
        await modelMod.removeStudentsFromGroup(DOMAIN_ID, ojTeacherGroup._id, [s3!._id]);
        await modelMod.archiveUserGroup(DOMAIN_ID, ojTeacherGroup._id);
        await modelMod.deleteUserGroup(DOMAIN_ID, ojTeacherGroup._id);
        expect(await tombstonesColl.findOne({ domainId: DOMAIN_ID, externalGroupId: ojTeacherGroup._id.toHexString() })).to.not.equal(null);

        // Let queued enqueueGroupPush(0ms) tasks flush while the server is down before taking the outage snapshot
        await new Promise((r) => setTimeout(r, 50));
        const outagePush = await schedulerMod.runPushPassNow(DOMAIN_ID);
        expect(outagePush.failed).to.be.greaterThanOrEqual(2);
        expect((await userGroupsColl.findOne({ _id: ojSchoolGroup._id }))?.lastSyncStatus).to.equal('failed');

        // Reconnect ClassSignin HTTPS server and recover automatically
        await ctrlPost('/https-up');
        const recoveryPush = await schedulerMod.runPushPassNow(DOMAIN_ID);
        expect(recoveryPush.failed).to.equal(0);
        expect(recoveryPush.pushed).to.be.greaterThanOrEqual(2);

        const schoolAfterRecovery = await csSql<{ name: string; archived_at: string | null }>(
            'SELECT name, archived_at::text FROM user_groups WHERE external_group_id = $1',
            [ojSchoolGroup._id.toHexString()],
        );
        expect(schoolAfterRecovery[0]?.name).to.equal('OJ 集训队-断网改名');
        expect(schoolAfterRecovery[0]?.archived_at).to.equal(null);

        const teacherAfterRecovery = await csSql<{ id: string; archived_at: string | null }>(
            'SELECT id::text, archived_at::text FROM user_groups WHERE external_group_id = $1',
            [ojTeacherGroup._id.toHexString()],
        );
        expect(teacherAfterRecovery[0]?.archived_at).to.be.a('string');
        expect(
            (await tombstonesColl.findOne({ domainId: DOMAIN_ID, externalGroupId: ojTeacherGroup._id.toHexString() }))?.status,
        ).to.equal('synced');

        // Turning off syncToClassSignin on an opt-in teacher group also soft-archives the synced copy on ClassSignin
        const ojTeacherToggleGroup = await modelMod.createUserGroup(DOMAIN_ID, schoolAId, '张老师可关闭组', TEACHER_UID, new ObjectId(), {
            ownerUid: TEACHER_UID,
            syncToClassSignin: true,
        });
        await modelMod.assignStudentsToGroup(DOMAIN_ID, ojTeacherToggleGroup._id, [s3!._id]);
        await schedulerMod.runPushPassNow(DOMAIN_ID, ojTeacherToggleGroup._id);
        expect(
            (await csSql<{ archived_at: string | null }>('SELECT archived_at::text FROM user_groups WHERE external_group_id = $1', [ojTeacherToggleGroup._id.toHexString()]))[0]?.archived_at,
        ).to.equal(null);
        await modelMod.setGroupSyncToClassSignin(DOMAIN_ID, ojTeacherToggleGroup._id, false);
        await schedulerMod.runPushPassNow(DOMAIN_ID, ojTeacherToggleGroup._id);
        expect(
            (await csSql<{ archived_at: string | null }>('SELECT archived_at::text FROM user_groups WHERE external_group_id = $1', [ojTeacherToggleGroup._id.toHexString()]))[0]?.archived_at,
        ).to.be.a('string');

        // Archived OJ group in ClassSignin blocks linkToCourse & importMembersToCourseDefault
        expect(teacherAfterRecovery[0]?.id).to.equal(csOjTeacherGroupId);
        const archivedImport = await ctrlPost<{ ok: boolean; error?: { code: string; reason: string | null } }>('/trpc-usergroup', {
            actorId: UUID_TEACHER_CS,
            proc: 'importMembersToCourseDefault',
            input: { groupId: teacherAfterRecovery[0]!.id, courseId: UUID_COURSE_1 },
        });
        expect(archivedImport.ok).to.equal(false);
        expect(archivedImport.error?.code).to.equal('BAD_REQUEST');
        expect(archivedImport.error?.reason).to.equal('oj_group_archived');

        // Reverse deletion: delete ClassSignin local group G_CS_1 -> publish -> OJ soft-archives while retaining group doc
        await csSql('DELETE FROM user_groups WHERE id = $1', [UUID_CS_GROUP_1]);
        await ctrlPost('/publish-once');
        const archivePullRes = await schedulerMod.runSyncNow(DOMAIN_ID);
        expect(archivePullRes.status).to.equal('completed');
        const csGroupAfterDelete = await userGroupsColl.findOne({ _id: csGroup!._id });
        expect(csGroupAfterDelete).to.not.equal(null);
        expect(csGroupAfterDelete?.archivedAt).to.be.instanceOf(Date);
    });
});

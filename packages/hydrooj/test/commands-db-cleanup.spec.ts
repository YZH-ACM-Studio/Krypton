import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import cac from 'cac';

const Module = require('node:module');

describe('db command failure cleanup (#76:t09-3-03)', () => {
    it('removes 0o600 restic password file and temp workdir when backup fails, and kills restic mount on restore failure', async () => {
        const scratchRoot = mkdtempSync(join(tmpdir(), 'db-cmd-cleanup-'));
        const hydroPathDir = join(scratchRoot, 'hydro');
        const backupWorkDir = join(scratchRoot, 'workdir');
        const dbPath = require.resolve('../src/commands/db.ts');
        const originalLoad = Module._load;
        const origArgv = [...process.argv];
        const origBackupEnv = process.env.HYDRO_BACKUP_DIR;
        const prevCache = require.cache[dbPath];

        writeFileSync(join(scratchRoot, 'empty.txt'), '');
        const mkdirSyncProxy = require('fs-extra').mkdirSync;
        mkdirSyncProxy(hydroPathDir, { recursive: true });
        writeFileSync(join(hydroPathDir, 'config.json'), JSON.stringify({ protocol: 'mongodb', host: '127.0.0.1', port: 27017, name: 'hydro' }));

        const passwordFileObserved: Array<{ file: string; existsDuringCb: boolean; mode?: number }> = [];
        const killedSignals: string[] = [];
        let failMode: 'backup' | 'restore' = 'backup';

        const realFs = require('fs-extra');
        const realOs = require('os');
        const recordedWriteModes: Array<{ file: string; mode?: number }> = [];

        const fsStub = {
            ...realFs,
            writeFileSync(file: string, data: string | Buffer, options?: { mode?: number } | string) {
                const mode = typeof options === 'object' && options !== null ? options.mode : undefined;
                recordedWriteModes.push({ file, mode });
                return realFs.writeFileSync(file, data, options as any);
            },
            moveSync(src: string, dest: string, opts?: unknown) {
                if (dest.startsWith('/data/')) return;
                return realFs.moveSync(src, dest, opts);
            },
            existsSync(p: string) {
                if (p.endsWith('/file')) return true;
                return realFs.existsSync(p);
            },
            async remove(p: string) {
                if (p.startsWith('/data/')) return;
                return realFs.remove(p);
            },
        };

        const osStub = {
            ...realOs,
            tmpdir: () => scratchRoot,
        };

        const childStub = {
            spawnSync(cmd: string, args: string[]) {
                if (cmd === 'mongodump') {
                    const outArg = args.find((a) => a.startsWith('--out='))!;
                    realFs.ensureDirSync(outArg.slice('--out='.length));
                    return { status: 0 };
                }
                if (cmd === 'restic' && args[0] === 'backup' && failMode === 'backup') {
                    const pwdIdx = args.indexOf('-p');
                    const pwdFile = args[pwdIdx + 1];
                    const stat = realFs.statSync(pwdFile);
                    passwordFileObserved.push({ file: pwdFile, existsDuringCb: existsSync(pwdFile), mode: stat.mode & 0o777 });
                    return { status: 1 };
                }
                if (cmd === 'mongorestore' && failMode === 'restore') {
                    return { status: 1 };
                }
                return { status: 0 };
            },
            spawn(cmd: string, args: string[]) {
                assert.equal(cmd, 'restic');
                assert.equal(args[0], 'mount');
                const proc = new EventEmitter() as EventEmitter & {
                    exitCode: number | null;
                    signalCode: string | null;
                    kill: (sig?: string) => boolean;
                };
                proc.exitCode = null;
                proc.signalCode = null;
                proc.kill = (sig = 'SIGTERM') => {
                    killedSignals.push(sig);
                    proc.signalCode = sig;
                    queueMicrotask(() => proc.emit('exit', null, sig));
                    return true;
                };
                return proc;
            },
            execSync: () => Buffer.from(''),
        };

        try {
            process.argv.splice(0, process.argv.length, 'node', 'hydrooj', 'db', '-r', 's3:bucket', '-p', 'secret-pw', '-y');
            process.env.HYDRO_BACKUP_DIR = backupWorkDir;

            Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
                if (parent?.filename === dbPath) {
                    if (request === 'child_process') return childStub;
                    if (request === 'fs-extra') return fsStub;
                    if (request === 'os') return osStub;
                    if (request === '@hydrooj/utils') {
                        return {
                            Logger: class { info() {} warn() {} error() {} success() {} },
                            size: (n: number) => String(n),
                            sleep: async () => undefined,
                        };
                    }
                    if (request === '../options') return { hydroPath: hydroPathDir };
                }
                return originalLoad.call(this, request, parent, isMain);
            };
            delete require.cache[dbPath];
            const dbCmd = require(dbPath) as typeof import('../src/commands/db');
            Module._load = originalLoad;

            const cli = cac('hydrooj');
            dbCmd.register(cli);
            const backupCmd = cli.commands.find((c) => c.name === 'backup')!;
            const restoreCmd = cli.commands.find((c) => c.name === 'restore')!;

            failMode = 'backup';
            await assert.rejects(() => backupCmd.commandAction!(), /Exited with code 1/);
            assert.equal(passwordFileObserved.length, 1);
            assert.equal(passwordFileObserved[0].existsDuringCb, true);
            assert.equal(passwordFileObserved[0].mode, 0o600);
            assert.equal(existsSync(passwordFileObserved[0].file), false, 'password file must be removed even on backup error');
            assert.equal(existsSync(backupWorkDir), false, 'backup temp dir must be removed on error');
            assert.equal(readdirSync(scratchRoot).some((n) => n.startsWith('hydrooj-restic')), false);

            failMode = 'restore';
            await assert.rejects(() => restoreCmd.commandAction!(undefined), /Exited with code 1/);
            assert.deepEqual(killedSignals, ['SIGINT']);
            assert.equal(existsSync(backupWorkDir), false, 'restore temp dir must be removed on error');
            assert.equal(readdirSync(scratchRoot).some((n) => n.startsWith('hydrooj-restic')), false);
        } finally {
            Module._load = originalLoad;
            process.argv.splice(0, process.argv.length, ...origArgv);
            if (origBackupEnv === undefined) delete process.env.HYDRO_BACKUP_DIR;
            else process.env.HYDRO_BACKUP_DIR = origBackupEnv;
            if (prevCache) require.cache[dbPath] = prevCache;
            else delete require.cache[dbPath];
            rmSync(scratchRoot, { recursive: true, force: true });
        }
    });

    it('preserves existing HYDRO_BACKUP_DIR when restore aborts early, rejects invalid args, or restores an extracted directory', async () => {
        const scratchRoot = mkdtempSync(join(tmpdir(), 'db-cmd-preserve-'));
        const hydroPathDir = join(scratchRoot, 'hydro');
        const backupWorkDir = join(scratchRoot, 'existing-workdir');
        const sentinelFile = join(backupWorkDir, 'keep.txt');
        const extractedDir = join(scratchRoot, 'extracted-backup');
        const dbPath = require.resolve('../src/commands/db.ts');
        const originalLoad = Module._load;
        const origArgv = [...process.argv];
        const origBackupEnv = process.env.HYDRO_BACKUP_DIR;
        const prevCache = require.cache[dbPath];

        const realFs = require('fs-extra');
        const realOs = require('os');
        realFs.ensureDirSync(hydroPathDir);
        realFs.ensureDirSync(backupWorkDir);
        realFs.ensureDirSync(join(extractedDir, 'dump', 'hydro'));
        writeFileSync(join(hydroPathDir, 'config.json'), JSON.stringify({ protocol: 'mongodb', host: '127.0.0.1', port: 27017, name: 'hydro' }));
        writeFileSync(sentinelFile, 'do-not-delete');

        const logs: Array<{ level: string; msg: string }> = [];
        const spawnSyncCalls: Array<{ cmd: string; args: string[] }> = [];
        const rlQuestions: string[] = [];
        let rlCloseCalls = 0;
        let rlAnswer = 'n';
        let failMongorestore = false;

        const fsStub = {
            ...realFs,
            async remove(p: string) {
                if (p.startsWith('/data/')) return;
                return realFs.remove(p);
            },
        };
        const osStub = {
            ...realOs,
            tmpdir: () => scratchRoot,
        };
        const childStub = {
            spawnSync(cmd: string, args: string[]) {
                spawnSyncCalls.push({ cmd, args });
                if (cmd === 'unzip') {
                    const outDir = args[args.indexOf('-d') + 1];
                    realFs.ensureDirSync(join(outDir, 'dump', 'hydro'));
                }
                if (cmd === 'mongorestore' && failMongorestore) {
                    return { status: 1 };
                }
                return { status: 0 };
            },
            spawn() {
                throw new Error('restic mount should not be spawned');
            },
            execSync: () => Buffer.from(''),
        };
        const readlineStub = {
            createInterface() {
                return {
                    async question(prompt: string) {
                        rlQuestions.push(prompt);
                        return rlAnswer;
                    },
                    close() {
                        rlCloseCalls += 1;
                    },
                };
            },
        };

        const loadRestoreCmd = (cliArgs: string[]) => {
            process.argv.splice(0, process.argv.length, ...cliArgs);
            process.env.HYDRO_BACKUP_DIR = backupWorkDir;
            Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
                if (parent?.filename === dbPath) {
                    if (request === 'child_process') return childStub;
                    if (request === 'fs-extra') return fsStub;
                    if (request === 'os') return osStub;
                    if (request === 'readline/promises') return readlineStub;
                    if (request === '@hydrooj/utils') {
                        return {
                            Logger: class {
                                info(...parts: unknown[]) { logs.push({ level: 'info', msg: parts.join(' ') }); }
                                warn(...parts: unknown[]) { logs.push({ level: 'warn', msg: parts.join(' ') }); }
                                error(...parts: unknown[]) { logs.push({ level: 'error', msg: parts.join(' ') }); }
                                success(...parts: unknown[]) { logs.push({ level: 'success', msg: parts.join(' ') }); }
                            },
                            size: (n: number) => String(n),
                            sleep: async () => undefined,
                        };
                    }
                    if (request === '../options') return { hydroPath: hydroPathDir };
                }
                return originalLoad.call(this, request, parent, isMain);
            };
            delete require.cache[dbPath];
            const dbCmd = require(dbPath) as typeof import('../src/commands/db');
            Module._load = originalLoad;
            const cli = cac('hydrooj');
            dbCmd.register(cli);
            return cli.commands.find((c) => c.name === 'restore')!;
        };

        try {
            // 1. Missing filename must not delete HYDRO_BACKUP_DIR
            let restoreCmd = loadRestoreCmd(['node', 'hydrooj', 'db', '-y']);
            await restoreCmd.commandAction!(join(scratchRoot, 'missing-backup.zip'));
            assert.equal(existsSync(backupWorkDir), true, 'HYDRO_BACKUP_DIR must survive missing filename');
            assert.equal(existsSync(sentinelFile), true, 'HYDRO_BACKUP_DIR contents must survive missing filename');
            assert.equal(spawnSyncCalls.length, 0);
            assert.ok(logs.some((l) => l.level === 'error' && l.msg.includes('Cannot find file')));

            // 2. No filename and no -r must not delete HYDRO_BACKUP_DIR
            logs.length = 0;
            restoreCmd = loadRestoreCmd(['node', 'hydrooj', 'db', '-y']);
            await restoreCmd.commandAction!(undefined);
            assert.equal(existsSync(backupWorkDir), true, 'HYDRO_BACKUP_DIR must survive missing args');
            assert.equal(existsSync(sentinelFile), true, 'HYDRO_BACKUP_DIR contents must survive missing args');
            assert.equal(spawnSyncCalls.length, 0);
            assert.ok(logs.some((l) => l.level === 'error' && l.msg.includes('No backup file or restic repository specified')));

            // 3. Interactive N abort must not delete HYDRO_BACKUP_DIR
            logs.length = 0;
            rlAnswer = 'n';
            restoreCmd = loadRestoreCmd(['node', 'hydrooj', 'db']);
            await restoreCmd.commandAction!(extractedDir);
            assert.equal(rlQuestions.length, 1);
            assert.equal(rlCloseCalls, 1);
            assert.equal(existsSync(backupWorkDir), true, 'HYDRO_BACKUP_DIR must survive interactive Abort');
            assert.equal(existsSync(sentinelFile), true, 'HYDRO_BACKUP_DIR contents must survive interactive Abort');
            assert.equal(spawnSyncCalls.length, 0);
            assert.ok(logs.some((l) => l.level === 'warn' && l.msg.includes('Abort.')));

            // 4. Restoring an already-extracted directory must not delete HYDRO_BACKUP_DIR
            logs.length = 0;
            restoreCmd = loadRestoreCmd(['node', 'hydrooj', 'db', '-y']);
            await restoreCmd.commandAction!(extractedDir);
            assert.equal(existsSync(backupWorkDir), true, 'HYDRO_BACKUP_DIR must survive extracted-dir restore');
            assert.equal(existsSync(sentinelFile), true, 'HYDRO_BACKUP_DIR contents must survive extracted-dir restore');
            assert.equal(spawnSyncCalls.some((c) => c.cmd === 'mongorestore' && c.args.includes(`--dir=${extractedDir}/dump/hydro`)), true);

            // 5. Interactive N abort on -r repo must not delete HYDRO_BACKUP_DIR
            logs.length = 0;
            rlAnswer = '';
            restoreCmd = loadRestoreCmd(['node', 'hydrooj', 'db', '-r', 's3:bucket']);
            await restoreCmd.commandAction!(undefined);
            assert.equal(rlQuestions.length, 2);
            assert.equal(rlCloseCalls, 2);
            assert.equal(existsSync(backupWorkDir), true, 'HYDRO_BACKUP_DIR must survive restic interactive Abort');
            assert.equal(existsSync(sentinelFile), true, 'HYDRO_BACKUP_DIR contents must survive restic interactive Abort');
            assert.ok(logs.some((l) => l.level === 'warn' && l.msg.includes('Abort.')));

            // 6. Restoring a .zip archive still marks usedWorkDir and cleans up its unzip staging dir on failure
            const zipFile = join(scratchRoot, 'backup.zip');
            const zipWorkDir = join(scratchRoot, 'zip-workdir');
            writeFileSync(zipFile, 'dummy-zip');
            restoreCmd = loadRestoreCmd(['node', 'hydrooj', 'db', '-y']);
            process.env.HYDRO_BACKUP_DIR = zipWorkDir;
            failMongorestore = true;
            await assert.rejects(() => restoreCmd.commandAction!(zipFile), /Exited with code 1/);
            assert.equal(existsSync(zipWorkDir), false, 'zip restore must still clean up staging workdir on error');
            assert.equal(existsSync(backupWorkDir), true, 'original HYDRO_BACKUP_DIR remains intact');
        } finally {
            Module._load = originalLoad;
            process.argv.splice(0, process.argv.length, ...origArgv);
            if (origBackupEnv === undefined) delete process.env.HYDRO_BACKUP_DIR;
            else process.env.HYDRO_BACKUP_DIR = origBackupEnv;
            if (prevCache) require.cache[dbPath] = prevCache;
            else delete require.cache[dbPath];
            rmSync(scratchRoot, { recursive: true, force: true });
        }
    });
});

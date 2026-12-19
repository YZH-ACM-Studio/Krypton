import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect } from 'chai';
import { describe, it } from 'node:test';

const Module = require('module');
const migrationPath = require.resolve('../src/service/migration.ts');
const helpersPath = require.resolve('../src/lib/migration-helpers.ts');
const originalLoad = Module._load;
const settings = new Map<string, number>();

Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
    if (request === '../context') return { Context: class {}, Service: class {} };
    if (request === '@hydrooj/utils') {
        return {
            Logger: class {
                debug() {}
                info() {}
                success() {}
                warn() {}
            },
        };
    }
    if (request === '../model/system') {
        return {
            __esModule: true,
            default: {
                get: (key: string) => settings.get(key),
                set: async (key: string, value: number) => {
                    settings.set(key, value);
                },
            },
        };
    }
    return originalLoad.call(this, request, parent, isMain);
};

let MigrationService: typeof import('../src/service/migration').default;
let migrationHelpers: typeof import('../src/lib/migration-helpers');
try {
    delete require.cache[migrationPath];
    delete require.cache[helpersPath];
    MigrationService = require(migrationPath).default;
    migrationHelpers = require(helpersPath);
} finally {
    Module._load = originalLoad;
}

describe('fresh-install migration channel order', () => {
    it('runs the built-in mindmap seed before the Hydro welcome problem bootstrap', async () => {
        settings.clear();
        const service = Object.create(MigrationService.prototype) as any;
        service.channels = {};
        service.called = false;
        const events: string[] = [];

        await service.registerChannel('mindmap', [
            async () => {
                events.push('mindmap-seed');
            },
        ]);
        await service.registerChannel('hydrooj', [
            async () => {
                events.push('welcome-problem');
            },
        ]);
        await service.doUpgrade();

        expect(events).to.deep.equal(['mindmap-seed', 'welcome-problem']);
        expect(settings.get('db.ver-mindmap')).to.equal(1);
        expect(settings.get('db.ver')).to.equal(1);
    });

    it('loads the built-in mindmap addon before registering and executing the core channel', () => {
        const loader = readFileSync(resolve(__dirname, '../src/loader.ts'), 'utf8');
        const worker = readFileSync(resolve(__dirname, '../src/entry/worker.ts'), 'utf8');

        expect(loader).to.include("path.resolve(__dirname, '..', '..', 'krypton-mindmap')");
        const addonLoad = worker.indexOf('await addon(pending, fail, ctx)');
        const coreRegistration = worker.indexOf("c.migration.registerChannel('hydrooj'");
        const upgrade = worker.indexOf('await c.migration.doUpgrade()');
        expect(addonLoad).to.be.greaterThan(-1);
        expect(coreRegistration).to.be.greaterThan(addonLoad);
        expect(upgrade).to.be.greaterThan(coreRegistration);
    });

    it('onceMigrationStep runs fn once, skips on repeat, always returns true, and leaves flag unset on failure', async () => {
        settings.clear();
        let runs = 0;

        let failed: Error | null = null;
        try {
            await migrationHelpers.onceMigrationStep('test.fail_once', async () => {
                runs++;
                throw new Error('transient');
            });
        } catch (err) {
            failed = err as Error;
        }
        expect(failed?.message).to.equal('transient');
        expect(settings.get('test.fail_once')).to.equal(undefined);

        const first = await migrationHelpers.onceMigrationStep('test.fail_once', async () => {
            runs++;
        });
        const second = await migrationHelpers.onceMigrationStep('test.fail_once', async () => {
            runs++;
        });
        expect(first).to.equal(true);
        expect(second).to.equal(true);
        expect(runs).to.equal(2);
        expect(settings.get('test.fail_once')).to.be.a('number');
    });

    it('retries a multi-step plugin channel after step 2 fails without deadlocking on step 1', async () => {
        settings.clear();
        let step1Runs = 0;
        let step2Runs = 0;
        let failStep2 = true;

        const makeService = () => {
            const service = Object.create(MigrationService.prototype) as any;
            service.channels = {};
            service.called = false;
            return service;
        };

        const scripts = [
            async () => {
                await migrationHelpers.oncePerSetting('retry.v1_done', async () => {
                    step1Runs++;
                });
                return true;
            },
            async () =>
                migrationHelpers.onceMigrationStep('retry.v2_done', async () => {
                    step2Runs++;
                    if (failStep2) throw new Error('transient db outage');
                }),
        ];

        // Run 1: step 1 persists its once flag, then step 2 throws before db.ver is written
        const firstRun = makeService();
        await firstRun.registerChannel('retryplugin', scripts);
        let run1Error: Error | null = null;
        try {
            await firstRun.doUpgrade();
        } catch (err) {
            run1Error = err as Error;
        }
        expect(run1Error?.message).to.equal('transient db outage');
        expect(step1Runs).to.equal(1);
        expect(step2Runs).to.equal(1);
        expect(settings.get('db.ver-retryplugin')).to.equal(undefined);
        expect(settings.get('retry.v1_done')).to.be.a('number');
        expect(settings.get('retry.v2_done')).to.equal(undefined);

        // Run 2: step 1 skips its body idempotently and returns true, allowing step 2 to complete
        failStep2 = false;
        const secondRun = makeService();
        await secondRun.registerChannel('retryplugin', scripts);
        await secondRun.doUpgrade();

        expect(step1Runs).to.equal(1);
        expect(step2Runs).to.equal(2);
        expect(settings.get('db.ver-retryplugin')).to.equal(2);
        expect(settings.get('retry.v2_done')).to.be.a('number');
    });

    it('advances an existing channel version when an upgrade step flag was already set', async () => {
        settings.clear();
        settings.set('db.ver-upgradeplugin', 1);
        settings.set('upgrade.v2_done', Date.now());
        let v2Runs = 0;
        let v3Runs = 0;

        const service = Object.create(MigrationService.prototype) as any;
        service.channels = {};
        service.called = false;
        await service.registerChannel('upgradeplugin', [
            async () => true,
            async () =>
                migrationHelpers.onceMigrationStep('upgrade.v2_done', async () => {
                    v2Runs++;
                }),
            async () =>
                migrationHelpers.onceMigrationStep('upgrade.v3_done', async () => {
                    v3Runs++;
                }),
        ]);

        await service.doUpgrade();
        expect(v2Runs).to.equal(0);
        expect(v3Runs).to.equal(1);
        expect(settings.get('db.ver-upgradeplugin')).to.equal(3);
    });

    it('ensures plugin migration scripts never return the boolean from oncePerSetting directly', () => {
        const files = [
            '../../krypton-userbind/src/migration.ts',
            '../../krypton-rankboard/src/migration.ts',
            '../../krypton-announcement/src/migration.ts',
            '../../krypton-mindmap/src/migration.ts',
        ];
        for (const rel of files) {
            const source = readFileSync(resolve(__dirname, rel), 'utf8');
            expect(source, rel).not.to.match(/return\s+(?:await\s+)?oncePerSetting\s*\(/);
        }
    });
});

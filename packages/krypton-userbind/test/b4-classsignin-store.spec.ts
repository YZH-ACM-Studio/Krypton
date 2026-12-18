import { expect } from 'chai';
import { ObjectId } from 'mongodb';
import { after, beforeEach, describe, it } from 'node:test';

const Module = require('node:module');
const framework = require('../../../framework/framework');

const storePath = require.resolve('../src/classsignin/store.ts');
const originalLoad = Module._load;
const prevStore = require.cache[storePath];
const prevHydro = (globalThis as any).Hydro;

let store: typeof import('../src/classsignin/store');

Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
    if (parent?.filename === storePath) {
        if (request === 'hydrooj') {
            return {
                localizedErrorText: framework.localizedErrorText,
                ObjectId,
                ValidationError: framework.ValidationError,
            };
        }
        if (request === '../db') {
            return {
                classSigninConflictsColl: {},
                classSigninMirrorsColl: {},
                classSigninPushTombstonesColl: {},
                classSigninSchoolMappingsColl: {},
                classSigninSyncStateColl: {},
                schoolsColl: {},
                studentsColl: {},
                userGroupsColl: {},
            };
        }
    }
    return originalLoad.call(this, request, parent, isMain);
};

try {
    delete require.cache[storePath];
    store = require(storePath);
} finally {
    Module._load = originalLoad;
    if (prevStore) require.cache[storePath] = prevStore;
    else delete require.cache[storePath];
}

describe('ARCH-178: atomic all-or-nothing validation in saveClassSigninConfig', () => {
    const settings = new Map<string, unknown>();
    const setCalls: Array<[string, unknown]> = [];

    beforeEach(() => {
        settings.clear();
        setCalls.length = 0;
        (globalThis as any).Hydro = {
            model: {
                system: {
                    get(key: string) {
                        return settings.get(key);
                    },
                    async set(key: string, value: unknown) {
                        setCalls.push([key, value]);
                        settings.set(key, value);
                    },
                },
            },
        };
    });

    after(() => {
        if (prevHydro === undefined) delete (globalThis as any).Hydro;
        else (globalThis as any).Hydro = prevHydro;
    });

    it('performs zero system.set writes when a later field fails validation', async () => {
        const invalidPatches: Array<Record<string, unknown>> = [
            {
                mode: 'enabled',
                pushEnabled: true,
                baseUrl: 'https://signin.example.edu/',
                pullToken: 'secret-pull',
                sourceInstanceId: 'not-a-uuid',
            },
            {
                mode: 'shadow',
                pushEnabled: true,
                baseUrl: 'https://signin.example.edu',
                sourceInstanceId: '11111111-2222-3333-4444-555555555555',
                epoch: 'bad-epoch',
            },
            {
                mode: 'enabled',
                pushEnabled: true,
                baseUrl: 'ftp://invalid.example.edu',
            },
            {
                mode: 'enabled',
                pushEnabled: true,
                tlsSpkiSha256: 12345,
            },
        ];

        for (const patch of invalidPatches) {
            setCalls.length = 0;
            settings.clear();
            let caught: unknown = null;
            try {
                await store.saveClassSigninConfig(patch as any);
            } catch (error) {
                caught = error;
            }
            expect(caught).to.be.instanceOf(framework.ValidationError);
            expect(setCalls).to.deep.equal([]);
            expect(settings.size).to.equal(0);
        }
    });

    it('writes all normalized fields only after every validation succeeds', async () => {
        const saved = await store.saveClassSigninConfig({
            mode: 'enabled',
            pushEnabled: true,
            baseUrl: '  https://signin.example.edu///  ',
            pullToken: '  pull-tok  ',
            pushToken: '  push-tok  ',
            sourceInstanceId: '  11111111-2222-3333-4444-555555555555  ',
            epoch: '  aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee  ',
            tlsSpkiSha256: '  sha256-pin  ',
            pollIntervalSeconds: 5,
        });

        expect(setCalls).to.deep.equal([
            [store.CLASSSIGNIN_SETTING_KEYS.mode, 'enabled'],
            [store.CLASSSIGNIN_SETTING_KEYS.pushEnabled, true],
            [store.CLASSSIGNIN_SETTING_KEYS.baseUrl, 'https://signin.example.edu'],
            [store.CLASSSIGNIN_SETTING_KEYS.pullToken, 'pull-tok'],
            [store.CLASSSIGNIN_SETTING_KEYS.pushToken, 'push-tok'],
            [store.CLASSSIGNIN_SETTING_KEYS.sourceInstanceId, '11111111-2222-3333-4444-555555555555'],
            [store.CLASSSIGNIN_SETTING_KEYS.epoch, 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'],
            [store.CLASSSIGNIN_SETTING_KEYS.tlsSpkiSha256, 'sha256-pin'],
            [store.CLASSSIGNIN_SETTING_KEYS.pollIntervalSeconds, 10],
        ]);
        expect(saved).to.deep.equal({
            mode: 'enabled',
            pushEnabled: true,
            baseUrl: 'https://signin.example.edu',
            hasPullToken: true,
            hasPushToken: true,
            sourceInstanceId: '11111111-2222-3333-4444-555555555555',
            epoch: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
            tlsSpkiSha256: 'sha256-pin',
            pollIntervalSeconds: 10,
        });
    });
});

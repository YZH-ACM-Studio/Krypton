import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect } from 'chai';
import { describe, it } from 'node:test';

const root = resolve(__dirname, '..');

describe('controlled training renderer data', () => {
    it('projects scoped completion for home, list, and files without replacing legacy status', () => {
        const home = readFileSync(resolve(root, 'src/handler/home.ts'), 'utf8');
        const training = readFileSync(resolve(root, 'src/handler/training.ts'), 'utf8');

        expect(home).to.include('withProblemSetKind({})');
        expect(home).to.include('practiceContainerKindOf(tdoc.kind)');
        expect(home).to.include('practiceIntegrityService.getLatestPublished(domainId, containerKind');
        expect(home).to.include('contextualCompletionService.getCompletedByScope(');
        expect(home).to.include('training.buildScopedTrainingProgress(tdoc, doneByScope)');
        expect(training.match(/training\.buildScopedTrainingProgress\(/g)).to.have.length(2);
        expect(training).to.include('tsdoc: contextualProgress ? { ...tsdoc, contextualProgress } : tsdoc');
    });

    it('evaluates buildScopedTrainingProgress in topological prerequisite order while tolerating cyclic legacy rows (#42:BUG-10)', () => {
        const Module = require('module');
        const originalLoad = Module._load;
        const dbPath = require.resolve('../src/service/db.ts');
        const busPath = require.resolve('../src/service/bus.ts');
        const trainingPath = require.resolve('../src/model/training.ts');
        const prevDb = require.cache[dbPath];
        const prevBus = require.cache[busPath];
        const prevTraining = require.cache[trainingPath];
        const host = global as unknown as { Hydro?: Record<string, unknown> };
        host.Hydro ||= {
            version: { node: process.version, hydrooj: 'test' },
            model: {},
            script: {},
            module: new Proxy({}, { get(target: Record<string, unknown>, key: string) { target[key] ||= {}; return target[key]; } }),
            ui: {},
            error: {},
            locales: {},
        };
        delete require.cache[trainingPath];
        Module._load = function load(request: string, parent: NodeModule, isMain: boolean) {
            if (typeof request === 'string') {
                try {
                    const resolved = Module._resolveFilename(request, parent, isMain);
                    if (resolved === busPath) {
                        return { parallel: async () => undefined, emit: () => undefined, on: () => () => undefined, once: () => undefined };
                    }
                    if (resolved === dbPath) {
                        return { collection: () => ({ createIndex: async () => undefined }) };
                    }
                } catch {
                    // ignore
                }
            }
            return originalLoad.call(this, request, parent, isMain);
        };
        try {
            const { buildScopedTrainingProgress } = require(trainingPath) as typeof import('../src/model/training');
            const tdoc = {
                dag: [
                    { _id: 1, title: 'S1', requireNids: [2], pids: [101] },
                    { _id: 2, title: 'S2', requireNids: [], pids: [102] },
                ],
            } as unknown as import('../src/interface').TrainingDoc;
            const progress = buildScopedTrainingProgress(
                tdoc,
                new Map([
                    [1, new Set([101])],
                    [2, new Set([102])],
                ]),
            );
            expect(progress.done).to.equal(true);
            expect(progress.nsdict[1]).to.include({ isDone: true, isInvalid: false });
            expect(progress.nsdict[2]).to.include({ isDone: true, isInvalid: false });

            // Malformed cyclic legacy data degrades without throwing or looping forever
            const cyclic = {
                dag: [
                    { _id: 1, title: 'C1', requireNids: [2], pids: [101] },
                    { _id: 2, title: 'C2', requireNids: [1], pids: [102] },
                ],
            } as unknown as import('../src/interface').TrainingDoc;
            const cyclicProgress = buildScopedTrainingProgress(cyclic, new Map([[1, new Set([101])], [2, new Set([102])]]));
            expect(cyclicProgress.done).to.equal(false);
        } finally {
            Module._load = originalLoad;
            if (prevBus) require.cache[busPath] = prevBus;
            else delete require.cache[busPath];
            if (prevDb) require.cache[dbPath] = prevDb;
            else delete require.cache[dbPath];
            if (prevTraining) require.cache[trainingPath] = prevTraining;
            else delete require.cache[trainingPath];
        }
    });
});

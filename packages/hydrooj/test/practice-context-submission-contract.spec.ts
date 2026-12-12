import { expect } from 'chai';
import { readFileSync } from 'fs';
import { ObjectId } from 'mongodb';
import { rejects } from 'node:assert/strict';
import { resolve } from 'path';
import { describe, it } from 'node:test';
import type { RecordDoc } from '../src/interface';
import type { TrustedPracticeContextReference } from '../src/model/practice-integrity';

const root = resolve(__dirname, '..');

describe('practice context submission contract', () => {
    it('validates the opaque context and every target at the final ProblemSubmit entry before Record creation', () => {
        const handler = readFileSync(resolve(root, 'src/handler/problem.ts'), 'utf8');
        const submitClass = handler.slice(handler.indexOf('export class ProblemSubmitHandler'), handler.indexOf('export class ProblemHackHandler'));
        expect(submitClass).to.include("@param('practiceContextId', Types.ShortString, true)");
        expect(submitClass).to.include('practiceIntegrityService.assertSubmissionContext({');
        expect(submitClass).to.include('assertPracticeContextAccess({');
        expect(submitClass).to.include('setRejectionReason: (reason) =>');
        expect(submitClass).to.include('if (tid || this.tdoc) throw new ValidationError');
        expect(submitClass).to.include('const canonicalContextId = /^[0-9a-f]{24}$/i.test(practiceContextId)');
        const rejectionLog = submitClass.slice(
            submitClass.indexOf('Practice context rejected for submission'),
            submitClass.indexOf('this.rejectPracticeContext(error)'),
        );
        expect(rejectionLog).to.include('canonicalContextId');
        expect(rejectionLog).not.to.include('practiceContextId,');
        expect(submitClass).to.match(/record\.add\([\s\S]*practiceContext,[\s\S]*\)/);
        const finalContextCheck = submitClass.indexOf('this.resolvePracticeContext(practiceContextId, tid || this.virtualAttempt?.sourceContestId)');
        expect(finalContextCheck).to.be.greaterThan(submitClass.indexOf('parseStructuredRegionSubmission('));
        expect(finalContextCheck).to.be.greaterThan(submitClass.indexOf('storage.put('));
        expect(finalContextCheck).to.be.lessThan(submitClass.indexOf('record.add('));
        expect(submitClass.match(/this\.resolvePracticeContext\(/g)).to.have.length(1);
    });

    it('only stores a canonical practice reference for a matching standalone judge submission', async (t) => {
        const inserted: RecordDoc[] = [];
        const collection = {
            async insertOne(doc: RecordDoc) {
                inserted.push(doc);
                return { insertedId: doc._id };
            },
        };
        const dependencies = {
            'service/db': { collection: () => collection },
            'model/problem': { claimStructureLockForSubmission: async () => ({ docId: 7, problemKind: 'programming', config: { type: 'default' } }) },
            'model/domain': {},
            'model/message': {},
            'model/system': {},
            'model/task': {},
        };
        const { Hydro, bus } = global;
        t.after(() => { Object.assign(global, { Hydro, bus }); });
        Object.assign(global, { Hydro: { model: {}, module: {}, ui: {} }, bus: { broadcast() {} } });
        for (const [moduleName, stub] of Object.entries(dependencies)) {
            const path = require.resolve(`../src/${moduleName}.ts`);
            const original = require.cache[path];
            t.after(() => {
                if (original) require.cache[path] = original;
                else delete require.cache[path];
            });
            require.cache[path] = { id: path, filename: path, loaded: true, exports: stub } as NodeModule;
        }
        const record = require('../src/model/record').default as typeof import('../src/model/record').default;
        const scope = { containerKind: 'problemSet', containerId: new ObjectId(), scopeKind: 'stage', scopeId: 1 } as const;
        const reference: TrustedPracticeContextReference = {
            ...scope, domainId: 'school', uid: 42, pid: 7, mode: 'student', contextId: new ObjectId(),
            targets: [{ ...scope, revisionId: new ObjectId(), revision: 2 }],
        };
        const submit = (options: Partial<Parameters<typeof record.add>[6]>) =>
            record.add('school', 7, 42, 'cpp', 'code', false, { type: 'judge', practiceContext: reference, ...options });
        const contest = new ObjectId();
        for (const options of [
            { contest }, { contestContext: contest }, { virtualAttemptId: new ObjectId(), sourceContestId: contest },
        ]) {
            await rejects(submit(options), { params: ['practiceContextId'] });
        }
        for (const type of ['pretest', 'rejudge', 'generate', 'manual', 'hack', 'verify'] as const) {
            await rejects(submit({ type }), { params: [type === 'verify' ? 'type' : 'practiceContextId'] });
        }
        for (const mismatch of [{ domainId: 'other' }, { uid: 43 }, { pid: 8 }]) {
            await rejects(submit({ practiceContext: { ...reference, ...mismatch } }), { reason: 'identity_mismatch' });
        }
        await rejects(submit({ practiceContext: { ...reference, targets: [] } }), { reason: 'context_integrity_mismatch' });
        expect(inserted).to.have.length(0);
        await submit({});
        expect(inserted).to.have.length(1);
        expect(inserted[0].practiceContext).to.deep.equal(reference);
        expect(inserted[0].practiceContext?.targets[0]).not.to.equal(reference.targets[0]);
    });

    it('creates completion only from the asynchronous final judge event', () => {
        const completion = readFileSync(resolve(root, 'src/model/contextual-completion.ts'), 'utf8');
        expect(completion).to.include("ctx.on('record/judge'");
        expect(completion).to.include('rdoc.status !== STATUS.STATUS_ACCEPTED');
        expect(completion).to.include('$setOnInsert: completion');
        expect(completion).not.to.include("ctx.on('record/add'");
    });

    it('does not replace the existing global judge lifecycle to create contextual completion', () => {
        const judge = readFileSync(resolve(root, 'src/handler/judge.ts'), 'utf8');
        expect(judge).to.include("await app.parallel('record/judge', rdoc, updated, pdoc, context)");
        expect(judge).not.to.include('waitForOwnedTask');
        expect(judge).not.to.include('recoverUncommitted');
        expect(judge).not.to.include('parallelAllSettled');
    });
});

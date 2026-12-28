import { expect } from 'chai';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, it } from 'node:test';
import { COURSE_EXAM_FINALIZE_GRACE_MS, shouldSettleCourseExam } from '../src/lib/course-exam-complete';

const hydroojRoot = resolve(__dirname, '..');

function readHydrooj(relative: string) {
    return readFileSync(resolve(hydroojRoot, relative), 'utf8');
}

function extractExportedFunction(source: string, name: string) {
    const start = source.search(new RegExp(`export async function ${name}\\b`));
    if (start < 0) throw new Error(`missing ${name}`);
    const header = source.slice(start);
    const body = header.match(/\)\s*(?::[^{=]+)?\{/);
    if (!body || body.index == null) throw new Error(`missing body for ${name}`);
    const brace = start + body.index + body[0].lastIndexOf('{');
    let depth = 0;
    for (let i = brace; i < source.length; i++) {
        if (source[i] === '{') depth++;
        else if (source[i] === '}') {
            depth--;
            if (depth === 0) return source.slice(start, i + 1);
        }
    }
    throw new Error(`unclosed ${name}`);
}

describe('course exam settle-on-read', () => {
    it('settles only an attended incomplete paper after the grace window', () => {
        const ready = { complete: false, attend: true, started: true, windowClosed: true, examRule: true, hasPids: true };
        expect(shouldSettleCourseExam(ready)).to.equal(true);
        expect(shouldSettleCourseExam({ ...ready, complete: true })).to.equal(false);
        expect(shouldSettleCourseExam({ ...ready, attend: false })).to.equal(false);
        expect(shouldSettleCourseExam({ ...ready, started: false })).to.equal(false);
        expect(shouldSettleCourseExam({ ...ready, windowClosed: false })).to.equal(false);
        expect(shouldSettleCourseExam({ ...ready, examRule: false })).to.equal(false);
        expect(shouldSettleCourseExam({ ...ready, hasPids: false })).to.equal(false);
    });

    it('hasCompletedCourseExam calls resolve so collect settle-on-read happens automatically', () => {
        const gate = readHydrooj('src/lib/course-exam-gate.ts');
        const hasCompleted = extractExportedFunction(gate, 'hasCompletedCourseExam');
        const completion = extractExportedFunction(gate, 'resolveCourseExamCompletion');
        const legacy = gate.slice(gate.indexOf('function legacyCourseExamState('), gate.indexOf(completion));
        expect(hasCompleted).to.include('resolveCourseExamCompletion');
        expect(hasCompleted).to.match(/return\s+\w+\.complete/);
        expect(hasCompleted).not.to.include('isCourseExamCompleteFromStatus');
        expect(legacy).to.include('shouldSettleCourseExam(');
        expect(legacy).to.include('isCourseExamEnded(');
        expect(legacy).to.include('isExamPaperUnstartedClosed(');
        expect(completion).not.to.include('enterAllowed');
        expect(legacy).to.include('started');
        expect(legacy).to.include('hasPids');
        expect(completion).to.include('legacyCourseExamState(current, latest, now)');
        expect(completion).to.include('finalizePaperForUser');
        expect(completion).to.include("require('../handler/paper')");
        expect(completion).to.include('stage=settle-on-read');
    });

    it('settles only through finalizePaperForUser after rechecking the attempt under the participant lock', () => {
        const gate = readHydrooj('src/lib/course-exam-gate.ts');
        const complete = readHydrooj('src/lib/course-exam-complete.ts');
        const completion = extractExportedFunction(gate, 'resolveCourseExamCompletion');
        const lockAt = completion.indexOf('return withLegacyExamParticipant(');
        const statusAt = completion.indexOf('contest.getStatus', lockAt);
        const recheckAt = completion.indexOf('isSameExamAttempt(tsdoc, latest)');
        const finalizeAt = completion.indexOf('await finalizePaperForUser(');
        expect(lockAt).to.be.at.least(0);
        expect(statusAt).to.be.greaterThan(lockAt);
        expect(recheckAt).to.be.greaterThan(statusAt);
        expect(finalizeAt).to.be.greaterThan(recheckAt);
        expect(gate).to.include('finalized: isExamPaperFinalized(tsdoc)');
        expect(completion).not.to.include('setStatus');
        expect(completion).not.to.include('updateStatus');
        expect(completion).not.to.match(/try\s*\{[\s\S]*finalizePaperForUser[\s\S]*catch/);
        expect(complete).not.to.include("from '../handler/paper'");
        expect(complete).not.to.include('await import');
        expect(complete).not.to.include('setStatus');
        expect(complete).not.to.include('collection(');
        expect(gate).not.to.match(/course\.examComplete|examCompletions|exam\.completions/);
        expect(complete).not.to.match(/course\.examComplete|examCompletions|exam\.completions/);
    });

    it('shares the 60s finalize grace with PaperFinalizeHandler', () => {
        const paper = readHydrooj('src/handler/paper.ts');
        expect(COURSE_EXAM_FINALIZE_GRACE_MS).to.equal(60_000);
        const handlerStart = paper.indexOf('class PaperFinalizeHandler');
        const handler = paper.slice(handlerStart, paper.indexOf('private async closeVigilClientSession', handlerStart));
        expect(handler).to.include('const latest = await contest.getStatus(domainId, this.tid, this.user._id)');
        expect(handler).to.include('const formal = formalPaperDoc(current)');
        expect(handler).to.include('if (isExamPaperWindowClosed(formal, latest, new Date()))');
        expect(handler).not.to.include('finalizePaperForUser =');
    });
});

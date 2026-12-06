import { expect } from 'chai';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, it } from 'node:test';
import { createDraftConfig } from '@hydrooj/common';
import { buildExamModeRecordCodePayload, shouldUseLiveClientRecordCodeOnly } from '../src/lib/exam-mode-record';

describe('Exam Mode record code payload', () => {
    it('preserves the configured safe score and judging progress without a verdict', () => {
        const tdoc = { rule: 'exam', examShowVerdict: false, setConfig: createDraftConfig('exam') };
        const payload = buildExamModeRecordCodePayload({ tdoc,
            rdoc: { _id: 'score-only', uid: 1, pid: 2, lang: 'cpp', code: 'answer', score: 0, judging: true } });
        expect(payload.rdoc).to.deep.equal({ _id: 'score-only', uid: 1, pid: 2, lang: 'cpp', code: 'answer', score: 0, judging: true });
        expect(payload.rdoc).not.to.have.property('status');
        expect(payload.examRecordStatusVisible).to.equal(false);
        const judged = buildExamModeRecordCodePayload({ tdoc, rdoc: { ...payload.rdoc, status: 1, score: 100, judging: false } });
        expect(judged.rdoc.status).to.equal(1);
        expect(judged.examRecordStatusVisible).to.equal(true);
    });

    it('keeps only the authorized source identity and selected language metadata', () => {
        const tdoc = { docId: 'contest-1', title: 'Contest' };
        const payload = buildExamModeRecordCodePayload({
            tdoc,
            rdoc: {
                _id: 'record-1',
                uid: 867,
                pid: 3060,
                lang: 'cc.cc17',
                code: 'int main() {}',
                files: { code: '867/private-key#main.cpp' },
                status: 1,
                score: 100,
                time: 12,
                memory: 1024,
                progress: 100,
                testCases: [{ status: 1 }],
                subtasks: [{ status: 1 }],
                compilerTexts: ['secret compiler output'],
                judgeTexts: ['secret judge output'],
                scoreCancellation: {
                    actor: 2,
                    at: new Date(),
                    reason: 'private moderation note',
                    before: { status: 1, score: 100, time: 12, memory: 1024, judgeAt: new Date() },
                },
            },
            pdoc: {
                domainId: 'system',
                docId: 3060,
                pid: 'NK1072',
                title: 'Problem M',
                config: { answers: ['secret'] },
                content: 'statement',
            },
            udoc: { _id: 867, uname: 'student', mail: 'private@example.com', priv: 99 },
            recordStudent: { studentId: '240000001', realName: '真实姓名' },
            langs: {
                'cc.cc17': { display: 'C++ 17' },
                'py.py3': { display: 'Python 3' },
            },
            allRevs: { old: new Date() },
            testHints: { '1-1': { hint: 'secret hint' } },
            recordScoreAction: { kind: 'cancel', expectedStatus: 1, expectedJudgeAt: new Date().toISOString() },
        });

        expect(payload).to.deep.equal({
            tdoc,
            rdoc: {
                _id: 'record-1',
                uid: 867,
                pid: 3060,
                lang: 'cc.cc17',
                code: 'int main() {}',
                status: 1,
                score: 100,
                time: 12,
                memory: 1024,
                progress: 100,
            },
            pdoc: {
                docId: 3060,
                title: 'Problem M',
            },
            udoc: { _id: 867, uname: 'student' },
            langs: { 'cc.cc17': { display: 'C++ 17' } },
            examRecordCodeOnly: true,
            examRecordDownloadAvailable: true,
            examRecordStatusVisible: true,
        });
        expect(JSON.stringify(payload)).not.to.include('private-key');
        expect(JSON.stringify(payload)).not.to.include('真实姓名');
        expect(JSON.stringify(payload)).not.to.include('secret');
        expect(JSON.stringify(payload)).not.to.include('recordScoreAction');
        expect(JSON.stringify(payload)).not.to.include('scoreCancellation');
        expect(JSON.stringify(payload)).not.to.include('testCases');
        expect(JSON.stringify(payload)).not.to.include('compilerTexts');
    });

    it('omits the verdict when the exam hides right and wrong on objective or unspecified problems', () => {
        const payload = buildExamModeRecordCodePayload({
            tdoc: { rule: 'exam', examShowVerdict: false },
            rdoc: {
                _id: 'hidden',
                uid: 1,
                pid: 2,
                lang: 'py.py3',
                code: 'print(1)',
                status: 2,
                score: 0,
                testCases: [{ status: 2, message: 'secret case' }],
            },
            pdoc: {},
            udoc: {},
            langs: { 'py.py3': { display: 'Python 3' } },
        });
        expect(payload.examRecordStatusVisible).to.equal(false);
        expect(payload.rdoc).to.not.have.keys('status', 'score', 'time', 'memory', 'progress');
        expect(JSON.stringify(payload)).to.not.include('secret case');

        const objectiveHidden = buildExamModeRecordCodePayload({
            tdoc: { rule: 'exam', examShowVerdict: false },
            rdoc: { _id: 'obj-hidden', uid: 1, pid: 3, lang: '_', code: 'q1: A', status: 1, score: 5 },
            pdoc: {
                docId: 3,
                title: 'Single Choice',
                problemKind: 'single',
                config: { type: 'objective', answers: { q1: ['A', 5, { prompt: 'Pick one', choices: ['Alpha', 'Beta'] }] } },
            },
            udoc: { _id: 1, uname: 'student' },
            langs: {},
        });
        expect(objectiveHidden.examRecordStatusVisible).to.equal(false);
        expect(objectiveHidden.rdoc).to.not.have.keys('status', 'score', 'time', 'memory', 'progress');
        expect(objectiveHidden.pdoc).to.deep.equal({
            docId: 3,
            title: 'Single Choice',
            problemKind: 'single',
            config: {
                type: 'objective',
                questions: [{ key: 'q1', kind: 'single', score: 5, prompt: 'Pick one', choices: ['Alpha', 'Beta'] }],
                options: { q1: ['Alpha', 'Beta'] },
            },
        });
        expect(JSON.stringify(objectiveHidden)).not.to.include('"answers"');
    });

    it('keeps live verdicts on programming and function records during legacy hidden-verdict exams while hiding OI', () => {
        const programming = buildExamModeRecordCodePayload({
            tdoc: { rule: 'exam', examShowVerdict: false },
            rdoc: { _id: 'prog-1', uid: 1, pid: 10, lang: 'cc.cc17', code: 'int main() {}', status: 1, score: 100, time: 5, memory: 256 },
            pdoc: { docId: 10, title: 'Code Problem', problemKind: 'programming' },
            udoc: { _id: 1, uname: 'student' },
            langs: { 'cc.cc17': { display: 'C++ 17' } },
        });
        expect(programming.examRecordStatusVisible).to.equal(true);
        expect(programming.rdoc.status).to.equal(1);
        expect(programming.rdoc.score).to.equal(100);

        const oiProjected = buildExamModeRecordCodePayload({
            tdoc: { rule: 'oi' },
            rdoc: { _id: 'oi-1', uid: 1, pid: 10, lang: 'cc.cc17', code: 'int main() {}' },
            pdoc: { docId: 10, title: 'OI Problem', problemKind: 'programming' },
            udoc: { _id: 1, uname: 'student' },
            langs: { 'cc.cc17': { display: 'C++ 17' } },
        });
        expect(oiProjected.examRecordStatusVisible).to.equal(false);
        expect(oiProjected.rdoc).to.not.have.keys('status', 'score', 'time', 'memory', 'progress');
    });

    it('preserves already-sanitized objective config without dropping questions or leaking extra fields', () => {
        const payload = buildExamModeRecordCodePayload({
            tdoc: { rule: 'exam', examShowVerdict: true },
            rdoc: { _id: 'obj-sanitized', uid: 1, pid: 4, lang: '_', code: 'q1: B', status: 1, score: 10 },
            pdoc: {
                docId: 4,
                title: 'Sanitized Objective',
                problemKind: 'single',
                config: {
                    type: 'objective',
                    questions: [{ key: 'q1', kind: 'single', score: 10, prompt: 'Q1', choices: ['A1', 'B1'], secret: 'strip-me' }],
                    options: { q1: ['A1', 'B1'] },
                    extraSecret: 'strip-me-too',
                },
            },
            udoc: { _id: 1, uname: 'student' },
            langs: {},
        });
        expect(payload.pdoc).to.deep.equal({
            docId: 4,
            title: 'Sanitized Objective',
            problemKind: 'single',
            config: {
                type: 'objective',
                questions: [{ key: 'q1', kind: 'single', score: 10, prompt: 'Q1', choices: ['A1', 'B1'] }],
                options: { q1: ['A1', 'B1'] },
            },
        });
        expect(JSON.stringify(payload)).not.to.include('strip-me');
    });

    it('supports inline-only and uploaded-file submissions without exposing the storage key', () => {
        expect(
            buildExamModeRecordCodePayload({
                rdoc: { _id: 'inline', uid: 1, pid: 1, lang: 'cc.cc17', code: 'return 0;' },
                pdoc: {},
                udoc: {},
                langs: {},
            }).examRecordDownloadAvailable,
        ).to.equal(true);
        const uploaded = buildExamModeRecordCodePayload({
            rdoc: { _id: 'file', uid: 1, pid: 1, lang: '_', files: { code: '1/storage-key#answer.zip' } },
            pdoc: {},
            udoc: {},
            langs: {},
        });
        expect(uploaded.examRecordDownloadAvailable).to.equal(true);
        expect(uploaded.rdoc).not.to.have.property('files');
        expect(buildExamModeRecordCodePayload(uploaded).examRecordDownloadAvailable).to.equal(true);
        expect(
            buildExamModeRecordCodePayload({
                ...uploaded,
                examRecordDownloadAvailable: false,
            }).examRecordDownloadAvailable,
        ).to.equal(false);
    });

    it('restricts only live client-required records for ordinary participants', () => {
        const base = {
            clientRequired: true,
            ongoing: true,
            contestOwner: false,
            canEditContest: false,
            systemAdmin: false,
        };
        expect(shouldUseLiveClientRecordCodeOnly(base)).to.equal(true);
        expect(shouldUseLiveClientRecordCodeOnly({ ...base, clientRequired: false })).to.equal(false);
        expect(shouldUseLiveClientRecordCodeOnly({ ...base, ongoing: false })).to.equal(false);
        expect(shouldUseLiveClientRecordCodeOnly({ ...base, contestOwner: true })).to.equal(false);
        expect(shouldUseLiveClientRecordCodeOnly({ ...base, canEditContest: true })).to.equal(false);
        expect(shouldUseLiveClientRecordCodeOnly({ ...base, systemAdmin: true })).to.equal(false);
        expect(shouldUseLiveClientRecordCodeOnly({ ...base, contextualRecordAccess: true })).to.equal(false);
    });

    it('fails fast when the canonical record or source shape is invalid', () => {
        expect(() => buildExamModeRecordCodePayload({})).to.throw('Exam Mode record payload is missing rdoc');
        expect(() => buildExamModeRecordCodePayload({ rdoc: { code: { hidden: true } } })).to.throw('Exam Mode record code must be a string');
    });

    it('sanitizes before Exam Mode decoration and gates bound identity to system admins', () => {
        const paperSource = readFileSync(resolve(__dirname, '../src/handler/paper.ts'), 'utf8');
        const sanitizeAt = paperSource.indexOf('this.response.body = buildExamModeRecordCodePayload({');
        const decorateAt = paperSource.indexOf(
            "await decorateExamMode(this, this.tdoc, 'problems', 'record_detail.html', previewMode, teamContext)",
            sanitizeAt,
        );
        expect(sanitizeAt).to.be.greaterThan(-1);
        expect(decorateAt).to.be.greaterThan(sanitizeAt);
        expect(paperSource).to.include('if (rev) throw new PermissionError(PERM.PERM_VIEW_RECORD)');
        expect(paperSource).to.include('if (this.contestPretestRecordAccess)');
        expect(paperSource).to.include('if (!routeTid || !pretestTid?.equals?.(routeTid))');
        expect(paperSource).to.include('if (!boundClient && redirectEndedProgrammingWorkspace(this, this.tdoc, tsdoc, contestId, isAdminBypass)) return;');
        expect(paperSource).to.include('if (this.response.redirect || this.request.json) return;');
        expect(paperSource).to.include('if (this.tdoc?.setConfig || this.tdoc?.rule === \'exam\')');
        expect(paperSource).to.include('String(this.user._id)');
        expect(paperSource).to.include('teamContext && !teamContext.canEditCode ? { examRecordDownloadAvailable: false } : {}');

        const recordSource = readFileSync(resolve(__dirname, '../src/handler/record.ts'), 'utf8');
        expect(recordSource).to.include('this.user.hasPriv(PRIV.PRIV_EDIT_SYSTEM)');
        expect(recordSource).to.include('findStudentsByUserIds(domainId, [rdoc.uid])');
        expect(recordSource).to.include('recordStudent');
        expect(recordSource).to.include('shouldUseLiveClientRecordCodeOnly({');
        expect(recordSource).to.include('teamMemberCannotDownload');
        expect(recordSource).to.include('buildExamModeRecordCodePayload({');
        expect(recordSource).to.include('!this.contestPretestRecordAccess && !isNonContestSentinel(rdoc.contest)');
        expect(recordSource).to.include('(await currentSetProblemPids(this.tdoc, this.user._id, canManageContest))');
    });
});

import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { expect } from 'chai';
import { describe, it } from 'node:test';
import type { ProblemKind } from '../problem-kind';

// Load the module at runtime. A static import of a symbol this lane adds would
// fail this lane's tsc gate inside the test file.
// This line matches @hydrooj/register's CJS strip so __filename stays defined.
const __filename = fileURLToPath(import.meta.url);
const requireFromTest = createRequire(__filename);

type TeachType = 'practice' | 'homework' | 'exam' | 'acm' | 'oi';
type TeachDocKind = 'contest' | 'training';
type TeachStatus = 'upcoming' | 'running' | 'ended' | 'open';
type TeachTab = 'overview' | 'problems' | 'students' | 'settings' | 'grades' | 'records' | 'management' | 'advanced';

interface TeachWindow {
    type: TeachType;
    beginAt?: Date | string | null;
    endAt?: Date | string | null;
}

interface TeachModule {
    TEACH_TYPES: readonly TeachType[];
    TEACH_TABS: readonly TeachTab[];
    TEACH_KIND_ORDER: readonly ProblemKind[];
    TEACH_ALLOWED_KINDS: Readonly<Record<TeachType, readonly ProblemKind[]>>;
    TEACH_SCORED_CONTEST_RULES: readonly string[];
    parseTeachType: (value: unknown) => TeachType;
    teachDocKind: (type: TeachType) => TeachDocKind;
    teachTypeOfContestRule: (rule: unknown) => TeachType;
    isTeachKindAllowed: (type: TeachType, kind: ProblemKind) => boolean;
    disallowedTeachKinds: (type: TeachType) => ProblemKind[];
    isTeachGroupedByKind: (type: TeachType) => boolean;
    teachTabsFor: (type: TeachType) => TeachTab[];
    parseTeachTab: (value: unknown, type: TeachType) => TeachTab;
    teachStatusOf: (input: TeachWindow, now: Date) => TeachStatus;
    teachPath: (type: TeachType, id: string, tab?: TeachTab) => string;
    teachComposePath: (type: TeachType, id: string) => string;
}

const TEACH_EXPORTS = [
    'TEACH_TYPES',
    'TEACH_TABS',
    'TEACH_KIND_ORDER',
    'TEACH_ALLOWED_KINDS',
    'TEACH_SCORED_CONTEST_RULES',
    'parseTeachType',
    'teachDocKind',
    'teachTypeOfContestRule',
    'isTeachKindAllowed',
    'disallowedTeachKinds',
    'isTeachGroupedByKind',
    'teachTabsFor',
    'parseTeachTab',
    'teachStatusOf',
    'teachPath',
    'teachComposePath',
] as const satisfies readonly (keyof TeachModule)[];

const KIND_ORDER = [
    'true_false',
    'single',
    'multi',
    'blank',
    'program_fill',
    'function',
    'programming',
    'subjective',
] as const satisfies readonly ProblemKind[];

const ALL_TABS = [
    'overview',
    'problems',
    'students',
    'settings',
    'grades',
    'records',
    'management',
    'advanced',
] as const satisfies readonly TeachTab[];

const HOUR_MS = 60 * 60 * 1000;

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null;
}

function isTeachModule(value: unknown): value is TeachModule {
    if (!isRecord(value)) return false;
    return TEACH_EXPORTS.every((name) => value[name] !== undefined);
}

function loadTeach(): TeachModule {
    const loaded: unknown = requireFromTest('../teach');
    if (!isRecord(loaded)) throw new TypeError('teach module is missing');
    for (const name of TEACH_EXPORTS) {
        if (loaded[name] === undefined) throw new TypeError(`teach export missing: ${name}`);
    }
    if (!isTeachModule(loaded)) throw new TypeError('teach module is missing');
    return loaded;
}

function expectTypeError(run: () => void, message: string): void {
    let caught: unknown;
    try {
        run();
    } catch (error) {
        caught = error;
    }
    expect(caught instanceof TypeError).to.equal(true);
    if (!(caught instanceof TypeError)) return;
    expect(caught.message).to.equal(message);
}

describe('shared teach constants', () => {
    it('orders teach kinds in pta number order', () => {
        const teach = loadTeach();
        expect([...teach.TEACH_KIND_ORDER]).to.deep.equal([...KIND_ORDER]);
        expect(teach.TEACH_KIND_ORDER.length).to.equal(8);
    });

    it('allows kinds by teach type in kind order', () => {
        const teach = loadTeach();
        const practice = KIND_ORDER.filter((kind) => kind !== 'subjective');
        const contestKinds = ['program_fill', 'function', 'programming'] as const;
        expect([...teach.TEACH_ALLOWED_KINDS.practice]).to.deep.equal([...practice]);
        expect(teach.TEACH_ALLOWED_KINDS.practice.includes('subjective')).to.equal(false);
        expect([...teach.TEACH_ALLOWED_KINDS.acm]).to.deep.equal([...contestKinds]);
        expect([...teach.TEACH_ALLOWED_KINDS.oi]).to.deep.equal([...contestKinds]);
        expect([...teach.TEACH_ALLOWED_KINDS.homework]).to.deep.equal([...teach.TEACH_KIND_ORDER]);
        expect([...teach.TEACH_ALLOWED_KINDS.exam]).to.deep.equal([...teach.TEACH_KIND_ORDER]);
        for (const type of teach.TEACH_TYPES) {
            const allowed = teach.TEACH_ALLOWED_KINDS[type];
            expect([...allowed]).to.deep.equal(KIND_ORDER.filter((kind) => allowed.includes(kind)));
            for (const kind of KIND_ORDER) {
                expect(teach.isTeachKindAllowed(type, kind)).to.equal(allowed.includes(kind));
            }
        }
    });

    it('maps contest rules onto teach types', () => {
        const teach = loadTeach();
        expect(teach.teachTypeOfContestRule('ioi')).to.equal('oi');
        expect(teach.teachTypeOfContestRule('strictioi')).to.equal('oi');
        expect(teach.teachTypeOfContestRule('ledo')).to.equal('oi');
        expect(teach.teachTypeOfContestRule('oi')).to.equal('oi');
        expect(teach.teachTypeOfContestRule('homework')).to.equal('homework');
        expect(teach.teachTypeOfContestRule('exam')).to.equal('exam');
        expect(teach.teachTypeOfContestRule('acm')).to.equal('acm');
        expectTypeError(() => teach.teachTypeOfContestRule('codeforces'), 'teach_rule_unsupported');
        expectTypeError(() => teach.teachTypeOfContestRule(null), 'teach_rule_unsupported');
    });

    it('rejects an unknown teach type', () => {
        const teach = loadTeach();
        expect([...teach.TEACH_TYPES]).to.deep.equal(['practice', 'homework', 'exam', 'acm', 'oi']);
        for (const type of teach.TEACH_TYPES) expect(teach.parseTeachType(type)).to.equal(type);
        expectTypeError(() => teach.parseTeachType('quiz'), 'teach_type_invalid');
        expectTypeError(() => teach.parseTeachType(null), 'teach_type_invalid');
    });

    it('derives status from the caller clock and the time window', () => {
        const teach = loadTeach();
        const now = new Date('2026-10-16T00:00:00.000Z');
        const at = (offset: number) => new Date(now.getTime() + offset);
        expect(teach.teachStatusOf({ type: 'practice' }, now)).to.equal('open');
        expect(teach.teachStatusOf({ type: 'practice', beginAt: null, endAt: 'not-a-date' }, now)).to.equal('open');
        expect(teach.teachStatusOf({
            type: 'practice',
            beginAt: at(HOUR_MS),
            endAt: at(2 * HOUR_MS),
        }, now)).to.equal('open');
        expect(teach.teachStatusOf({
            type: 'acm',
            beginAt: at(HOUR_MS),
            endAt: at(2 * HOUR_MS),
        }, now)).to.equal('upcoming');
        expect(teach.teachStatusOf({
            type: 'acm',
            beginAt: at(-HOUR_MS),
            endAt: at(HOUR_MS),
        }, now)).to.equal('running');
        expect(teach.teachStatusOf({
            type: 'acm',
            beginAt: at(-HOUR_MS),
            endAt: new Date(now.getTime()),
        }, now)).to.equal('ended');
        expect(teach.teachStatusOf({
            type: 'exam',
            beginAt: at(-2 * HOUR_MS),
            endAt: at(-HOUR_MS),
        }, now)).to.equal('ended');
        expect(teach.teachStatusOf({
            type: 'acm',
            beginAt: now.toISOString(),
            endAt: at(HOUR_MS).toISOString(),
        }, now)).to.equal('running');
        expectTypeError(
            () => teach.teachStatusOf({ type: 'exam', beginAt: null }, now),
            'teach_window_invalid',
        );
        expectTypeError(
            () => teach.teachStatusOf({ type: 'exam', beginAt: now, endAt: null }, now),
            'teach_window_invalid',
        );
        expectTypeError(
            () => teach.teachStatusOf({ type: 'homework', beginAt: 'not-a-date', endAt: at(HOUR_MS) }, now),
            'teach_window_invalid',
        );
        expectTypeError(
            () => teach.teachStatusOf({
                type: 'oi',
                beginAt: new Date(Number.NaN),
                endAt: at(HOUR_MS),
            }, now),
            'teach_window_invalid',
        );
    });

    it('drops the records tab for practice and falls back to overview', () => {
        const teach = loadTeach();
        expect([...teach.TEACH_TABS]).to.deep.equal([...ALL_TABS]);
        expect(teach.teachTabsFor('practice').includes('records')).to.equal(false);
        expect(teach.teachTabsFor('practice')).to.deep.equal(ALL_TABS.filter((tab) => tab !== 'records' && tab !== 'management'));
        expect(teach.teachTabsFor('homework')).to.deep.equal(ALL_TABS.filter((tab) => tab !== 'management'));
        expect(teach.parseTeachTab('management', 'homework')).to.equal('overview');
        expect(teach.parseTeachTab('management', 'practice')).to.equal('overview');
        for (const type of ['exam', 'acm', 'oi'] as const) {
            expect(teach.teachTabsFor(type)).to.deep.equal([...ALL_TABS]);
        }
        expect(teach.parseTeachTab('records', 'practice')).to.equal('overview');
        expect(teach.parseTeachTab('grades', 'practice')).to.equal('grades');
        expect(teach.parseTeachTab('grades', 'acm')).to.equal('grades');
        expect(teach.parseTeachTab('records', 'homework')).to.equal('records');
        expect(teach.parseTeachTab('not-a-tab', 'exam')).to.equal('overview');
        expect(teach.parseTeachTab(null, 'acm')).to.equal('overview');
    });

    it('builds workbench and compose paths', () => {
        const teach = loadTeach();
        expect(teach.teachPath('exam', 'abc', 'overview')).to.equal('/teach/exam/abc');
        expect(teach.teachPath('exam', 'abc')).to.equal('/teach/exam/abc');
        expect(teach.teachPath('exam', 'abc', 'settings')).to.equal('/teach/exam/abc?tab=settings');
        expect(teach.teachPath('exam', 'abc', 'problems')).to.equal('/teach/exam/abc?tab=problems');
        expect(teach.teachComposePath('exam', 'abc')).to.equal('/teach/exam/abc/compose');
    });

    it('lists disallowed kinds in kind order', () => {
        const teach = loadTeach();
        expect(teach.disallowedTeachKinds('acm')).to.deep.equal([
            'true_false',
            'single',
            'multi',
            'blank',
            'subjective',
        ]);
        expect(teach.disallowedTeachKinds('oi')).to.deep.equal([
            'true_false',
            'single',
            'multi',
            'blank',
            'subjective',
        ]);
        expect(teach.disallowedTeachKinds('practice')).to.deep.equal(['subjective']);
        expect(teach.disallowedTeachKinds('homework')).to.deep.equal([]);
        expect(teach.disallowedTeachKinds('exam')).to.deep.equal([]);
    });

    it('classifies documents, grouping, and scored contest rules', () => {
        const teach = loadTeach();
        expect(teach.teachDocKind('practice')).to.equal('training');
        for (const type of ['homework', 'exam', 'acm', 'oi'] as const) {
            expect(teach.teachDocKind(type)).to.equal('contest');
        }
        expect(teach.isTeachGroupedByKind('homework')).to.equal(true);
        expect(teach.isTeachGroupedByKind('exam')).to.equal(true);
        expect(teach.isTeachGroupedByKind('practice')).to.equal(false);
        expect(teach.isTeachGroupedByKind('acm')).to.equal(false);
        expect(teach.isTeachGroupedByKind('oi')).to.equal(false);
        expect([...teach.TEACH_SCORED_CONTEST_RULES]).to.deep.equal(['exam', 'oi', 'ioi', 'strictioi']);
    });

    it('re-exports the teach contract from the package entry', () => {
        const teach = loadTeach();
        const loaded: unknown = requireFromTest('../index');
        expect(isRecord(loaded)).to.equal(true);
        if (!isRecord(loaded)) return;
        for (const name of TEACH_EXPORTS) {
            expect(loaded[name], name).to.equal(teach[name]);
        }
    });
});

describe('teach collaboration and share code contracts', () => {
    it('exports collaborator presets and enforces view_set and manager boundaries', () => {
        const collab = requireFromTest('../teach-collaboration') as typeof import('../teach-collaboration');
        const entry = requireFromTest('../index') as Record<string, unknown>;
        expect(entry.TEACH_COLLABORATOR_PRESETS).to.equal(collab.TEACH_COLLABORATOR_PRESETS);
        expect(entry.normalizeTeachCollaboratorCapabilities).to.equal(collab.normalizeTeachCollaboratorCapabilities);

        expect([...collab.TEACH_COLLABORATOR_PRESETS.viewer]).to.deep.equal(['view_set', 'view_grades', 'view_roster']);
        expect([...collab.TEACH_COLLABORATOR_PRESETS.verifier]).to.deep.equal(['view_set', 'verify_set']);
        expect([...collab.TEACH_COLLABORATOR_PRESETS.ta]).to.deep.equal([
            'view_set',
            'view_grades',
            'view_roster',
            'view_code',
            'grade_manual',
            'operate_runtime',
        ]);
        expect(collab.TEACH_COLLABORATOR_PRESETS.manager.includes('manage_collaborators')).to.equal(false);
        expect(collab.TEACH_COLLABORATOR_PRESETS.manager.includes('edit_content')).to.equal(true);

        expect(collab.normalizeTeachCollaboratorCapabilities(['edit_content', 'view_set', 'edit_content'])).to.deep.equal([
            'view_set',
            'edit_content',
        ]);
        expect(collab.normalizeTeachCollaboratorCapabilities(['verify_set'], { ensureViewSet: true })).to.deep.equal([
            'view_set',
            'verify_set',
        ]);
        expect(() => collab.normalizeTeachCollaboratorCapabilities(['edit_content'])).to.throw(TypeError, 'teach_collaborator_view_set_required');
        expect(() => collab.normalizeTeachCollaboratorCapabilities(['delete_set'])).to.throw(TypeError, 'teach_collaborator_capability_invalid');

        expect(collab.detectTeachCollaboratorPreset(['view_set', 'verify_set'])).to.equal('verifier');
        expect(collab.detectTeachCollaboratorPreset(['view_set', 'edit_content'])).to.equal('custom');
        expect(collab.normalizeTeachCollaboratorGrant({ preset: 'viewer' })).to.deep.equal({
            preset: 'viewer',
            capabilities: ['view_set', 'view_grades', 'view_roster'],
        });
        expect(() => collab.normalizeTeachCollaboratorGrant({ preset: 'custom' })).to.throw(TypeError, 'teach_collaborator_capabilities_invalid');
        expect(collab.mergeTeachCollaboratorCapabilities(['view_set', 'verify_set'], ['view_set', 'view_code'])).to.deep.equal([
            'view_set',
            'view_code',
            'verify_set',
        ]);
        expect(collab.isSubsetTeachCapabilities(['view_set', 'view_code'], ['view_set', 'view_code', 'edit_content'])).to.equal(true);
        expect(collab.isSubsetTeachCapabilities(['view_set', 'edit_content'], ['view_set', 'view_code'])).to.equal(false);
    });

    it('normalizes share codes, validates digests/hints/collab configs, and checks share code permissions', () => {
        const shareCode = requireFromTest('../teach-share-code') as typeof import('../teach-share-code');
        const entry = requireFromTest('../index') as Record<string, unknown>;
        expect(entry.TEACH_SHARE_CODE_MODES).to.equal(shareCode.TEACH_SHARE_CODE_MODES);
        expect(entry.normalizeTeachShareCode).to.equal(shareCode.normalizeTeachShareCode);

        expect(shareCode.normalizeTeachShareCode('  kt-ab12-cd34-ef56-gh78  ')).to.equal('KT-AB12-CD34-EF56-GH78');
        expect(shareCode.normalizeTeachShareCode('ktab12cd34ef56gh78')).to.equal('KT-AB12-CD34-EF56-GH78');
        expect(shareCode.normalizeTeachShareCode(shareCode.normalizeTeachShareCode('kt-ab12-cd34-ef56'))).to.equal('KT-AB12-CD34-EF56');
        for (const bad of ['', '   ', 'KT-123', 'KT-AB12--CD34', 'KT-AB12\nCD34', 'KT-AB12 CD34', 'KT-AB12_CD34', 123]) {
            expect(() => shareCode.normalizeTeachShareCode(bad), String(bad)).to.throw(TypeError, 'teach_share_code_invalid');
        }

        const digest = `${'a'.repeat(56)}01234567`;
        expect(shareCode.isValidTeachShareCodeDigest(digest)).to.equal(true);
        expect(shareCode.isValidTeachShareCodeDigest('A'.repeat(64))).to.equal(false);
        expect(shareCode.teachShareCodeHintFromDigest(digest)).to.equal('01234567');
        expect(shareCode.isValidTeachShareCodeHint('01234567')).to.equal(true);
        expect(shareCode.isValidTeachShareCodeHint('0123')).to.equal(false);
        expect(shareCode.parseTeachShareCodeMaxUses(1)).to.equal(1);
        expect(shareCode.parseTeachShareCodeMaxUses(1000)).to.equal(1000);
        expect(() => shareCode.parseTeachShareCodeMaxUses(0)).to.throw(TypeError, 'teach_share_code_max_uses_invalid');
        expect(() => shareCode.parseTeachShareCodeMaxUses(1001)).to.throw(TypeError, 'teach_share_code_max_uses_invalid');

        expect(shareCode.parseTeachShareCodeCollabConfig({ preset: 'verifier', syncProblemVerify: true })).to.deep.equal({
            preset: 'verifier',
            capabilities: ['view_set', 'verify_set'],
            syncProblemVerify: true,
        });
        expect(() => shareCode.parseTeachShareCodeCollabConfig({ preset: 'verifier', syncProblemVerify: true, extra: 1 })).to.throw(
            TypeError,
            'teach_share_code_collab_config_invalid',
        );

        expect(shareCode.canManageTeachShareCodeMode({ isOwner: false, isAdmin: false, capabilities: ['view_set', 'edit_content'] }, 'copy')).to.equal(true);
        expect(shareCode.canManageTeachShareCodeMode({ isOwner: false, isAdmin: false, capabilities: ['view_set', 'edit_content'] }, 'collaborate')).to.equal(false);
        expect(shareCode.canManageTeachShareCodeMode({ isOwner: false, isAdmin: false, capabilities: ['view_set', 'manage_collaborators'] }, 'collaborate')).to.equal(true);
        expect(shareCode.canGrantTeachShareCodeCapabilities(
            { isOwner: false, isAdmin: false, capabilities: ['view_set', 'view_grades', 'manage_collaborators'] },
            ['view_set', 'view_grades'],
        )).to.equal(true);
        expect(shareCode.canGrantTeachShareCodeCapabilities(
            { isOwner: false, isAdmin: false, capabilities: ['view_set', 'view_grades', 'manage_collaborators'] },
            ['view_set', 'edit_content'],
        )).to.equal(false);
        expect(shareCode.canGrantTeachShareCodeCapabilities(
            { isOwner: true, isAdmin: false, capabilities: [] },
            ['view_set', 'edit_content', 'manage_collaborators'],
        )).to.equal(true);
    });
});

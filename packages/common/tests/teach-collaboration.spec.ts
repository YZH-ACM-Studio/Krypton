import { expect } from 'chai';
import { describe, it } from 'node:test';
import {
    capabilitiesForTeachPreset,
    detectTeachCollaboratorPreset,
    isSubsetTeachCapabilities,
    isTeachCollaboratorCapability,
    normalizeTeachCollaboratorCapabilities,
    normalizeTeachCollaboratorGrant,
    parseTeachCollaboratorCapability,
    TEACH_COLLABORATOR_CAPABILITIES,
    TEACH_COLLABORATOR_PRESETS,
    type TeachCollaboratorCapability,
    type TeachCollaboratorNamedPreset,
} from '../teach-collaboration';
import {
    canGrantTeachShareCodeCapabilities,
    parseTeachShareCodeCollabConfig,
} from '../teach-share-code';

describe('teach-collaboration manage_exam_answers contract (ROOM.1 / Q23 / A36)', () => {
    const NAMED_PRESETS: readonly TeachCollaboratorNamedPreset[] = ['viewer', 'verifier', 'ta', 'manager'];

    it('registers manage_exam_answers as a valid capability excluded from every named preset', () => {
        expect(TEACH_COLLABORATOR_CAPABILITIES).to.include('manage_exam_answers');
        expect(isTeachCollaboratorCapability('manage_exam_answers')).to.equal(true);
        expect(parseTeachCollaboratorCapability('manage_exam_answers')).to.equal('manage_exam_answers');

        for (const preset of NAMED_PRESETS) {
            expect(TEACH_COLLABORATOR_PRESETS[preset], `preset:${preset}`).not.to.include('manage_exam_answers');
            expect(capabilitiesForTeachPreset(preset), `capabilitiesForTeachPreset:${preset}`).not.to.include('manage_exam_answers');
            const grant = normalizeTeachCollaboratorGrant({ preset });
            expect(grant.preset, `grant.preset:${preset}`).to.equal(preset);
            expect(grant.capabilities, `grant.capabilities:${preset}`).not.to.include('manage_exam_answers');
        }
    });

    it('requires view_set with manage_exam_answers and classifies grants containing it as custom', () => {
        expect(() => normalizeTeachCollaboratorCapabilities(['manage_exam_answers'])).to.throw(
            TypeError,
            'teach_collaborator_view_set_required',
        );
        const minimal = normalizeTeachCollaboratorCapabilities(['manage_exam_answers', 'view_set']);
        expect(minimal).to.deep.equal(['view_set', 'manage_exam_answers']);
        expect(detectTeachCollaboratorPreset(minimal)).to.equal('custom');

        const taPlus = normalizeTeachCollaboratorCapabilities([...TEACH_COLLABORATOR_PRESETS.ta, 'manage_exam_answers']);
        expect(detectTeachCollaboratorPreset(taPlus)).to.equal('custom');
        expect(taPlus).to.include('manage_exam_answers');

        const fromGrant = normalizeTeachCollaboratorGrant({
            preset: 'ta',
            capabilities: ['view_set', 'manage_exam_answers'],
        });
        expect(fromGrant).to.deep.equal({
            preset: 'custom',
            capabilities: ['view_set', 'manage_exam_answers'],
        });
    });

    it('prevents share-code and subset escalation of manage_exam_answers', () => {
        for (const preset of NAMED_PRESETS) {
            const parsed = parseTeachShareCodeCollabConfig({ preset, syncProblemVerify: false });
            expect(parsed.capabilities, preset).not.to.include('manage_exam_answers');
        }
        const explicit = parseTeachShareCodeCollabConfig({
            preset: 'custom',
            capabilities: ['view_set', 'manage_exam_answers'],
            syncProblemVerify: false,
        });
        expect(explicit).to.deep.equal({
            preset: 'custom',
            capabilities: ['view_set', 'manage_exam_answers'],
            syncProblemVerify: false,
        });

        const managerWithoutManageAnswers: readonly TeachCollaboratorCapability[] = [
            ...TEACH_COLLABORATOR_PRESETS.manager,
            'manage_collaborators',
        ];
        expect(isSubsetTeachCapabilities(['view_set', 'manage_exam_answers'], managerWithoutManageAnswers)).to.equal(false);
        expect(canGrantTeachShareCodeCapabilities(
            { isOwner: false, isAdmin: false, capabilities: managerWithoutManageAnswers },
            explicit.capabilities,
        )).to.equal(false);

        const delegatedIssuer: readonly TeachCollaboratorCapability[] = [
            'view_set',
            'manage_exam_answers' as TeachCollaboratorCapability,
            'manage_collaborators',
        ];
        expect(canGrantTeachShareCodeCapabilities(
            { isOwner: false, isAdmin: false, capabilities: delegatedIssuer },
            explicit.capabilities,
        )).to.equal(true);
        expect(canGrantTeachShareCodeCapabilities(
            { isOwner: false, isAdmin: false, capabilities: delegatedIssuer },
            ['view_set', 'manage_exam_answers' as TeachCollaboratorCapability, 'view_grades'],
        )).to.equal(false);
        expect(canGrantTeachShareCodeCapabilities(
            { isOwner: true, isAdmin: false, capabilities: [] },
            explicit.capabilities,
        )).to.equal(true);
    });
});

import { storedSetConfigOrNull, teachDocKind, teachTypeOfContestRule, type TeachType } from '@hydrooj/common';
import { ObjectId } from 'mongodb';
import {
    ContestNotFoundError,
    localizeError,
    PermissionError,
    TrainingNotFoundError,
} from '../error';
import type { Tdoc, TrainingDoc } from '../interface';
import * as contest from '../model/contest';
import * as training from '../model/training';
import { teachMissing } from './teach-route';
import { isProblemSetKind } from './training-kind';

import { canManageTeachContainer, type TeachActor, type TeachDoc } from './teach-permissions';
export { canCreateTeachType, canManageTeachContainer, type TeachActor, type TeachDoc, teachRoleOf } from './teach-permissions';

function isNamedError(error: unknown, name: string): boolean {
    return error instanceof Error && error.name === name;
}

/** Homework stays visible when its contest rule is hidden. Every other hidden rule does not exist here. */
function isHiddenNonHomeworkRule(rule: unknown): boolean {
    if (typeof rule !== 'string' || rule === 'homework') return false;
    const entry = contest.RULES[rule];
    return entry?.hidden === true;
}

async function loadContest(domainId: string, type: TeachType, id: ObjectId): Promise<Tdoc> {
    let doc: Tdoc;
    try {
        doc = await contest.get(domainId, id);
    } catch (error) {
        if (error instanceof ContestNotFoundError || isNamedError(error, 'ContestNotFoundError')) teachMissing();
        throw error;
    }
    if (!doc || isHiddenNonHomeworkRule(doc.rule)) teachMissing();
    let resolved: TeachType;
    try {
        resolved = teachTypeOfContestRule(doc.rule);
    } catch (error) {
        if (error instanceof TypeError && error.message === 'teach_rule_unsupported') teachMissing();
        throw error;
    }
    if (resolved !== type) teachMissing();
    return doc;
}

async function loadPractice(domainId: string, id: ObjectId): Promise<TrainingDoc> {
    let doc: TrainingDoc;
    try {
        doc = await training.get(domainId, id);
    } catch (error) {
        if (error instanceof TrainingNotFoundError || isNamedError(error, 'TrainingNotFoundError')) teachMissing();
        throw error;
    }
    if (!doc || !isProblemSetKind(doc.kind)) teachMissing();
    return doc;
}

async function loadByTeachRoute(domainId: string, type: TeachType, id: ObjectId): Promise<TeachDoc> {
    return teachDocKind(type) === 'training' ? loadPractice(domainId, id) : loadContest(domainId, type, id);
}

export async function loadTeachContainer(domainId: string, type: TeachType, id: ObjectId): Promise<TeachDoc> {
    const doc = await loadByTeachRoute(domainId, type, id);
    if (type !== 'practice' && doc.rule === 'contest' && storedSetConfigOrNull(doc)?.purpose !== 'contest') teachMissing();
    return doc;
}

function requireManager(actor: TeachActor, type: TeachType, doc: TeachDoc) {
    if (!canManageTeachContainer(actor, type, doc)) {
        throw localizeError(new PermissionError(), '你不能管理这个题目集。');
    }
    return doc;
}

/** Verification and export follow the paper's route even for legacy containers without setConfig. */
export async function loadManagedTeachPaper(domainId: string, actor: TeachActor, type: TeachType, id: ObjectId) {
    return requireManager(actor, type, await loadByTeachRoute(domainId, type, id));
}

export async function assertTeachManage(domainId: string, actor: TeachActor, type: TeachType, id: ObjectId) {
    return requireManager(actor, type, await loadTeachContainer(domainId, type, id));
}

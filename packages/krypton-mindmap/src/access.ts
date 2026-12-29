import { localizedErrorText, PERM, PRIV } from 'hydrooj';
import { MindmapRequestError } from './error';
import type { MindmapActor, MindmapDoc, PublicMindmapDoc, PublicMindmapVisibility, TeacherMindmapDoc } from './types';

export const PUBLIC_MINDMAP_VISIBILITIES = ['draft', 'teachers_only', 'public'] as const;

/** Fallback value matching packages/common/permission.ts PRIV_MANAGE_PUBLIC_MINDMAP = 1 << 26. */
export const PRIV_MANAGE_PUBLIC_MINDMAP_BIT = 1 << 26;

export function getManagePublicMindmapPriv(): number {
    const value = (PRIV as Record<string, unknown> | undefined)?.PRIV_MANAGE_PUBLIC_MINDMAP;
    return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : PRIV_MANAGE_PUBLIC_MINDMAP_BIT;
}

export function hasValidActorId(actor: MindmapActor | null | undefined): actor is MindmapActor {
    return Boolean(actor && typeof actor._id === 'number' && Number.isSafeInteger(actor._id) && actor._id > 0);
}

export function isSystemAdmin(actor: MindmapActor | null | undefined): boolean {
    return Boolean(actor && typeof actor.hasPriv === 'function' && actor.hasPriv(PRIV.PRIV_EDIT_SYSTEM));
}

/**
 * Public mindmap manager capability (Q1/Q8/Q15#2):
 * PRIV_EDIT_SYSTEM or PRIV_MANAGE_PUBLIC_MINDMAP manages ALL public mindmaps.
 * Legacy per-course-node 50-person ownerUids is completely retired.
 */
export function canManagePublicMindmaps(actor: MindmapActor | null | undefined): boolean {
    if (!actor || typeof actor.hasPriv !== 'function') return false;
    return Boolean(actor.hasPriv(PRIV.PRIV_EDIT_SYSTEM) || actor.hasPriv(getManagePublicMindmapPriv()));
}

/** Teacher role capable of viewing teachers_only public maps and owning personal teacher maps. */
export function hasTeacherMindmapRole(actor: MindmapActor | null | undefined): boolean {
    if (!actor || typeof actor.hasPerm !== 'function') return false;
    return Boolean(
        actor.hasPerm(PERM.PERM_CREATE_PROBLEM) ||
            actor.hasPerm(PERM.PERM_VIEW_PROBLEM_BANK) ||
            actor.hasPerm(PERM.PERM_CREATE_COURSE) ||
            actor.hasPerm(PERM.PERM_EDIT_COURSE),
    );
}

export function canUseTeacherMindmaps(actor: MindmapActor | null | undefined): boolean {
    return hasValidActorId(actor) && (canManagePublicMindmaps(actor) || hasTeacherMindmapRole(actor));
}

export function isPublicMindmapVisibility(value: unknown): value is PublicMindmapVisibility {
    return value === 'draft' || value === 'teachers_only' || value === 'public';
}

export function assertPublicMindmapVisibility(value: unknown): PublicMindmapVisibility {
    if (!isPublicMindmapVisibility(value)) {
        throw new MindmapRequestError(localizedErrorText`公共导图可见状态无效`);
    }
    return value;
}

/** A published public mindmap is either `public` or `teachers_only` (not `draft`). */
export function isPublishedPublicMindmap(map: Pick<PublicMindmapDoc, 'kind' | 'publicVisibility'> | null | undefined): boolean {
    return Boolean(map && map.kind === 'public' && (map.publicVisibility === 'public' || map.publicVisibility === 'teachers_only'));
}

/**
 * Public mindmap read matrix:
 * - `public`: everyone (including guests)
 * - `teachers_only`: public mindmap managers or teachers with create/bank/course perm
 * - `draft`: public mindmap managers only
 */
export function canReadPublicMindmap(
    actor: MindmapActor | null | undefined,
    map: Pick<PublicMindmapDoc, 'kind' | 'publicVisibility'> | null | undefined,
): boolean {
    if (!map || map.kind !== 'public' || !isPublicMindmapVisibility(map.publicVisibility)) return false;
    if (map.publicVisibility === 'public') return true;
    if (map.publicVisibility === 'teachers_only') {
        return canManagePublicMindmaps(actor) || hasTeacherMindmapRole(actor);
    }
    return canManagePublicMindmaps(actor);
}

/** `/mindmap` public browse page displays strictly `kind:'public', publicVisibility:'public'`. */
export function canBrowsePublicMindmapOnPublicPage(map: Pick<MindmapDoc, 'kind'> & { publicVisibility?: unknown }): boolean {
    return map.kind === 'public' && map.publicVisibility === 'public';
}

/** CoW fork requires a teacher actor and a published (`public` or `teachers_only`) public map. */
export function canForkPublicMindmap(
    actor: MindmapActor | null | undefined,
    map: Pick<PublicMindmapDoc, 'kind' | 'publicVisibility'> | null | undefined,
    options: { allowCourseManager?: boolean } = {},
): boolean {
    if (!hasValidActorId(actor) || !map) return false;
    if (!canUseTeacherMindmaps(actor) && options.allowCourseManager !== true) return false;
    return isPublishedPublicMindmap(map) && canReadPublicMindmap(actor, map);
}

/**
 * Teacher personal mindmap write matrix (Q11/Q15#1):
 * Strictly `map.ownerUid === actor._id` in the same domain.
 * System administrators have read-only audit visibility and do not edit personal teacher maps.
 */
export function canEditTeacherMindmap(
    actor: MindmapActor | null | undefined,
    map: Pick<TeacherMindmapDoc, 'kind' | 'domainId' | 'ownerUid'> | null | undefined,
    domainId: string,
): boolean {
    if (!map || map.kind !== 'teacher' || !domainId || map.domainId !== domainId) return false;
    return hasValidActorId(actor) && map.ownerUid === actor._id;
}

/**
 * Teacher personal mindmap read matrix:
 * - Owner in same domain: read + write
 * - System admin in same domain: read-only audit (never mixed into `/admin/mindmap`)
 * - Course owner / maintainer / `PERM_EDIT_COURSE` on a course bound to this map: read-only + generate chapters + clone
 */
export function canReadTeacherMindmap(
    actor: MindmapActor | null | undefined,
    map: Pick<TeacherMindmapDoc, 'kind' | 'domainId' | 'ownerUid'> | null | undefined,
    domainId: string,
    options: { boundToManagedCourse?: boolean } = {},
): boolean {
    if (!map || map.kind !== 'teacher' || !domainId || map.domainId !== domainId) return false;
    if (canEditTeacherMindmap(actor, map, domainId)) return true;
    if (isSystemAdmin(actor)) return true;
    return hasValidActorId(actor) && options.boundToManagedCourse === true;
}

/** Clone a teacher mindmap into the caller's own personal maps. */
export function canCloneTeacherMindmap(
    actor: MindmapActor | null | undefined,
    map: Pick<TeacherMindmapDoc, 'kind' | 'domainId' | 'ownerUid'> | null | undefined,
    domainId: string,
    options: { boundToManagedCourse?: boolean } = {},
): boolean {
    if (!hasValidActorId(actor)) return false;
    if (!canReadTeacherMindmap(actor, map, domainId, options)) return false;
    return canUseTeacherMindmaps(actor) || options.boundToManagedCourse === true;
}

/** Course binding eligibility for a public or teacher mindmap. */
export function canBindMindmapToCourse(
    actor: MindmapActor | null | undefined,
    map: MindmapDoc | null | undefined,
    domainId: string,
    options: { currentBoundMapId?: string | null } = {},
): boolean {
    if (!map || !hasValidActorId(actor)) return false;
    const mapHex = map._id.toHexString();
    const keepingCurrent = Boolean(options.currentBoundMapId && options.currentBoundMapId === mapHex);
    if (map.kind === 'public') {
        if (keepingCurrent) return true;
        return isPublishedPublicMindmap(map) && canReadPublicMindmap(actor, map);
    }
    if (map.domainId !== domainId) return false;
    return map.ownerUid === actor._id || keepingCurrent;
}

/**
 * Chapter generation on a course bound to `map`:
 * Requires caller to manage that course; works for both published public maps
 * and any same-domain teacher map bound to that course (including another teacher's map).
 */
export function canGenerateCourseChaptersFromMindmap(
    actor: MindmapActor | null | undefined,
    map: MindmapDoc | null | undefined,
    domainId: string,
    options: { isCourseManager?: boolean } = {},
): boolean {
    if (!map || !hasValidActorId(actor) || options.isCourseManager !== true) return false;
    if (map.kind === 'public') return isPublishedPublicMindmap(map) || canReadPublicMindmap(actor, map);
    return map.domainId === domainId;
}

/** Unified read gate for a single mindmap document. */
export function canReadMindmap(
    actor: MindmapActor | null | undefined,
    map: MindmapDoc | null | undefined,
    domainId: string,
    options: { boundToManagedCourse?: boolean } = {},
): boolean {
    if (!map) return false;
    if (map.kind === 'public') return canReadPublicMindmap(actor, map);
    return canReadTeacherMindmap(actor, map, domainId, options);
}

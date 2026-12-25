export interface CapabilityUser {
  hasPriv?: (privilege: unknown) => boolean;
  hasPerm?: (permission: unknown) => boolean;
}

export type AnnouncementCapabilityUser = CapabilityUser;
export type CollectCapabilityUser = CapabilityUser;
export type DomainPermissionCapabilityUser = Pick<CapabilityUser, 'hasPerm'>;
export type DiscussionCapabilityUser = CapabilityUser;
export type ExamInfrastructureCapabilityUser = CapabilityUser;
export type RankboardCapabilityUser = CapabilityUser;
export type RedemptionCapabilityUser = CapabilityUser;
export type TaskCapabilityUser = CapabilityUser;
export interface TeachCapabilityUser extends CapabilityUser {
  _hasTeachCollaboration?: boolean;
}

export interface CapabilityDescriptor {
  readonly label: string;
  readonly usesPriv: boolean;
  readonly requireBothMethods: boolean;
}

export const CAPABILITY_DESCRIPTORS = {
  announcement: { label: 'announcement capability', usesPriv: true, requireBothMethods: false },
  collect: { label: 'collect capability', usesPriv: true, requireBothMethods: false },
  task: { label: 'task capability', usesPriv: true, requireBothMethods: false },
  domainPermission: { label: 'domain permission capability', usesPriv: false, requireBothMethods: false },
  discussion: { label: 'discussion capability', usesPriv: true, requireBothMethods: true },
  examInfrastructure: { label: 'exam infrastructure', usesPriv: true, requireBothMethods: true },
  redemption: { label: 'redemption', usesPriv: true, requireBothMethods: true },
  teach: { label: 'teach capability', usesPriv: true, requireBothMethods: true },
} as const satisfies Record<string, CapabilityDescriptor>;

export type CapabilityKey = keyof typeof CAPABILITY_DESCRIPTORS;

/**
 * Shared fail-closed capability evaluator. Routes remain the canonical
 * authorization boundary; these helpers only resolve UI affordances.
 */
export function resolveCapability(input: {
  key: CapabilityKey;
  user?: CapabilityUser | null;
  priv?: unknown;
  perms: readonly unknown[];
  onError: (error: unknown) => void;
}): boolean {
  const { key, user, priv, perms, onError } = input;
  if (!user) return false;
  const spec = CAPABILITY_DESCRIPTORS[key];
  if (spec.usesPriv && spec.requireBothMethods) {
    if (typeof user.hasPriv !== 'function' || typeof user.hasPerm !== 'function') {
      onError(new TypeError(`${spec.label} permission methods are unavailable`));
      return false;
    }
  }
  if (spec.usesPriv) {
    if (typeof user.hasPriv !== 'function') {
      onError(new TypeError(`${spec.label} user.hasPriv is unavailable`));
      return false;
    }
    try {
      if (user.hasPriv(priv)) return true;
    } catch (error) {
      onError(error);
      return false;
    }
  }
  if (perms.length > 0) {
    if (typeof user.hasPerm !== 'function') {
      onError(new TypeError(`${spec.label} user.hasPerm is unavailable`));
      return false;
    }
    try {
      for (const perm of perms) {
        if (user.hasPerm(perm)) return true;
      }
      return false;
    } catch (error) {
      onError(error);
      return false;
    }
  }
  return false;
}

export interface AnnouncementCapabilityInput {
  user?: AnnouncementCapabilityUser | null;
  editSystemPriv: unknown;
  editDomainPerm: unknown;
  onError: (error: unknown) => void;
}

export function resolveAnnouncementManagementCapability({
  user,
  editSystemPriv,
  editDomainPerm,
  onError,
}: AnnouncementCapabilityInput): boolean {
  return resolveCapability({
    key: 'announcement',
    user,
    priv: editSystemPriv,
    perms: [editDomainPerm],
    onError,
  });
}

export interface CollectCapabilityInput {
  user?: CollectCapabilityUser | null;
  editSystemPriv: unknown;
  createCollectPerm: unknown;
  manageCollectPerm: unknown;
  onError: (error: unknown) => void;
}

export function resolveCollectManagementCapability({
  user,
  editSystemPriv,
  createCollectPerm,
  manageCollectPerm,
  onError,
}: CollectCapabilityInput): boolean {
  return resolveCapability({
    key: 'collect',
    user,
    priv: editSystemPriv,
    perms: [manageCollectPerm, createCollectPerm],
    onError,
  });
}

export function resolveDomainPermissionManagementCapability(input: {
  user?: DomainPermissionCapabilityUser | null;
  editDomainPerm: unknown;
  onError: (error: unknown) => void;
}): boolean {
  return resolveCapability({
    key: 'domainPermission',
    user: input.user,
    perms: [input.editDomainPerm],
    onError: input.onError,
  });
}

export interface DiscussionCapabilityInput {
  user?: DiscussionCapabilityUser | null;
  editSystemPriv: unknown;
  viewPerm: unknown;
  editPerm: unknown;
  createPerm: unknown;
  onError: (error: unknown) => void;
}

export function resolveDiscussionCapability({
  user,
  editSystemPriv,
  viewPerm,
  editPerm,
  createPerm,
  onError,
}: DiscussionCapabilityInput): boolean {
  return resolveCapability({
    key: 'discussion',
    user,
    priv: editSystemPriv,
    perms: [viewPerm, editPerm, createPerm],
    onError,
  });
}

export interface ExamInfrastructureCapabilityInput {
  user?: ExamInfrastructureCapabilityUser | null;
  editSystemPriv: unknown;
  createExamEventPerm: unknown;
  manageExamInfrastructurePerm: unknown;
  onError: (error: unknown) => void;
}

export function resolveExamInfrastructureCapability({
  user,
  editSystemPriv,
  createExamEventPerm,
  manageExamInfrastructurePerm,
  onError,
}: ExamInfrastructureCapabilityInput): boolean {
  return resolveCapability({
    key: 'examInfrastructure',
    user,
    priv: editSystemPriv,
    perms: [manageExamInfrastructurePerm, createExamEventPerm],
    onError,
  });
}

export interface RedemptionCapabilityInput {
  user?: RedemptionCapabilityUser | null;
  editSystemPriv: unknown;
  createRedemptionPerm: unknown;
  onError: (error: unknown) => void;
}

export function resolveRedemptionManageCapability({
  user,
  editSystemPriv,
  createRedemptionPerm,
  onError,
}: RedemptionCapabilityInput): boolean {
  return resolveCapability({
    key: 'redemption',
    user,
    priv: editSystemPriv,
    perms: [createRedemptionPerm],
    onError,
  });
}

export interface TaskCapabilityInput {
  user?: TaskCapabilityUser | null;
  editSystemPriv: unknown;
  createTaskPerm: unknown;
  manageTasksPerm: unknown;
  onError: (error: unknown) => void;
}

export function resolveTaskManagementCapability({
  user,
  editSystemPriv,
  createTaskPerm,
  manageTasksPerm,
  onError,
}: TaskCapabilityInput): boolean {
  return resolveCapability({
    key: 'task',
    user,
    priv: editSystemPriv,
    perms: [manageTasksPerm, createTaskPerm],
    onError,
  });
}

export interface TeachCapabilityInput {
  user?: TeachCapabilityUser | null;
  editSystemPriv: unknown;
  createContestPerm: unknown;
  createHomeworkPerm: unknown;
  createTrainingPerm: unknown;
  hasTeachCollaboration?: boolean;
  onError: (error: unknown) => void;
}

export function resolveTeachCapability({
  user,
  editSystemPriv,
  createContestPerm,
  createHomeworkPerm,
  createTrainingPerm,
  hasTeachCollaboration,
  onError,
}: TeachCapabilityInput): boolean {
  let failed = false;
  const allowed = resolveCapability({
    key: 'teach',
    user,
    priv: editSystemPriv,
    perms: [createContestPerm, createHomeworkPerm, createTrainingPerm],
    onError(error) {
      failed = true;
      onError(error);
    },
  });
  if (allowed) return true;
  if (failed || !user) return false;
  return hasTeachCollaboration === true || user._hasTeachCollaboration === true;
}

export interface RankboardCapabilityInput {
  user?: RankboardCapabilityUser | null;
  domainId: string;
  editSystemPriv: unknown;
  importPerm: unknown;
  managePerm: unknown;
  /** Required so fail-closed errors can never become silent. */
  onError: (error: unknown) => void;
}

export interface RankboardCapabilities {
  canImportRankboard: boolean;
  canManageRankboard: boolean;
}

const NO_RANKBOARD_CAPABILITIES: RankboardCapabilities = {
  canImportRankboard: false,
  canManageRankboard: false,
};

/**
 * Compute the rankboard affordances from the same scope and permission facts
 * used by the server handlers. Deliberately fail-closed and scoped to the
 * system-domain singleton.
 */
export function resolveRankboardCapabilities({
  user,
  domainId,
  editSystemPriv,
  importPerm,
  managePerm,
  onError,
}: RankboardCapabilityInput): RankboardCapabilities {
  if (!user || typeof user.hasPriv !== 'function') return { ...NO_RANKBOARD_CAPABILITIES };
  try {
    if (user.hasPriv(editSystemPriv)) {
      return { canImportRankboard: true, canManageRankboard: true };
    }
    // Rankboard is a system-domain singleton. A domain owner has PERM_ALL
    // in their own domain, which must not leak into this capability.
    if (domainId !== 'system' || typeof user.hasPerm !== 'function') {
      return { ...NO_RANKBOARD_CAPABILITIES };
    }
    const canManageRankboard = !!user.hasPerm(managePerm);
    const canImportRankboard = canManageRankboard || !!user.hasPerm(importPerm);
    return { canImportRankboard, canManageRankboard };
  } catch (error) {
    onError(error);
    return { ...NO_RANKBOARD_CAPABILITIES };
  }
}

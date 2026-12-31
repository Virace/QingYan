import type { AdminGroupKey, AdminPermission } from "../admin/permissions";
import { protectedTaskReason } from "./protected-task-policy";
import type {
	ScheduledTaskDeletedSnapshotRecord,
	ScheduledTaskRecord,
} from "./scheduled-task-repository";
import type { TaskTypePermissions } from "./task-type-registry";
import type { TaskRunRecord } from "./types";

export interface TaskVisibilitySession {
	userId: number;
	groupKey: AdminGroupKey;
	isAdmin: boolean;
	isInitialAdmin: boolean;
	siteIds: number[];
	permissions?: AdminPermission[];
	automation?: { readOnly: boolean };
}

export type TaskVisibilityLevel =
	| "summary"
	| "definition"
	| "run_summary"
	| "run_detail"
	| "deleted_snapshot";

function hasTaskAccess(
	session: TaskVisibilitySession,
	siteId: number | null,
	ownerUserId: number | null,
): boolean {
	if (session.isAdmin || session.isInitialAdmin) {
		return true;
	}
	return (
		siteId !== null &&
		session.siteIds.includes(siteId) &&
		(!session.automation || ownerUserId === session.userId)
	);
}

function hasPermission(
	session: TaskVisibilitySession,
	permission?: AdminPermission,
): boolean {
	if (!permission) {
		return true;
	}
	return session.permissions?.includes(permission) === true;
}

// 单站管理员令牌保留真实角色，但只能按站点管理员的所有者规则管理任务。
export function isSiteTaskAdmin(session: TaskVisibilitySession): boolean {
	return (
		session.groupKey === "site_admin" ||
		(Boolean(session.automation) &&
			session.groupKey === "admin" &&
			!session.isAdmin)
	);
}

export function canManageScheduledTask(
	task: Pick<
		ScheduledTaskRecord,
		"ownerUserId" | "siteId" | "systemKey" | "protection"
	>,
	session: TaskVisibilitySession,
): boolean {
	if (session.isAdmin || session.isInitialAdmin) {
		return true;
	}
	if (
		!isSiteTaskAdmin(session) ||
		!hasTaskAccess(session, task.siteId, task.ownerUserId)
	)
		return false;
	if (task.systemKey || task.protection) {
		return Boolean(
			session.permissions?.includes("page_registry.update") ||
				session.permissions?.includes("site_settings.update"),
		);
	}
	return task.ownerUserId === session.userId;
}

export function canRunScheduledTask(
	task: Pick<
		ScheduledTaskRecord,
		"ownerUserId" | "siteId" | "systemKey" | "protection"
	>,
	session: TaskVisibilitySession,
): boolean {
	if (task.systemKey || task.protection) {
		return (
			session.isAdmin ||
			session.isInitialAdmin ||
			(isSiteTaskAdmin(session) &&
				hasTaskAccess(session, task.siteId, task.ownerUserId))
		);
	}
	return canManageScheduledTask(task, session);
}

export function canViewTaskLogs(
	input: Pick<TaskRunRecord, "ownerUserIdSnapshot" | "siteId">,
	session: TaskVisibilitySession,
): boolean {
	if (session.isAdmin || session.isInitialAdmin) {
		return true;
	}
	return (
		isSiteTaskAdmin(session) &&
		input.ownerUserIdSnapshot === session.userId &&
		hasTaskAccess(session, input.siteId, input.ownerUserIdSnapshot)
	);
}

export function projectScheduledTaskForSession(
	task: ScheduledTaskRecord,
	input: { session: TaskVisibilitySession; permissions?: TaskTypePermissions },
) {
	if (!hasTaskAccess(input.session, task.siteId, task.ownerUserId)) {
		return null;
	}
	const baseCanManage = canManageScheduledTask(task, input.session);
	const baseCanRun = canRunScheduledTask(task, input.session);
	const canUpdate = hasPermission(input.session, input.permissions?.update);
	const canDeletePermission = hasPermission(
		input.session,
		input.permissions?.delete,
	);
	const canRunPermission = hasPermission(input.session, input.permissions?.run);
	const canManage = baseCanManage && canUpdate;
	const writable = !input.session.automation?.readOnly;
	const canRun = writable && baseCanRun && canRunPermission;
	const canViewLogs = canManage;
	const protectedReason = protectedTaskReason(task.protection);
	const lockedDelete = task.protection?.lockedDelete === true;
	const lockedDisable = task.protection?.lockedDisable === true;
	const lockedOwnerTransfer = task.protection?.lockedOwnerTransfer === true;
	const base = {
		id: task.id,
		name: task.name,
		description: task.description,
		type: task.type,
		siteId: task.siteId,
		scopeKind: task.scopeKind,
		enabled: task.enabled,
		disabledReason: task.disabledReason,
		scheduleKind: task.scheduleKind,
		schedulePreset: task.schedulePreset,
		cronExpression: task.cronExpression,
		timezone: task.timezone,
		nextRunAt: task.nextRunAt,
		lastRunAt: task.lastRunAt,
		lastRunId: task.lastRunId,
		lastStatus: task.lastStatus,
		ownerUserId: task.ownerUserId,
		ownerDisplayName: task.systemKey ? "系统托管" : null,
		systemKey: task.systemKey,
		systemManaged: Boolean(task.systemKey),
		protectionKind: task.protection?.kind ?? null,
		managedBy: task.protection?.managedBy ?? null,
		protectedReason,
		protectedActions: {
			delete: lockedDelete,
			disable: lockedDisable,
			transferOwner: lockedOwnerTransfer,
		},
		canDelete: writable && canManage && canDeletePermission && !lockedDelete,
		canDisable: writable && canManage && !(task.enabled && lockedDisable),
		canTransferOwner: writable && canManage && !lockedOwnerTransfer,
		createdByUserId: task.createdByUserId,
		updatedByUserId: task.updatedByUserId,
		createdAt: task.createdAt,
		updatedAt: task.updatedAt,
		canManage: writable && canManage,
		canRun,
		canViewLogs,
	};
	if (!canManage) {
		return {
			...base,
			visibility: "summary" as const,
		};
	}
	// 定义中的恢复快照、来源 URL 和通知策略可能包含凭据，令牌只读取调度信息。
	if (input.session.automation) {
		return {
			...base,
			visibility: "definition" as const,
			retentionCount: task.retentionCount,
		};
	}
	return {
		...base,
		visibility: "definition" as const,
		scope: task.scope,
		payload: task.payload,
		payloadSchemaVersion: task.payloadSchemaVersion,
		protection: task.protection,
		policy: task.policy,
		trigger: task.trigger,
		triggerSchemaVersion: task.triggerSchemaVersion,
		retentionCount: task.retentionCount,
		transferredByUserId: task.transferredByUserId,
		transferredAt: task.transferredAt,
	};
}

export function projectTaskRunForSession(
	run: TaskRunRecord,
	input: { session: TaskVisibilitySession },
) {
	if (!hasTaskAccess(input.session, run.siteId, run.ownerUserIdSnapshot)) {
		return null;
	}
	const canViewLogs = canViewTaskLogs(run, input.session);
	const base = {
		id: run.id,
		scheduledTaskId: run.scheduledTaskId,
		scheduledTaskNameSnapshot: run.scheduledTaskNameSnapshot,
		type: run.type,
		category: run.category,
		status: run.status,
		siteId: run.siteId,
		siteKey: run.siteKey,
		scopeKind: run.scopeKind,
		trigger: run.trigger,
		ownerUserIdSnapshot: run.ownerUserIdSnapshot,
		createdByUserId: run.createdByUserId,
		skipReason: run.skipReason,
		blockReason: run.blockReason,
		runAfter: run.runAfter,
		createdAt: run.createdAt,
		startedAt: run.startedAt,
		finishedAt: run.finishedAt,
		updatedAt: run.updatedAt,
		canViewLogs,
	};
	if (!canViewLogs) {
		return {
			...base,
			visibility: "run_summary" as const,
		};
	}
	if (input.session.automation) {
		return {
			...base,
			visibility: "run_detail" as const,
			attempts: run.attempts,
			maxAttempts: run.maxAttempts,
		};
	}
	return {
		...base,
		visibility: "run_detail" as const,
		scope: run.scope,
		triggerSnapshot: run.triggerSnapshot,
		input: run.input,
		actionConfigSnapshot: run.actionConfigSnapshot,
		payloadSummary: run.payloadSummary,
		payload: run.payload,
		progress: run.progress,
		result: run.result,
		error: run.error,
		attempts: run.attempts,
		maxAttempts: run.maxAttempts,
		retryDelaySec: run.retryDelaySec,
		priority: run.priority,
		concurrencyKey: run.concurrencyKey,
		workerId: run.workerId,
		lockConflictWithRunId: run.lockConflictWithRunId,
		lockConflictWithTaskName: run.lockConflictWithTaskName,
	};
}

export function projectDeletedSnapshotForSession(
	snapshot: ScheduledTaskDeletedSnapshotRecord,
) {
	return {
		visibility: "deleted_snapshot" as const,
		id: snapshot.id,
		scheduledTaskId: snapshot.scheduledTaskId,
		deletedByUserId: snapshot.deletedByUserId,
		deletedAt: snapshot.deletedAt,
		deleteReason: snapshot.deleteReason,
		lastRunId: snapshot.lastRunId,
		lastStatus: snapshot.lastStatus,
		snapshot: {
			id: snapshot.snapshot.id,
			name: snapshot.snapshot.name,
			type: snapshot.snapshot.type,
			siteId: snapshot.snapshot.siteId,
			ownerUserId: snapshot.snapshot.ownerUserId,
		},
	};
}

import {
	and,
	asc,
	desc,
	eq,
	gt,
	isNull,
	notInArray,
	or,
	sql,
} from "drizzle-orm";
import type { AppTransaction, DatabaseExecutor } from "../../db/client";
import {
	adminBootstrapState,
	adminUsers,
	auditLogs,
	automationTokens,
	sites,
} from "../../db/schema";
import { AdminUsersRepository } from "../admin/admin-users-repository";
import { requireInitialAdmin, requirePermission } from "../admin/authorization";
import type { AuthenticatedAdminSession } from "../admin/session-service";
import { AppError } from "../shared/errors";

export type AgentGroup = "site_moderator" | "site_admin" | "admin";

export function invalidAgentScope() {
	return new AppError(
		400,
		"AGENT_SCOPE_INVALID",
		"请选择助手获准访问的站点或范围。",
	);
}

export function requireRiskConfirmation(acknowledgeRisk?: boolean) {
	if (acknowledgeRisk !== true) {
		throw new AppError(
			400,
			"AGENT_RISK_CONFIRMATION_REQUIRED",
			"请先确认助手的权限和影响范围。",
		);
	}
}

// 先锁助手行，再读用户组与站点。授权、签发和换发共用此顺序，防止并发写入绕过收权。
export async function lockAgent(
	tx: AppTransaction,
	mode: "share" | "no key update",
) {
	const [agent] = await tx
		.select({
			id: adminUsers.id,
			version: adminUsers.updatedAt,
			username: adminUsers.username,
			displayName: adminUsers.displayName,
			badge: adminUsers.agentBadge,
			email: adminUsers.agentEmail,
			avatarUrl: adminUsers.avatarUrl,
			website: adminUsers.website,
			status: adminUsers.status,
		})
		.from(adminUsers)
		.where(and(eq(adminUsers.isAgent, true), isNull(adminUsers.deletedAt)))
		.for(mode);
	if (!agent)
		throw new AppError(
			409,
			"AGENT_NOT_FOUND",
			"助手尚未初始化，请检查升级状态。",
		);
	const group = await new AdminUsersRepository(tx).getUserGroup(agent.id);
	const groupKey = group?.key;
	if (
		groupKey !== "admin" &&
		groupKey !== "site_admin" &&
		groupKey !== "site_moderator"
	) {
		throw new AppError(403, "AGENT_DISABLED", "助手的用户组无效。");
	}
	return { ...agent, groupKey } as const;
}

export async function effectiveAgentEmail(
	tx: AppTransaction,
	email: string | null,
) {
	if (email) return email;
	const [owner] = await tx
		.select({ email: adminUsers.email })
		.from(adminBootstrapState)
		.innerJoin(
			adminUsers,
			eq(adminUsers.id, adminBootstrapState.initialAdminUserId),
		)
		.where(and(eq(adminBootstrapState.id, 1), eq(adminUsers.isAgent, false)));
	return owner?.email ?? "";
}

export async function agentForUpdate(
	tx: AppTransaction,
	session?: AuthenticatedAdminSession,
	version?: string,
) {
	const agent = await lockAgent(tx, "no key update");
	if (session) {
		requirePermission(session, "users.update");
		if (session.user.id === agent.id) {
			throw new AppError(
				403,
				"ADMIN_PERMISSION_REQUIRED",
				"助手不能管理自己的授权或凭据。",
			);
		}
		if (agent.groupKey === "admin") requireInitialAdmin(session);
	}
	if (version !== undefined && version !== agent.version) {
		throw new AppError(
			409,
			"AGENT_CHANGED",
			"助手的资料、授权或令牌已变更。请刷新后重新确认。",
		);
	}
	return agent;
}

// 仅影响管理员确认内容的变更才推进版本，日常调用更新时间不影响正在编辑的表单。
export const nextAgentVersion = sql`greatest(clock_timestamp(), ${adminUsers.updatedAt} + interval '1 microsecond')`;

export function listAutomationTokens(db: DatabaseExecutor) {
	return db
		.select({
			id: automationTokens.id,
			name: automationTokens.name,
			siteKey: sites.siteKey,
			readOnly: automationTokens.readOnly,
			createdAt: automationTokens.createdAt,
			expiresAt: automationTokens.expiresAt,
			revokedAt: automationTokens.revokedAt,
			lastUsedAt: automationTokens.lastUsedAt,
		})
		.from(automationTokens)
		.innerJoin(adminUsers, eq(automationTokens.userId, adminUsers.id))
		.leftJoin(sites, eq(automationTokens.siteId, sites.id))
		.where(eq(adminUsers.isAgent, true))
		.orderBy(desc(automationTokens.createdAt), asc(automationTokens.id));
}

export async function readAgentPage(
	tx: AppTransaction,
	session: AuthenticatedAdminSession,
) {
	requirePermission(session, "users.read");
	const { id, status, ...profile } = await lockAgent(tx, "share");
	const canUpdate =
		session.user.id !== id && session.permissions.includes("users.update");
	const siteKeys =
		profile.groupKey === "admin"
			? []
			: await new AdminUsersRepository(tx).listUserSiteKeys(id);
	return {
		...profile,
		effectiveEmail: await effectiveAgentEmail(tx, profile.email),
		enabled: status === "active",
		siteKeys: siteKeys.sort(),
		sites: await tx
			.select({ siteKey: sites.siteKey, name: sites.name })
			.from(sites)
			.orderBy(asc(sites.id)),
		canManage:
			canUpdate && (profile.groupKey !== "admin" || session.isInitialAdmin),
		canGrantAdmin: canUpdate && session.isInitialAdmin,
		tokens: await listAutomationTokens(tx),
	};
}

export function updateAgentProfile(
	db: DatabaseExecutor,
	session: AuthenticatedAdminSession,
	input: {
		version: string;
		displayName: string;
		badge: string | null;
		email: string | null;
		website: string | null;
		avatarUrl: string | null;
	},
) {
	return db.transaction(async (tx) => {
		const agent = await agentForUpdate(tx, session, input.version);
		await tx
			.update(adminUsers)
			.set({
				displayName: input.displayName,
				agentBadge: input.badge,
				agentEmail: input.email,
				website: input.website,
				avatarUrl: input.avatarUrl,
				updatedAt: nextAgentVersion,
			})
			.where(eq(adminUsers.id, agent.id));
		await tx.insert(auditLogs).values({
			actorType: "admin_user",
			actorId: String(session.user.id),
			action: "agent.profile_updated",
			targetType: "admin_user",
			targetId: String(agent.id),
		});
		return readAgentPage(tx, session);
	});
}

export function updateAgentAccess(
	db: DatabaseExecutor,
	session: AuthenticatedAdminSession,
	input: {
		version: string;
		enabled: boolean;
		groupKey: AgentGroup;
		siteKeys: string[];
		acknowledgeRisk?: boolean;
	},
) {
	return db.transaction(async (tx) => {
		const agent = await agentForUpdate(tx, session, input.version);
		if (input.groupKey === "admin") {
			requireInitialAdmin(session);
			if (input.siteKeys.length) throw invalidAgentScope();
		}
		requireRiskConfirmation(input.acknowledgeRisk);
		const users = new AdminUsersRepository(tx);
		const group = await users.getGroupByKey(input.groupKey);
		const siteIds = (await users.listSiteIdsByKeys(input.siteKeys)).map(
			(site) => site.id,
		);
		if (!group || siteIds.length !== input.siteKeys.length)
			throw invalidAgentScope();
		await tx
			.update(adminUsers)
			.set({
				status: input.enabled ? "active" : "disabled",
				updatedAt: nextAgentVersion,
			})
			.where(eq(adminUsers.id, agent.id));
		await users.setUserGroup({ userId: agent.id, groupId: group.id });
		await users.replaceUserSiteAccess({
			userId: agent.id,
			siteIds,
			createdByUserId: session.user.id,
		});
		// 重新启用或重新授予站点时，曾失效的密钥也不能复活。
		const revoked =
			input.enabled && input.groupKey === "admin"
				? []
				: await tx
						.update(automationTokens)
						.set({ revokedAt: sql`clock_timestamp()` })
						.where(
							and(
								eq(automationTokens.userId, agent.id),
								isNull(automationTokens.revokedAt),
								gt(automationTokens.expiresAt, sql`clock_timestamp()`),
								input.enabled
									? or(
											isNull(automationTokens.siteId),
											notInArray(automationTokens.siteId, siteIds),
										)
									: undefined,
							),
						)
						.returning({ id: automationTokens.id });
		await tx.insert(auditLogs).values({
			actorType: "admin_user",
			actorId: String(session.user.id),
			action: "agent.access_updated",
			targetType: "admin_user",
			targetId: String(agent.id),
			payloadJson: JSON.stringify({
				enabled: input.enabled,
				previousGroup: agent.groupKey,
				groupKey: input.groupKey,
				siteKeys: input.siteKeys,
				revokedTokenIds: revoked.map((token) => token.id),
			}),
		});
		return readAgentPage(tx, session);
	});
}

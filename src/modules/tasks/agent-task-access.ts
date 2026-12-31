import { and, eq, inArray } from "drizzle-orm";
import type { DatabaseExecutor } from "../../db/client";
import {
	adminGroups,
	adminUserGroups,
	adminUsers,
	adminUserSiteAccess,
	sites,
} from "../../db/schema";
import { permissionsForGroup } from "../admin/permissions";
import { createBuiltInTaskTypeRegistry } from "./built-in-task-types";
import { isRecord } from "./protected-task-policy";

const registry = createBuiltInTaskTypeRegistry();

export function matchesTaskSite(
	type: string,
	siteId: number,
	siteKey: string | null,
	payload: unknown,
): boolean {
	if (!siteKey || !isRecord(payload)) return false;
	if (payload.siteId !== undefined && payload.siteId !== siteId) return false;
	if (type === "waf_sync" && payload.siteKey === undefined)
		return payload.siteId === siteId;
	return payload.siteKey === siteKey;
}

// 调度和队列领取可能晚于授权变更。按助手当前身份检查，不保存或重放签发时的令牌。
export async function agentMayExecuteTask(
	db: DatabaseExecutor,
	input: {
		ownerUserId: number | null;
		manualUserId?: number | null;
		type: string;
		siteId: number | null;
		payload: unknown;
	},
): Promise<boolean> {
	const ids = [input.ownerUserId, input.manualUserId].filter(
		(value): value is number => typeof value === "number",
	);
	if (!ids.length) return true;
	const [agent] = await db
		.select({
			id: adminUsers.id,
			status: adminUsers.status,
			deletedAt: adminUsers.deletedAt,
			groupKey: adminGroups.key,
			siteKey: sites.siteKey,
			grant: adminUserSiteAccess.siteId,
		})
		.from(adminUsers)
		.leftJoin(adminUserGroups, eq(adminUserGroups.userId, adminUsers.id))
		.leftJoin(adminGroups, eq(adminGroups.id, adminUserGroups.groupId))
		.leftJoin(sites, eq(sites.id, input.siteId ?? 0))
		.leftJoin(
			adminUserSiteAccess,
			and(
				eq(adminUserSiteAccess.userId, adminUsers.id),
				eq(adminUserSiteAccess.siteId, sites.id),
			),
		)
		.where(and(eq(adminUsers.isAgent, true), inArray(adminUsers.id, ids)));
	if (!agent) return true;
	if (agent.status !== "active" || agent.deletedAt) return false;
	const definition = registry.get(input.type);
	if (
		!definition ||
		(agent.groupKey !== "admin" && agent.groupKey !== "site_admin")
	)
		return false;
	const operation = input.manualUserId === agent.id ? "run" : "create";
	if (
		!permissionsForGroup(agent.groupKey).includes(
			definition.permissions[operation],
		)
	)
		return false;
	if (definition.scope !== "site") return agent.groupKey === "admin";
	return Boolean(
		input.siteId &&
			(agent.groupKey === "admin" || agent.grant) &&
			matchesTaskSite(input.type, input.siteId, agent.siteKey, input.payload),
	);
}

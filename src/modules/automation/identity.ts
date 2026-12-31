import { eq, sql } from "drizzle-orm";
import type { DatabaseExecutor } from "../../db/client";
import { adminUsers, sites } from "../../db/schema";
import { AdminUsersRepository } from "../admin/admin-users-repository";
import { systemGroups } from "../admin/permissions";

export const AGENT_USERNAME = "assistant";
export const AGENT_INTERNAL_EMAIL = "system:assistant";

/** 仅首次创建分配默认权限，重启和恢复时保留站长已经保存的设置。 */
export async function ensureAgentIdentity(db: DatabaseExecutor) {
	return db.transaction(async (tx) => {
		await tx.execute(sql`select pg_advisory_xact_lock(174007, 5)`);
		const [existing] = await tx
			.select()
			.from(adminUsers)
			.where(eq(adminUsers.username, AGENT_USERNAME))
			.limit(1);
		if (existing) {
			if (!existing.isAgent) throw new Error("AGENT_USERNAME_CONFLICT");
			return existing;
		}

		const repository = new AdminUsersRepository(tx);
		const moderator = systemGroups.find(
			(group) => group.key === "site_moderator",
		);
		if (!moderator) throw new Error("ADMIN_GROUP_NOT_FOUND");
		const group =
			(await repository.getGroupByKey(moderator.key)) ??
			(await repository.upsertSystemGroup(moderator));
		if (!group) throw new Error("ADMIN_GROUP_NOT_FOUND");

		// 继承邮箱只在投递时解析。登录邮箱和口令列保留不可用于认证的内部值。
		const [agent] = await tx
			.insert(adminUsers)
			.values({
				username: AGENT_USERNAME,
				email: AGENT_INTERNAL_EMAIL,
				passwordHash: "system:disabled",
				isAgent: true,
				displayName: "小助手",
				agentBadge: "助手",
			})
			.returning();
		if (!agent) throw new Error("AGENT_INITIALIZATION_FAILED");
		await repository.setUserGroup({ userId: agent.id, groupId: group.id });
		const available = await tx.select({ id: sites.id }).from(sites).limit(2);
		if (available.length === 1 && available[0]) {
			await repository.replaceUserSiteAccess({
				userId: agent.id,
				siteIds: [available[0].id],
			});
		}
		return agent;
	});
}

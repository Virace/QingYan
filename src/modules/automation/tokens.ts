import { randomBytes, randomUUID } from "node:crypto";
import { and, desc, eq, gt, isNull, sql } from "drizzle-orm";
import type { AppDatabase, AppTransaction } from "../../db/client";
import {
	adminGroups,
	adminUserGroups,
	adminUserSiteAccess,
	adminUsers,
	auditLogs,
	automationTokens,
	sites,
} from "../../db/schema";
import { hashKey } from "../../db/values";
import { isAdminGroupKey, permissionsForGroup } from "../admin/permissions";
import { AppError } from "../shared/errors";

export type AutomationIdentity = Pick<
	typeof automationTokens.$inferSelect,
	"id" | "userId" | "siteId" | "allowReply"
>;

// 账号、角色和站点授权与本次操作共用事务，收权后下次请求立即生效。
async function accountPermissions(
	tx: AppTransaction,
	userId: number,
	siteId: number,
) {
	const [account] = await tx
		.select({ group: adminGroups.key })
		.from(adminUsers)
		.innerJoin(adminUserGroups, eq(adminUsers.id, adminUserGroups.userId))
		.innerJoin(adminGroups, eq(adminUserGroups.groupId, adminGroups.id))
		.where(
			and(
				eq(adminUsers.id, userId),
				eq(adminUsers.status, "active"),
				isNull(adminUsers.deletedAt),
				eq(adminUsers.passwordChangeRequired, false),
			),
		)
		.for("share");
	if (!account || !isAdminGroupKey(account.group)) return [];
	if (account.group !== "admin") {
		const [access] = await tx
			.select({ id: adminUserSiteAccess.id })
			.from(adminUserSiteAccess)
			.where(
				and(
					eq(adminUserSiteAccess.userId, userId),
					eq(adminUserSiteAccess.siteId, siteId),
				),
			)
			.for("share");
		if (!access) return [];
	}
	return permissionsForGroup(account.group);
}

export async function createAutomationToken(
	db: AppDatabase,
	input: {
		siteKey: string;
		username: string;
		name: string;
		days: number;
		allowReply: boolean;
	},
) {
	if (
		!input.name.trim() ||
		input.name.length > 80 ||
		!Number.isInteger(input.days) ||
		input.days < 1 ||
		input.days > 365
	)
		throw new Error("请指定 1 到 80 个字符的令牌名称和 1 到 365 天的有效期。");
	return db.transaction(async (tx) => {
		const [site] = await tx
			.select({ id: sites.id })
			.from(sites)
			.where(eq(sites.siteKey, input.siteKey));
		const [user] = await tx
			.select({ id: adminUsers.id })
			.from(adminUsers)
			.where(eq(adminUsers.username, input.username));
		if (!site || !user) throw new Error("站点或后台用户不存在。");
		const permissions = await accountPermissions(tx, user.id, site.id);
		if (
			!permissions.includes("comments.read") ||
			(input.allowReply && !permissions.includes("comments.reply"))
		)
			throw new Error("账号不可用或没有目标站点所需权限。");
		const token = `qy_at_${randomBytes(32).toString("base64url")}`;
		const id = randomUUID();
		const expiresAt = new Date(
			Date.now() + input.days * 86_400_000,
		).toISOString();
		await tx.insert(automationTokens).values({
			id,
			name: input.name.trim(),
			userId: user.id,
			siteId: site.id,
			tokenHash: hashKey(token),
			allowReply: input.allowReply,
			expiresAt,
		});
		await tx.insert(auditLogs).values({
			siteId: site.id,
			actorType: "cli",
			action: "automation.created",
			targetType: "automation",
			targetId: id,
			payloadJson: JSON.stringify({
				userId: user.id,
				allowReply: input.allowReply,
				expiresAt,
			}),
		});
		return { id, expiresAt, token };
	});
}

export function listAutomationTokens(db: AppDatabase) {
	return db
		.select({
			id: automationTokens.id,
			name: automationTokens.name,
			siteKey: sites.siteKey,
			username: adminUsers.username,
			allowReply: automationTokens.allowReply,
			expiresAt: automationTokens.expiresAt,
			revokedAt: automationTokens.revokedAt,
		})
		.from(automationTokens)
		.innerJoin(sites, eq(sites.id, automationTokens.siteId))
		.innerJoin(adminUsers, eq(adminUsers.id, automationTokens.userId))
		.orderBy(desc(automationTokens.createdAt));
}

export async function revokeAutomationToken(db: AppDatabase, id: string) {
	await db.transaction(async (tx) => {
		const [token] = await tx
			.update(automationTokens)
			.set({ revokedAt: sql`CURRENT_TIMESTAMP` })
			.where(
				and(eq(automationTokens.id, id), isNull(automationTokens.revokedAt)),
			)
			.returning({ siteId: automationTokens.siteId });
		if (!token) throw new Error("令牌不存在或已撤销。");
		await tx.insert(auditLogs).values({
			siteId: token.siteId,
			actorType: "cli",
			action: "automation.revoked",
			targetType: "automation",
			targetId: id,
		});
	});
}

export async function authenticateAutomation(
	tx: AppTransaction,
	authorization?: string,
) {
	const secret = /^Bearer (qy_at_[\w-]{43})$/i.exec(authorization ?? "")?.[1];
	const [token] = secret
		? await tx
				.select({
					id: automationTokens.id,
					siteId: automationTokens.siteId,
					userId: automationTokens.userId,
					allowReply: automationTokens.allowReply,
				})
				.from(automationTokens)
				.where(
					and(
						eq(automationTokens.tokenHash, hashKey(secret)),
						isNull(automationTokens.revokedAt),
						gt(automationTokens.expiresAt, sql`CURRENT_TIMESTAMP`),
					),
				)
				.for("share")
		: [];
	if (!token)
		throw new AppError(
			401,
			"AUTOMATION_AUTH_REQUIRED",
			"需要有效的自动化令牌。",
		);
	const permissions = await accountPermissions(tx, token.userId, token.siteId);
	return {
		...token,
		allowRead: permissions.includes("comments.read"),
		allowReply: token.allowReply && permissions.includes("comments.reply"),
	};
}

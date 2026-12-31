import { randomBytes, randomUUID } from "node:crypto";
import { and, eq, gt, isNull, sql } from "drizzle-orm";
import type { AppTransaction, DatabaseExecutor } from "../../db/client";
import {
	adminUserSiteAccess,
	adminUsers,
	auditLogs,
	automationTokens,
	sites,
} from "../../db/schema";
import { hashKey } from "../../db/values";
import type { AuthenticatedAdminSession } from "../admin/session-service";
import { AppError } from "../shared/errors";
import {
	type AgentGroup,
	agentForUpdate,
	effectiveAgentEmail,
	invalidAgentScope,
	lockAgent,
	nextAgentVersion,
	requireRiskConfirmation,
} from "./management";

export { listAutomationTokens } from "./management";

export type AutomationIdentity = Pick<
	typeof automationTokens.$inferSelect,
	"id" | "userId" | "siteId" | "name" | "readOnly" | "expiresAt"
> & {
	groupKey: AgentGroup;
	username: string;
	displayName: string;
	email: string;
	website: string | null;
	avatarUrl: string | null;
	badge: string | null;
};

type TokenOperator = { session: AuthenticatedAdminSession; version: string };
type TokenOptions = { days?: number; acknowledgeRisk?: boolean };
type NewToken = { siteKey: string | null; name: string; readOnly: boolean };
type Agent = Awaited<ReturnType<typeof lockAgent>>;

// Drizzle 的查询异常可能带绑定参数，不能让令牌摘要进入通用错误日志。
function credentialStorageError(): never {
	throw new AppError(
		500,
		"AGENT_CREDENTIAL_STORAGE_ERROR",
		"无法读写助手凭据，请检查数据库状态。",
	);
}

function assertEnabled(agent: Agent) {
	if (agent.status !== "active") {
		throw new AppError(403, "AGENT_DISABLED", "助手已停用。");
	}
}

async function hasScope(
	tx: AppTransaction,
	agent: Agent,
	siteId: number | null,
) {
	if (agent.groupKey === "admin") return true;
	if (siteId === null) return false;
	const [grant] = await tx
		.select({ id: adminUserSiteAccess.id })
		.from(adminUserSiteAccess)
		.where(
			and(
				eq(adminUserSiteAccess.userId, agent.id),
				eq(adminUserSiteAccess.siteId, siteId),
			),
		);
	return Boolean(grant);
}

async function newTokenScope(tx: AppTransaction, input: NewToken) {
	const name = input.name.trim();
	if (!name || name.length > 80 || name.includes("\0")) {
		throw new AppError(400, "INVALID_REQUEST", "令牌名称需要 1 到 80 个字符。");
	}
	const { siteKey, readOnly } = input;
	if (siteKey === null) return { name, readOnly, siteId: null };
	const [site] = await tx
		.select({ id: sites.id })
		.from(sites)
		.where(eq(sites.siteKey, siteKey));
	if (!site) throw invalidAgentScope();
	return { name, readOnly, siteId: site.id };
}

// 原令牌与新令牌在同一事务中切换；中途失败时回滚撤销。
async function invalidateToken(
	tx: AppTransaction,
	userId: number,
	id: string,
	rotating: boolean,
) {
	const [token] = await tx
		.update(automationTokens)
		.set({ revokedAt: sql`clock_timestamp()` })
		.where(
			and(
				eq(automationTokens.id, id),
				eq(automationTokens.userId, userId),
				isNull(automationTokens.revokedAt),
				rotating
					? gt(automationTokens.expiresAt, sql`clock_timestamp()`)
					: undefined,
			),
		)
		.returning({
			siteId: automationTokens.siteId,
			name: automationTokens.name,
			readOnly: automationTokens.readOnly,
		});
	if (!token) {
		throw new AppError(
			409,
			"AGENT_TOKEN_INVALID",
			"令牌不存在或已失效，请刷新后检查。",
		);
	}
	return token;
}

async function recordTokenChange(
	tx: AppTransaction,
	userId: number,
	session: AuthenticatedAdminSession | undefined,
	action: "automation.created" | "automation.rotated" | "automation.revoked",
	id: string,
	siteId: number | null,
	details: Record<string, unknown> = {},
) {
	await tx
		.update(adminUsers)
		.set({ updatedAt: nextAgentVersion })
		.where(eq(adminUsers.id, userId));
	await tx.insert(auditLogs).values({
		actorType: session ? "admin_user" : "cli",
		actorId: session ? String(session.user.id) : null,
		siteId,
		action,
		targetType: "automation",
		targetId: id,
		payloadJson: JSON.stringify({ userId, ...details }),
	});
}

function issueToken(
	db: DatabaseExecutor,
	source: NewToken | { id: string },
	options: TokenOptions,
	operator?: TokenOperator,
) {
	const days = options.days ?? 30;
	if (!Number.isInteger(days) || days < 1 || days > 365) {
		throw new AppError(
			400,
			"INVALID_REQUEST",
			"有效期必须为 1 到 365 天的整数。",
		);
	}
	return db.transaction(async (tx) => {
		const agent = await agentForUpdate(
			tx,
			operator?.session,
			operator?.version,
		);
		assertEnabled(agent);
		requireRiskConfirmation(options.acknowledgeRisk);
		const scope =
			"id" in source
				? await invalidateToken(tx, agent.id, source.id, true)
				: await newTokenScope(tx, source);
		if (!(await hasScope(tx, agent, scope.siteId))) throw invalidAgentScope();
		const token = `qy_at_${randomBytes(32).toString("base64url")}`;
		const id = randomUUID();
		const [issued] = await tx
			.insert(automationTokens)
			.values({
				id,
				...scope,
				userId: agent.id,
				tokenHash: hashKey(token),
				createdAt: sql`statement_timestamp()`,
				expiresAt: sql`statement_timestamp() + ${days} * interval '1 day'`,
			})
			.returning({ expiresAt: automationTokens.expiresAt })
			.catch(credentialStorageError);
		if (!issued)
			throw new AppError(500, "AGENT_TOKEN_FAILED", "令牌签发失败。");
		await recordTokenChange(
			tx,
			agent.id,
			operator?.session,
			"id" in source ? "automation.rotated" : "automation.created",
			id,
			scope.siteId,
			{
				readOnly: scope.readOnly,
				expiresAt: issued.expiresAt,
				previousTokenId: "id" in source ? source.id : undefined,
			},
		);
		return { id, expiresAt: issued.expiresAt, token };
	});
}

export function createAutomationToken(
	db: DatabaseExecutor,
	input: NewToken & TokenOptions,
	operator?: TokenOperator,
) {
	return issueToken(
		db,
		{ siteKey: input.siteKey, name: input.name, readOnly: input.readOnly },
		input,
		operator,
	);
}

export function rotateAutomationToken(
	db: DatabaseExecutor,
	id: string,
	input: TokenOptions,
	operator?: TokenOperator,
) {
	return issueToken(db, { id }, input, operator);
}

export function revokeAutomationToken(
	db: DatabaseExecutor,
	id: string,
	session?: AuthenticatedAdminSession,
) {
	return db.transaction(async (tx) => {
		const agent = await agentForUpdate(tx, session);
		const token = await invalidateToken(tx, agent.id, id, false);
		await recordTokenChange(
			tx,
			agent.id,
			session,
			"automation.revoked",
			id,
			token.siteId,
		);
	});
}

function invalidCredential() {
	return new AppError(
		401,
		"AUTOMATION_AUTH_REQUIRED",
		"需要有效的自动化令牌。",
	);
}

export async function authenticateAutomation(
	db: DatabaseExecutor,
	authorization?: string,
	{ touch = true } = {},
): Promise<AutomationIdentity> {
	const secret = /^Bearer (qy_at_[\w-]{43})$/i.exec(authorization ?? "")?.[1];
	if (!secret) throw invalidCredential();
	const valid = and(
		eq(automationTokens.tokenHash, hashKey(secret)),
		isNull(automationTokens.revokedAt),
		gt(automationTokens.expiresAt, sql`clock_timestamp()`),
	);
	return db.transaction(async (tx) => {
		// 无效密钥无需持有助手锁。锁定助手后再核对一次凭据，避免与换发、收权相互等待。
		const [candidate] = await tx
			.select({ userId: automationTokens.userId })
			.from(automationTokens)
			.innerJoin(adminUsers, eq(automationTokens.userId, adminUsers.id))
			.where(and(valid, eq(adminUsers.isAgent, true)))
			.catch(credentialStorageError);
		if (!candidate) throw invalidCredential();
		const agent = await lockAgent(tx, "share");
		const [token] = await tx
			.select({
				id: automationTokens.id,
				userId: automationTokens.userId,
				siteId: automationTokens.siteId,
				name: automationTokens.name,
				readOnly: automationTokens.readOnly,
				expiresAt: automationTokens.expiresAt,
			})
			.from(automationTokens)
			.where(and(valid, eq(automationTokens.userId, agent.id)))
			.for(touch ? "no key update" : "share")
			.catch(credentialStorageError);
		if (!token) throw invalidCredential();
		assertEnabled(agent);
		if (!(await hasScope(tx, agent, token.siteId))) {
			throw new AppError(
				403,
				"AUTOMATION_SCOPE_REQUIRED",
				"助手没有该范围的授权。",
			);
		}
		if (touch) {
			await tx
				.update(automationTokens)
				.set({ lastUsedAt: sql`clock_timestamp()` })
				.where(eq(automationTokens.id, token.id));
		}
		return {
			...token,
			groupKey: agent.groupKey,
			username: agent.username,
			displayName: agent.displayName,
			email: await effectiveAgentEmail(tx, agent.email),
			website: agent.website,
			avatarUrl: agent.avatarUrl,
			badge: agent.badge,
		};
	});
}

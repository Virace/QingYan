import type { FastifyPluginAsync, FastifyRequest } from "fastify";
import { z } from "zod";
import { requirePermission } from "../admin/authorization";
import { AdminRepository } from "../admin/repository";
import { AdminSessionService } from "../admin/session-service";
import { toValidationFields } from "../admin/validation-fields";
import { AppError, ValidationFailedError } from "../shared/errors";
import { isSafeHttpUrl } from "../shared/url-policy";
import {
	listAutomationTokens,
	readAgentPage,
	updateAgentAccess,
	updateAgentProfile,
} from "./management";
import {
	createAutomationToken,
	revokeAutomationToken,
	rotateAutomationToken,
} from "./tokens";

const text = z
	.string()
	.trim()
	.min(1)
	.refine((value) => !value.includes("\0"), "不能包含空字符。");
const address = text
	.max(2048)
	.refine((value) => {
		if (!isSafeHttpUrl(value)) return false;
		const url = new URL(value);
		return !url.username && !url.password;
	}, "请填写不含用户名和密码的 HTTP 或 HTTPS 地址。")
	.nullable();
const profileSchema = z.strictObject({
	version: text,
	displayName: text.max(80),
	badge: text.max(20).nullable(),
	avatarUrl: address,
	website: address,
	email: text.max(254).pipe(z.email()).nullable(),
});
const accessSchema = z.strictObject({
	version: text,
	enabled: z.boolean(),
	groupKey: z.enum(["site_moderator", "site_admin", "admin"]),
	siteKeys: z.array(text),
	acknowledgeRisk: z.boolean().optional(),
});
const rotationSchema = z.strictObject({
	version: text,
	days: z.number().int().min(1).max(365).default(30),
	acknowledgeRisk: z.boolean().optional(),
});
const issuanceSchema = rotationSchema.extend({
	name: text.max(80),
	siteKey: text.nullable(),
	readOnly: z.boolean().default(true),
});

function body<T>(schema: z.ZodType<T>, source: unknown) {
	const parsed = schema.safeParse(source);
	if (!parsed.success)
		throw new ValidationFailedError(
			toValidationFields(parsed.error.issues, source),
		);
	return parsed.data;
}

function tokenId(params: unknown) {
	const parsed = z.object({ id: z.uuid() }).safeParse(params);
	if (!parsed.success)
		throw new AppError(404, "AGENT_TOKEN_INVALID", "令牌不存在。");
	return parsed.data.id;
}

export const agentAdminRoutes: FastifyPluginAsync = async (fastify) => {
	const sessions = new AdminSessionService(
		fastify.config,
		fastify.security,
		new AdminRepository(fastify.db),
		fastify.adminBootstrap,
		fastify.siteRegistry,
	);
	fastify.addHook("onRequest", async (_request, reply) => {
		reply.header("Cache-Control", "no-store");
	});
	async function human(
		request: FastifyRequest,
		permission: "users.read" | "users.update",
	) {
		const session = await sessions.requireSession(request);
		requirePermission(session, permission);
		return session;
	}

	fastify.get("/", async (request) => {
		const session = await human(request, "users.read");
		return fastify.db.transaction((tx) => readAgentPage(tx, session));
	});

	fastify.patch("/profile", async (request) => {
		const session = await human(request, "users.update");
		return updateAgentProfile(
			fastify.db,
			session,
			body(profileSchema, request.body),
		);
	});

	fastify.patch("/access", async (request) => {
		const session = await human(request, "users.update");
		return updateAgentAccess(
			fastify.db,
			session,
			body(accessSchema, request.body),
		);
	});

	fastify.get("/tokens", async (request) => {
		await human(request, "users.read");
		return { tokens: await listAutomationTokens(fastify.db) };
	});

	fastify.post("/tokens", async (request) => {
		const session = await human(request, "users.update");
		const { version, ...options } = body(issuanceSchema, request.body);
		return createAutomationToken(fastify.db, options, { session, version });
	});

	fastify.post("/tokens/:id/rotate", async (request) => {
		const session = await human(request, "users.update");
		const { version, ...options } = body(rotationSchema, request.body);
		return rotateAutomationToken(fastify.db, tokenId(request.params), options, {
			session,
			version,
		});
	});

	fastify.delete("/tokens/:id", async (request) => {
		const session = await human(request, "users.update");
		await revokeAutomationToken(fastify.db, tokenId(request.params), session);
		return { ok: true };
	});
};

import type { FastifyPluginAsync, FastifyRequest } from "fastify";
import { z } from "zod";
import type { AppTransaction } from "../../db/client";
import { auditLogs } from "../../db/schema";
import { AdminManagementService } from "../admin/management-service";
import { permissionsForAutomation } from "../admin/permissions";
import { AdminRepository } from "../admin/repository";
import { AppError, InvalidRequestError } from "../shared/errors";
import { commentInputLimitHardCaps } from "../shared/site-settings-defaults";
import { automationBusinessRoutes } from "./business-routes";
import {
	commentId,
	getAutomationComment,
	listAutomationComments,
	listQuery,
	version,
} from "./comments";
import { type AutomationIdentity, authenticateAutomation } from "./tokens";

const replyInput = z.strictObject({
	content: z.strictObject({
		raw: z
			.string()
			.max(commentInputLimitHardCaps.contentMaxLength)
			.refine((value) => value.trim().length > 0 && !value.includes("\0")),
	}),
	expectedUpdatedAt: version,
});

const siteSelector = z.object({ siteKey: z.string().min(1).optional() });

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
	const result = schema.safeParse(value);
	if (!result.success) throw new InvalidRequestError();
	return result.data;
}

export const automationRoutes: FastifyPluginAsync = async (fastify) => {
	fastify.addHook("onRequest", async (_, reply) => {
		reply.header("Cache-Control", "no-store");
	});
	await fastify.register(automationBusinessRoutes);

	async function authorized<T>(
		request: FastifyRequest,
		action: "list" | "read" | "reply",
		targetId: string | undefined,
		handle: (
			tx: AppTransaction,
			token: AutomationIdentity & { siteId: number },
		) => Promise<T>,
	) {
		const result = await fastify.db.transaction(async (tx) => {
			const token = await authenticateAutomation(
				tx,
				request.headers.authorization,
			);
			const scope = parse(siteSelector, request.query);
			const selected = fastify.siteRegistry.getRegisteredSite(scope.siteKey);
			const siteId = token.siteId ?? selected?.id;
			const audit = (outcome: string) =>
				tx.insert(auditLogs).values({
					siteId,
					actorType: "automation",
					actorId: String(token.userId),
					action: `automation.comments.${action}`,
					targetType: "comment",
					targetId,
					payloadJson: JSON.stringify({ credentialId: token.id, outcome }),
				});
			try {
				if (!siteId || (scope.siteKey && selected?.id !== siteId)) {
					throw new AppError(
						403,
						"AUTOMATION_SCOPE_REQUIRED",
						"请指定令牌授权范围内的站点。",
					);
				}
				const permissions = permissionsForAutomation(
					token.groupKey,
					token.siteId,
				);
				if (
					!permissions.includes("comments.read") ||
					(action === "reply" &&
						(token.readOnly || !permissions.includes("comments.reply")))
				)
					throw new AppError(
						403,
						"AUTOMATION_PERMISSION_REQUIRED",
						"当前令牌或账号没有所需权限。",
					);
				// 业务回滚时保留拒绝原因，成功回复与审计一并提交。
				const data = await tx.transaction((inner) =>
					handle(inner, { ...token, siteId }),
				);
				await audit("success");
				return { data };
			} catch (error) {
				if (!(error instanceof AppError)) throw error;
				await audit(error.code);
				return { error };
			}
		});
		if (result.error) throw result.error;
		return result.data;
	}

	fastify.get("/comments", async (request) =>
		authorized(request, "list", undefined, (tx, token) =>
			listAutomationComments(tx, token.siteId, parse(listQuery, request.query)),
		),
	);

	fastify.get<{ Params: { id: string } }>("/comments/:id", async (request) => {
		const id = parse(commentId, request.params.id);
		return authorized(request, "read", id, (tx, token) =>
			getAutomationComment(tx, token.siteId, id),
		);
	});

	fastify.post<{ Params: { id: string } }>(
		"/comments/:id/reply",
		async (request) => {
			const id = parse(commentId, request.params.id);
			return authorized(request, "reply", id, async (tx, token) => {
				const body = parse(replyInput, request.body);
				const key = parse(
					z.string().regex(/^[!-~]{1,128}$/),
					request.headers["idempotency-key"],
				);
				const service = new AdminManagementService(
					fastify.security,
					fastify.siteRegistry,
					new AdminRepository(tx),
				);
				const { comment, replayed } = await service.replyToComment(id, {
					actorUserId: token.userId,
					requestId: request.context?.requestId,
					contentRaw: body.content.raw,
					idempotencyKey: key,
					automation: {
						tokenId: token.id,
						siteId: token.siteId,
						expectedUpdatedAt: body.expectedUpdatedAt,
					},
				});
				return {
					comment: { id: comment.id, status: comment.status },
					replayed,
				};
			});
		},
	);
};

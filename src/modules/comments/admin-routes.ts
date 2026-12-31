import type { FastifyPluginAsync, FastifyRequest } from "fastify";
import { z } from "zod";

import {
	AppError,
	InvalidRequestError,
	ResourceNotFoundError,
} from "../shared/errors";
import { AdminManagementService } from "../admin/management-service";
import { AdminRepository } from "../admin/repository";
import {
	requirePermission,
	requireSiteAccess,
	requireSiteIdAccess,
} from "../admin/authorization";
import type { AdminPermission } from "../admin/permissions";
import {
	adminCommentBulkMetadataRefreshBodySchema,
	adminCommentBulkTrashBodySchema,
	adminCommentBulkUpdateBodySchema,
	adminCommentClearTrashBodySchema,
	adminCommentParamsSchema,
	adminCommentPatchBodySchema,
	adminCommentReplyBodySchema,
	adminCommentReplyKeySchema,
	adminCommentsQuerySchema,
} from "../admin/schemas";
import { type AdminActor, AdminSessionService } from "../admin/session-service";
import { commentId, version } from "../automation/comments";
import { authenticateAutomation } from "../automation/tokens";
import { CommentEmailDeliveryRepository } from "../notifications/comment-email-delivery-repository";
import { projectCommentEmailDelivery } from "../notifications/comment-email-delivery-status";

const agentParams = z.object({ commentId });
const singleVersion = z.strictObject({ expectedUpdatedAt: version });
const agentPatch = singleVersion.extend(adminCommentPatchBodySchema.shape);
const targetList = z
	.array(z.strictObject({ id: commentId, expectedUpdatedAt: version }))
	.min(1)
	.max(100)
	.refine((list) => new Set(list.map((item) => item.id)).size === list.length);
const agentBatch = z.strictObject({ targets: targetList });
const agentBulkUpdate = agentBatch.extend({
	patch: adminCommentPatchBodySchema.strict(),
});
const agentClear = adminCommentClearTrashBodySchema
	.required()
	.extend({ targets: targetList })
	.strict();
const agentReply = adminCommentReplyBodySchema
	.extend({
		content: adminCommentReplyBodySchema.shape.content.strict(),
		expectedUpdatedAt: version,
	})
	.strict();

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
	const result = schema.safeParse(value);
	if (!result.success)
		throw new InvalidRequestError({ issues: result.error.issues });
	return result.data;
}

function batch<T>(
	schema: z.ZodType<T>,
	session: AdminActor,
	body: unknown,
	automationSchema: z.ZodType<z.infer<typeof agentBatch>> = agentBatch,
) {
	const frozen = session.automation ? parse(automationSchema, body) : undefined;
	const data = parse(
		schema,
		frozen
			? { ...frozen, commentIds: frozen.targets.map(({ id }) => id) }
			: body,
	);
	return { ...data, targets: frozen?.targets };
}

function targetId(session: AdminActor, request: FastifyRequest) {
	return parse(
		session.automation ? agentParams : adminCommentParamsSchema,
		request.params,
	).commentId;
}

function single(session: AdminActor, request: FastifyRequest) {
	const id = targetId(session, request);
	const schema = request.method === "PATCH" ? agentPatch : singleVersion;
	return {
		id,
		commentIds: [id],
		targets: session.automation
			? [
					{
						id,
						expectedUpdatedAt: parse(schema, request.body).expectedUpdatedAt,
					},
				]
			: undefined,
	};
}

type CommentSelection = {
	commentIds: string[];
	targets?: z.infer<typeof targetList>;
	siteId?: number;
};

export const commentsAdminRoutes: FastifyPluginAsync = async (fastify) => {
	const repository = new AdminRepository(fastify.db);
	const sessionService = new AdminSessionService(
		fastify.config,
		fastify.security,
		repository,
		fastify.adminBootstrap,
	);
	const createService = (repo: AdminRepository) =>
		new AdminManagementService(fastify.security, fastify.siteRegistry, repo);
	const service = createService(repository);

	async function authorizedWrite<T>(
		session: AdminActor,
		request: FastifyRequest,
		run: (
			service: AdminManagementService,
			repository: AdminRepository,
		) => Promise<T>,
	) {
		const credential = session.automation;
		if (!credential) return run(service, repository);
		return fastify.db.transaction(async (tx) => {
			// 按助手、令牌、评论的顺序持锁，收权和换发不能插入检查与落库之间。
			const token = await authenticateAutomation(
				tx,
				request.headers.authorization,
				{ touch: false },
			);
			if (
				token.id !== credential.tokenId ||
				token.userId !== session.user.id ||
				token.siteId !== credential.siteId ||
				token.groupKey !== session.groupKey ||
				token.readOnly
			)
				throw new AppError(
					403,
					"AUTOMATION_PERMISSION_REQUIRED",
					"助手授权已变化，请重新检查权限。",
				);
			const txRepo = new AdminRepository(tx);
			return run(createService(txRepo), txRepo);
		});
	}

	async function mutate<T>(
		session: AdminActor,
		request: FastifyRequest,
		permission: AdminPermission,
		selection: CommentSelection,
		run: (service: AdminManagementService) => Promise<T>,
	) {
		requirePermission(session, permission);
		return authorizedWrite(session, request, async (service, repo) => {
			const { commentIds, targets } = selection;
			const selected = session.automation
				? await repo.lockCommentTargets(commentIds)
				: await repo.listCommentsByIds(commentIds);
			for (const row of selected)
				requireSiteIdAccess({ session, siteId: row.siteId });
			if (session.automation) {
				const versions = new Map(
					targets?.map(({ id, expectedUpdatedAt }) => [id, expectedUpdatedAt]),
				);
				const siteId = selection.siteId ?? selected[0]?.siteId;
				if (selected.some((row) => row.siteId !== siteId))
					throw new AppError(
						403,
						"ADMIN_SITE_ACCESS_REQUIRED",
						"一次操作只能处理同一站点的评论。",
					);
				if (
					!targets ||
					versions.size !== selected.length ||
					selected.some((row) => versions.get(row.id) !== row.updatedAt)
				)
					throw new AppError(
						409,
						"COMMENT_CHANGED",
						"所选评论已变更或不存在，请重新确认。",
					);
				if (
					permission === "comments.delete" &&
					selected.some((row) => row.status !== "trash")
				)
					throw new AppError(
						400,
						"COMMENT_NOT_IN_TRASH",
						"评论需要先移入回收站，才能永久删除。",
					);
			}
			return run(service);
		});
	}

	fastify.get("/", async (request) => {
		const session = await sessionService.requireActor(request);
		const query = parse(adminCommentsQuerySchema, request.query);
		requireSiteAccess({
			session,
			siteRegistry: fastify.siteRegistry,
			siteKey: query.siteKey,
			permission: "comments.read",
		});
		return service.listComments(query);
	});

	fastify.post("/bulk-update", async (request) => {
		const session = await sessionService.requireActor(request);
		const input = batch(
			adminCommentBulkUpdateBodySchema,
			session,
			request.body,
			agentBulkUpdate,
		);
		return mutate(
			session,
			request,
			input.patch.status === "trash" ? "comments.trash" : "comments.moderate",
			input,
			(service) =>
				service.bulkUpdateComments({
					commentIds: input.commentIds,
					patch: input.patch,
					requestId: request.context?.requestId,
					actorUserId: session.user.id,
				}),
		);
	});

	fastify.post("/bulk-trash", async (request) => {
		const session = await sessionService.requireActor(request);
		const input = batch(adminCommentBulkTrashBodySchema, session, request.body);
		return mutate(session, request, "comments.trash", input, (service) =>
			service.moveCommentsToTrash({
				commentIds: input.commentIds,
				requestId: request.context?.requestId,
				actorUserId: session.user.id,
			}),
		);
	});

	fastify.post("/trash/clear", async (request) => {
		const session = await sessionService.requireActor(request);
		const frozen = session.automation
			? parse(agentClear, request.body)
			: undefined;
		const { siteKey } =
			frozen ?? parse(adminCommentClearTrashBodySchema, request.body);
		const site = requireSiteAccess({
			session,
			siteRegistry: fastify.siteRegistry,
			siteKey,
			permission: "comments.delete",
		});
		const audit = {
			siteKey,
			requestId: request.context?.requestId,
			actorUserId: session.user.id,
		};
		if (!frozen) return service.clearTrash(audit);
		const commentIds = frozen.targets.map(({ id }) => id);
		return mutate(
			session,
			request,
			"comments.delete",
			{ commentIds, targets: frozen.targets, siteId: site?.id },
			(service) => service.clearTrash({ ...audit, commentIds }),
		);
	});

	fastify.post("/metadata/refresh", async (request) => {
		const session = await sessionService.requireActor(request);
		const input = batch(
			adminCommentBulkMetadataRefreshBodySchema,
			session,
			request.body,
		);
		return mutate(
			session,
			request,
			"comments.refresh_metadata",
			input,
			(service) =>
				service.bulkRefreshCommentMetadata(
					input.commentIds,
					request.context?.requestId,
					session.user.id,
				),
		);
	});

	fastify.get("/:commentId/email-delivery-status", async (request) => {
		const session = await sessionService.requireActor(request);
		const comment = await repository.getCommentById(targetId(session, request));
		if (!comment) {
			throw new ResourceNotFoundError("COMMENT_NOT_FOUND", "评论不存在。");
		}
		requireSiteIdAccess({
			session,
			siteId: comment.siteId,
			permission: "comments.read",
		});
		const facts = await new CommentEmailDeliveryRepository(
			fastify.db,
		).listFactsByCommentIds([comment.id]);
		return {
			commentId: comment.id,
			...projectCommentEmailDelivery(facts.get(comment.id) ?? []),
			canViewTaskRecords: session.permissions.includes("tasks.read"),
		};
	});

	fastify.patch("/:commentId", async (request) => {
		const session = await sessionService.requireActor(request);
		const input = single(session, request);
		const patch = parse(adminCommentPatchBodySchema, request.body);
		return mutate(
			session,
			request,
			patch.status === "trash" ? "comments.trash" : "comments.moderate",
			input,
			async (service) => ({
				comment: await service.updateComment(input.id, {
					...patch,
					requestId: request.context?.requestId,
					actorUserId: session.user.id,
				}),
			}),
		);
	});

	fastify.post("/:commentId/reply", async (request) => {
		const session = await sessionService.requireActor(request);
		const id = targetId(session, request);
		const comment = await repository.getCommentById(id);
		requireSiteIdAccess({
			session,
			siteId: comment?.siteId,
			permission: "comments.reply",
		});
		if (!comment)
			throw new ResourceNotFoundError("COMMENT_NOT_FOUND", "评论不存在。");
		const key = request.headers["idempotency-key"];
		const actor = {
			requestId: request.context?.requestId,
			actorUserId: session.user.id,
		};
		const credential = session.automation;
		if (credential) {
			// 回复先按幂等键重放，目标行版本与已回复状态由共用回复策略在事务内核对。
			const body = parse(agentReply, request.body);
			const idempotencyKey = parse(adminCommentReplyKeySchema.unwrap(), key);
			return authorizedWrite(session, request, (service) =>
				service.replyToComment(id, {
					...actor,
					contentRaw: body.content.raw,
					idempotencyKey,
					automation: {
						tokenId: credential.tokenId,
						siteId: comment.siteId,
						expectedUpdatedAt: body.expectedUpdatedAt,
					},
				}),
			);
		}
		const body = parse(adminCommentReplyBodySchema, request.body);
		const result = await service.replyToComment(id, {
			...actor,
			contentRaw: body.content.raw,
			idempotencyKey: parse(adminCommentReplyKeySchema, key),
		});
		return { comment: result.comment };
	});

	fastify.post("/:commentId/metadata/refresh", async (request) => {
		const session = await sessionService.requireActor(request);
		const input = single(session, request);
		return mutate(
			session,
			request,
			"comments.refresh_metadata",
			input,
			async (service) => ({
				metadata: await service.refreshCommentMetadata({
					commentId: input.id,
					requestId: request.context?.requestId,
					actorUserId: session.user.id,
				}),
			}),
		);
	});

	fastify.delete("/:commentId", async (request) => {
		const session = await sessionService.requireActor(request);
		const input = single(session, request);
		return mutate(
			session,
			request,
			"comments.delete",
			input,
			async (service) => ({
				comment: await service.deleteComment({
					commentId: input.id,
					requestId: request.context?.requestId,
					actorUserId: session.user.id,
				}),
			}),
		);
	});
};

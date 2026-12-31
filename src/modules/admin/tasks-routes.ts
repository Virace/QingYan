import type { FastifyPluginAsync } from "fastify";
import { z } from "zod";
import { InvalidRequestError } from "../shared/errors";
import { AdminTaskService } from "../tasks/admin-task-service";
import {
	TaskEventLogRepository,
	type TaskEventLogRecord,
} from "../tasks/task-event-log-repository";
import { AdminRepository } from "./repository";
import { AdminSessionService } from "./session-service";

const idParamsSchema = z.object({ id: z.string().min(1) });
const runIdParamsSchema = z.object({ id: z.string().min(1) });
const logsQuerySchema = z.object({
	afterSequence: z.coerce.number().int().min(0).optional(),
	limit: z.coerce.number().int().min(1).max(500).default(100),
});
const listQuerySchema = z.object({
	limit: z.coerce.number().int().min(1).max(200).default(200),
	offset: z.coerce.number().int().min(0).default(0),
	search: z.string().trim().max(200).optional(),
});
const runStatusSchema = z.enum([
	"queued",
	"delayed",
	"running",
	"retrying",
	"succeeded",
	"failed",
	"skipped",
	"blocked",
	"suppressed",
	"cancelled",
]);
const scheduledQuerySchema = listQuerySchema.extend({
	type: z.string().min(1).optional(),
	status: runStatusSchema.optional(),
	scopeKind: z.enum(["global", "site"]).optional(),
	visibility: z.enum(["owned", "summary"]).optional(),
});
const runsQuerySchema = listQuerySchema.extend({
	commentId: z.string().min(1).optional(),
	type: z.string().min(1).optional(),
	status: runStatusSchema.optional(),
	siteKey: z.string().min(1).optional(),
	scopeKind: z.enum(["global", "site"]).optional(),
});
const transferOwnerSchema = z.object({
	ownerUserId: z.number().int().positive(),
});
const ownerReconcileSchema = z.object({
	ownerUserId: z.number().int().positive(),
	reason: z.string().min(1),
});
const disableSchema = z.object({
	reason: z.string().min(1).default("manual_disabled"),
});
const deleteSchema = z
	.object({ reason: z.string().min(1).nullable().optional() })
	.optional();

function parseParams<T>(schema: z.ZodType<T>, value: unknown): T {
	const parsed = schema.safeParse(value);
	if (!parsed.success) {
		throw new InvalidRequestError({ issues: parsed.error.issues });
	}
	return parsed.data;
}

// 即使是站点可见日志，原始消息和附带数据也可能包含上游错误或本机路径。
function projectEvent(event: TaskEventLogRecord) {
	return {
		id: event.id,
		taskRunId: event.taskRunId,
		sequence: event.sequence,
		stream: event.stream,
		eventType: event.eventType,
		level: event.level,
		createdAt: event.createdAt,
	};
}

export const adminTasksRoutes: FastifyPluginAsync = async (fastify) => {
	const adminRepository = new AdminRepository(fastify.db);
	const sessionService = new AdminSessionService(
		fastify.config,
		fastify.security,
		adminRepository,
		fastify.adminBootstrap,
		fastify.siteRegistry,
	);
	const service = new AdminTaskService(fastify.db, fastify.siteRegistry);
	const eventLogs = new TaskEventLogRepository(fastify.db);

	fastify.get("/definitions", async (request) => {
		const session = await sessionService.requireActor(request);
		return service.listDefinitions(session);
	});

	fastify.get("/scheduled", async (request) => {
		const session = await sessionService.requireActor(request);
		return service.listScheduled(
			session,
			parseParams(scheduledQuerySchema, request.query ?? {}),
		);
	});

	fastify.get("/audit", async (request) => {
		const session = await sessionService.requireActor(request);
		return service.listAudit(
			session,
			parseParams(listQuerySchema, request.query ?? {}),
		);
	});

	fastify.get("/deleted-snapshots", async (request) => {
		const session = await sessionService.requireActor(request);
		return service.listDeletedSnapshots(
			session,
			parseParams(listQuerySchema, request.query ?? {}),
		);
	});

	fastify.get("/deleted-snapshots/:id", async (request) => {
		const session = await sessionService.requireActor(request);
		const { id } = parseParams(idParamsSchema, request.params);
		return service.getDeletedSnapshot(id, session);
	});

	fastify.post("/scheduled", async (request, reply) => {
		const session = await sessionService.requireActor(request);
		const created = await service.createScheduled(
			request.body as Record<string, unknown>,
			session,
			request.context?.requestId,
		);
		return reply.status(201).send(created);
	});

	fastify.get("/scheduled/:id", async (request) => {
		const session = await sessionService.requireActor(request);
		const { id } = parseParams(idParamsSchema, request.params);
		return service.getScheduled(id, session);
	});

	fastify.patch("/scheduled/:id", async (request) => {
		const session = await sessionService.requireActor(request);
		const { id } = parseParams(idParamsSchema, request.params);
		return service.updateScheduled(
			id,
			request.body as Record<string, unknown>,
			session,
			request.context?.requestId,
		);
	});

	fastify.delete("/scheduled/:id", async (request) => {
		const session = await sessionService.requireActor(request);
		const { id } = parseParams(idParamsSchema, request.params);
		const parsed = parseParams(deleteSchema, request.body ?? {});
		return service.deleteScheduled(
			id,
			parsed?.reason ?? null,
			session,
			request.context?.requestId,
		);
	});

	fastify.post("/scheduled/:id/run", async (request, reply) => {
		const session = await sessionService.requireActor(request);
		const { id } = parseParams(idParamsSchema, request.params);
		const run = await service.runScheduled(
			id,
			session,
			request.context?.requestId,
		);
		return reply.status(201).send(run);
	});

	fastify.post("/scheduled/:id/enable", async (request) => {
		const session = await sessionService.requireActor(request);
		const { id } = parseParams(idParamsSchema, request.params);
		return service.enableScheduled(id, session, request.context?.requestId);
	});

	fastify.post("/scheduled/:id/disable", async (request) => {
		const session = await sessionService.requireActor(request);
		const { id } = parseParams(idParamsSchema, request.params);
		const body = parseParams(disableSchema, request.body ?? {});
		return service.disableScheduled(
			id,
			body.reason,
			session,
			request.context?.requestId,
		);
	});

	fastify.post("/scheduled/:id/transfer-owner", async (request) => {
		const session = await sessionService.requireActor(request);
		const { id } = parseParams(idParamsSchema, request.params);
		const body = parseParams(transferOwnerSchema, request.body);
		return service.transferOwner(
			id,
			body.ownerUserId,
			session,
			request.context?.requestId,
		);
	});

	fastify.post("/owners/reconcile", async (request) => {
		const session = await sessionService.requireActor(request);
		const body = parseParams(ownerReconcileSchema, request.body);
		return service.reconcileOwner(
			body.ownerUserId,
			body.reason,
			session,
			request.context?.requestId,
		);
	});

	fastify.get("/runs", async (request) => {
		const session = await sessionService.requireActor(request);
		const query = parseParams(runsQuerySchema, request.query ?? {});
		return service.listRuns(session, query);
	});

	fastify.get("/runs/:id", async (request) => {
		const session = await sessionService.requireActor(request);
		const { id } = parseParams(runIdParamsSchema, request.params);
		return service.getRun(id, session);
	});

	fastify.get("/runs/:id/events", async (request) => {
		const session = await sessionService.requireActor(request);
		const { id } = parseParams(runIdParamsSchema, request.params);
		await service.assertCanViewRunLogs(id, session);
		const page = await eventLogs.listForRun({
			taskRunId: id,
			limit: 100,
			offset: 0,
			includePrivate: !session.automation,
		});
		return session.automation
			? { ...page, items: page.items.map(projectEvent) }
			: page;
	});

	fastify.get("/runs/:id/logs", async (request) => {
		const session = await sessionService.requireActor(request);
		const { id } = parseParams(runIdParamsSchema, request.params);
		const query = parseParams(logsQuerySchema, request.query ?? {});
		await service.assertCanViewRunLogs(id, session);
		const page = await eventLogs.listForRunAfter({
			taskRunId: id,
			afterSequence: query.afterSequence,
			limit: query.limit,
			includePrivate: !session.automation,
		});
		return session.automation
			? { ...page, items: page.items.map(projectEvent) }
			: page;
	});

	fastify.post("/runs/:id/cancel", async (request) => {
		const session = await sessionService.requireActor(request);
		const { id } = parseParams(runIdParamsSchema, request.params);
		return service.cancelRun(id, session, request.context?.requestId);
	});

	fastify.post("/runs/:id/retry", async (request) => {
		const session = await sessionService.requireActor(request);
		const { id } = parseParams(runIdParamsSchema, request.params);
		return service.retryRun(id, session, request.context?.requestId);
	});
};

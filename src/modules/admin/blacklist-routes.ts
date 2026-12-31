import type { FastifyPluginAsync } from "fastify";
import { z } from "zod";
import { version } from "../automation/comments";

import { InvalidRequestError } from "../shared/errors";
import { AdminManagementService } from "./management-service";
import { AdminRepository } from "./repository";
import {
	adminBlacklistBodySchema,
	adminBlacklistParamsSchema,
	adminBlacklistQuerySchema,
	adminBlacklistTargetBodySchema,
} from "./schemas";
import { AdminSessionService } from "./session-service";
import {
	requirePermission,
	requireSiteAccess,
	requireSiteIdAccess,
} from "./authorization";

export const adminBlacklistRoutes: FastifyPluginAsync = async (fastify) => {
	const repository = new AdminRepository(fastify.db);
	const sessionService = new AdminSessionService(
		fastify.config,
		fastify.security,
		repository,
		fastify.adminBootstrap,
	);
	const service = new AdminManagementService(
		fastify.security,
		fastify.siteRegistry,
		repository,
	);

	fastify.get("/", async (request) => {
		const session = await sessionService.requireActor(request);
		const parsed = adminBlacklistQuerySchema.safeParse(request.query);
		if (!parsed.success) {
			throw new InvalidRequestError({
				issues: parsed.error.issues,
			});
		}

		requireSiteAccess({
			session,
			siteRegistry: fastify.siteRegistry,
			siteKey: parsed.data.siteKey,
			permission: "blacklist.read",
		});
		return service.listBlacklist(parsed.data);
	});

	fastify.post("/", async (request) => {
		const session = await sessionService.requireActor(request);
		const parsed = adminBlacklistBodySchema.safeParse(request.body);
		if (!parsed.success) {
			throw new InvalidRequestError({
				issues: parsed.error.issues,
			});
		}

		requireSiteAccess({
			session,
			siteRegistry: fastify.siteRegistry,
			siteKey: parsed.data.siteKey,
			permission: "blacklist.create",
		});
		return {
			rule: await service.createBlacklist({
				...parsed.data,
				requestId: request.context?.requestId,
				actorUserId: session.user.id,
			}),
		};
	});

	fastify.delete("/target", async (request) => {
		const session = await sessionService.requireActor(request);
		const parsed = (
			session.automation ? agentBlacklistTarget : adminBlacklistTargetBodySchema
		).safeParse(request.body);
		if (!parsed.success) {
			throw new InvalidRequestError({
				issues: parsed.error.issues,
			});
		}

		requireSiteAccess({
			session,
			siteRegistry: fastify.siteRegistry,
			siteKey: parsed.data.siteKey,
			permission: "blacklist.delete",
		});
		return {
			rules: await service.deleteBlacklistTarget({
				...parsed.data,
				requestId: request.context?.requestId,
				actorUserId: session.user.id,
			}),
		};
	});

	fastify.delete("/:ruleId", async (request) => {
		const session = await sessionService.requireActor(request);
		requirePermission(session, "blacklist.delete");
		const parsed = adminBlacklistParamsSchema.safeParse(request.params);
		if (!parsed.success) {
			throw new InvalidRequestError({
				issues: parsed.error.issues,
			});
		}

		const rule = await repository.getBlacklistRule(parsed.data.ruleId);
		requireSiteIdAccess({
			session,
			siteId: rule?.siteId,
		});
		return {
			rule: await service.deleteBlacklist({
				ruleId: parsed.data.ruleId,
				requestId: request.context?.requestId,
				actorUserId: session.user.id,
			}),
		};
	});
	fastify.post("/:ruleId/release", async (request) => {
		const session = await sessionService.requireActor(request);
		const params = adminBlacklistParamsSchema.safeParse(request.params);
		if (!params.success) throw new InvalidRequestError();
		const body = z
			.object({
				kind: z.enum(["revoked", "released"]),
				reason: z.string().trim().min(1).max(500),
			})
			.safeParse(request.body);
		if (!body.success) throw new InvalidRequestError();
		const rule = await repository.getBlacklistRule(params.data.ruleId);
		requireSiteIdAccess({
			session,
			siteId: rule?.siteId,
			permission: "blacklist.delete",
		});
		return service.releaseBlacklist({
			ruleId: params.data.ruleId,
			...body.data,
			actorUserId: session.user.id,
		});
	});
};

const agentBlacklistTarget = adminBlacklistTargetBodySchema
	.extend({
		targets: z
			.array(
				z.strictObject({
					id: z.number().int().positive(),
					expectedCreatedAt: version,
				}),
			)
			.min(1)
			.max(100),
	})
	.strict();

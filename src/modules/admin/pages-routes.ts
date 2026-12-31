import type { FastifyPluginAsync } from "fastify";
import { z } from "zod";
import { version } from "../automation/comments";
import { PageRegistryService } from "../page-registry/service";
import { InvalidRequestError } from "../shared/errors";
import { AdminTaskService } from "../tasks/admin-task-service";
import { AdminManagementService } from "./management-service";
import { AdminRepository } from "./repository";
import { DeletionPolicyService } from "./deletion-policy-service";
import {
	adminPageKeyParamsSchema,
	adminPageLifecycleBodySchema,
	adminPageTitleRefreshBodySchema,
	adminPagesWithStatusQuerySchema,
} from "./schemas";
import { type AdminActor, AdminSessionService } from "./session-service";
import { requireSiteAccess } from "./authorization";

const pageVersion = z.strictObject({
	siteKey: z.string().min(1),
	expectedUpdatedAt: version,
});
const pageSelection = z.strictObject({
	siteKey: z.string().min(1),
	targets: z
		.array(
			z.strictObject({
				pageKey: z.string().min(1),
				expectedUpdatedAt: version,
			}),
		)
		.min(1)
		.max(100),
});
const browserSelection = adminPageLifecycleBodySchema.transform(
	({ siteKey }) => ({
		siteKey,
		expectedUpdatedAt: undefined,
		targets: undefined,
	}),
);

export const adminPagesRoutes: FastifyPluginAsync = async (fastify) => {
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
	const pageRegistryService = new PageRegistryService(fastify.db);
	const adminTasks = new AdminTaskService(fastify.db, fastify.siteRegistry);

	fastify.get("/", async (request) => {
		const session = await sessionService.requireActor(request);
		const parsed = adminPagesWithStatusQuerySchema.safeParse(request.query);
		if (!parsed.success) {
			throw new InvalidRequestError({
				issues: parsed.error.issues,
			});
		}

		requireSiteAccess({
			session,
			siteRegistry: fastify.siteRegistry,
			siteKey: parsed.data.siteKey,
			permission: "pages.read",
		});
		return service.listPages(parsed.data);
	});

	function parseLifecycleRequest(
		request: {
			params: unknown;
			body: unknown;
		},
		session: AdminActor,
		permission: "pages.trash" | "pages.update" | "pages.delete",
	) {
		const parsedParams = adminPageKeyParamsSchema.safeParse(request.params);
		const parsedBody = (
			session.automation ? pageVersion : browserSelection
		).safeParse(request.body);
		if (!parsedParams.success || !parsedBody.success) {
			throw new InvalidRequestError({
				issues: [
					...(parsedParams.success ? [] : parsedParams.error.issues),
					...(parsedBody.success ? [] : parsedBody.error.issues),
				],
			});
		}
		const site = requireSiteAccess({
			session,
			siteRegistry: fastify.siteRegistry,
			siteKey: parsedBody.data.siteKey,
			permission,
		});
		return {
			pageKey: parsedParams.data.pageKey,
			siteId: site?.id,
			siteKey: parsedBody.data.siteKey,
			expectedUpdatedAt: parsedBody.data.expectedUpdatedAt,
		};
	}

	fastify.post("/:pageKey/trash", async (request) => {
		const session = await sessionService.requireActor(request);
		const parsed = parseLifecycleRequest(request, session, "pages.trash");
		return {
			page: await pageRegistryService.trashPage(parsed),
		};
	});

	fastify.post("/:pageKey/restore", async (request) => {
		const session = await sessionService.requireActor(request);
		const parsed = parseLifecycleRequest(request, session, "pages.update");
		return {
			page: await pageRegistryService.restorePage(parsed),
		};
	});

	fastify.post("/trash/clear", async (request) => {
		const session = await sessionService.requireActor(request);
		const parsedBody = (
			session.automation ? pageSelection : browserSelection
		).safeParse(request.body);
		if (!parsedBody.success) {
			throw new InvalidRequestError({
				issues: parsedBody.error.issues,
			});
		}
		const site = requireSiteAccess({
			session,
			siteRegistry: fastify.siteRegistry,
			siteKey: parsedBody.data.siteKey,
			permission: "pages.trash_empty",
		});
		return fastify.db.transaction(async (tx) => {
			const pageRegistryService = new PageRegistryService(tx);
			const deletionPolicyService = new DeletionPolicyService(tx);
			const result = await pageRegistryService.clearTrash({
				siteId: site?.id,
				siteKey: parsedBody.data.siteKey,
				targets: parsedBody.data.targets,
			});
			const deletion = await deletionPolicyService.requestDeletion({
				resourceType: "page_trash",
				resourceId: parsedBody.data.siteKey ?? "all",
				siteId: site?.id ?? null,
				actorUserId: session.user.id,
				metadata: {
					siteKey: parsedBody.data.siteKey,
					pageCount: result.deletedCount,
					pages: result.pages,
				},
				hardDelete: async () => {
					let deletedCount = 0;
					for (const page of result.pages)
						deletedCount += await pageRegistryService.hardDeletePage({
							pageKey: page.pageKey,
							siteId: page.siteId,
						});
					return deletedCount;
				},
			});
			return {
				deletedCount: result.deletedCount,
				deletion: {
					mode: deletion.mode,
					resourceCount: result.deletedCount,
					hardDeleteAfter: deletion.record?.hardDeleteAfter,
				},
			};
		});
	});

	fastify.post("/:pageKey/delete", async (request) => {
		const session = await sessionService.requireActor(request);
		const parsed = parseLifecycleRequest(request, session, "pages.delete");
		return fastify.db.transaction(async (tx) => {
			const pageRegistryService = new PageRegistryService(tx);
			const deletionPolicyService = new DeletionPolicyService(tx);
			const { deletionSnapshot, ...page } =
				await pageRegistryService.deletePage(parsed);
			const deletion = await deletionPolicyService.requestDeletion({
				resourceType: "page",
				resourceId: parsed.pageKey,
				siteId: deletionSnapshot?.siteId ?? parsed.siteId ?? null,
				actorUserId: session.user.id,
				metadata: {
					siteKey: page.siteKey,
					pageKey: page.pageKey,
					pageUrl: page.pageUrl,
					deletionSnapshot,
				},
				hardDelete: () => pageRegistryService.hardDeletePage(parsed),
			});
			return {
				page: {
					...page,
					deletion: {
						mode: deletion.mode,
						hardDeleteAfter: deletion.record?.hardDeleteAfter,
					},
				},
			};
		});
	});

	fastify.post("/:pageKey/title/refresh", async (request) => {
		const session = await sessionService.requireActor(request);
		const parsedParams = adminPageKeyParamsSchema.safeParse(request.params);
		const parsedBody = adminPageTitleRefreshBodySchema.safeParse(request.body);
		if (!parsedParams.success || !parsedBody.success) {
			throw new InvalidRequestError({
				issues: [
					...(parsedParams.success ? [] : parsedParams.error.issues),
					...(parsedBody.success ? [] : parsedBody.error.issues),
				],
			});
		}

		requireSiteAccess({
			session,
			siteRegistry: fastify.siteRegistry,
			siteKey: parsedBody.data.siteKey,
			permission: "pages.update",
		});
		const run = await adminTasks.createManualRun(
			{
				type: "page_metadata_refresh",
				siteKey: parsedBody.data.siteKey,
				payload: {
					siteKey: parsedBody.data.siteKey,
					scope: "force",
					trigger: "manual",
					pageKeys: [parsedParams.data.pageKey],
					timeoutMs: parsedBody.data.timeoutMs,
					maxBytes: parsedBody.data.maxBytes,
				},
				runAfter: parsedBody.data.runAfter ?? null,
				maxAttempts: parsedBody.data.maxAttempts,
				retryDelaySec: parsedBody.data.retryDelaySec,
			},
			session,
			request.context?.requestId,
		);
		return {
			run,
		};
	});
};

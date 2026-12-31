import type { FastifyPluginAsync, FastifyRequest } from "fastify";
import { auditLogs } from "../../db/schema";
import { adminBusinessRoutes } from "../admin/business-routes";
import { permissionsForAutomation, systemGroups } from "../admin/permissions";
import type { AdminActor } from "../admin/session-service";
import { AppError } from "../shared/errors";
import { authenticateAutomation, type AutomationIdentity } from "./tokens";

function asActor(token: AutomationIdentity): AdminActor {
	const { id, userId, groupKey, siteId, readOnly } = token;
	return {
		user: {
			id: userId,
			username: token.username,
			displayName: token.displayName,
			email: token.email,
			website: token.website,
			avatarUrl: token.avatarUrl,
			status: "active",
			isInitialAdmin: false,
			passwordChangeRequired: false,
		},
		groupKey,
		groupName:
			systemGroups.find((group) => group.key === groupKey)?.name ?? groupKey,
		permissions: permissionsForAutomation(groupKey, siteId),
		siteIds: siteId === null ? [] : [siteId],
		isAdmin: groupKey === "admin" && siteId === null,
		isInitialAdmin: false,
		automation: { tokenId: id, siteId, readOnly },
	};
}

function isWrite(request: FastifyRequest) {
	const effect = request.routeOptions.config.automationEffect;
	return effect
		? effect === "write"
		: !["GET", "HEAD"].includes(request.method);
}

export const automationBusinessRoutes: FastifyPluginAsync = async (app) => {
	app.get("/me", async (request) => {
		const token = await authenticateAutomation(
			app.db,
			request.headers.authorization,
		);
		const actor = asActor(token);
		return {
			username: actor.user.username,
			displayName: actor.user.displayName,
			groupKey: actor.groupKey,
			groupName: actor.groupName,
			token: {
				id: token.id,
				name: token.name,
				expiresAt: token.expiresAt,
				readOnly: token.readOnly,
				scope: actor.isAdmin ? "instance" : "site",
			},
			sites: app.siteRegistry
				.listRegisteredSites()
				.filter((site) => actor.isAdmin || actor.siteIds.includes(site.id))
				.map(({ siteKey, name }) => ({ siteKey, name })),
			permissions: actor.permissions.filter(
				(key) => !token.readOnly || key.endsWith(".read"),
			),
		};
	});

	await app.register(
		async (manage) => {
			manage.addHook("preValidation", async (request) => {
				const token = await authenticateAutomation(
					app.db,
					request.headers.authorization,
				);
				request.automationActor = asActor(token);
				if (token.readOnly && isWrite(request)) {
					throw new AppError(
						403,
						"AUTOMATION_PERMISSION_REQUIRED",
						"只读令牌不能执行此操作。",
					);
				}
			});
			// 记录路由模板和凭据标识，不记录原 URL、请求体或授权头。
			manage.addHook("onResponse", async (request, reply) => {
				const actor = request.automationActor;
				if (!actor?.automation) return;
				const params = request.params as Record<string, string>;
				const site = app.siteRegistry.getRegisteredSite(
					params.siteKey ?? request.context?.siteKey,
				);
				const target =
					params.commentId ??
					params.id ??
					params.runId ??
					params.userId ??
					params.ruleId ??
					params.deletionId ??
					params.pageKey ??
					params.templateKey ??
					params.section ??
					params.siteKey;
				await app.db.insert(auditLogs).values({
					siteId: actor.automation.siteId ?? site?.id,
					actorType: "automation",
					actorId: String(actor.user.id),
					action: "automation.manage",
					targetType: request.routeOptions.url,
					targetId: target?.slice(0, 256),
					payloadJson: JSON.stringify({
						credentialId: actor.automation.tokenId,
						requestId: request.context?.requestId,
						method: request.method,
						effect: isWrite(request) ? "write" : "read",
						status: reply.statusCode,
					}),
				});
			});
			await manage.register(adminBusinessRoutes);
		},
		{ prefix: "/manage" },
	);
};

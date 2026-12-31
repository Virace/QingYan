import type { FastifyPluginAsync } from "fastify";

import { ValidationFailedError } from "../shared/errors";
import {
	adminMailTestBodySchema,
	adminNotificationChannelTestBodySchema,
	adminSectionPatchBodySchema,
	adminSystemSettingsBodySchema,
	adminSystemSettingsSectionParamsSchema,
} from "./schemas";
import { AdminRepository } from "./repository";
import { AdminSessionService } from "./session-service";
import { requirePermission } from "./authorization";
import { AdminSystemSettingsRepository } from "./system-settings-repository";
import {
	AdminSystemSettingsService,
	createAdminSystemSettingsDefaults,
} from "./system-settings-service";
import { toValidationFields } from "./validation-fields";
import { DatabaseTaskQueue } from "../tasks/database-task-queue";
import { TaskRunRepository } from "../tasks/task-run-repository";
import { NotificationChannelTestService } from "../notifications/channel-test-service";
import { MailTestService } from "../notifications/mail-test-service";
import { RuntimeSystemSettingsService } from "../system-settings/service";
import { NotificationChannelConfigsRepository } from "../notifications/channel-configs-repository";
import { channelSummaries } from "../automation/settings";
import type { AdminActor } from "./session-service";

export const adminSystemSettingsRoutes: FastifyPluginAsync = async (
	fastify,
) => {
	const sessionService = new AdminSessionService(
		fastify.config,
		fastify.security,
		new AdminRepository(fastify.db),
		fastify.adminBootstrap,
	);
	const service = new AdminSystemSettingsService(
		new AdminSystemSettingsRepository(fastify.db),
		fastify.loggerManager,
		createAdminSystemSettingsDefaults(fastify.config),
	);
	const channelConfigs = new NotificationChannelConfigsRepository(fastify.db);
	async function presentSettings(
		actor: AdminActor,
		settings: Awaited<ReturnType<typeof service.getSettings>>,
	) {
		const configs = await channelConfigs.list();
		const { directory: _directory, ...logging } = settings.logging;
		return {
			...settings,
			logging: actor.automation ? logging : settings.logging,
			notifications: {
				...settings.notifications,
				channelConfigs: actor.automation ? channelSummaries(configs) : configs,
			},
		};
	}

	fastify.get("/", async (request) => {
		const session = await sessionService.requireActor(request);
		requirePermission(session, "system_settings.read");
		const settings = await service.getSettings();
		return presentSettings(session, settings);
	});

	fastify.put("/", async (request) => {
		const session = await sessionService.requireActor(request);
		requirePermission(session, "system_settings.update");
		const parsed = adminSystemSettingsBodySchema.safeParse(request.body);
		if (!parsed.success) {
			throw new ValidationFailedError(
				toValidationFields(parsed.error.issues, request.body),
			);
		}

		const settings = await service.updateSettings({
			...parsed.data,
			requestId: request.context?.requestId,
			actorUserId: session.user.id,
		});
		return presentSettings(session, settings);
	});

	fastify.patch("/sections/:section", async (request) => {
		const session = await sessionService.requireActor(request);
		requirePermission(session, "system_settings.update");
		const parsedParams = adminSystemSettingsSectionParamsSchema.safeParse(
			request.params,
		);
		const parsedBody = adminSectionPatchBodySchema.safeParse(request.body);
		if (!parsedParams.success || !parsedBody.success) {
			throw new ValidationFailedError(
				toValidationFields(
					[
						...(parsedParams.success ? [] : parsedParams.error.issues),
						...(parsedBody.success ? [] : parsedBody.error.issues),
					],
					{
						params: request.params,
						body: request.body,
					},
				),
			);
		}

		const settings = await service.updateSectionSettings(
			parsedParams.data.section,
			parsedBody.data,
			{
				requestId: request.context?.requestId,
				actorUserId: session.user.id,
			},
		);
		return presentSettings(session, settings);
	});

	fastify.post("/notifications/channel-test", async (request) => {
		const session = await sessionService.requireActor(request);
		requirePermission(session, "system_settings.update");
		const parsed = adminNotificationChannelTestBodySchema.safeParse(
			request.body,
		);
		if (!parsed.success) {
			throw new ValidationFailedError(
				toValidationFields(parsed.error.issues, request.body),
			);
		}

		const taskRepository = new TaskRunRepository(fastify.db);
		const channelTest = new NotificationChannelTestService(
			new DatabaseTaskQueue(fastify.db),
			taskRepository,
			channelConfigs,
			new RuntimeSystemSettingsService(fastify.db),
		);
		return channelTest.enqueue({
			...parsed.data,
			session,
		});
	});

	fastify.post("/mail/test", async (request) => {
		const session = await sessionService.requireActor(request);
		requirePermission(session, "system_settings.update");
		const parsed = adminMailTestBodySchema.safeParse(request.body);
		if (!parsed.success) {
			throw new ValidationFailedError(
				toValidationFields(parsed.error.issues, request.body),
			);
		}

		const mailTest = new MailTestService(
			new TaskRunRepository(fastify.db),
			new RuntimeSystemSettingsService(fastify.db),
		);
		return mailTest.send({
			...parsed.data,
			session,
			sender: fastify.emailSender,
		});
	});
};

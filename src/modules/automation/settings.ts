import type { AdminManagementService } from "../admin/management-service";
import type { AdminActor } from "../admin/session-service";
import type { NotificationChannelConfigRecord } from "../notifications/channel-configs-repository";
import type { NotificationChainTestResult } from "../notifications/notification-chain-test-service";
import type { NotificationDiagnostic } from "../notifications/notification-diagnostics-service";

// 站点授权只需要通道标识和状态。Webhook 地址、收件人和服务商原始错误不随令牌下发。
export function channelSummaries(configs: NotificationChannelConfigRecord[]) {
	return configs.map(({ id, type, name, enabled, secretConfigured }) => ({
		id,
		type,
		name,
		enabled,
		secretConfigured,
	}));
}

export function presentSiteSettings(
	actor: AdminActor,
	settings: Awaited<ReturnType<AdminManagementService["getSettings"]>>,
) {
	if (!actor.automation) return settings;
	const { notifications } = settings;
	return {
		...settings,
		notifications: {
			...notifications,
			backend: {
				...notifications.backend,
				events: notifications.backend.events.map((event) => ({
					...event,
					recipients: event.recipients.map(
						({ userId, includeCommentContent }) => ({
							userId,
							includeCommentContent,
						}),
					),
				})),
			},
			channelConfigs: channelSummaries(notifications.channelConfigs),
		},
	};
}

export function presentDiagnostics(
	actor: AdminActor,
	result: NotificationDiagnostic,
) {
	if (!actor.automation) return result;
	return {
		...result,
		flows: result.flows.map((flow) => ({
			...flow,
			recipients: flow.recipients.map(({ userId, status }) => ({
				userId,
				status,
			})),
		})),
	};
}

export function presentChainTest(
	actor: AdminActor,
	result: NotificationChainTestResult,
) {
	if (!actor.automation) return result;
	const summary = (
		flow: NotificationChainTestResult["flows"]["adminComment"],
	) => ({
		status: flow.status,
		taskIds: flow.taskIds,
		deliveries: flow.deliveries.map(({ deliveryId, status }) => ({
			deliveryId,
			status,
		})),
	});
	return {
		...result,
		flows: {
			adminComment: summary(result.flows.adminComment),
			commenterReply: summary(result.flows.commenterReply),
		},
	};
}

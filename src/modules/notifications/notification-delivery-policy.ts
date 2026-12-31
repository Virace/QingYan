import { and, desc, eq, gte, ne } from "drizzle-orm";

import type { DatabaseExecutor } from "../../db/client";
import { notificationDeliveries, taskRuns } from "../../db/schema";
import type { RuntimeSystemSettingsService } from "../system-settings/service";
import type { NotificationDeliveryRecord, TaskRunRecord } from "../tasks/types";
import { CommenterPreferencesRepository } from "./commenter-preferences-repository";

const minute = 60_000;
const hour = 60 * minute;
const day = 24 * hour;

export type AcceptedDelivery = Pick<
	NotificationDeliveryRecord,
	"channel" | "channelConfigRef" | "recipientIdentityKey" | "sentAt"
> & { siteId: number | null };

function channelKey(
	delivery: Pick<AcceptedDelivery, "channel" | "channelConfigRef">,
) {
	// 评论者邮件没有显式配置引用，实际也使用默认 SMTP。
	return delivery.channelConfigRef ?? `${delivery.channel}:default`;
}

// 记录按接受时间倒序排列。即使刚刚调低上限，也要等到第 N 条移出窗口。
function windowEnd(rows: AcceptedDelivery[], limit: number, duration: number) {
	const sentAt = rows[limit - 1]?.sentAt;
	return sentAt ? Date.parse(sentAt) + duration : 0;
}

export class NotificationDeliveryPolicy {
	public constructor(
		private readonly db: DatabaseExecutor,
		private readonly settings: Pick<
			RuntimeSystemSettingsService,
			"getSettings"
		>,
	) {}

	public async check(
		task: TaskRunRecord,
		delivery: NotificationDeliveryRecord,
		now: Date,
		acceptedThisTask: AcceptedDelivery[],
	) {
		if (delivery.recipientType === "test") return null;
		// 排队或重试期间可能发生退订，不能只依赖规划时的订阅快照。
		if (delivery.recipientType === "commenter" && task.siteId) {
			const preference = await new CommenterPreferencesRepository(
				this.db,
			).getByEmailHash(task.siteId, delivery.recipientIdentityKey);
			if (!preference?.notifyOnReply || preference.unsubscribedAt) {
				return {
					status: "suppressed",
					reasonCode: preference?.unsubscribedAt
						? "commenter_unsubscribed"
						: "commenter_not_subscribed",
				} as const;
			}
		}
		const limits = (await this.settings.getSettings()).notifications.delivery;
		const nowMs = now.getTime();
		const midnight = Math.floor(nowMs / day) * day;
		const interval = limits.perRecipientMinIntervalSec * 1000;
		const since = Math.min(midnight, nowMs - hour, nowMs - interval);
		// 单实例串行发送。失败和延期不计入预算，已接受的重试只计一次。
		const history = await this.db
			.select({
				channel: notificationDeliveries.channel,
				channelConfigRef: notificationDeliveries.channelConfigRef,
				recipientIdentityKey: notificationDeliveries.recipientIdentityKey,
				sentAt: notificationDeliveries.sentAt,
				siteId: taskRuns.siteId,
			})
			.from(notificationDeliveries)
			.innerJoin(taskRuns, eq(taskRuns.id, notificationDeliveries.taskRunId))
			.where(
				and(
					eq(notificationDeliveries.status, "sent"),
					ne(notificationDeliveries.recipientType, "test"),
					gte(notificationDeliveries.sentAt, new Date(since).toISOString()),
				),
			)
			.orderBy(desc(notificationDeliveries.sentAt));
		const all = [...acceptedThisTask, ...history];
		const channel = all.filter(
			(row) => channelKey(row) === channelKey(delivery),
		);
		const recipient = channel.filter(
			(row) => row.recipientIdentityKey === delivery.recipientIdentityKey,
		);
		const latestBudgetEntry = channel[limits.dailyChannelBudget - 1]?.sentAt;
		const next = Math.max(
			windowEnd(all, limits.globalMaxPerMinute, minute),
			windowEnd(channel, limits.perChannelMaxPerMinute, minute),
			task.siteId
				? windowEnd(
						all.filter((row) => row.siteId === task.siteId),
						limits.perSiteMaxPerHour,
						hour,
					)
				: 0,
			windowEnd(recipient, 1, interval),
			latestBudgetEntry && Date.parse(latestBudgetEntry) >= midnight
				? midnight + day
				: 0,
			task.priority < 0 || task.type === "daily_site_digest"
				? Date.parse(task.createdAt) + limits.lowPriorityDelaySec * 1000
				: 0,
		);
		return next > nowMs
			? ({ status: "delayed", runAfter: new Date(next).toISOString() } as const)
			: null;
	}
}

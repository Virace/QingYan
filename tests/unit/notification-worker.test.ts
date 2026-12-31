import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AppDatabase } from "../../src/db/client";
import { createDatabaseClients } from "../../src/db/client";
import {
	commenterNotificationPreferences,
	adminBootstrapState,
	comments,
	pageThreads,
	siteSettings,
	sites,
	taskRuns,
	unsubscribeTokens,
} from "../../src/db/schema";
import { hashKey } from "../../src/db/values";
import { serializeVerifiedAuthorSettings } from "../../src/modules/comments/verified-author";
import { NotificationChannelError } from "../../src/modules/notifications/channels/error-classifier";
import { WebhookNotificationChannel } from "../../src/modules/notifications/channels/webhook-channel";
import { NotificationDeliveryPolicy } from "../../src/modules/notifications/notification-delivery-policy";
import { CommenterPreferencesRepository } from "../../src/modules/notifications/commenter-preferences-repository";
import { hashNotificationEmail } from "../../src/modules/notifications/email-address-policy";
import { NotificationTemplateContextBuilder } from "../../src/modules/notifications/notification-template-context";
import { NotificationWorker } from "../../src/modules/notifications/notification-worker";
import { NotificationTemplateRepository } from "../../src/modules/notifications/templates/repository";
import { NotificationTemplateResolver } from "../../src/modules/notifications/templates/resolver";
import { enqueueCommentNotificationIntent } from "../../src/modules/notifications/comment-notification-intent";
import { captureCommentEventSnapshot } from "../../src/modules/notifications/comment-event-snapshot";
import { UnsubscribeTokenService } from "../../src/modules/notifications/unsubscribe-token-service";
import { createSystemSettingsDefaults } from "../../src/modules/system-settings/definitions";
import { DatabaseTaskQueue } from "../../src/modules/tasks/database-task-queue";
import { TaskEventLogRepository } from "../../src/modules/tasks/task-event-log-repository";
import { TaskRunRepository } from "../../src/modules/tasks/task-run-repository";
import {
	applyInitialMigration,
	createTestApp,
	createTestConfig,
	createTestWorkspace,
} from "../support/test-fixtures";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
	for (const cleanup of cleanups.splice(0)) {
		await cleanup();
	}
});

async function createQueuedTask(
	repository: TaskRunRepository,
	input?: {
		recipientType?: "backend_user" | "commenter";
		recipientAddress?: string;
		channelConfigRef?: string;
		maxAttempts?: number;
		siteId?: number;
		createdAt?: string;
		type?: string;
	},
) {
	const task = await repository.create({
		queueBackend: "database",
		type: input?.type ?? "channel_test",
		siteId: input?.siteId,
		createdAt: input?.createdAt,
		category: "notification",
		payload: {
			templateContext: {
				site: { name: "FangYuan" },
				comment: { content: "hello" },
			},
		},
		payloadSummary: { channel: "email" },
		maxAttempts: input?.maxAttempts ?? 2,
	});
	const delivery = await repository.createDelivery({
		taskRunId: task.id,
		channel: "email",
		channelConfigRef: input?.channelConfigRef,
		recipientType: input?.recipientType ?? "backend_user",
		recipientAddressSnapshot:
			input?.recipientAddress ?? "recipient@example.test",
		recipientIdentityKey: input?.recipientAddress ?? "recipient@example.test",
		eventFamily: "channel_test",
		templateKey: "channel_test",
	});
	return { task, delivery };
}

async function createQueuedCommenterReplyTask(
	db: AppDatabase,
	repository: TaskRunRepository,
) {
	const [site] = await db
		.select()
		.from(sites)
		.where(eq(sites.siteKey, "fangyuan"))
		.limit(1);
	const resolvedSite =
		site ??
		(
			await db
				.insert(sites)
				.values({
					siteKey: "fangyuan",
					name: "FangYuan",
					allowedOriginsJson: JSON.stringify(["http://localhost:4321"]),
				})
				.returning()
		)[0];
	if (!resolvedSite) {
		throw new Error("Expected fangyuan test site to exist");
	}
	await db
		.insert(siteSettings)
		.values({
			siteId: resolvedSite.id,
			verifiedAuthorJson: serializeVerifiedAuthorSettings({
				enabled: true,
				displayName: "Reply",
				email: "reply@example.com",
				website: "",
				badgeLabel: "楼主",
			}),
		})
		.onConflictDoUpdate({
			target: siteSettings.siteId,
			set: {
				verifiedAuthorJson: serializeVerifiedAuthorSettings({
					enabled: true,
					displayName: "Reply",
					email: "reply@example.com",
					website: "",
					badgeLabel: "楼主",
				}),
			},
		});
	const [thread] = await db
		.insert(pageThreads)
		.values({
			siteId: resolvedSite.id,
			pageKey: "/posts/worker-reply/",
			pageKeyHash: hashKey("/posts/worker-reply/"),
			pageTitle: "Worker Reply",
			pageUrl: "/posts/worker-reply/",
			commentCount: 2,
			rootCommentCount: 1,
		})
		.returning();
	await db.insert(comments).values([
		{
			id: "c_worker_parent",
			siteId: resolvedSite.id,
			pageThreadId: thread.id,
			status: "approved",
			authorName: "Parent",
			authorEmail: "parent@example.com",
			authorEmailHash: hashNotificationEmail("parent@example.com"),
			contentRaw: "parent content",
			contentHtml: "<p>parent content</p>",
		},
		{
			id: "c_worker_reply",
			siteId: resolvedSite.id,
			pageThreadId: thread.id,
			parentId: "c_worker_parent",
			status: "approved",
			authorIdentity: "verified",
			authorName: "Reply",
			authorEmail: "reply@example.com",
			contentRaw: "reply content",
			contentHtml: "<p>reply content</p>",
		},
	]);
	await db.insert(commenterNotificationPreferences).values({
		id: "pref_worker_parent",
		siteId: resolvedSite.id,
		email: "parent@example.com",
		emailHash: hashNotificationEmail("parent@example.com") ?? "",
		notifyOnReply: true,
		source: "comment_form",
	});
	const task = await repository.create({
		queueBackend: "database",
		type: "reply_approved",
		category: "notification",
		siteId: resolvedSite.id,
		siteKey: "fangyuan",
		subjectType: "comment",
		subjectId: "c_worker_reply",
		payload: {
			event: "reply_approved",
			parentCommentId: "c_worker_parent",
			replyCommentId: "c_worker_reply",
			subjectTemplate: "[QingYan] {{comment.authorName}} replied",
			format: "text",
		},
		payloadSummary: { channel: "email", recipientType: "commenter" },
		maxAttempts: 2,
	});
	const delivery = await repository.createDelivery({
		taskRunId: task.id,
		channel: "email",
		recipientType: "commenter",
		recipientAddressSnapshot: "parent@example.com",
		recipientIdentityKey: hashNotificationEmail("parent@example.com") ?? "",
		eventFamily: "reply_approved",
		templateKey: "commenter.reply_approved",
	});
	return { task, delivery };
}

describe("notification worker", () => {
	it("retries a local webhook with a stable event, keeps the old body and stops on permanent failures", async () => {
		const fixture = await createTestApp();
		cleanups.push(fixture.cleanup);
		const db = fixture.app.db;
		const repository = new TaskRunRepository(db);
		const { task } = await createQueuedCommenterReplyTask(db, repository);
		await repository.cancel(task.id, { code: "TEST_NOT_SELECTED" });
		const queueWebhook = (type: "pending" | "approved") =>
			repository.createNotificationTaskWithDelivery({
				task: {
					type: `backend_user_comment_${type}`,
					siteId: task.siteId,
					siteKey: task.siteKey,
					subjectType: "comment",
					subjectId: task.subjectId,
					payload: {
						includeCommentContent: "summary",
						contentRaw: "文".repeat(700),
					},
					maxAttempts: 3,
					retryDelaySec: 15,
				},
				delivery: {
					channel: "webhook",
					channelConfigRef: "webhook:test",
					recipientType: "external_target",
					recipientIdentityKey: "external_target:test",
					recipientAddressSnapshot: "test",
					eventFamily: `admin_comment_${type}`,
					templateKey: `backend_user.comment.${type}`,
				},
			});
		const statuses = [503, 200, 400, 429, 408, 502];
		const calls: Array<{ id: unknown; body: string }> = [];
		const server = createServer(async (req, res) => {
			let body = "";
			for await (const chunk of req) body += String(chunk);
			calls.push({ id: req.headers["x-qingyan-event-id"], body });
			res.writeHead(statuses.shift() ?? 500).end();
		});
		await new Promise<void>((resolve) =>
			server.listen(0, "127.0.0.1", resolve),
		);
		cleanups.push(
			() => new Promise<void>((resolve) => server.close(() => resolve())),
		);
		const templates = new NotificationTemplateRepository(db);
		await templates.upsert({
			key: "backend_comment_approved_webhook_json",
			format: "json",
			bodyTemplate: "{{json event}}",
		});
		const worker = new NotificationWorker({
			queue: new DatabaseTaskQueue(db),
			repository,
			adapters: {
				webhook: new WebhookNotificationChannel({
					enabled: true,
					url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/`,
				}),
			},
			templates: new NotificationTemplateResolver(templates),
			templateContextBuilder: new NotificationTemplateContextBuilder(
				db,
				fixture.app.config.server,
			),
			deliveryPolicy: new NotificationDeliveryPolicy(db, {
				getSettings: async () => createSystemSettingsDefaults(),
			}),
		});
		const start = Date.now();
		const run = (seconds: number) =>
			worker.runNextNotificationTask({
				limit: 1,
				now: new Date(start + seconds * 1000),
			});
		const first = await queueWebhook("approved");
		await run(0);
		expect(await run(14)).toBe(0);
		await run(15);
		expect(calls[0].id).toBe(first.delivery.id);
		expect(calls[1]).toEqual(calls[0]);
		expect(JSON.parse(calls[0].body)).toEqual({
			id: first.delivery.id,
			type: "admin_comment_approved",
			siteKey: "fangyuan",
			commentId: "c_worker_reply",
			occurredAt: expect.any(String),
		});
		expect(await repository.getRequired(first.task.id)).toMatchObject({
			status: "succeeded",
			attempts: 2,
		});
		const second = await queueWebhook("pending");
		await run(315);
		expect(await repository.getRequired(second.task.id)).toMatchObject({
			status: "failed",
			attempts: 1,
		});
		const body = JSON.parse(calls[2].body);
		expect(Object.keys(body).sort()).toEqual([
			"comment",
			"page",
			"site",
			"url",
		]);
		expect(body.comment).toHaveLength(501);
		const third = await queueWebhook("pending");
		await run(316);
		await run(331);
		expect(await run(360)).toBe(0);
		await run(361);
		expect(await repository.getRequired(third.task.id)).toMatchObject({
			status: "failed",
			attempts: 3,
		});
		expect(await run(1000)).toBe(0);
		expect(calls).toHaveLength(6);
	});

	it("defers normal deliveries on each configured limit without spending an attempt", async () => {
		const fixture = await createTestApp();
		cleanups.push(fixture.cleanup);
		const db = fixture.app.db;
		const repository = new TaskRunRepository(db);
		const [site] = await db
			.insert(sites)
			.values({ siteKey: "limits", name: "Limits", allowedOriginsJson: "[]" })
			.returning();
		const settings = createSystemSettingsDefaults();
		const limits = {
			...settings.notifications.delivery,
			perRecipientMinIntervalSec: 0,
		};
		const send = vi.fn(async () => ({}));
		const worker = new NotificationWorker({
			queue: new DatabaseTaskQueue(db),
			repository,
			adapters: { email: { send } },
			deliveryPolicy: new NotificationDeliveryPolicy(db, {
				getSettings: async () => settings,
			}),
		});
		const now = new Date("2026-06-02T10:00:00.000Z");
		const queued = { siteId: site.id, createdAt: now.toISOString() };
		await createQueuedTask(repository, queued);
		await worker.runNextNotificationTask({ limit: 1, now });
		for (const [key, limit, wait] of [
			["globalMaxPerMinute", 1, 60],
			["perChannelMaxPerMinute", 1, 60],
			["perSiteMaxPerHour", 1, 3600],
			["perRecipientMinIntervalSec", 90, 90],
			["dailyChannelBudget", 1, 14 * 3600],
			["lowPriorityDelaySec", 120, 120],
		] as const) {
			settings.notifications.delivery = { ...limits, [key]: limit };
			const { task } = await createQueuedTask(repository, {
				...queued,
				channelConfigRef: "email:default",
				type:
					key === "lowPriorityDelaySec"
						? "daily_site_digest"
						: "backend_user_comment_pending",
			});
			await worker.runNextNotificationTask({ limit: 1, now });
			expect(await repository.getRequired(task.id)).toMatchObject({
				status: "delayed",
				attempts: 0,
				claimToken: null,
				runAfter: new Date(now.getTime() + wait * 1000).toISOString(),
			});
		}
		expect(send).toHaveBeenCalledTimes(1);
		expect(
			await worker.runNextNotificationTask({
				limit: 10,
				now: new Date(now.getTime() + 59_999),
			}),
		).toBe(0);
		expect(
			await worker.runNextNotificationTask({
				limit: 10,
				now: new Date(now.getTime() + 60_000),
			}),
		).toBe(2);
		expect(send).toHaveBeenCalledTimes(3);
	});

	it("rechecks commenter subscriptions before retrying a queued reply", async () => {
		const fixture = await createTestApp();
		cleanups.push(fixture.cleanup);
		const db = fixture.app.db;
		const repository = new TaskRunRepository(db);
		const { task, delivery } = await createQueuedCommenterReplyTask(
			db,
			repository,
		);
		const send = vi.fn().mockRejectedValue(new Error("timeout"));
		const worker = new NotificationWorker({
			queue: new DatabaseTaskQueue(db),
			repository,
			retryDelaySec: 10,
			adapters: { email: { send } },
			templateContextBuilder: new NotificationTemplateContextBuilder(
				db,
				fixture.app.config.server,
			),
			deliveryPolicy: new NotificationDeliveryPolicy(db, {
				getSettings: async () => createSystemSettingsDefaults(),
			}),
		});
		const now = new Date();
		await worker.runNextNotificationTask({ limit: 1, now });
		await new CommenterPreferencesRepository(db).unsubscribe({
			siteId: Number(task.siteId),
			emailHash: delivery.recipientIdentityKey,
		});
		await worker.runNextNotificationTask({
			limit: 1,
			now: new Date(now.getTime() + 10_000),
		});
		expect(send).toHaveBeenCalledTimes(1);
		expect(await repository.getRequired(task.id)).toMatchObject({
			status: "suppressed",
			attempts: 1,
		});
		expect(await repository.getDeliveryRequired(delivery.id)).toMatchObject({
			status: "suppressed",
			lastError: { reasonCode: "commenter_unsubscribed" },
		});
	});

	it("renders saved backend templates with bounded event content and keeps the same template and context on retry", async () => {
		const fixture = await createTestApp();
		cleanups.push(fixture.cleanup);
		const db = fixture.app.db;
		const repository = new TaskRunRepository(db);
		const reply = await createQueuedCommenterReplyTask(db, repository);
		await repository.cancel(reply.task.id, { code: "TEST_NOT_SELECTED" });
		await db
			.update(adminBootstrapState)
			.set({ consolePath: "/private-console" });
		await db
			.update(comments)
			.set({
				createdAt: "2025-01-02T03:04:05.000Z",
				contentRaw: "before <script> & 中文\nline",
			})
			.where(eq(comments.id, "c_worker_reply"));
		const queued = await repository.createNotificationTaskWithDelivery({
			task: {
				type: "backend_user_comment_pending",
				siteId: reply.task.siteId,
				siteKey: "fangyuan",
				subjectType: "comment",
				subjectId: "c_worker_reply",
				payload: {
					includeCommentContent: "summary",
					contentRaw: "before <script> & 中文\nline",
				},
				payloadSummary: { channel: "email" },
				maxAttempts: 2,
			},
			delivery: {
				channel: "email",
				recipientType: "backend_user",
				recipientAddressSnapshot: "admin@example.test",
				recipientIdentityKey: "admin",
				eventFamily: "admin_comment_pending",
				templateKey: "backend_user.comment.pending",
			},
		});
		const templates = new NotificationTemplateRepository(db);
		await templates.upsert({
			key: "backend_comment_pending_email_html",
			format: "html",
			subjectTemplate: "saved {{comment.authorName}}",
			bodyTemplate:
				'<pre>{{comment.content}}</pre><p>{{time.display}}</p><a href="{{links.adminComment}}">处理评论</a>',
		});
		const send = vi
			.fn()
			.mockRejectedValueOnce(new NotificationChannelError("temporary", "retry"))
			.mockResolvedValue({ providerMessageId: "accepted" });
		const worker = new NotificationWorker({
			queue: new DatabaseTaskQueue(db),
			repository,
			adapters: { email: { send } },
			templates: new NotificationTemplateResolver(templates),
			loadEmailFormat: async () => "html",
			templateContextBuilder: new NotificationTemplateContextBuilder(
				db,
				fixture.app.config.server,
			),
			retryDelaySec: 1,
		});
		await worker.runNextNotificationTask({ limit: 1 });
		expect(send).toHaveBeenCalledWith(
			expect.objectContaining({
				subject: "saved Reply",
				format: "html",
				body: expect.stringContaining("before &lt;script&gt; &amp; 中文\nline"),
			}),
		);
		const body = send.mock.calls[0][0].body as string;
		expect(body).toContain("2025-01-02 03:04:05 UTC");
		expect(body).toContain("/qingyan/private-console?");
		expect(body).toContain("siteKey=fangyuan");
		expect(body).toContain("commentId=c_worker_reply");
		await templates.upsert({
			key: "backend_comment_pending_email_html",
			format: "html",
			bodyTemplate: "changed template",
		});
		await db
			.update(comments)
			.set({ contentRaw: "changed comment" })
			.where(eq(comments.id, "c_worker_reply"));
		await worker.runNextNotificationTask({
			limit: 1,
			now: new Date(Date.now() + 2000),
		});
		expect(send.mock.calls[1][0]).toEqual(send.mock.calls[0][0]);
		await expect(repository.getRequired(queued.task.id)).resolves.toMatchObject(
			{ status: "succeeded" },
		);
	});

	it("applies none, summary and full content levels to backend comment and parent context", async () => {
		const fixture = await createTestApp();
		cleanups.push(fixture.cleanup);
		const repository = new TaskRunRepository(fixture.app.db);
		const reply = await createQueuedCommenterReplyTask(
			fixture.app.db,
			repository,
		);
		const builder = new NotificationTemplateContextBuilder(
			fixture.app.db,
			fixture.app.config.server,
		);
		const content = "文".repeat(520);
		for (const level of ["none", "summary", "full"] as const) {
			const context = await builder.build({
				task: {
					...reply.task,
					payload: { includeCommentContent: level, contentRaw: content },
				},
				delivery: {
					...reply.delivery,
					recipientType: "backend_user",
					templateKey: "backend_user.comment.pending",
				},
			});
			const comment = context.comment as {
				content: string;
				contentNote: string;
			};
			expect(comment.content).toBe(
				level === "none"
					? ""
					: level === "full"
						? content
						: `${"文".repeat(500)}…`,
			);
			if (level === "none")
				expect((context.parent as { content: string }).content).toBe("");
			if (level === "summary") expect(comment.contentNote).toContain("截断");
		}
		const snapshot = await captureCommentEventSnapshot(
			fixture.app.db,
			"c_worker_reply",
		);
		await fixture.app.db
			.delete(comments)
			.where(eq(comments.id, "c_worker_reply"));
		const retainedEvent = await builder.build({
			task: {
				...reply.task,
				payload: { commentSnapshot: snapshot, includeCommentContent: "full" },
			},
			delivery: {
				...reply.delivery,
				recipientType: "backend_user",
				templateKey: "backend_user.comment.approved",
			},
		});
		expect((retainedEvent.comment as { content: string }).content).toBe(
			"reply content",
		);
	});

	it("commits notification intent with its transaction and retries planning failures", async () => {
		const fixture = await createTestApp();
		cleanups.push(fixture.cleanup);
		const repository = new TaskRunRepository(fixture.app.db);
		const reply = await createQueuedCommenterReplyTask(
			fixture.app.db,
			repository,
		);
		await repository.cancel(reply.task.id, { code: "TEST_NOT_SELECTED" });
		const input = {
			siteId: reply.task.siteId as number,
			siteKey: "fangyuan",
			pageKey: "/posts/worker-reply/",
			commentId: "c_worker_reply",
			source: "public_api" as const,
			status: "pending" as const,
			previousStatus: null,
			authorUserId: null,
			notifyBackend: true,
			notifyReply: false,
		};
		await expect(
			fixture.app.db.transaction(async (tx) => {
				await enqueueCommentNotificationIntent(tx, input);
				throw new Error("rollback comment");
			}),
		).rejects.toThrow("rollback comment");
		expect(
			(await fixture.app.db.select().from(taskRuns)).filter(
				(task) => task.type === "comment_notification_intent",
			),
		).toHaveLength(0);
		const intent = await fixture.app.db.transaction((tx) =>
			enqueueCommentNotificationIntent(tx, input),
		);
		const plan = vi
			.fn()
			.mockRejectedValueOnce(new Error("temporary planning failure"))
			.mockResolvedValue(undefined);
		const worker = new NotificationWorker({
			queue: new DatabaseTaskQueue(fixture.app.db),
			repository,
			planCommentNotification: plan,
		});
		await worker.runNextNotificationTask({ limit: 1 });
		await expect(
			repository.getRequired(intent?.id ?? ""),
		).resolves.toMatchObject({ status: "retrying", attempts: 1 });
		await worker.runNextNotificationTask({
			limit: 1,
			now: new Date(Date.now() + 16000),
		});
		await expect(
			repository.getRequired(intent?.id ?? ""),
		).resolves.toMatchObject({ status: "succeeded" });
		expect(plan).toHaveBeenCalledTimes(2);
	});

	it("leaves non-notification tasks queued when claiming work", async () => {
		const workspace = createTestWorkspace("qingyan-worker-category-");
		await applyInitialMigration(workspace.databaseUrl);
		const clients = createDatabaseClients(workspace.databaseUrl, {
			pool: { max: 2 },
		});
		cleanups.push(async () => {
			await clients.close();
			await workspace.cleanup();
		});
		const repository = new TaskRunRepository(clients.db);
		const maintenanceTask = await repository.create({
			type: "page_metadata_refresh",
			category: "maintenance",
			payload: { pageKey: "/posts/maintenance/" },
			payloadSummary: { pageKey: "/posts/maintenance/" },
			createdAt: "2026-01-01T00:00:00.000Z",
		});
		const { task: notificationTask } = await createQueuedTask(repository);
		const worker = new NotificationWorker({
			queue: new DatabaseTaskQueue(clients.db),
			repository,
			adapters: {
				email: {
					send: async () => ({ providerMessageId: "smtp-scoped" }),
				},
			},
		});

		const processed = await worker.runNextNotificationTask({ limit: 1 });

		expect(processed).toBe(1);
		await expect(
			repository.getRequired(notificationTask.id),
		).resolves.toMatchObject({
			status: "succeeded",
		});
		await expect(
			repository.getRequired(maintenanceTask.id),
		).resolves.toMatchObject({
			status: "queued",
			workerId: null,
		});
	});

	it("marks successful email task and delivery as sent", async () => {
		const fixture = await createTestApp();
		cleanups.push(fixture.cleanup);
		const repository = new TaskRunRepository(fixture.app.db);
		const { task, delivery } = await createQueuedTask(repository);
		const send = vi.fn(async () => ({ providerMessageId: "smtp-1" }));
		const worker = new NotificationWorker({
			queue: new DatabaseTaskQueue(fixture.app.db),
			repository,
			adapters: { email: { send } },
		});

		const processed = await worker.runNextNotificationTask({ limit: 1 });

		expect(processed).toBe(1);
		await expect(repository.getRequired(task.id)).resolves.toMatchObject({
			status: "succeeded",
			attempts: 1,
			result: { sent: 1, failed: 0 },
		});
		await expect(
			repository.getDeliveryRequired(delivery.id),
		).resolves.toMatchObject({
			status: "sent",
			providerMessageId: "smtp-1",
		});
		const events = await new TaskEventLogRepository(fixture.app.db).listForRun({
			taskRunId: task.id,
			limit: 10,
			offset: 0,
			includePrivate: true,
		});
		expect(events.items.map((event) => event.eventType)).toEqual([
			"notification.email.attempt_started",
			"notification.email.accepted",
		]);
		expect(events.items.map((event) => event.sequence)).toEqual([1, 2]);
	});

	it("writes safe structured email logs with comment and flow context", async () => {
		const fixture = await createTestApp();
		cleanups.push(fixture.cleanup);
		const repository = new TaskRunRepository(fixture.app.db);
		await repository.createNotificationTaskWithDelivery({
			task: {
				type: "reply_approved",
				siteKey: "fangyuan",
				subjectType: "comment",
				subjectId: "comment_log_context",
				payloadSummary: {
					channel: "email",
					flow: "commenter_reply",
				},
				payload: { bodyTemplate: "safe log test" },
			},
			delivery: {
				channel: "email",
				recipientType: "commenter",
				recipientAddressSnapshot: "private-reader@example.test",
				recipientIdentityKey: "commenter:private-reader",
				eventFamily: "reply_approved",
				templateKey: "commenter.reply_approved",
			},
		});
		const logApp = vi.fn(async () => undefined);
		const worker = new NotificationWorker({
			queue: new DatabaseTaskQueue(fixture.app.db),
			repository,
			adapters: {
				email: {
					send: async () => ({ providerMessageId: "provider-private" }),
				},
			},
			logApp,
		});

		expect(await worker.runNextNotificationTask({ limit: 1 })).toBe(1);
		expect(logApp).toHaveBeenCalledWith(
			expect.objectContaining({
				event: "notification.email.sent",
				siteKey: "fangyuan",
				targetType: "comment",
				targetId: "comment_log_context",
				data: expect.objectContaining({
					flow: "commenter_reply",
					sentCount: 1,
					failedCount: 0,
				}),
			}),
		);
		expect(JSON.stringify(logApp.mock.calls)).not.toContain(
			"private-reader@example.test",
		);
		expect(JSON.stringify(logApp.mock.calls)).not.toContain("provider-private");
	});

	it("keeps accepted delivery facts when structured application logging fails", async () => {
		const fixture = await createTestApp();
		cleanups.push(fixture.cleanup);
		const repository = new TaskRunRepository(fixture.app.db);
		const { task, delivery } = await createQueuedTask(repository, {
			recipientAddress: "private-recipient@example.test",
		});
		const logApp = vi
			.fn()
			.mockRejectedValueOnce(new Error("private logging sink failure"))
			.mockResolvedValue(undefined);
		const worker = new NotificationWorker({
			queue: new DatabaseTaskQueue(fixture.app.db),
			repository,
			adapters: {
				email: {
					send: async () => ({ providerMessageId: "private-provider-id" }),
				},
			},
			logApp,
		});

		expect(await worker.runNextNotificationTask({ limit: 1 })).toBe(1);

		await expect(repository.getRequired(task.id)).resolves.toMatchObject({
			status: "succeeded",
		});
		await expect(
			repository.getDeliveryRequired(delivery.id),
		).resolves.toMatchObject({ status: "sent" });
		expect(logApp).toHaveBeenCalledTimes(2);
		expect(logApp.mock.calls[1]?.[0]).toMatchObject({
			event: "notification.email.log_write_failed",
			level: "error",
		});
		const serializedLogs = JSON.stringify(logApp.mock.calls);
		expect(serializedLogs).not.toContain("private-recipient@example.test");
		expect(serializedLogs).not.toContain("private-provider-id");
		expect(serializedLogs).not.toContain("private logging sink failure");
	});

	it("resolves adapters from each delivery channel config reference", async () => {
		const fixture = await createTestApp();
		cleanups.push(fixture.cleanup);
		const repository = new TaskRunRepository(fixture.app.db);
		const { delivery } = await createQueuedTask(repository, {
			channelConfigRef: "email:transactional",
		});
		const send = vi.fn(async () => ({
			providerMessageId: "smtp-transactional",
		}));
		const resolve = vi.fn(async () => ({ send }));
		const worker = new NotificationWorker({
			queue: new DatabaseTaskQueue(fixture.app.db),
			repository,
			adapterFactory: { resolve },
		});

		expect(await worker.runNextNotificationTask({ limit: 1 })).toBe(1);

		expect(resolve).toHaveBeenCalledWith(
			expect.objectContaining({
				id: delivery.id,
				channel: "email",
				channelConfigRef: "email:transactional",
			}),
		);
		expect(send).toHaveBeenCalledOnce();
		await expect(
			repository.getDeliveryRequired(delivery.id),
		).resolves.toMatchObject({
			status: "sent",
			providerMessageId: "smtp-transactional",
		});
	});

	it("retries temporary failures with runAfter", async () => {
		const fixture = await createTestApp();
		cleanups.push(fixture.cleanup);
		const repository = new TaskRunRepository(fixture.app.db);
		const { task } = await createQueuedTask(repository, { maxAttempts: 3 });
		const worker = new NotificationWorker({
			queue: new DatabaseTaskQueue(fixture.app.db),
			repository,
			adapters: {
				email: {
					send: async () => {
						throw new NotificationChannelError("temporary", "timeout");
					},
				},
			},
			retryDelaySec: 60,
		});

		await worker.runNextNotificationTask({
			limit: 1,
			now: new Date("2026-06-02T10:00:00.000Z"),
		});

		await expect(repository.getRequired(task.id)).resolves.toMatchObject({
			status: "retrying",
			attempts: 1,
			runAfter: "2026-06-02T10:01:00.000Z",
		});
		const events = await new TaskEventLogRepository(fixture.app.db).listForRun({
			taskRunId: task.id,
			limit: 10,
			offset: 0,
			includePrivate: true,
		});
		expect(events.items.map((event) => event.eventType)).toEqual([
			"notification.email.attempt_started",
			"notification.email.attempt_failed",
			"notification.email.retry_scheduled",
		]);
		expect(JSON.stringify(events.items)).not.toContain("timeout");
	});

	it("fails a notification task that reaches the worker without a delivery", async () => {
		const fixture = await createTestApp();
		cleanups.push(fixture.cleanup);
		const repository = new TaskRunRepository(fixture.app.db);
		const task = await repository.create({
			type: "backend_user_comment_digest",
			category: "notification",
			payloadSummary: { channel: "email", flow: "site_staff_comment" },
			payload: {},
		});
		const worker = new NotificationWorker({
			queue: new DatabaseTaskQueue(fixture.app.db),
			repository,
			adapters: {},
		});

		expect(await worker.runNextNotificationTask({ limit: 1 })).toBe(1);

		await expect(repository.getRequired(task.id)).resolves.toMatchObject({
			status: "failed",
			attempts: 1,
		});
		const events = await new TaskEventLogRepository(fixture.app.db).listForRun({
			taskRunId: task.id,
			limit: 10,
			offset: 0,
			includePrivate: true,
		});
		expect(events.items.map((event) => event.eventType)).toEqual([
			"notification.email.delivery_missing",
			"notification.email.failed",
		]);
	});

	it("does not update reputation for config errors or backend-user recipient failures", async () => {
		const fixture = await createTestApp();
		cleanups.push(fixture.cleanup);
		const repository = new TaskRunRepository(fixture.app.db);
		await createQueuedTask(repository, { recipientType: "backend_user" });
		const reputation = {
			recordRecipientFailure: vi.fn(),
			recordSuccess: vi.fn(),
		};
		const worker = new NotificationWorker({
			queue: new DatabaseTaskQueue(fixture.app.db),
			repository,
			adapters: {
				email: {
					send: async () => {
						throw new NotificationChannelError("config", "missing smtp");
					},
				},
			},
			reputation,
		});

		await worker.runNextNotificationTask({ limit: 1 });

		expect(reputation.recordRecipientFailure).not.toHaveBeenCalled();
		expect(await fixture.app.db.select().from(taskRuns)).toEqual([
			expect.objectContaining({ status: "failed" }),
		]);
	});

	it("increments reputation only for commenter recipient failures", async () => {
		const fixture = await createTestApp();
		cleanups.push(fixture.cleanup);
		const repository = new TaskRunRepository(fixture.app.db);
		const { task } = await createQueuedTask(repository, {
			recipientType: "commenter",
			recipientAddress: "commenter@example.test",
		});
		const reputation = {
			recordRecipientFailure: vi.fn(),
			recordSuccess: vi.fn(),
		};
		const worker = new NotificationWorker({
			queue: new DatabaseTaskQueue(fixture.app.db),
			repository,
			adapters: {
				email: {
					send: async () => {
						throw new NotificationChannelError(
							"recipient_permanent",
							"mailbox unavailable",
						);
					},
				},
			},
			reputation,
		});

		await worker.runNextNotificationTask({ limit: 1 });

		expect(reputation.recordRecipientFailure).toHaveBeenCalledWith(
			expect.objectContaining({
				email: "commenter@example.test",
				reason: "mailbox unavailable",
			}),
		);
		await expect(repository.getRequired(task.id)).resolves.toMatchObject({
			status: "failed",
		});
	});

	it("injects commenter unsubscribe links without persisting plaintext tokens", async () => {
		const workspace = createTestWorkspace("qingyan-notification-worker-");
		await applyInitialMigration(workspace.databaseUrl);
		const clients = createDatabaseClients(workspace.databaseUrl, {
			pool: { max: 2 },
		});
		const config = createTestConfig(
			workspace.databaseUrl,
			workspace.logsDirectory,
		);
		const repository = new TaskRunRepository(clients.db);
		const { task, delivery } = await createQueuedCommenterReplyTask(
			clients.db,
			repository,
		);
		const sentMessages: Array<{ to: string; subject?: string; body: string }> =
			[];
		const worker = new NotificationWorker({
			queue: new DatabaseTaskQueue(clients.db),
			repository,
			adapters: {
				email: {
					send: async (input) => {
						sentMessages.push(input);
						return { providerMessageId: "smtp-commenter-1" };
					},
				},
			},
			templateContextBuilder: new NotificationTemplateContextBuilder(
				clients.db,
				config.server,
			),
		});

		try {
			await expect(repository.listDeliveriesForTask(task.id)).resolves.toEqual([
				expect.objectContaining({
					id: delivery.id,
					templateKey: "commenter.reply_approved",
				}),
			]);
			const processed = await worker.runNextNotificationTask({ limit: 1 });

			expect(processed).toBe(1);
			const processedDelivery = await repository.getDeliveryRequired(
				delivery.id,
			);
			expect(processedDelivery.lastError).toBeNull();
			expect(processedDelivery).toMatchObject({
				status: "sent",
			});
			await expect(repository.getRequired(task.id)).resolves.toMatchObject({
				status: "succeeded",
			});
			expect(sentMessages).toHaveLength(1);
			expect(sentMessages[0]).toMatchObject({
				to: "parent@example.com",
				subject: "[QingYan] Reply replied",
			});
			expect(sentMessages[0]?.body).toContain(
				"Reply（楼主） 在 Worker Reply 回复了你",
			);
			expect(sentMessages[0]?.body).toContain("reply content");
			expect(sentMessages[0]?.body).toContain(
				"查看页面：http://localhost:4321/posts/worker-reply/",
			);
			expect(sentMessages[0]?.body).toContain("如需退订可点击：");
			const unsubscribeUrl = sentMessages[0]?.body.match(
				/http:\/\/localhost:4401\/qingyan\/notifications\/unsubscribe\?token=([A-Za-z0-9_-]+)/u,
			);
			expect(unsubscribeUrl).toBeTruthy();
			const token = unsubscribeUrl?.[1] ?? "";
			const tokenRows = await clients.db.select().from(unsubscribeTokens);
			expect(tokenRows).toHaveLength(1);
			expect(JSON.stringify(tokenRows)).not.toContain(token);
			expect(
				JSON.stringify(await clients.db.select().from(taskRuns)),
			).not.toContain(token);

			const consume = await new UnsubscribeTokenService(
				clients.db,
				new CommenterPreferencesRepository(clients.db),
			).consume({ token });
			expect(consume).toEqual({ status: "unsubscribed" });
			await expect(
				clients.db.select().from(commenterNotificationPreferences),
			).resolves.toEqual([
				expect.objectContaining({
					email: "parent@example.com",
					notifyOnReply: false,
					source: "unsubscribe_link",
				}),
			]);
		} finally {
			await clients.close();
			await workspace.cleanup();
		}
	});
});

import { createHash } from "node:crypto";
import { eq, inArray } from "drizzle-orm";

import { afterEach, describe, expect, it } from "vitest";
import {
	adminGroups,
	adminUserGroups,
	adminUserSiteAccess,
	adminUsers,
	auditLogs,
	blacklistRules,
	commentRequestMetadata,
	comments,
	pageThreads,
	siteSettings,
	sites,
} from "../../src/db/schema";
import { hashKey } from "../../src/db/values";
import { createPasswordHash } from "../../src/modules/admin/password-hash";
import { AdminRepository } from "../../src/modules/admin/repository";
import { AdminSystemSettingsRepository } from "../../src/modules/admin/system-settings-repository";
import { serializeVerifiedAuthorSettings } from "../../src/modules/comments/verified-author";
import { TaskRunRepository } from "../../src/modules/tasks/task-run-repository";
import { loginAsAdmin, withAdminWriteAuth } from "../support/admin-login";
import { createTestApp } from "../support/test-fixtures";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
	for (const cleanup of cleanups.splice(0)) {
		await cleanup();
	}
});

async function createSecondSite(
	fixture: Awaited<ReturnType<typeof createTestApp>>,
) {
	const repository = new AdminRepository(fixture.app.db);
	await repository.createSite({
		siteKey: "qingyan",
		name: "QingYan",
		allowedOrigins: ["http://localhost:4322"],
	});
	await fixture.app.siteRegistry.loadFromDatabase(fixture.app.db);
}

async function createScopedUser(
	fixture: Awaited<ReturnType<typeof createTestApp>>,
	input: {
		username: string;
		groupKey: "site_admin" | "site_moderator";
		siteKeys: string[];
	},
) {
	const [group] = await fixture.app.db
		.select()
		.from(adminGroups)
		.where(eq(adminGroups.key, input.groupKey));
	if (!group) {
		throw new Error(`Expected group ${input.groupKey} to exist`);
	}
	await fixture.app.db.insert(adminUsers).values({
		username: input.username,
		email: `${input.username}@example.test`,
		passwordHash: createPasswordHash("replace-me"),
		displayName: input.username,
		status: "active",
	});
	const [user] = await fixture.app.db
		.select()
		.from(adminUsers)
		.where(eq(adminUsers.username, input.username));
	if (!user) {
		throw new Error(`Expected user ${input.username} to exist`);
	}
	await fixture.app.db.insert(adminUserGroups).values({
		userId: user.id,
		groupId: group.id,
	});
	for (const siteKey of input.siteKeys) {
		const [site] = await fixture.app.db
			.select()
			.from(sites)
			.where(eq(sites.siteKey, siteKey));
		if (!site) {
			throw new Error(`Expected site ${siteKey} to exist`);
		}
		await fixture.app.db.insert(adminUserSiteAccess).values({
			userId: user.id,
			siteId: site.id,
		});
	}
	return user;
}

describe("admin comments", () => {
	it("returns batched email summaries and a safe comment delivery detail", async () => {
		const fixture = await createTestApp();
		cleanups.push(fixture.cleanup);
		const { adminCookie } = await loginAsAdmin(fixture.app);
		const [site] = await fixture.app.db
			.select()
			.from(sites)
			.where(eq(sites.siteKey, "fangyuan"));
		if (!site) {
			throw new Error("Expected site to exist");
		}
		const [thread] = await fixture.app.db
			.insert(pageThreads)
			.values({
				siteId: site.id,
				pageKey: "post:email-observability",
				pageKeyHash: hashKey("post:email-observability"),
				pageTitle: "Email Observability",
				pageUrl: "/posts/email-observability/",
				commentCount: 2,
				rootCommentCount: 2,
			})
			.returning();
		await fixture.app.db.insert(comments).values([
			{
				id: "c_email_accepted",
				siteId: site.id,
				pageThreadId: thread.id,
				status: "approved",
				authorName: "Accepted",
				contentRaw: "accepted",
				contentHtml: "<p>accepted</p>",
				createdAt: "2026-08-19T10:01:00.000Z",
				updatedAt: "2026-08-19T10:01:00.000Z",
			},
			{
				id: "c_email_unknown",
				siteId: site.id,
				pageThreadId: thread.id,
				status: "approved",
				authorName: "Unknown",
				contentRaw: "unknown",
				contentHtml: "<p>unknown</p>",
				createdAt: "2026-08-19T10:00:00.000Z",
				updatedAt: "2026-08-19T10:00:00.000Z",
			},
		]);
		const taskRuns = new TaskRunRepository(fixture.app.db);
		const created = await taskRuns.createNotificationTaskWithDelivery({
			task: {
				type: "backend_user_comment_approved",
				siteId: site.id,
				siteKey: site.siteKey,
				subjectType: "comment",
				subjectId: "c_email_accepted",
				payloadSummary: {
					channel: "email",
					flow: "site_staff_comment",
				},
				payload: {},
				idempotencyKey: "email-observability-accepted",
			},
			delivery: {
				channel: "email",
				recipientType: "backend_user",
				recipientAddressSnapshot: "operator@example.test",
				recipientIdentityKey: "backend_user:1",
				eventFamily: "admin_comment_approved",
				templateKey: "backend_user.comment.approved",
			},
		});
		if (!created.delivery) {
			throw new Error("Expected delivery");
		}
		const claimed = await taskRuns.markRunning(created.task.id);
		if (!claimed) {
			throw new Error("Expected notification task claim");
		}
		await taskRuns.completeNotificationAttempt({
			taskId: created.task.id,
			claimToken: claimed.claimToken,
			outcomes: [
				{
					deliveryId: created.delivery.id,
					status: "sent",
					providerMessageId: "private-provider-id",
					sentAt: "2026-08-19T10:02:00.000Z",
				},
			],
			next: { status: "succeeded", result: { sent: 1, failed: 0 } },
			events: [],
			updatedAt: "2026-08-19T10:02:00.000Z",
		});

		const listResponse = await fixture.app.inject({
			method: "GET",
			url: "/qingyan/api/admin/comments?siteKey=fangyuan&limit=20&offset=0",
			cookies: { qingyan_admin: adminCookie.value },
		});

		expect(listResponse.statusCode).toBe(200);
		const summaries = new Map(
			listResponse
				.json()
				.items.map((comment: { id: string; emailDelivery: unknown }) => [
					comment.id,
					comment.emailDelivery,
				]),
		);
		expect(summaries.get("c_email_accepted")).toMatchObject({
			state: "accepted",
			deliveryCount: 1,
			acceptedCount: 1,
		});
		expect(summaries.get("c_email_unknown")).toMatchObject({
			state: "unknown",
			deliveryCount: 0,
		});

		const detailResponse = await fixture.app.inject({
			method: "GET",
			url: "/qingyan/api/admin/comments/c_email_accepted/email-delivery-status",
			cookies: { qingyan_admin: adminCookie.value },
		});
		expect(detailResponse.statusCode).toBe(200);
		expect(detailResponse.json()).toMatchObject({
			commentId: "c_email_accepted",
			canViewTaskRecords: true,
			summary: { state: "accepted", acceptedCount: 1 },
			groups: [
				{
					flow: "site_staff_comment",
					state: "accepted",
					items: [
						{
							kind: "delivery",
							state: "accepted",
							recipient: {
								label: "站点人员",
								address: "o***@example.test",
							},
						},
					],
				},
			],
		});
		const detailJson = detailResponse.body;
		expect(detailJson).not.toContain("operator@example.test");
		expect(detailJson).not.toContain("private-provider-id");
		expect(detailJson).not.toContain(created.task.id);
		expect(detailJson).not.toContain(created.delivery.id);

		await createScopedUser(fixture, {
			username: "email-status-moderator",
			groupKey: "site_moderator",
			siteKeys: ["fangyuan"],
		});
		const moderator = await loginAsAdmin(fixture.app, {
			username: "email-status-moderator",
			password: "replace-me",
		});
		const moderatorResponse = await fixture.app.inject({
			method: "GET",
			url: "/qingyan/api/admin/comments/c_email_accepted/email-delivery-status",
			cookies: { qingyan_admin: moderator.adminCookie.value },
		});
		expect(moderatorResponse.statusCode).toBe(200);
		expect(moderatorResponse.json()).toMatchObject({
			commentId: "c_email_accepted",
			canViewTaskRecords: false,
			summary: { state: "accepted" },
		});
	});

	it("defaults admin comments to active statuses and keeps spam and trash in explicit views", async () => {
		const fixture = await createTestApp();
		cleanups.push(fixture.cleanup);

		const { adminCookie } = await loginAsAdmin(fixture.app);
		const [site] = await fixture.app.db
			.select()
			.from(sites)
			.where(eq(sites.siteKey, "fangyuan"));
		if (!site) {
			throw new Error("Expected site to exist");
		}

		await fixture.app.db.insert(pageThreads).values({
			siteId: site.id,
			pageKey: "post:admin-comment-views",
			pageKeyHash: hashKey("post:admin-comment-views"),
			pageTitle: "Admin Comment Views",
			pageUrl: "/posts/admin-comment-views/",
			commentCount: 4,
			rootCommentCount: 4,
		});
		const [thread] = await fixture.app.db
			.select()
			.from(pageThreads)
			.where(eq(pageThreads.pageKey, "post:admin-comment-views"));
		if (!thread) {
			throw new Error("Expected thread to exist");
		}

		await fixture.app.db.insert(comments).values([
			{
				id: "c_admin_view_pending",
				siteId: site.id,
				pageThreadId: thread.id,
				parentId: null,
				status: "pending",
				authorName: "Pending",
				contentRaw: "pending",
				contentHtml: "<p>pending</p>",
				createdAt: "2026-05-28T10:00:00.000Z",
				updatedAt: "2026-05-28T10:00:00.000Z",
			},
			{
				id: "c_admin_view_approved",
				siteId: site.id,
				pageThreadId: thread.id,
				parentId: null,
				status: "approved",
				authorName: "Approved",
				contentRaw: "approved",
				contentHtml: "<p>approved</p>",
				createdAt: "2026-05-28T10:01:00.000Z",
				updatedAt: "2026-05-28T10:01:00.000Z",
			},
			{
				id: "c_admin_view_spam",
				siteId: site.id,
				pageThreadId: thread.id,
				parentId: null,
				status: "spam",
				authorName: "Spam",
				contentRaw: "spam",
				contentHtml: "<p>spam</p>",
				createdAt: "2026-05-28T10:02:00.000Z",
				updatedAt: "2026-05-28T10:02:00.000Z",
			},
			{
				id: "c_admin_view_trash",
				siteId: site.id,
				pageThreadId: thread.id,
				parentId: null,
				status: "trash",
				authorName: "Trash",
				contentRaw: "trash",
				contentHtml: "<p>trash</p>",
				createdAt: "2026-05-28T10:03:00.000Z",
				updatedAt: "2026-05-28T10:03:00.000Z",
			},
		]);

		const cookies = {
			qingyan_admin: adminCookie?.value ?? "",
		};
		const defaultList = await fixture.app.inject({
			method: "GET",
			url: "/qingyan/api/admin/comments?siteKey=fangyuan&limit=20&offset=0",
			cookies,
		});
		expect(defaultList.statusCode).toBe(200);
		expect(
			defaultList.json().items.map((comment: { id: string }) => comment.id),
		).toEqual(["c_admin_view_approved", "c_admin_view_pending"]);
		expect(
			defaultList
				.json()
				.items.every(
					(comment: { siteKey?: string }) => comment.siteKey === "fangyuan",
				),
		).toBe(true);
		expect(defaultList.json().pagination.totalCount).toBe(2);

		const spamList = await fixture.app.inject({
			method: "GET",
			url: "/qingyan/api/admin/comments?siteKey=fangyuan&status=spam&limit=20&offset=0",
			cookies,
		});
		expect(spamList.statusCode).toBe(200);
		expect(
			spamList.json().items.map((comment: { id: string }) => comment.id),
		).toEqual(["c_admin_view_spam"]);
		expect(spamList.json().pagination.totalCount).toBe(1);

		const trashList = await fixture.app.inject({
			method: "GET",
			url: "/qingyan/api/admin/comments?siteKey=fangyuan&status=trash&limit=20&offset=0",
			cookies,
		});
		expect(trashList.statusCode).toBe(200);
		expect(
			trashList.json().items.map((comment: { id: string }) => comment.id),
		).toEqual(["c_admin_view_trash"]);
		expect(trashList.json().pagination.totalCount).toBe(1);
		for (const commentId of ["c_admin_view_pending", "c_admin_view_spam"]) {
			const target = await fixture.app.inject({
				method: "GET",
				url: `/qingyan/api/admin/comments?siteKey=fangyuan&commentId=${commentId}&limit=1&offset=0`,
				cookies,
			});
			expect(target.statusCode).toBe(200);
			expect(
				target.json().items.map((comment: { id: string }) => comment.id),
			).toEqual([commentId]);
			expect(target.json().pagination.totalCount).toBe(1);
		}
	});

	it("returns admin comment avatar urls when external avatars are enabled", async () => {
		const fixture = await createTestApp();
		cleanups.push(fixture.cleanup);

		const { adminCookie } = await loginAsAdmin(fixture.app);
		const [site] = await fixture.app.db
			.select()
			.from(sites)
			.where(eq(sites.siteKey, "fangyuan"));
		if (!site) {
			throw new Error("Expected site to exist");
		}

		const systemSettings = new AdminSystemSettingsRepository(fixture.app.db);
		await systemSettings.upsert("avatar", "external.enabled", true);
		await systemSettings.upsert(
			"avatar",
			"external.baseUrl",
			"https://cravatar.cn/avatar",
		);
		await systemSettings.upsert("avatar", "external.hashAlgorithm", "md5");
		await systemSettings.upsert(
			"avatar",
			"external.query",
			"s=160&d=identicon",
		);

		await fixture.app.db.insert(pageThreads).values({
			siteId: site.id,
			pageKey: "post:admin-avatar",
			pageKeyHash: hashKey("post:admin-avatar"),
			pageTitle: "Admin Avatar",
			pageUrl: "/posts/admin-avatar/",
			commentCount: 1,
			rootCommentCount: 1,
		});
		const [thread] = await fixture.app.db
			.select()
			.from(pageThreads)
			.where(eq(pageThreads.pageKey, "post:admin-avatar"));
		if (!thread) {
			throw new Error("Expected thread to exist");
		}

		const aliceMd5 = createHash("md5")
			.update("alice@example.com")
			.digest("hex");
		await fixture.app.db.insert(comments).values({
			id: "c_admin_avatar",
			siteId: site.id,
			pageThreadId: thread.id,
			parentId: null,
			status: "approved",
			authorName: "Alice",
			authorEmail: "alice@example.com",
			contentRaw: "avatar",
			contentHtml: "<p>avatar</p>",
			createdAt: "2026-05-28T10:00:00.000Z",
			updatedAt: "2026-05-28T10:00:00.000Z",
		});

		const enabledList = await fixture.app.inject({
			method: "GET",
			url: "/qingyan/api/admin/comments?siteKey=fangyuan&limit=20&offset=0",
			cookies: {
				qingyan_admin: adminCookie?.value ?? "",
			},
		});
		expect(enabledList.statusCode).toBe(200);
		expect(enabledList.json().items[0]).toMatchObject({
			id: "c_admin_avatar",
			authorAvatarUrl: `https://cravatar.cn/avatar/${aliceMd5}?s=160&d=identicon`,
		});
		expect(enabledList.json().items[0].authorGravatarUrl).toBeUndefined();

		await systemSettings.upsert("avatar", "external.enabled", false);
		const disabledList = await fixture.app.inject({
			method: "GET",
			url: "/qingyan/api/admin/comments?siteKey=fangyuan&limit=20&offset=0",
			cookies: {
				qingyan_admin: adminCookie?.value ?? "",
			},
		});
		expect(disabledList.statusCode).toBe(200);
		expect(disabledList.json().items[0]).toMatchObject({
			id: "c_admin_avatar",
			authorAvatarUrl: null,
		});
	});

	it("lists, updates, moves comments to trash and permanently deletes only trashed comments", async () => {
		const fixture = await createTestApp();
		cleanups.push(fixture.cleanup);

		const { adminCookie, csrfToken } = await loginAsAdmin(fixture.app);

		const [site] = await fixture.app.db
			.select()
			.from(sites)
			.where(eq(sites.siteKey, "fangyuan"));
		if (!site) {
			throw new Error("Expected site to exist");
		}

		await fixture.app.db.insert(pageThreads).values({
			siteId: site.id,
			pageKey: "post:admin-comments",
			pageKeyHash: hashKey("post:admin-comments"),
			pageTitle: "Admin Comments",
			pageUrl: "/posts/admin-comments/",
			commentCount: 1,
			rootCommentCount: 1,
		});
		const [thread] = await fixture.app.db
			.select()
			.from(pageThreads)
			.where(eq(pageThreads.pageKey, "post:admin-comments"));
		if (!thread) {
			throw new Error("Expected thread to exist");
		}

		await fixture.app.db.insert(comments).values({
			id: "c_admin_1",
			siteId: site.id,
			pageThreadId: thread.id,
			parentId: null,
			status: "pending",
			authorName: "Admin Test",
			authorEmail: "admin@example.com",
			contentRaw: "pending comment",
			contentHtml: "<p>pending comment</p>",
			replyCount: 0,
			voteUpCount: 0,
			voteDownCount: 0,
			createdAt: "2026-04-17T10:00:00.000Z",
			updatedAt: "2026-04-17T10:00:00.000Z",
		});
		await fixture.app.db.insert(commentRequestMetadata).values({
			commentId: "c_admin_1",
			authorIp: "203.0.113.10",
			authorUserAgent: "QingYan Test Browser",
			ipCountry: "中国",
			ipRegion: "广东",
			ipCity: "深圳",
			ipIsp: "电信",
			ipLocationSource: "ip2region",
			deviceBrowser: "chrome",
			deviceBrowserVersion: "120.0.0.0",
			deviceOs: "windows",
			deviceOsVersion: "10",
			deviceType: "desktop",
			deviceIcon: "chrome",
			deviceSource: "ua-parser-js",
		});
		await fixture.app.db.insert(blacklistRules).values([
			{
				siteId: site.id,
				scope: "post",
				targetType: "email",
				targetValue: "admin@example.com",
				matchMode: "exact",
				source: "manual",
			},
			{
				siteId: site.id,
				scope: "post",
				targetType: "ip",
				targetValue: "203.0.113.10",
				matchMode: "exact",
				source: "manual",
			},
		]);

		const listResponse = await fixture.app.inject({
			method: "GET",
			url: "/qingyan/api/admin/comments?siteKey=fangyuan&limit=20&offset=0",
			cookies: {
				qingyan_admin: adminCookie?.value ?? "",
			},
		});
		expect(listResponse.statusCode).toBe(200);
		expect(listResponse.json()).toMatchObject({
			items: [
				{
					id: "c_admin_1",
					status: "pending",
					authorEmail: "admin@example.com",
					authorIp: "203.0.113.10",
					authorUserAgent: "QingYan Test Browser",
					requestMeta: {
						ip: {
							raw: "203.0.113.10",
							location: {
								label: "中国 / 广东 / 深圳",
								country: "中国",
								region: "广东",
								city: "深圳",
								isp: "电信",
								source: "ip2region",
							},
						},
						userAgent: {
							raw: "QingYan Test Browser",
							device: {
								label: "chrome 120 / windows 10 / desktop",
								browser: "chrome",
								browserVersion: "120.0.0.0",
								os: "windows",
								osVersion: "10",
								type: "desktop",
								icon: "chrome",
								source: "ua-parser-js",
							},
						},
					},
					blacklist: {
						email: true,
						ip: true,
					},
					pageUrl: "http://localhost:4321/posts/admin-comments/",
				},
			],
			pagination: {
				totalCount: 1,
			},
		});

		const patchResponse = await fixture.app.inject({
			method: "PATCH",
			url: "/qingyan/api/admin/comments/c_admin_1",
			...withAdminWriteAuth({
				adminCookie,
				csrfToken,
			}),
			payload: {
				status: "approved",
				isPinned: true,
			},
		});
		expect(patchResponse.statusCode).toBe(200);
		expect(patchResponse.json()).toMatchObject({
			comment: {
				id: "c_admin_1",
				status: "approved",
				isPinned: true,
			},
		});

		const deleteBeforeTrashResponse = await fixture.app.inject({
			method: "DELETE",
			url: "/qingyan/api/admin/comments/c_admin_1",
			...withAdminWriteAuth({
				adminCookie,
				csrfToken,
			}),
		});
		expect(deleteBeforeTrashResponse.statusCode).toBe(400);
		expect(deleteBeforeTrashResponse.json()).toMatchObject({
			error: {
				code: "COMMENT_NOT_IN_TRASH",
			},
		});

		const moveToTrashResponse = await fixture.app.inject({
			method: "PATCH",
			url: "/qingyan/api/admin/comments/c_admin_1",
			...withAdminWriteAuth({
				adminCookie,
				csrfToken,
			}),
			payload: {
				status: "trash",
			},
		});
		expect(moveToTrashResponse.statusCode).toBe(200);
		expect(moveToTrashResponse.json()).toMatchObject({
			comment: {
				id: "c_admin_1",
				status: "trash",
			},
		});

		const [trashedComment] = await fixture.app.db
			.select()
			.from(comments)
			.where(eq(comments.id, "c_admin_1"));
		expect(trashedComment?.status).toBe("trash");
		expect(trashedComment?.deletedAt).toBeNull();

		const trashList = await fixture.app.inject({
			method: "GET",
			url: "/qingyan/api/admin/comments?siteKey=fangyuan&status=trash&limit=20&offset=0",
			cookies: {
				qingyan_admin: adminCookie?.value ?? "",
			},
		});
		expect(trashList.statusCode).toBe(200);
		expect(trashList.json()).toMatchObject({
			items: [
				{
					id: "c_admin_1",
					status: "trash",
				},
			],
			pagination: {
				totalCount: 1,
			},
		});

		const permanentDeleteResponse = await fixture.app.inject({
			method: "DELETE",
			url: "/qingyan/api/admin/comments/c_admin_1",
			...withAdminWriteAuth({
				adminCookie,
				csrfToken,
			}),
		});
		expect(permanentDeleteResponse.statusCode).toBe(200);
		expect(permanentDeleteResponse.json()).toMatchObject({
			comment: {
				id: "c_admin_1",
				status: "trash",
			},
		});

		const [deletedComment] = await fixture.app.db
			.select()
			.from(comments)
			.where(eq(comments.id, "c_admin_1"));
		expect(deletedComment?.status).toBe("trash");
		expect(deletedComment?.deletedAt).not.toBeNull();
	});

	it("refreshes one comment ip location metadata from raw stored ip", async () => {
		const fixture = await createTestApp();
		cleanups.push(fixture.cleanup);

		const { adminCookie, csrfToken } = await loginAsAdmin(fixture.app);
		const systemSettings = new AdminSystemSettingsRepository(fixture.app.db);
		await systemSettings.upsert(
			"ipRegion",
			"ipv4.dbPath",
			"./data/missing-ip2region-v4.xdb",
		);
		const [site] = await fixture.app.db
			.select()
			.from(sites)
			.where(eq(sites.siteKey, "fangyuan"));
		if (!site) {
			throw new Error("Expected site to exist");
		}

		await fixture.app.db.insert(pageThreads).values({
			siteId: site.id,
			pageKey: "post:metadata-refresh",
			pageKeyHash: hashKey("post:metadata-refresh"),
			pageTitle: "Metadata Refresh",
			pageUrl: "/posts/metadata-refresh/",
		});
		const [thread] = await fixture.app.db
			.select()
			.from(pageThreads)
			.where(eq(pageThreads.pageKey, "post:metadata-refresh"));
		if (!thread) {
			throw new Error("Expected thread to exist");
		}
		await fixture.app.db.insert(comments).values({
			id: "c_refresh_location",
			siteId: site.id,
			pageThreadId: thread.id,
			status: "approved",
			authorName: "Refresh",
			contentRaw: "refresh location",
			contentHtml: "<p>refresh location</p>",
		});
		await fixture.app.db.insert(commentRequestMetadata).values({
			commentId: "c_refresh_location",
			authorIp: "203.0.113.44",
			ipLocationError: "old_error",
		});

		const refreshResponse = await fixture.app.inject({
			method: "POST",
			url: "/qingyan/api/admin/comments/c_refresh_location/metadata/refresh",
			...withAdminWriteAuth({
				adminCookie,
				csrfToken,
			}),
		});

		expect(refreshResponse.statusCode).toBe(200);
		expect(refreshResponse.json()).toMatchObject({
			metadata: {
				commentId: "c_refresh_location",
				authorIp: "203.0.113.44",
				ipLocationError: "xdb_not_found",
			},
		});
		const [metadata] = await fixture.app.db
			.select()
			.from(commentRequestMetadata)
			.where(eq(commentRequestMetadata.commentId, "c_refresh_location"));
		expect(metadata).toMatchObject({
			authorIp: "203.0.113.44",
			ipLocationError: "xdb_not_found",
		});

		const listResponse = await fixture.app.inject({
			method: "GET",
			url: "/qingyan/api/admin/comments?siteKey=fangyuan&limit=20&offset=0",
			cookies: {
				qingyan_admin: adminCookie?.value ?? "",
			},
		});
		expect(listResponse.statusCode).toBe(200);
		expect(listResponse.json().items[0]).toMatchObject({
			id: "c_refresh_location",
			authorIpLocation: {
				error: "xdb_not_found",
			},
		});
	});

	it("bulk updates comment status and flags", async () => {
		const fixture = await createTestApp();
		cleanups.push(fixture.cleanup);
		const { adminCookie, csrfToken } = await loginAsAdmin(fixture.app);
		const [site] = await fixture.app.db
			.select()
			.from(sites)
			.where(eq(sites.siteKey, "fangyuan"));
		if (!site) {
			throw new Error("Expected site to exist");
		}

		await fixture.app.db.insert(pageThreads).values({
			siteId: site.id,
			pageKey: "post:bulk-update",
			pageKeyHash: hashKey("post:bulk-update"),
			pageTitle: "Bulk Update",
			pageUrl: "/posts/bulk-update/",
			commentCount: 2,
			rootCommentCount: 2,
		});
		const [thread] = await fixture.app.db
			.select()
			.from(pageThreads)
			.where(eq(pageThreads.pageKey, "post:bulk-update"));
		if (!thread) {
			throw new Error("Expected thread to exist");
		}
		await fixture.app.db.insert(comments).values([
			{
				id: "c_bulk_update_1",
				siteId: site.id,
				pageThreadId: thread.id,
				status: "pending",
				authorName: "Bulk Update 1",
				contentRaw: "bulk update 1",
				contentHtml: "<p>bulk update 1</p>",
			},
			{
				id: "c_bulk_update_2",
				siteId: site.id,
				pageThreadId: thread.id,
				status: "pending",
				authorName: "Bulk Update 2",
				contentRaw: "bulk update 2",
				contentHtml: "<p>bulk update 2</p>",
			},
		]);

		const response = await fixture.app.inject({
			method: "POST",
			url: "/qingyan/api/admin/comments/bulk-update",
			...withAdminWriteAuth({
				adminCookie,
				csrfToken,
			}),
			payload: {
				commentIds: ["c_bulk_update_1", "c_bulk_update_2"],
				patch: {
					status: "approved",
					isFolded: true,
				},
			},
		});

		expect(response.statusCode).toBe(200);
		expect(response.json()).toMatchObject({
			updatedCount: 2,
			comments: [
				{
					id: "c_bulk_update_1",
					status: "approved",
					isFolded: true,
				},
				{
					id: "c_bulk_update_2",
					status: "approved",
					isFolded: true,
				},
			],
		});
	});

	it("rejects bulk comment updates without csrf and over 100 ids", async () => {
		const fixture = await createTestApp();
		cleanups.push(fixture.cleanup);
		const { adminCookie, csrfToken } = await loginAsAdmin(fixture.app);

		const missingCsrf = await fixture.app.inject({
			method: "POST",
			url: "/qingyan/api/admin/comments/bulk-update",
			cookies: {
				qingyan_admin: adminCookie?.value ?? "",
			},
			payload: {
				commentIds: ["c_missing_csrf"],
				patch: {
					status: "approved",
				},
			},
		});
		expect(missingCsrf.statusCode).toBe(403);

		const tooManyIds = await fixture.app.inject({
			method: "POST",
			url: "/qingyan/api/admin/comments/bulk-update",
			...withAdminWriteAuth({
				adminCookie,
				csrfToken,
			}),
			payload: {
				commentIds: Array.from({ length: 101 }, (_, index) => `c_${index}`),
				patch: {
					status: "approved",
				},
			},
		});
		expect(tooManyIds.statusCode).toBe(400);
	});

	it("bulk refreshes selected comment ip metadata", async () => {
		const fixture = await createTestApp();
		cleanups.push(fixture.cleanup);
		const { adminCookie, csrfToken } = await loginAsAdmin(fixture.app);
		const systemSettings = new AdminSystemSettingsRepository(fixture.app.db);
		await systemSettings.upsert(
			"ipRegion",
			"ipv4.dbPath",
			"./data/missing-ip2region-v4.xdb",
		);
		const [site] = await fixture.app.db
			.select()
			.from(sites)
			.where(eq(sites.siteKey, "fangyuan"));
		if (!site) {
			throw new Error("Expected site to exist");
		}

		await fixture.app.db.insert(pageThreads).values({
			siteId: site.id,
			pageKey: "post:bulk-metadata-refresh",
			pageKeyHash: hashKey("post:bulk-metadata-refresh"),
			pageTitle: "Bulk Metadata Refresh",
			pageUrl: "/posts/bulk-metadata-refresh/",
			commentCount: 2,
			rootCommentCount: 2,
		});
		const [thread] = await fixture.app.db
			.select()
			.from(pageThreads)
			.where(eq(pageThreads.pageKey, "post:bulk-metadata-refresh"));
		if (!thread) {
			throw new Error("Expected thread to exist");
		}
		await fixture.app.db.insert(comments).values([
			{
				id: "c_bulk_refresh_1",
				siteId: site.id,
				pageThreadId: thread.id,
				status: "approved",
				authorName: "Bulk Refresh 1",
				contentRaw: "bulk refresh 1",
				contentHtml: "<p>bulk refresh 1</p>",
			},
			{
				id: "c_bulk_refresh_2",
				siteId: site.id,
				pageThreadId: thread.id,
				status: "approved",
				authorName: "Bulk Refresh 2",
				contentRaw: "bulk refresh 2",
				contentHtml: "<p>bulk refresh 2</p>",
			},
		]);
		await fixture.app.db.insert(commentRequestMetadata).values([
			{
				commentId: "c_bulk_refresh_1",
				authorIp: "203.0.113.21",
				ipLocationError: "old_error",
			},
			{
				commentId: "c_bulk_refresh_2",
				authorIp: "203.0.113.22",
				ipLocationError: "old_error",
			},
		]);

		const response = await fixture.app.inject({
			method: "POST",
			url: "/qingyan/api/admin/comments/metadata/refresh",
			...withAdminWriteAuth({
				adminCookie,
				csrfToken,
			}),
			payload: {
				commentIds: ["c_bulk_refresh_1", "c_bulk_refresh_2"],
			},
		});

		expect(response.statusCode).toBe(200);
		expect(response.json()).toMatchObject({
			refreshedCount: 2,
			failedCount: 0,
			items: [
				expect.objectContaining({
					commentId: "c_bulk_refresh_1",
					ipLocationError: "xdb_not_found",
				}),
				expect.objectContaining({
					commentId: "c_bulk_refresh_2",
					ipLocationError: "xdb_not_found",
				}),
			],
		});
	});

	it("bulk moves comments to trash and clears only trashed comments", async () => {
		const fixture = await createTestApp();
		cleanups.push(fixture.cleanup);

		const { adminCookie, csrfToken } = await loginAsAdmin(fixture.app);
		const [site] = await fixture.app.db
			.select()
			.from(sites)
			.where(eq(sites.siteKey, "fangyuan"));
		if (!site) {
			throw new Error("Expected site to exist");
		}

		await fixture.app.db.insert(pageThreads).values({
			siteId: site.id,
			pageKey: "post:bulk-trash",
			pageKeyHash: hashKey("post:bulk-trash"),
			pageTitle: "Bulk Trash",
			pageUrl: "/posts/bulk-trash/",
			commentCount: 4,
			rootCommentCount: 4,
		});
		const [thread] = await fixture.app.db
			.select()
			.from(pageThreads)
			.where(eq(pageThreads.pageKey, "post:bulk-trash"));
		if (!thread) {
			throw new Error("Expected thread to exist");
		}

		await fixture.app.db.insert(comments).values([
			{
				id: "c_bulk_pending",
				siteId: site.id,
				pageThreadId: thread.id,
				parentId: null,
				status: "pending",
				authorName: "Pending",
				contentRaw: "pending comment",
				contentHtml: "<p>pending comment</p>",
				replyCount: 0,
				voteUpCount: 0,
				voteDownCount: 0,
				createdAt: "2026-05-28T10:00:00.000Z",
				updatedAt: "2026-05-28T10:00:00.000Z",
			},
			{
				id: "c_bulk_approved",
				siteId: site.id,
				pageThreadId: thread.id,
				parentId: null,
				status: "approved",
				authorName: "Approved",
				contentRaw: "approved comment",
				contentHtml: "<p>approved comment</p>",
				replyCount: 0,
				voteUpCount: 0,
				voteDownCount: 0,
				createdAt: "2026-05-28T10:01:00.000Z",
				updatedAt: "2026-05-28T10:01:00.000Z",
			},
			{
				id: "c_bulk_trash",
				siteId: site.id,
				pageThreadId: thread.id,
				parentId: null,
				status: "trash",
				authorName: "Trash",
				contentRaw: "trash comment",
				contentHtml: "<p>trash comment</p>",
				replyCount: 0,
				voteUpCount: 0,
				voteDownCount: 0,
				createdAt: "2026-05-28T10:02:00.000Z",
				updatedAt: "2026-05-28T10:02:00.000Z",
			},
			{
				id: "c_bulk_spam",
				siteId: site.id,
				pageThreadId: thread.id,
				parentId: null,
				status: "spam",
				authorName: "Spam",
				contentRaw: "spam comment",
				contentHtml: "<p>spam comment</p>",
				replyCount: 0,
				voteUpCount: 0,
				voteDownCount: 0,
				createdAt: "2026-05-28T10:03:00.000Z",
				updatedAt: "2026-05-28T10:03:00.000Z",
			},
		]);

		const bulkTrashResponse = await fixture.app.inject({
			method: "POST",
			url: "/qingyan/api/admin/comments/bulk-trash",
			...withAdminWriteAuth({
				adminCookie,
				csrfToken,
			}),
			payload: {
				commentIds: ["c_bulk_pending", "c_bulk_approved"],
			},
		});
		expect(bulkTrashResponse.statusCode).toBe(200);
		expect(bulkTrashResponse.json()).toMatchObject({
			updatedCount: 2,
			comments: [
				{ id: "c_bulk_pending", status: "trash" },
				{ id: "c_bulk_approved", status: "trash" },
			],
		});

		const afterBulkTrash = await fixture.app.db
			.select()
			.from(comments)
			.where(
				inArray(comments.id, [
					"c_bulk_pending",
					"c_bulk_approved",
					"c_bulk_trash",
					"c_bulk_spam",
				]),
			);
		expect(
			Object.fromEntries(
				afterBulkTrash.map((comment) => [
					comment.id,
					{ status: comment.status, deletedAt: comment.deletedAt },
				]),
			),
		).toMatchObject({
			c_bulk_pending: { status: "trash", deletedAt: null },
			c_bulk_approved: { status: "trash", deletedAt: null },
			c_bulk_trash: { status: "trash", deletedAt: null },
			c_bulk_spam: { status: "spam", deletedAt: null },
		});

		const clearTrashResponse = await fixture.app.inject({
			method: "POST",
			url: "/qingyan/api/admin/comments/trash/clear",
			...withAdminWriteAuth({
				adminCookie,
				csrfToken,
			}),
			payload: {
				siteKey: "fangyuan",
			},
		});
		expect(clearTrashResponse.statusCode).toBe(200);
		expect(clearTrashResponse.json()).toMatchObject({
			deletedCount: 3,
		});

		const afterClearTrash = await fixture.app.db
			.select()
			.from(comments)
			.where(
				inArray(comments.id, [
					"c_bulk_pending",
					"c_bulk_approved",
					"c_bulk_trash",
					"c_bulk_spam",
				]),
			);
		expect(
			Object.fromEntries(
				afterClearTrash.map((comment) => [comment.id, comment.deletedAt]),
			),
		).toMatchObject({
			c_bulk_spam: null,
		});
		for (const comment of afterClearTrash.filter(
			(comment) => comment.status === "trash",
		)) {
			expect(comment.deletedAt).not.toBeNull();
		}
	});

	it("rejects mixed-site bulk trash payloads for site-scoped users", async () => {
		const fixture = await createTestApp();
		cleanups.push(fixture.cleanup);
		await createSecondSite(fixture);
		await createScopedUser(fixture, {
			username: "comment-site-moderator",
			groupKey: "site_moderator",
			siteKeys: ["fangyuan"],
		});
		const [fangyuan] = await fixture.app.db
			.select()
			.from(sites)
			.where(eq(sites.siteKey, "fangyuan"));
		const [qingyan] = await fixture.app.db
			.select()
			.from(sites)
			.where(eq(sites.siteKey, "qingyan"));
		if (!fangyuan || !qingyan) {
			throw new Error("Expected both sites to exist");
		}
		await fixture.app.db.insert(pageThreads).values([
			{
				siteId: fangyuan.id,
				pageKey: "post:mixed-fangyuan",
				pageKeyHash: hashKey("post:mixed-fangyuan"),
				pageTitle: "Mixed Fangyuan",
			},
			{
				siteId: qingyan.id,
				pageKey: "post:mixed-qingyan",
				pageKeyHash: hashKey("post:mixed-qingyan"),
				pageTitle: "Mixed QingYan",
			},
		]);
		const threads = await fixture.app.db.select().from(pageThreads);
		const fangyuanThread = threads.find(
			(thread) => thread.pageKey === "post:mixed-fangyuan",
		);
		const qingyanThread = threads.find(
			(thread) => thread.pageKey === "post:mixed-qingyan",
		);
		if (!fangyuanThread || !qingyanThread) {
			throw new Error("Expected both threads to exist");
		}
		await fixture.app.db.insert(comments).values([
			{
				id: "c_mixed_fangyuan",
				siteId: fangyuan.id,
				pageThreadId: fangyuanThread.id,
				status: "approved",
				authorName: "FangYuan",
				contentRaw: "fangyuan",
				contentHtml: "<p>fangyuan</p>",
			},
			{
				id: "c_mixed_qingyan",
				siteId: qingyan.id,
				pageThreadId: qingyanThread.id,
				status: "approved",
				authorName: "QingYan",
				contentRaw: "qingyan",
				contentHtml: "<p>qingyan</p>",
			},
		]);
		const moderator = await loginAsAdmin(fixture.app, {
			username: "comment-site-moderator",
			password: "replace-me",
		});
		const hiddenTarget = await fixture.app.inject({
			method: "GET",
			url: "/qingyan/api/admin/comments?siteKey=qingyan&commentId=c_mixed_qingyan",
			cookies: { qingyan_admin: moderator.adminCookie?.value ?? "" },
		});
		expect(hiddenTarget.statusCode).toBe(403);

		const response = await fixture.app.inject({
			method: "POST",
			url: "/qingyan/api/admin/comments/bulk-trash",
			...withAdminWriteAuth(moderator),
			payload: {
				commentIds: ["c_mixed_fangyuan", "c_mixed_qingyan"],
			},
		});

		expect(response.statusCode).toBe(403);
		expect(response.json()).toMatchObject({
			error: {
				code: "ADMIN_SITE_ACCESS_REQUIRED",
			},
		});
		const rows = await fixture.app.db
			.select()
			.from(comments)
			.where(inArray(comments.id, ["c_mixed_fangyuan", "c_mixed_qingyan"]));
		expect(rows.map((comment) => [comment.id, comment.status]).sort()).toEqual([
			["c_mixed_fangyuan", "approved"],
			["c_mixed_qingyan", "approved"],
		]);
	});

	it("writes admin_user audits for comment trash and permanent delete operations", async () => {
		const fixture = await createTestApp();
		cleanups.push(fixture.cleanup);
		const admin = await loginAsAdmin(fixture.app);
		const [site] = await fixture.app.db
			.select()
			.from(sites)
			.where(eq(sites.siteKey, "fangyuan"));
		const [adminUser] = await fixture.app.db
			.select()
			.from(adminUsers)
			.where(eq(adminUsers.username, "admin"));
		if (!site || !adminUser) {
			throw new Error("Expected site and admin user");
		}
		await fixture.app.db.insert(pageThreads).values({
			siteId: site.id,
			pageKey: "post:comment-audit",
			pageKeyHash: hashKey("post:comment-audit"),
			pageTitle: "Comment Audit",
			commentCount: 2,
			rootCommentCount: 2,
		});
		const [thread] = await fixture.app.db
			.select()
			.from(pageThreads)
			.where(eq(pageThreads.pageKey, "post:comment-audit"));
		if (!thread) {
			throw new Error("Expected thread");
		}
		await fixture.app.db.insert(comments).values([
			{
				id: "c_comment_audit_single",
				siteId: site.id,
				pageThreadId: thread.id,
				status: "trash",
				authorName: "Single",
				contentRaw: "single",
				contentHtml: "<p>single</p>",
			},
			{
				id: "c_comment_audit_bulk",
				siteId: site.id,
				pageThreadId: thread.id,
				status: "approved",
				authorName: "Bulk",
				contentRaw: "bulk",
				contentHtml: "<p>bulk</p>",
			},
		]);

		const bulkTrash = await fixture.app.inject({
			method: "POST",
			url: "/qingyan/api/admin/comments/bulk-trash",
			...withAdminWriteAuth(admin),
			payload: {
				commentIds: ["c_comment_audit_bulk"],
			},
		});
		expect(bulkTrash.statusCode).toBe(200);

		const permanentDelete = await fixture.app.inject({
			method: "DELETE",
			url: "/qingyan/api/admin/comments/c_comment_audit_single",
			...withAdminWriteAuth(admin),
		});
		expect(permanentDelete.statusCode).toBe(200);

		const clearTrash = await fixture.app.inject({
			method: "POST",
			url: "/qingyan/api/admin/comments/trash/clear",
			...withAdminWriteAuth(admin),
			payload: {
				siteKey: "fangyuan",
			},
		});
		expect(clearTrash.statusCode).toBe(200);

		const audits = await fixture.app.db.select().from(auditLogs);
		expect(audits).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					actorType: "admin_user",
					actorId: String(adminUser.id),
					action: "comments.status.changed",
					targetType: "comment",
					targetId: "c_comment_audit_bulk",
				}),
				expect.objectContaining({
					actorType: "admin_user",
					actorId: String(adminUser.id),
					action: "comments.deleted",
					targetType: "comment",
					targetId: "c_comment_audit_single",
				}),
				expect.objectContaining({
					actorType: "admin_user",
					actorId: String(adminUser.id),
					action: "comments.deleted",
					targetType: "comment",
					targetId: "fangyuan",
				}),
			]),
		);
	});

	it("lists and updates spam and trash comments without exposing them publicly", async () => {
		const fixture = await createTestApp();
		cleanups.push(fixture.cleanup);

		const { adminCookie, csrfToken } = await loginAsAdmin(fixture.app);
		const [site] = await fixture.app.db
			.select()
			.from(sites)
			.where(eq(sites.siteKey, "fangyuan"));
		if (!site) {
			throw new Error("Expected site to exist");
		}

		await fixture.app.db.insert(pageThreads).values({
			siteId: site.id,
			pageKey: "post:moderation-statuses",
			pageKeyHash: hashKey("post:moderation-statuses"),
			pageTitle: "Moderation Statuses",
			pageUrl: "/posts/moderation-statuses/",
			commentCount: 3,
			rootCommentCount: 3,
		});
		const [thread] = await fixture.app.db
			.select()
			.from(pageThreads)
			.where(eq(pageThreads.pageKey, "post:moderation-statuses"));
		if (!thread) {
			throw new Error("Expected thread to exist");
		}

		await fixture.app.db.insert(comments).values([
			{
				id: "c_admin_spam",
				siteId: site.id,
				pageThreadId: thread.id,
				parentId: null,
				status: "spam",
				authorName: "Spam",
				contentRaw: "spam comment",
				contentHtml: "<p>spam comment</p>",
				replyCount: 0,
				voteUpCount: 0,
				voteDownCount: 0,
				createdAt: "2026-05-26T10:00:00.000Z",
				updatedAt: "2026-05-26T10:00:00.000Z",
			},
			{
				id: "c_admin_trash",
				siteId: site.id,
				pageThreadId: thread.id,
				parentId: null,
				status: "trash",
				authorName: "Trash",
				contentRaw: "trash comment",
				contentHtml: "<p>trash comment</p>",
				replyCount: 0,
				voteUpCount: 0,
				voteDownCount: 0,
				createdAt: "2026-05-26T10:01:00.000Z",
				updatedAt: "2026-05-26T10:01:00.000Z",
			},
			{
				id: "c_admin_public",
				siteId: site.id,
				pageThreadId: thread.id,
				parentId: null,
				status: "approved",
				authorName: "Public",
				contentRaw: "public comment",
				contentHtml: "<p>public comment</p>",
				replyCount: 0,
				voteUpCount: 0,
				voteDownCount: 0,
				createdAt: "2026-05-26T10:02:00.000Z",
				updatedAt: "2026-05-26T10:02:00.000Z",
			},
		]);

		const spamList = await fixture.app.inject({
			method: "GET",
			url: "/qingyan/api/admin/comments?siteKey=fangyuan&status=spam&limit=20&offset=0",
			cookies: {
				qingyan_admin: adminCookie?.value ?? "",
			},
		});
		expect(spamList.statusCode).toBe(200);
		expect(spamList.json()).toMatchObject({
			items: [
				{
					id: "c_admin_spam",
					status: "spam",
				},
			],
			pagination: {
				totalCount: 1,
			},
		});

		const trashList = await fixture.app.inject({
			method: "GET",
			url: "/qingyan/api/admin/comments?siteKey=fangyuan&status=trash&limit=20&offset=0",
			cookies: {
				qingyan_admin: adminCookie?.value ?? "",
			},
		});
		expect(trashList.statusCode).toBe(200);
		expect(trashList.json()).toMatchObject({
			items: [
				{
					id: "c_admin_trash",
					status: "trash",
				},
			],
			pagination: {
				totalCount: 1,
			},
		});

		const hiddenList = await fixture.app.inject({
			method: "GET",
			url: "/qingyan/api/admin/comments?siteKey=fangyuan&statusGroup=hidden&limit=20&offset=0",
			cookies: {
				qingyan_admin: adminCookie?.value ?? "",
			},
		});
		expect(hiddenList.statusCode).toBe(200);
		expect(hiddenList.json()).toMatchObject({
			items: [
				{
					id: "c_admin_trash",
					status: "trash",
				},
				{
					id: "c_admin_spam",
					status: "spam",
				},
			],
			pagination: {
				totalCount: 2,
			},
		});

		const patchToSpam = await fixture.app.inject({
			method: "PATCH",
			url: "/qingyan/api/admin/comments/c_admin_public",
			...withAdminWriteAuth({
				adminCookie,
				csrfToken,
			}),
			payload: {
				status: "spam",
			},
		});
		expect(patchToSpam.statusCode).toBe(200);
		expect(patchToSpam.json().comment).toMatchObject({
			id: "c_admin_public",
			status: "spam",
		});

		const patchToTrash = await fixture.app.inject({
			method: "PATCH",
			url: "/qingyan/api/admin/comments/c_admin_public",
			...withAdminWriteAuth({
				adminCookie,
				csrfToken,
			}),
			payload: {
				status: "trash",
			},
		});
		expect(patchToTrash.statusCode).toBe(200);
		expect(patchToTrash.json().comment).toMatchObject({
			id: "c_admin_public",
			status: "trash",
		});

		const publicThread = await fixture.app.inject({
			method: "GET",
			url: "/qingyan/api/comments/thread?siteKey=fangyuan&pageKey=post:moderation-statuses",
			headers: {
				referer: "http://localhost:4321/post:moderation-statuses",
			},
		});
		expect(publicThread.statusCode).toBe(200);
		expect(publicThread.json().items).toEqual([]);
	});

	it("creates an account-bound staff reply from admin comments API", async () => {
		const fixture = await createTestApp();
		cleanups.push(fixture.cleanup);

		const { adminCookie, csrfToken } = await loginAsAdmin(fixture.app);
		const [actingUser] = await fixture.app.db
			.select()
			.from(adminUsers)
			.where(eq(adminUsers.isInitialAdmin, true))
			.limit(1);
		if (!actingUser) throw new Error("Expected acting account");
		const [site] = await fixture.app.db
			.select()
			.from(sites)
			.where(eq(sites.siteKey, "fangyuan"));
		if (!site) {
			throw new Error("Expected site to exist");
		}
		await fixture.app.db
			.update(siteSettings)
			.set({
				verifiedAuthorJson: serializeVerifiedAuthorSettings({
					enabled: true,
					displayName: "Virace",
					email: "owner@example.com",
					website: "https://fangyuan.example.com/about",
					badgeLabel: "楼主",
				}),
			})
			.where(eq(siteSettings.siteId, site.id));

		await fixture.app.db.insert(pageThreads).values({
			siteId: site.id,
			pageKey: "post:admin-reply",
			pageKeyHash: hashKey("post:admin-reply"),
			pageTitle: "Admin Reply",
			pageUrl: "/posts/admin-reply/",
			commentCount: 1,
			rootCommentCount: 1,
		});
		const [thread] = await fixture.app.db
			.select()
			.from(pageThreads)
			.where(eq(pageThreads.pageKey, "post:admin-reply"));
		if (!thread) {
			throw new Error("Expected thread to exist");
		}

		await fixture.app.db.insert(comments).values({
			id: "c_admin_reply_root",
			siteId: site.id,
			pageThreadId: thread.id,
			parentId: null,
			status: "approved",
			authorName: "Visitor",
			authorEmail: "visitor@example.com",
			contentRaw: "root comment",
			contentHtml: "<p>root comment</p>",
			replyCount: 0,
			voteUpCount: 0,
			voteDownCount: 0,
			createdAt: "2026-05-09T10:00:00.000Z",
			updatedAt: "2026-05-09T10:00:00.000Z",
		});

		const reply = await fixture.app.inject({
			method: "POST",
			url: "/qingyan/api/admin/comments/c_admin_reply_root/reply",
			...withAdminWriteAuth({
				adminCookie,
				csrfToken,
			}),
			payload: {
				content: {
					raw: "管理员回复",
				},
			},
		});

		expect(reply.statusCode).toBe(200);
		expect(reply.json().comment.author).toMatchObject({
			name: actingUser.displayName,
			badge: { label: "楼主" },
		});

		const [created] = await fixture.app.db
			.select()
			.from(comments)
			.where(eq(comments.contentRaw, "管理员回复"));
		expect(created).toMatchObject({
			parentId: "c_admin_reply_root",
			authorIdentity: "staff",
			authorUserId: actingUser.id,
			authorEmail: actingUser.email,
			status: "approved",
		});

		const [updatedRoot] = await fixture.app.db
			.select()
			.from(comments)
			.where(eq(comments.id, "c_admin_reply_root"));
		expect(updatedRoot?.replyCount).toBe(1);
	});

	it("keeps authorized account replies available when trusted author display is disabled", async () => {
		const fixture = await createTestApp();
		cleanups.push(fixture.cleanup);

		const { adminCookie, csrfToken } = await loginAsAdmin(fixture.app);
		const [site] = await fixture.app.db
			.select()
			.from(sites)
			.where(eq(sites.siteKey, "fangyuan"));
		if (!site) {
			throw new Error("Expected site to exist");
		}
		await fixture.app.db
			.update(siteSettings)
			.set({
				verifiedAuthorJson: serializeVerifiedAuthorSettings({
					enabled: false,
					displayName: "Virace",
					email: "owner@example.com",
					website: "https://fangyuan.example.com/about",
					badgeLabel: "楼主",
				}),
			})
			.where(eq(siteSettings.siteId, site.id));

		await fixture.app.db.insert(pageThreads).values({
			siteId: site.id,
			pageKey: "post:admin-reply-disabled",
			pageKeyHash: hashKey("post:admin-reply-disabled"),
			pageTitle: "Admin Reply Disabled",
			pageUrl: "/posts/admin-reply-disabled/",
			commentCount: 1,
			rootCommentCount: 1,
		});
		const [thread] = await fixture.app.db
			.select()
			.from(pageThreads)
			.where(eq(pageThreads.pageKey, "post:admin-reply-disabled"));
		if (!thread) {
			throw new Error("Expected thread to exist");
		}

		await fixture.app.db.insert(comments).values({
			id: "c_admin_reply_disabled_root",
			siteId: site.id,
			pageThreadId: thread.id,
			parentId: null,
			status: "approved",
			authorName: "Visitor",
			contentRaw: "root comment",
			contentHtml: "<p>root comment</p>",
			replyCount: 0,
			voteUpCount: 0,
			voteDownCount: 0,
			createdAt: "2026-05-09T10:00:00.000Z",
			updatedAt: "2026-05-09T10:00:00.000Z",
		});

		const reply = await fixture.app.inject({
			method: "POST",
			url: "/qingyan/api/admin/comments/c_admin_reply_disabled_root/reply",
			...withAdminWriteAuth({
				adminCookie,
				csrfToken,
			}),
			payload: {
				content: {
					raw: "管理员回复",
				},
			},
		});

		expect(reply.statusCode).toBe(200);
		const [created] = await fixture.app.db
			.select()
			.from(comments)
			.where(eq(comments.id, reply.json().comment.id));
		expect(created).toMatchObject({
			authorIdentity: "staff",
			status: "approved",
		});
		expect(created.authorUserId).not.toBeNull();
		expect(reply.json().comment.author).not.toHaveProperty("badge");
	});
});

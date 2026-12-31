import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it } from "vitest";

import {
	adminUsers,
	adminUserSiteAccess,
	comments,
	pageThreads,
	sitePageRegistry,
	siteSettings,
	sites,
} from "../../src/db/schema";
import { hashKey } from "../../src/db/values";
import { AdminUsersRepository } from "../../src/modules/admin/admin-users-repository";
import { AdminSystemSettingsRepository } from "../../src/modules/admin/system-settings-repository";
import { createAutomationToken } from "../../src/modules/automation/tokens";
import { CommenterPreferencesRepository } from "../../src/modules/notifications/commenter-preferences-repository";
import {
	SiteNotificationEventsRepository,
	siteBackendNotificationEventTypes,
} from "../../src/modules/notifications/site-notification-events-repository";
import { createTestApp } from "../support/test-fixtures";

const base = "/qingyan/api/automation/manage/comments";
const pageKey = "/posts/agent/";
const referer = `http://localhost:4321${pageKey}`;
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0)) await cleanup();
});

async function setup() {
	const sent: Array<{ to: string; body: string }> = [];
	const fixture = await createTestApp({
		emailSender: async ({ to, body }) => {
			sent.push({ to, body });
			return { providerMessageId: "fixture" };
		},
	});
	cleanups.push(fixture.cleanup);
	const { app } = fixture;
	const { db } = app;
	const [site] = await db.select().from(sites);
	const [agent] = await db
		.select()
		.from(adminUsers)
		.where(eq(adminUsers.isAgent, true));
	const page = {
		siteId: site.id,
		pageKey,
		pageKeyHash: hashKey(pageKey),
		pageUrl: pageKey,
	};
	await db.insert(sitePageRegistry).values(page);
	const [thread] = await db
		.insert(pageThreads)
		.values({ ...page, commentCount: 1, rootCommentCount: 1 })
		.returning();
	const visitor = {
		siteId: site.id,
		pageThreadId: thread.id,
		status: "approved",
		authorName: "Guest",
		authorEmail: "visitor@example.com",
		contentRaw: "Question",
	};
	const [parent] = await db
		.insert(comments)
		.values({ ...visitor, id: "question" })
		.returning();
	const { token } = await createAutomationToken(db, {
		siteKey: site.siteKey,
		name: "test",
		readOnly: false,
		acknowledgeRisk: true,
	});
	const headers = { authorization: `Bearer ${token}` };
	const read = async (id: string) =>
		(await db.select().from(comments).where(eq(comments.id, id)))[0];
	const post = (path: string, payload: object) =>
		app.inject({ method: "POST", url: base + path, headers, payload });
	return { app, db, site, agent, visitor, parent, sent, headers, read, post };
}

function target({ id, updatedAt }: { id: string; updatedAt: string }) {
	return { id, expectedUpdatedAt: updatedAt };
}

describe("agent comment management", () => {
	it("shares reply guards with the polling API and keeps the assistant's public and email identity separate", async () => {
		const { app, db, site, agent, parent, visitor, headers, sent, read, post } =
			await setup();
		const mail = new AdminSystemSettingsRepository(db);
		await mail.upsert("mail", "enabled", true);
		await mail.upsert("mail", "smtp.host", "smtp.example.test");
		await mail.upsert("mail", "smtp.from", "notify@example.test");
		await mail.upsert("avatar", "external.enabled", true);
		const [owner] = await db
			.update(adminUsers)
			.set({ email: "owner@example.com" })
			.where(eq(adminUsers.isInitialAdmin, true))
			.returning();
		await db
			.insert(adminUserSiteAccess)
			.values({ siteId: site.id, userId: owner.id })
			.onConflictDoNothing();
		await db
			.update(siteSettings)
			.set({
				backendNotificationsEnabled: true,
				commenterReplyEmailEnabled: true,
				verifiedAuthorJson: JSON.stringify({
					enabled: true,
					badgeLabel: "站长",
				}),
			})
			.where(eq(siteSettings.siteId, site.id));
		await new SiteNotificationEventsRepository(db).replaceSiteEvents({
			siteId: site.id,
			events: siteBackendNotificationEventTypes.map((eventType) => ({
				eventType,
				recipientUserIds: [owner.id],
				externalChannelConfigIds: [],
			})),
		});
		await new CommenterPreferencesRepository(db).upsertFromCommentForm({
			siteId: site.id,
			email: visitor.authorEmail,
			notifyOnReply: true,
		});
		const path = `/${parent.id}/reply`;
		const body = {
			expectedUpdatedAt: parent.updatedAt,
			content: { raw: "Answer" },
		};
		const reply = (key: string, payload: object = body, url = base + path) =>
			app.inject({
				method: "POST",
				url,
				payload,
				headers: { ...headers, "idempotency-key": key },
			});
		expect((await post(path, body)).statusCode).toBe(400);
		expect((await reply("missing", { content: body.content })).statusCode).toBe(
			400,
		);
		expect(
			(
				await reply("stale", {
					...body,
					expectedUpdatedAt: "2000-01-01T00:00:00.000Z",
				})
			).statusCode,
		).toBe(409);
		const published = await reply("first");
		expect(published.statusCode).toBe(200);
		const { comment } = published.json();
		expect(comment.author).toMatchObject({
			name: "小助手",
			badge: { label: "助手" },
		});
		expect(await read(comment.id)).toMatchObject({
			authorIdentity: "staff",
			authorUserId: agent.id,
			authorEmail: null,
			authorEmailHash: null,
		});
		expect(
			(
				await reply("first", body, `/qingyan/api/automation/comments${path}`)
			).json(),
		).toMatchObject({ comment: { id: comment.id }, replayed: true });
		expect((await reply("second")).json().error.code).toBe(
			"COMMENT_ALREADY_REPLIED",
		);
		const publicAuthor = async () =>
			(
				await app.inject({
					method: "GET",
					url: `/qingyan/api/comments/thread?siteKey=${site.siteKey}`,
					headers: { referer },
				})
			).json().items[0].children[0].author;
		const displayed = await publicAuthor();
		expect(displayed).toMatchObject({
			name: "小助手",
			badge: { label: "助手" },
		});
		expect(displayed.avatarUrl).toBeUndefined();
		await db
			.update(adminUsers)
			.set({
				agentBadge: null,
				displayName: "日记助手",
				agentEmail: owner.email,
				avatarUrl: "https://example.test/assistant.png",
			})
			.where(eq(adminUsers.id, agent.id));
		const renamed = await publicAuthor();
		expect(renamed).toMatchObject({
			name: "日记助手",
			avatarUrl: "https://example.test/assistant.png",
		});
		expect(renamed.badge).toBeUndefined();
		const followup = await app.inject({
			method: "POST",
			url: "/qingyan/api/comments",
			headers: { referer },
			payload: {
				siteKey: site.siteKey,
				pageTitle: "Question",
				parentCommentId: comment.id,
				author: { name: "Visitor", email: "another@example.com" },
				content: { raw: "Follow-up" },
			},
		});
		expect(followup.statusCode).toBe(200);
		app.notificationRuntime.start();
		try {
			await app.notificationRuntime.tick();
		} finally {
			await app.notificationRuntime.stop();
		}
		expect(sent.map((message) => message.to).sort()).toEqual([
			owner.email,
			visitor.authorEmail,
		]);
		const notice = sent.find((message) => message.to === visitor.authorEmail);
		expect(notice?.body).toContain("小助手（助手）");
		expect(notice?.body).not.toContain(owner.email);
		expect(notice?.body).not.toContain("站长");
	});

	it("rejects changed and incomplete batches before mutating a single target", async () => {
		const { app, db, parent, visitor, headers, post, read } = await setup();
		const [peer] = await db
			.insert(comments)
			.values({ ...visitor, id: "peer" })
			.returning();
		const selected = [target(parent), target(peer)];
		expect(
			(await post("/bulk-trash", { commentIds: [parent.id] })).statusCode,
		).toBe(400);
		expect(
			(await post("/bulk-trash", { targets: [target(parent), target(parent)] }))
				.statusCode,
		).toBe(400);
		expect(
			(
				await post("/bulk-trash", {
					targets: [target(parent), { ...target(peer), id: "missing" }],
				})
			).statusCode,
		).toBe(409);
		const change = () =>
			app.inject({
				method: "PATCH",
				url: `${base}/${peer.id}`,
				headers,
				payload: { expectedUpdatedAt: peer.updatedAt, isPinned: true },
			});
		const race = await Promise.all([change(), change()]);
		expect(race.map((response) => response.statusCode).sort()).toEqual([
			200, 409,
		]);
		expect(
			(
				await post("/bulk-update", {
					targets: selected,
					patch: { status: "spam" },
				})
			).statusCode,
		).toBe(409);
		expect(
			(await post("/metadata/refresh", { targets: selected })).statusCode,
		).toBe(409);
		expect((await post("/bulk-trash", { targets: selected })).statusCode).toBe(
			409,
		);
		expect((await read(parent.id)).status).toBe("approved");
		const current = [target(parent), target(await read(peer.id))];
		const changed = await post("/bulk-update", {
			targets: current,
			patch: { isFolded: true },
		});
		expect(changed.json()).toMatchObject({
			updatedCount: 2,
			comments: [{ isFolded: true }, { isFolded: true }],
		});
		const refreshed = changed.json().comments.map(target);
		expect(
			(await post("/bulk-trash", { targets: refreshed })).json().updatedCount,
		).toBe(2);
	});

	it("requires permanent-delete permission and limits trash clearance to the same site's frozen targets", async () => {
		const { app, db, site, agent, parent, visitor, headers, post, read } =
			await setup();
		const [trashed] = await db
			.insert(comments)
			.values({ ...visitor, id: "old", status: "trash" })
			.returning();
		const clear = { siteKey: site.siteKey, targets: [target(trashed)] };
		expect((await post("/trash/clear", clear)).statusCode).toBe(403);
		const users = new AdminUsersRepository(db);
		const group = await users.getGroupByKey("admin");
		if (!group) throw new Error("Missing admin group");
		await users.setUserGroup({ userId: agent.id, groupId: group.id });
		const other = await app.siteRegistry.seedSiteFromTemplate(db, {
			siteKey: "other",
			name: "Other",
			allowedOrigins: ["http://localhost:4322"],
		});
		const [thread] = await db
			.insert(pageThreads)
			.values({
				siteId: other.id,
				pageKey,
				pageKeyHash: hashKey(pageKey),
				pageUrl: pageKey,
			})
			.returning();
		const [foreign] = await db
			.insert(comments)
			.values({
				...visitor,
				id: "other",
				siteId: other.id,
				pageThreadId: thread.id,
				status: "trash",
			})
			.returning();
		const remove = (id: string, expectedUpdatedAt: string) =>
			app.inject({
				method: "DELETE",
				url: `${base}/${id}`,
				headers,
				payload: { expectedUpdatedAt },
			});
		expect((await remove(parent.id, parent.updatedAt)).json().error.code).toBe(
			"COMMENT_NOT_IN_TRASH",
		);
		expect((await remove(foreign.id, foreign.updatedAt)).statusCode).toBe(403);
		expect(
			(await post("/trash/clear", { siteKey: site.siteKey })).statusCode,
		).toBe(400);
		expect(
			(
				await post("/trash/clear", {
					...clear,
					targets: [target(trashed), target(foreign)],
				})
			).statusCode,
		).toBe(403);
		expect(
			(
				await post("/trash/clear", {
					...clear,
					targets: [target(trashed), target(parent)],
				})
			).statusCode,
		).toBe(400);
		const [added] = await db
			.insert(comments)
			.values({ ...visitor, id: "new", status: "trash" })
			.returning();
		expect((await post("/trash/clear", clear)).json()).toEqual({
			deletedCount: 1,
		});
		expect((await read(trashed.id)).deletedAt).not.toBeNull();
		expect((await read(added.id)).deletedAt).toBeNull();
		expect((await read(foreign.id)).deletedAt).toBeNull();
		expect((await post("/trash/clear", clear)).statusCode).toBe(409);
	});
});

import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it } from "vitest";
import { runCli } from "../../src/cli/main";
import {
	adminGroups,
	adminUserGroups,
	adminUserSiteAccess,
	adminUsers,
	auditLogs,
	automationTokens,
	comments,
	notificationDeliveries,
	pageThreads,
	sitePageRegistry,
	siteSettings,
	sites,
} from "../../src/db/schema";
import { hashKey } from "../../src/db/values";
import { AdminSystemSettingsRepository } from "../../src/modules/admin/system-settings-repository";
import { loginAsAdmin, withAdminWriteAuth } from "../support/admin-login";
import { createTestApp } from "../support/test-fixtures";

const base = "/qingyan/api/automation/comments";
const pageKey = "/posts/hello/";
const referer = `http://localhost:4321${pageKey}`;
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0)) await cleanup();
});

async function setup() {
	const fixture = await createTestApp();
	cleanups.push(fixture.cleanup);
	const { app, pool, databaseUrl } = fixture;
	const { db } = app;
	const [site] = await db.select().from(sites);
	const page = {
		siteId: site.id,
		pageKey,
		pageKeyHash: hashKey(pageKey),
		pageUrl: pageKey,
	};
	await db.insert(sitePageRegistry).values(page);
	const [thread] = await db.insert(pageThreads).values(page).returning();
	const visitor = {
		siteId: site.id,
		pageThreadId: thread.id,
		status: "approved",
		authorName: "Visitor",
		authorEmail: "private@example.com",
		contentRaw: "question",
	};
	const cli = (...args: string[]) =>
		runCli(["automation", ...args], {
			openRuntime: async () => ({
				db,
				pool,
				databaseUrl,
				config: app.config,
				configPath: "",
				packageVersion: "test",
				close: async () => {},
			}),
		});
	async function grant(
		write = false,
		siteKey = site.siteKey,
		username = "admin",
	) {
		const result = await cli(
			"create",
			"--name",
			"local",
			"--site-key",
			siteKey,
			"--username",
			username,
			...(write ? ["--reply"] : []),
			"--yes",
		);
		expect(result.output.stderr).toEqual([]);
		const { token, id } = JSON.parse(result.output.stdout[0]);
		const headers = { authorization: `Bearer ${token}` };
		return {
			id,
			token,
			headers,
			get: (suffix = "") =>
				app.inject({ method: "GET", url: base + suffix, headers }),
			reply: (
				commentId: string,
				expectedUpdatedAt: string,
				key = "one",
				raw = "answer",
			) =>
				app.inject({
					method: "POST",
					url: `${base}/${commentId}/reply`,
					headers: { ...headers, "idempotency-key": key },
					payload: { expectedUpdatedAt, content: { raw } },
				}),
		};
	}
	return { app, db, site, visitor, cli, grant };
}

describe("automation comments", () => {
	it("keeps tokens separate from login, expires and revokes them, and rechecks the account and site", async () => {
		const { app, db, site, cli, grant, visitor } = await setup();
		const [row] = await db
			.insert(comments)
			.values({ ...visitor, id: "question" })
			.returning();
		const admin = await loginAsAdmin(app);
		const readonly = await grant();
		expect(
			(
				await app.inject({
					method: "GET",
					url: base,
					...withAdminWriteAuth(admin),
				})
			).statusCode,
		).toBe(401);
		expect(
			(
				await app.inject({
					method: "GET",
					url: "/qingyan/api/admin/comments",
					headers: readonly.headers,
				})
			).statusCode,
		).toBe(401);
		expect((await readonly.reply(row.id, row.updatedAt)).statusCode).toBe(403);
		const listed = JSON.parse((await cli("list")).output.stdout[0]);
		expect(listed).toMatchObject([{ id: readonly.id, allowReply: false }]);
		expect(listed[0]).not.toHaveProperty("tokenHash");
		expect(JSON.stringify(listed)).not.toContain(readonly.token);
		expect((await cli("revoke", readonly.id, "--yes")).exitCode).toBe(0);
		expect((await readonly.get()).statusCode).toBe(401);
		const expired = await grant(true);
		await db
			.update(automationTokens)
			.set({ expiresAt: "2020-01-01T00:00:00.000Z" })
			.where(eq(automationTokens.id, expired.id));
		expect((await expired.reply(row.id, row.updatedAt)).statusCode).toBe(401);
		await app.siteRegistry.seedSiteFromTemplate(db, {
			siteKey: "other",
			name: "Other",
			allowedOrigins: ["http://localhost:4322"],
		});
		const other = await grant(true, "other");
		expect((await other.get()).json().items).toEqual([]);
		expect((await other.get("/question")).statusCode).toBe(404);
		expect((await other.reply(row.id, row.updatedAt)).statusCode).toBe(404);

		const [group] = await db
			.select()
			.from(adminGroups)
			.where(eq(adminGroups.key, "site_moderator"));
		const [user] = await db
			.insert(adminUsers)
			.values({
				username: "helper",
				displayName: "Helper",
				email: "helper@example.test",
				passwordHash: "unused",
			})
			.returning();
		await db
			.insert(adminUserGroups)
			.values({ userId: user.id, groupId: group.id });
		await db
			.insert(adminUserSiteAccess)
			.values({ userId: user.id, siteId: site.id });
		const helper = await grant(true, site.siteKey, user.username);
		expect((await helper.get()).json().items).toHaveLength(1);
		await db
			.update(adminUsers)
			.set({ status: "disabled" })
			.where(eq(adminUsers.id, user.id));
		expect((await helper.get()).statusCode).toBe(403);
		await db
			.update(adminUsers)
			.set({ status: "active" })
			.where(eq(adminUsers.id, user.id));
		await db
			.delete(adminUserSiteAccess)
			.where(eq(adminUserSiteAccess.userId, user.id));
		expect((await helper.reply(row.id, row.updatedAt)).statusCode).toBe(403);
		expect(await db.select().from(comments)).toHaveLength(1);
	});

	it("finds newly approved visitors by polling, publishes once and plans one subscriber email", async () => {
		const { app, db, site, grant } = await setup();
		const mail = new AdminSystemSettingsRepository(db);
		await mail.upsert("mail", "enabled", true);
		await mail.upsert("mail", "smtp.host", "smtp.example.test");
		await mail.upsert("mail", "smtp.from", "notify@example.test");
		await db
			.update(siteSettings)
			.set({ commenterReplyEmailEnabled: true })
			.where(eq(siteSettings.siteId, site.id));
		const visitor = await app.inject({
			method: "POST",
			url: "/qingyan/api/comments",
			headers: { referer },
			payload: {
				siteKey: site.siteKey,
				pageTitle: "Hello",
				parentCommentId: null,
				author: { name: "Guest", email: "private@example.com" },
				content: { raw: "question" },
				options: { notifyOnReply: true },
			},
		});
		expect(visitor.statusCode).toBe(200);
		const id = visitor.json().comment.id;
		const agent = await grant(true);
		expect((await agent.get()).json().items).toEqual([]);
		const pending = (await agent.get("?status=pending")).json().items[0];
		expect(pending).toMatchObject({ id, status: "pending" });
		expect((await agent.reply(id, pending.updatedAt)).statusCode).toBe(409);
		const admin = await loginAsAdmin(app);
		const approval = await app.inject({
			method: "PATCH",
			url: `/qingyan/api/admin/comments/${id}`,
			...withAdminWriteAuth(admin),
			payload: { status: "approved" },
		});
		expect(approval.statusCode).toBe(200);
		const recovered = await agent.get("?unhandled=true");
		expect(recovered.json().items).toMatchObject([
			{ id, status: "approved", hasStaffReply: false },
		]);
		const detail = await agent.get(`/${id}`);
		const original = detail.json().comment;
		expect(original).toMatchObject({
			pageKey,
			pageUrl: referer,
			content: { raw: "question" },
			canReply: true,
		});
		expect(detail.body).not.toContain("private@example.com");
		expect(detail.body).not.toContain("127.0.0.1");
		const missingKey = await app.inject({
			method: "POST",
			url: `${base}/${id}/reply`,
			headers: agent.headers,
			payload: {
				expectedUpdatedAt: original.updatedAt,
				content: { raw: "answer" },
			},
		});
		expect(missingKey.statusCode).toBe(400);
		expect((await agent.reply(id, "")).statusCode).toBe(400);
		const [a, b] = await Promise.all([
			agent.reply(id, original.updatedAt),
			agent.reply(id, original.updatedAt),
		]);
		expect([a.statusCode, b.statusCode]).toEqual([200, 200]);
		const reply = a.json().comment;
		expect(reply).toEqual({ id: expect.any(String), status: "approved" });
		expect(b.json().comment).toEqual(reply);
		expect([a.json().replayed, b.json().replayed].sort()).toEqual([
			false,
			true,
		]);
		expect(
			(await agent.reply(id, original.updatedAt, "one", "changed")).statusCode,
		).toBe(409);
		expect((await agent.get("?unhandled=true")).json().items).toEqual([]);
		const context = (await agent.get(`/${reply.id}`)).json();
		expect(context.parents).toMatchObject([
			{ id, content: { raw: "question" } },
		]);
		expect(context.comment).toMatchObject({
			authorIdentity: "staff",
			canReply: false,
		});
		expect(
			(await agent.reply(reply.id, original.updatedAt)).json().error.code,
		).toBe("IDEMPOTENCY_KEY_CONFLICT");
		expect(
			(await agent.reply(reply.id, context.comment.updatedAt, "self"))
				.statusCode,
		).toBe(409);
		const published = await app.inject({
			method: "GET",
			url: "/qingyan/api/comments/thread?siteKey=fangyuan",
			headers: { referer },
		});
		expect(published.json().pagination.totalCount).toBe(2);
		expect(published.body).toContain(reply.id);
		app.notificationRuntime.start();
		try {
			await app.notificationRuntime.tick();
		} finally {
			await app.notificationRuntime.stop();
		}
		const deliveries = await db.select().from(notificationDeliveries);
		expect(deliveries).toMatchObject([
			{
				recipientAddressSnapshot: "private@example.com",
				templateKey: "commenter.reply_approved",
			},
		]);
		const audits = await db
			.select()
			.from(auditLogs)
			.where(eq(auditLogs.action, "automation.comments.reply"));
		expect(
			audits.some(
				(log) =>
					log.siteId === site.id &&
					log.actorId &&
					log.targetId === id &&
					log.payloadJson?.includes(agent.id),
			),
		).toBe(true);
		expect(JSON.stringify(audits)).not.toContain(agent.token);
	});

	it("paginates ties, distinguishes visitor replies and rechecks edits and manual replies", async () => {
		const { app, db, grant, visitor } = await setup();
		const [root, child] = await db
			.insert(comments)
			.values([
				{ ...visitor, id: "root" },
				{ ...visitor, id: "child", parentId: "root" },
			])
			.returning();
		const agent = await grant(true);
		const page = (await agent.get("?unhandled=true&limit=1")).json();
		expect(page.items).toMatchObject([{ id: "root", hasStaffReply: false }]);
		expect(
			(
				await agent.get(`?unhandled=true&limit=1&cursor=${page.nextCursor}`)
			).json(),
		).toMatchObject({ items: [{ id: "child" }], nextCursor: null });
		const admin = await loginAsAdmin(app);
		const manual = await app.inject({
			method: "POST",
			url: "/qingyan/api/admin/comments/root/reply",
			...withAdminWriteAuth(admin),
			payload: { content: { raw: "manual" } },
		});
		expect(manual.statusCode).toBe(200);
		expect((await agent.reply(root.id, root.updatedAt)).json().error.code).toBe(
			"COMMENT_ALREADY_REPLIED",
		);
		const edit = await app.inject({
			method: "PATCH",
			url: "/qingyan/api/admin/comments/child",
			...withAdminWriteAuth(admin),
			payload: { contentRaw: "edited" },
		});
		expect(edit.statusCode).toBe(200);
		expect(
			(await agent.reply(child.id, child.updatedAt)).json().error.code,
		).toBe("COMMENT_CHANGED");
		await db
			.update(comments)
			.set({ status: "trash" })
			.where(eq(comments.id, root.id));
		expect((await agent.get()).json().items).toEqual([]);
		expect((await agent.get("/child")).statusCode).toBe(404);
	});
});

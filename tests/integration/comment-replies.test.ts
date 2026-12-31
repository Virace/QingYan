import { eq } from "drizzle-orm";
import { afterEach, expect, it } from "vitest";
import {
	comments,
	pageThreads,
	sitePageRegistry,
	siteSettings,
	sites,
	taskRuns,
} from "../../src/db/schema";
import { hashKey } from "../../src/db/values";
import { loginAsAdmin, withAdminWriteAuth } from "../support/admin-login";
import { createTestApp } from "../support/test-fixtures";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0)) await cleanup();
});

async function setup() {
	const { app, cleanup } = await createTestApp();
	cleanups.push(cleanup);
	const auth = withAdminWriteAuth(await loginAsAdmin(app));
	const [site] = await app.db.select().from(sites);
	const pageKey = "/replies";
	const page = {
		siteId: site.id,
		pageKey,
		pageKeyHash: hashKey(pageKey),
		pageUrl: pageKey,
	};
	await app.db.insert(sitePageRegistry).values(page);
	await app.db.update(siteSettings).set({
		maxDepth: 3,
		captchaMode: "never",
		defaultStatus: "approved",
		moderationJson: JSON.stringify({ mode: "none", provider: "none" }),
	});
	const [thread] = await app.db.insert(pageThreads).values(page).returning();
	const seed = {
		siteId: site.id,
		pageThreadId: thread.id,
		authorName: "访客",
		status: "approved",
	};
	await app.db.insert(comments).values([
		{ ...seed, id: "root", contentRaw: "留言", replyCount: 2 },
		{ ...seed, id: "child", parentId: "root", contentRaw: "跟帖" },
		{
			...seed,
			id: "pending",
			parentId: "root",
			contentRaw: "待审",
			status: "pending",
		},
	]);
	const adminReply = (id: string, key: string, raw = "站长回复") =>
		app.inject({
			method: "POST",
			url: `/qingyan/api/admin/comments/${id}/reply`,
			cookies: auth.cookies,
			headers: { ...auth.headers, "idempotency-key": key },
			payload: { content: { raw } },
		});
	return { app, auth, adminReply };
}

it("keeps visible counts, parent eligibility and the depth limit consistent after moderation", async () => {
	const { app, auth, adminReply } = await setup();
	const headers = { referer: "http://localhost:4321/replies" };
	const read = async () =>
		(
			await app.inject({
				method: "GET",
				url: "/qingyan/api/comments/thread?siteKey=fangyuan",
				headers,
			})
		).json();
	const reply = (parentCommentId: string) =>
		app.inject({
			method: "POST",
			url: "/qingyan/api/comments",
			headers,
			payload: {
				siteKey: "fangyuan",
				pageTitle: "留言",
				parentCommentId,
				author: { name: "读者", email: "reader@example.org" },
				content: { raw: "访客回复" },
			},
		});
	const moderate = async (status: string) => {
		const result = await app.inject({
			method: "PATCH",
			url: "/qingyan/api/admin/comments/child",
			...auth,
			payload: { status },
		});
		expect(result.statusCode).toBe(200);
	};
	expect((await reply("pending")).statusCode).toBe(409);
	expect((await adminReply("pending", "pending")).statusCode).toBe(409);
	const nested = await reply("child");
	expect(nested.statusCode).toBe(200);
	const nestedId = nested.json().comment.id;
	expect((await reply(nestedId)).json().error.code).toBe(
		"COMMENT_REPLY_DEPTH_EXCEEDED",
	);
	expect(await read()).toMatchObject({
		pagination: { totalCount: 3, rootCount: 1 },
		items: [
			{
				id: "root",
				replyCount: 1,
				children: [
					{ id: "child", replyCount: 1, children: [{ id: nestedId }] },
				],
			},
		],
	});
	await moderate("spam");
	expect(await read()).toMatchObject({
		pagination: { totalCount: 1, rootCount: 1 },
		items: [{ id: "root", replyCount: 0 }],
	});
	await app.db.update(siteSettings).set({ maxDepth: 4 });
	expect((await reply(nestedId)).json().error.code).toBe(
		"COMMENT_REPLY_UNAVAILABLE",
	);
	expect((await adminReply(nestedId, "hidden")).statusCode).toBe(409);
	await moderate("approved");
	expect((await read()).pagination.totalCount).toBe(3);
	await app.db.update(sitePageRegistry).set({ status: "trash" });
	expect((await adminReply("root", "trash")).statusCode).toBe(409);
	await app.db.update(sitePageRegistry).set({ status: "active" });
	await app.db.update(siteSettings).set({ maxDepth: 1 });
	expect((await reply("root")).json().error.code).toBe(
		"COMMENT_REPLY_DEPTH_EXCEEDED",
	);
});

it("commits one reply and notification per admin operation across concurrent retries", async () => {
	const { app, adminReply } = await setup();
	const [first, second] = await Promise.all([
		adminReply("root", "first"),
		adminReply("root", "first"),
	]);
	expect(first.statusCode).toBe(200);
	expect(second.json()).toEqual(first.json());
	const id = first.json().comment.id;
	expect((await adminReply("root", "first")).json().comment.id).toBe(id);
	expect((await adminReply("root", "first", "修改回复")).statusCode).toBe(409);
	expect((await adminReply("child", "first")).statusCode).toBe(409);
	expect(
		await app.db
			.select()
			.from(comments)
			.where(eq(comments.authorIdentity, "staff")),
	).toHaveLength(1);
	const intents = await app.db
		.select()
		.from(taskRuns)
		.where(eq(taskRuns.type, "comment_notification_intent"));
	expect(intents).toHaveLength(1);
	expect(intents[0].subjectId).toBe(id);
	const another = await adminReply("root", "second");
	expect(another.statusCode).toBe(200);
	expect(another.json().comment.id).not.toBe(id);
});

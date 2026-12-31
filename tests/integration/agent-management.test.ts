import { eq } from "drizzle-orm";
import { afterEach, expect, it } from "vitest";
import {
	adminUsers,
	auditLogs,
	automationTokens,
	blacklistRules,
	delayedDeletions,
	sitePageRegistry,
	sites,
} from "../../src/db/schema";
import { hashKey } from "../../src/db/values";
import { NotificationChannelConfigsRepository } from "../../src/modules/notifications/channel-configs-repository";
import { loginAsAdmin, withAdminWriteAuth } from "../support/admin-login";
import { createTestApp, defaultTestSite } from "../support/test-fixtures";

const adminBase = "/qingyan/api/admin";
const automationBase = "/qingyan/api/automation";
const { siteKey } = defaultTestSite;
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0)) await cleanup();
});

async function setup() {
	const { app, cleanup } = await createTestApp();
	cleanups.push(cleanup);
	const admin = await loginAsAdmin(app);
	const auth = withAdminWriteAuth(admin);
	const human = (
		method: "GET" | "POST" | "PATCH" | "DELETE",
		path: string,
		payload?: object,
	) => app.inject({ method, url: adminBase + path, ...auth, payload });
	async function page() {
		const response = await human("GET", "/agent");
		expect(response.statusCode).toBe(200);
		expect(response.headers["cache-control"]).toBe("no-store");
		return response.json();
	}
	async function issue(scope: string | null = siteKey, readOnly = false) {
		const response = await human("POST", "/agent/tokens", {
			version: (await page()).version,
			name: "本机",
			siteKey: scope,
			readOnly,
			acknowledgeRisk: true,
		});
		expect(response.statusCode).toBe(200);
		return response.json() as { id: string; token: string; expiresAt: string };
	}
	async function access(groupKey: string, siteKeys: string[], enabled = true) {
		const response = await human("PATCH", "/agent/access", {
			version: (await page()).version,
			enabled,
			groupKey,
			siteKeys,
			acknowledgeRisk: true,
		});
		expect(response.statusCode).toBe(200);
		return response.json();
	}
	const call = (
		token: string,
		path: string,
		method: "GET" | "PATCH" | "POST" | "DELETE" = "GET",
		payload?: object,
	) =>
		app.inject({
			method,
			url: automationBase + path,
			headers: { authorization: `Bearer ${token}` },
			payload,
		});
	const [agent] = await app.db
		.select()
		.from(adminUsers)
		.where(eq(adminUsers.isAgent, true));
	const [owner] = await app.db
		.select()
		.from(adminUsers)
		.where(eq(adminUsers.isInitialAdmin, true));
	return { app, auth, human, page, issue, access, call, agent, owner };
}

it("keeps the non-interactive assistant outside human account management and follows the owner's email", async () => {
	const { app, auth, human, page, agent, owner } = await setup();
	const initial = await page();
	expect(initial).toMatchObject({
		username: "assistant",
		displayName: "小助手",
		badge: "助手",
		groupKey: "site_moderator",
		email: null,
		effectiveEmail: owner.email,
		siteKeys: [siteKey],
		enabled: true,
		tokens: [],
	});
	expect((await human("GET", "/users")).body).not.toContain(
		'"username":"assistant"',
	);
	await expect(
		loginAsAdmin(app, { username: "assistant", password: "replace-me" }),
	).rejects.toThrow("got 401");
	const target = `/users/${agent.id}`;
	expect(
		(await human("PATCH", target, { status: "disabled" })).statusCode,
	).toBe(404);
	expect(
		(
			await human("POST", `${target}/reset-password`, {
				password: "ignored-test-password",
			})
		).statusCode,
	).toBe(404);
	expect((await human("DELETE", target)).statusCode).toBe(404);
	const profile = {
		version: initial.version,
		displayName: "留言助手",
		email: "team@example.test",
		badge: null,
		website: null,
		avatarUrl: null,
	};
	expect(
		(
			await app.inject({
				method: "PATCH",
				url: `${adminBase}/agent/profile`,
				cookies: auth.cookies,
				payload: profile,
			})
		).statusCode,
	).toBe(403);
	expect(
		(await human("PATCH", "/agent/profile", { ...profile, username: "other" }))
			.statusCode,
	).toBe(400);
	expect(
		(await human("PATCH", "/agent/profile", profile)).json(),
	).toMatchObject({
		displayName: profile.displayName,
		badge: null,
		effectiveEmail: profile.email,
	});
	expect((await human("PATCH", "/agent/profile", profile)).statusCode).toBe(
		409,
	);
	await app.db
		.update(adminUsers)
		.set({ email: profile.email })
		.where(eq(adminUsers.id, owner.id));
	const saved = await human("PATCH", "/agent/profile", {
		...profile,
		version: (await page()).version,
		email: null,
	});
	expect(saved.json()).toMatchObject({
		email: null,
		effectiveEmail: profile.email,
	});
	await app.db
		.update(adminUsers)
		.set({ email: "updated@example.test" })
		.where(eq(adminUsers.id, owner.id));
	expect((await page()).effectiveEmail).toBe("updated@example.test");
});

it("issues secrets once, rejects stale confirmations, rotates atomically and keeps metadata only", async () => {
	const { app, auth, human, page, call } = await setup();
	const version = (await page()).version;
	const input = { version, name: "巡检", siteKey };
	expect((await human("POST", "/agent/tokens", input)).json().error.code).toBe(
		"AGENT_RISK_CONFIRMATION_REQUIRED",
	);
	const confirmed = { ...input, acknowledgeRisk: true };
	for (const days of [0, 366, 1.5]) {
		expect(
			(await human("POST", "/agent/tokens", { ...confirmed, days })).statusCode,
		).toBe(400);
	}
	expect(
		(await human("POST", "/agent/tokens", { ...confirmed, siteKey: null }))
			.statusCode,
	).toBe(400);
	const issued = await human("POST", "/agent/tokens", confirmed);
	expect(issued.statusCode).toBe(200);
	expect(issued.headers["cache-control"]).toBe("no-store");
	const { id, token } = issued.json();
	const current = await page();
	expect(current.tokens).toMatchObject([
		{ id, name: input.name, siteKey, readOnly: true, lastUsedAt: null },
	]);
	const { createdAt, expiresAt } = current.tokens[0];
	expect(Date.parse(expiresAt) - Date.parse(createdAt)).toBe(30 * 86400000);
	const me = await call(token, "/me");
	expect(me.json()).toMatchObject({
		username: "assistant",
		token: { id, readOnly: true, scope: "site" },
		sites: [{ siteKey }],
	});
	expect(me.json().permissions).not.toContain("comments.reply");
	expect(me.cookies).toEqual([]);
	expect(
		(
			await app.inject({
				method: "GET",
				url: `${adminBase}/agent`,
				cookies: auth.cookies,
				headers: { ...auth.headers, authorization: `Bearer ${token}` },
			})
		).statusCode,
	).toBe(401);
	expect(
		(
			await app.inject({
				method: "GET",
				url: `${automationBase}/manage/users`,
				...auth,
			})
		).statusCode,
	).toBe(401);
	const rotate = () =>
		human("POST", `/agent/tokens/${id}/rotate`, {
			version: current.version,
			days: 1,
			acknowledgeRisk: true,
		});
	const results = await Promise.all([rotate(), rotate()]);
	expect(results.map((r) => r.statusCode).sort()).toEqual([200, 409]);
	const replacement = results.find((r) => r.statusCode === 200)?.json();
	expect((await call(token, "/me")).statusCode).toBe(401);
	expect((await call(replacement.token, "/me")).json().token.readOnly).toBe(
		true,
	);
	const list = await human("GET", "/agent/tokens");
	expect(list.json().tokens).toContainEqual(
		expect.objectContaining({
			id,
			revokedAt: expect.any(String),
			lastUsedAt: expect.any(String),
		}),
	);
	const records = await app.db.select().from(automationTokens);
	expect(
		records.find((row) => row.id === id)?.tokenHash.equals(hashKey(token)),
	).toBe(true);
	const audits = await app.db.select().from(auditLogs);
	for (const secret of [token, replacement.token]) {
		expect(
			JSON.stringify([
				records,
				audits,
				list.json(),
				await page(),
				me.json(),
			]).includes(secret),
		).toBe(false);
	}
	expect(
		(await human("DELETE", `/agent/tokens/${replacement.id}`)).statusCode,
	).toBe(200);
	expect((await call(replacement.token, "/me")).statusCode).toBe(401);
});

it("rechecks site and role on every call, distinguishes previews from writes and never revives a lost grant", async () => {
	const { app, human, page, issue, access, call, owner } = await setup();
	await app.siteRegistry.seedSiteFromTemplate(app.db, {
		siteKey: "other",
		name: "Second",
		allowedOrigins: ["https://second.example.test"],
	});
	await app.siteRegistry.loadFromDatabase(app.db);
	const { token } = await issue();
	const readonly = await issue(siteKey, true);
	const site = `/manage/sites/${siteKey}`;
	expect((await call(token, `${site}/settings`)).statusCode).toBe(403);
	const change = {
		version: (await page()).version,
		enabled: true,
		groupKey: "site_admin",
		siteKeys: [siteKey],
	};
	expect(
		(await human("PATCH", "/agent/access", change)).json().error.code,
	).toBe("AGENT_RISK_CONFIRMATION_REQUIRED");
	await access("site_admin", [siteKey]);
	await new NotificationChannelConfigsRepository(app.db).replacePersisted([
		{
			type: "webhook",
			name: "测试通道",
			enabled: true,
			config: { url: "https://private.example.test/hidden" },
			secretConfig: { secret: "secret-for-test" },
		},
	]);
	const settings = await call(readonly.token, `${site}/settings`);
	expect(settings.statusCode).toBe(200);
	expect(settings.body).not.toMatch(/private\.example|secret-for-test/);
	expect(
		(
			await call(
				readonly.token,
				`/manage/settings/${siteKey}/email-policy/preview`,
				"POST",
				{
					email: "visitor@example.test",
					policy: settings.json().comments.emailPolicy,
				},
			)
		).statusCode,
	).toBe(200);
	expect(
		(await call(readonly.token, `${site}/notification-chain-tests/test`))
			.statusCode,
	).toBe(403);
	expect(
		(await call(readonly.token, `${site}/notification-chain-tests`, "POST", {}))
			.statusCode,
	).toBe(403);
	expect((await call(token, "/manage/system-settings")).statusCode).toBe(403);
	expect((await call(token, "/manage/sites/other/settings")).statusCode).toBe(
		403,
	);
	expect((await call(token, "/manage/sites")).json().items).toHaveLength(1);
	expect((await call(token, "/manage/overview")).json()).toEqual({
		stats: expect.objectContaining({ siteCount: 1 }),
	});
	await access("admin", []);
	expect((await call(token, "/manage/users")).statusCode).toBe(403);
	expect((await call(token, "/manage/system-settings")).statusCode).toBe(403);
	expect(
		(await call(token, "/manage/sites/other", "PATCH", { name: "Invalid" }))
			.statusCode,
	).toBe(403);
	expect(
		(await call(token, site, "PATCH", { name: "本地站点" })).json().items,
	).toMatchObject([{ siteKey, name: "本地站点" }]);
	expect(
		(await call(readonly.token, site, "PATCH", { name: "Invalid" })).statusCode,
	).toBe(403);
	const instance = await issue(null);
	expect((await call(instance.token, "/me")).json().sites).toHaveLength(2);
	expect((await call(instance.token, "/comments")).statusCode).toBe(403);
	expect(
		(await call(instance.token, "/comments?siteKey=other")).statusCode,
	).toBe(200);
	const system = await call(instance.token, "/manage/system-settings");
	expect(system.statusCode).toBe(200);
	expect(system.body).not.toMatch(/private\.example|secret-for-test/);
	expect(system.json().logging).not.toHaveProperty("directory");
	expect(
		(await call(instance.token, "/manage/agent/tokens", "POST", {})).statusCode,
	).toBe(404);
	expect(
		(
			await call(instance.token, `/manage/users/${owner.id}`, "PATCH", {
				status: "disabled",
			})
		).statusCode,
	).toBe(403);
	await access("site_moderator", [siteKey]);
	expect((await call(instance.token, "/me")).statusCode).toBe(401);
	expect((await call(token, "/me")).json().groupKey).toBe("site_moderator");
	await access("site_moderator", []);
	await access("site_moderator", [siteKey]);
	expect((await call(token, "/me")).statusCode).toBe(401);
	const active = await issue();
	await access("site_moderator", [siteKey], false);
	await access("site_moderator", [siteKey], true);
	expect((await call(active.token, "/me")).statusCode).toBe(401);
});

it("clears only named page versions and rolls back the segment if a target changes", async () => {
	const { app, issue, access, call } = await setup();
	await access("site_admin", [siteKey]);
	const { token } = await issue();
	const [site] = await app.db.select().from(sites);
	const pages = await app.db
		.insert(sitePageRegistry)
		.values(
			["/a", "/b", "/c"].map((pageKey) => ({
				siteId: site.id,
				pageKey,
				pageUrl: pageKey,
				pageKeyHash: hashKey(pageKey),
				status: "trash",
			})),
		)
		.returning();
	const [a, b] = pages.map(({ pageKey, updatedAt }) => ({
		pageKey,
		expectedUpdatedAt: updatedAt,
	}));
	const clear = (targets?: unknown[]) =>
		call(token, "/manage/pages/trash/clear", "POST", { siteKey, targets });
	expect((await clear()).statusCode).toBe(400);
	expect(
		(await clear([a, { ...b, expectedUpdatedAt: "2020-01-01T00:00:00.000Z" }]))
			.statusCode,
	).toBe(409);
	expect((await clear([a, b])).json().deletedCount).toBe(2);
	const [remaining] = await app.db
		.select()
		.from(sitePageRegistry)
		.where(eq(sitePageRegistry.pageKey, "/c"));
	expect(remaining.status).toBe("trash");
	const restore = (expectedUpdatedAt: string) =>
		call(token, "/manage/pages/%2Fc/restore", "POST", {
			siteKey,
			expectedUpdatedAt,
		});
	expect((await restore("2020-01-01T00:00:00.000Z")).statusCode).toBe(409);
	expect((await restore(remaining.updatedAt)).json().page.status).toBe(
		"active",
	);
});

it("keeps later blocklist entries and pending deletions outside a confirmed batch", async () => {
	const { app, issue, access, call } = await setup();
	await access("admin", []);
	const { token } = await issue(null);
	const [site] = await app.db.select().from(sites);
	const target = {
		targetType: "email",
		matchMode: "exact",
		targetValue: "guest@example.test",
	};
	const rule = { ...target, siteId: site.id };
	const [first, second] = await app.db
		.insert(blacklistRules)
		.values([rule, rule])
		.returning();
	const release = (targets?: unknown[]) =>
		call(token, "/manage/blacklist/target", "DELETE", {
			...target,
			siteKey,
			targets,
		});
	expect((await release()).statusCode).toBe(400);
	const entry = { id: first.id, expectedCreatedAt: first.createdAt };
	expect((await release([entry, entry])).statusCode).toBe(409);
	expect((await release([entry])).json().rules).toMatchObject([
		{ id: first.id },
	]);
	expect(await app.db.select().from(blacklistRules)).toMatchObject([
		{ id: second.id },
	]);
	const expired = "2025-01-01T00:00:00.000Z";
	const deletion = {
		resourceType: "page",
		siteId: site.id,
		requestedAt: expired,
		hardDeleteAfter: expired,
	};
	const rows = await app.db
		.insert(delayedDeletions)
		.values([
			{ ...deletion, resourceId: "/old" },
			{ ...deletion, resourceId: "/later" },
			{
				...deletion,
				resourceId: "/future",
				hardDeleteAfter: "2100-01-01T00:00:00.000Z",
			},
		])
		.returning();
	const cleanup = (targets?: unknown[]) =>
		call(token, "/manage/ops/delayed-deletions/cleanup", "POST", { targets });
	const [old, , future] = rows.map(({ id, updatedAt }) => ({
		id,
		expectedUpdatedAt: updatedAt,
	}));
	expect((await cleanup()).statusCode).toBe(400);
	expect((await cleanup([old, future])).statusCode).toBe(409);
	expect((await cleanup([old])).json()).toMatchObject({
		processedCount: 1,
		records: [{ id: old.id }],
	});
	expect(
		(
			await app.db.select().from(delayedDeletions).orderBy(delayedDeletions.id)
		).map((row) => row.status),
	).toEqual(["hard_deleted", "pending", "pending"]);
});

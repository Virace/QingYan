import { eq } from "drizzle-orm";
import { expect, it } from "vitest";
import { adminUsers } from "../../src/db/schema";
import { AdminUsersRepository } from "../../src/modules/admin/admin-users-repository";
import { createAutomationToken } from "../../src/modules/automation/tokens";
import { ScheduledTaskRepository } from "../../src/modules/tasks/scheduled-task-repository";
import { TaskEventLogRepository } from "../../src/modules/tasks/task-event-log-repository";
import { TaskRunRepository } from "../../src/modules/tasks/task-run-repository";
import { createTestApp, defaultTestSite } from "../support/test-fixtures";

it("keeps agent tasks bound to the site and owner through scheduling and queue claims", async ({
	onTestFinished,
}) => {
	const { app, cleanup } = await createTestApp();
	onTestFinished(cleanup);
	const { db, siteRegistry } = app;
	const { siteKey } = defaultTestSite;
	const other = await siteRegistry.seedSiteFromTemplate(db, {
		siteKey: "other",
		name: "Other",
		allowedOrigins: ["http://localhost:4322"],
	});
	await siteRegistry.loadFromDatabase(db);
	const [agent] = await db
		.select()
		.from(adminUsers)
		.where(eq(adminUsers.isAgent, true));
	const users = new AdminUsersRepository(db);
	const admin = await users.getGroupByKey("admin");
	await users.setUserGroup({ userId: agent.id, groupId: admin.id });

	async function client(siteKey: string | null, readOnly = false) {
		const { token } = await createAutomationToken(db, {
			siteKey,
			name: "task-test",
			readOnly,
			acknowledgeRisk: true,
		});
		const headers = { authorization: `Bearer ${token}` };
		const base = "/qingyan/api/automation/manage";
		return {
			get: (path: string) =>
				app.inject({ method: "GET", url: base + path, headers }),
			post: (path: string, payload: object = {}) =>
				app.inject({ method: "POST", url: base + path, headers, payload }),
		};
	}
	const one = await client(siteKey);
	const two = await client(other.siteKey);
	const instance = await client(null, true);
	const task = {
		name: "Refresh",
		type: "page_metadata_refresh",
		siteKey,
		enabled: true,
		scheduleKind: "interval",
		trigger: { everyMinutes: 30 },
	};
	const created = await one.post("/tasks/scheduled", task);
	expect(created.statusCode).toBe(201);
	expect(created.json()).toMatchObject({ canManage: true, canRun: true });
	const id = created.json().id;
	expect((await instance.get(`/tasks/scheduled/${id}`)).json()).toMatchObject({
		canManage: false,
		canRun: false,
		canDelete: false,
	});
	const another = await two.post("/tasks/scheduled", {
		...task,
		siteKey: other.siteKey,
	});
	expect(another.statusCode).toBe(201);
	expect(
		(await one.get("/tasks/scheduled?visibility=owned")).json(),
	).toMatchObject({
		totalCount: 1,
		items: [{ id }],
	});
	expect(
		(await one.get(`/tasks/scheduled/${another.json().id}`)).statusCode,
	).toBe(404);
	expect(
		(await one.post(`/tasks/scheduled/${another.json().id}/run`)).statusCode,
	).toBe(403);
	expect(
		(
			await one.post("/tasks/scheduled", {
				...task,
				type: "waf_sync",
				enabled: false,
				payload: { siteId: other.id },
			})
		).statusCode,
	).toBe(403);
	expect((await one.post("/ops/delayed-deletions/cleanup")).statusCode).toBe(
		403,
	);
	expect((await instance.post("/ops/update/plan")).statusCode).toBe(200);
	expect((await instance.get("/tasks/deleted-snapshots")).statusCode).toBe(403);

	const queued = await one.post("/ops/tasks/page-title-refresh", {
		siteKey,
		runAfter: "2099-01-01T00:00:00.000Z",
	});
	expect(queued.statusCode).toBe(200);
	const runId = queued.json().run.id;
	const logs = new TaskEventLogRepository(db);
	for (const visibleToSiteAdmin of [true, false]) {
		await logs.append({
			taskRunId: runId,
			eventType: "log.stdout",
			level: "info",
			message: "internal-message",
			data: { private: "internal-data" },
			visibleToSiteAdmin,
		});
	}
	const events = await one.get(`/tasks/runs/${runId}/events`);
	expect(events.json().totalCount).toBe(1);
	expect(events.body).not.toContain("internal-");
	expect((await two.get(`/tasks/runs/${runId}/events`)).statusCode).toBe(403);
	const runs = new TaskRunRepository(db);
	const systemRun = await runs.create({
		type: task.type,
		category: "maintenance",
		status: "succeeded",
		siteKey,
		siteId: queued.json().run.siteId,
		payload: {},
	});
	expect((await one.get(`/tasks/runs/${systemRun.id}`)).statusCode).toBe(404);
	const jobs = await one.get(`/ops/tasks?siteKey=${siteKey}`);
	expect(jobs.json().totalCount).toBe(1);
	expect(jobs.json().items[0]).toMatchObject({ id: runId });
	expect(jobs.json().items[0]).not.toHaveProperty("payload");

	const tasks = new ScheduledTaskRepository(db);
	const claim = {
		nowIso: "2099-01-02T00:00:00.000Z",
		workerId: "test",
		claimExpiresAt: "2099-01-02T00:01:00.000Z",
	};
	expect(await tasks.claimDue(another.json().id, claim)).toMatchObject({
		id: another.json().id,
	});
	await db
		.update(adminUsers)
		.set({ status: "disabled" })
		.where(eq(adminUsers.id, agent.id));
	expect(await tasks.claimDue(id, claim)).toBeNull();
	expect((await tasks.getRequired(id)).enabled).toBe(false);
	expect(await runs.markRunning(runId, {}, claim.nowIso)).toBeNull();
	expect((await runs.getRequired(runId)).status).toBe("blocked");
});

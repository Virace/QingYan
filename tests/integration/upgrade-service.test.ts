import {
	copyFileSync,
	existsSync,
	mkdirSync,
	renameSync,
	writeFileSync,
} from "node:fs";
import path from "node:path";
import { sql } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import {
	applyDatabaseMigrations,
	getDatabaseMigrationState,
} from "../../src/db/migrations";
import { ensureAgentIdentity } from "../../src/modules/automation/identity";
import { RestoreService } from "../../src/modules/backup/restore-service";
import { databaseIdentity } from "../../src/modules/database-backup/postgres-tools";
import { writePartialUpgradeMarker } from "../../src/modules/upgrade/partial-marker";
import {
	type RegisteredApplicationUpgrade,
	UpgradeService,
} from "../../src/modules/upgrade/upgrade-service";
import { createLifecycleFixture } from "../support/lifecycle-fixture";

function service(
	fixture: Awaited<ReturnType<typeof createLifecycleFixture>>,
	steps: RegisteredApplicationUpgrade[] = [],
) {
	return new UpgradeService({
		configPath: fixture.configPath,
		loadedConfig: fixture.config,
		currentApplicationVersion: "0.2.5",
		partialUpgradeMarkerPath: fixture.markerPath,
		registeredApplicationUpgrades: steps,
	});
}

async function publishedAutomationInstance(
	fixture: Awaited<ReturnType<typeof createLifecycleFixture>>,
) {
	const directory = path.join(fixture.directory, "v0.4.0");
	mkdirSync(directory);
	for (const name of [
		"0000_initial.sql",
		"0001_api_abuse_and_email_policy.sql",
		"0002_automation.sql",
	]) {
		copyFileSync(
			path.resolve("drizzle/postgresql", name),
			path.join(directory, name),
		);
	}
	await applyDatabaseMigrations(fixture.pool, directory);
	await fixture.pool.query(`
		INSERT INTO admin_users(username,email,password_hash,display_name,is_initial_admin)
		VALUES('owner','owner@example.org','fixture-only','Owner',true);
		INSERT INTO admin_bootstrap_state(console_path, initial_admin_user_id) SELECT '/admin',id FROM admin_users;
		INSERT INTO admin_groups(key,name) VALUES('admin','管理员'),('site_moderator','站点评论管理员');
		INSERT INTO admin_user_groups(user_id,group_id) SELECT u.id,g.id FROM admin_users u,admin_groups g WHERE g.key='admin';
		INSERT INTO sites(site_key,name,allowed_origins_json) VALUES('private-site','Site','[]');
		INSERT INTO automation_tokens(id,name,token_hash,site_id,user_id,allow_reply,expires_at)
		SELECT 'legacy-id','private-label',decode('a1b2','hex'),s.id,u.id,true,CURRENT_TIMESTAMP + INTERVAL '1 day'
		FROM sites s,admin_users u;
		INSERT INTO __qingyan_upgrades(name,to_version,summary_json) VALUES ('application-version:0.4.0','0.4.0','{}');
	`);
	fixture.writeConfig();
	return new UpgradeService({
		configPath: fixture.configPath,
		loadedConfig: fixture.config,
		currentApplicationVersion: "0.5.0",
		partialUpgradeMarkerPath: fixture.markerPath,
		backupDirectory: path.join(fixture.directory, "backup"),
	});
}

describe("PostgreSQL UpgradeService", () => {
	it("previews the v0.4.0 credential impact privately, retires old grants and restores the original backup", async () => {
		const fixture = await createLifecycleFixture({ empty: true });
		const target = await createLifecycleFixture({ empty: true });
		try {
			const upgrade = await publishedAutomationInstance(fixture);
			const preview = await upgrade.publicState();
			expect(preview).toMatchObject({
				state: "upgrade_required",
				plan: {
					schemaMigrations: [{ name: "0003_agent_management.sql" }],
					applicationUpgrades: expect.arrayContaining([
						expect.objectContaining({
							name: "automation:agent-identity",
							summary: { activeCount: 1 },
						}),
					]),
				},
			});
			expect(JSON.stringify(preview)).not.toMatch(
				/private-label|private-site|legacy-id|a1b2/,
			);
			const detailed = await upgrade.publicState({
				includeAgentTokenLabels: true,
			});
			expect(detailed).toMatchObject({
				plan: {
					applicationUpgrades: expect.arrayContaining([
						expect.objectContaining({
							summary: {
								activeCount: 1,
								affected: [
									{
										name: "private-label",
										siteKey: "private-site",
										allowReply: true,
									},
								],
							},
						}),
					]),
				},
			});
			expect(JSON.stringify(detailed)).not.toMatch(/legacy-id|a1b2/);
			const applied = await upgrade.apply({ confirm: "UPGRADE QINGYAN" });
			expect(await upgrade.detect()).toEqual({ state: "normal_current" });
			expect(
				(
					await fixture.pool.query(
						"SELECT t.id,t.revoked_at IS NOT NULL AS revoked,u.username,t.read_only FROM automation_tokens t JOIN admin_users u ON t.user_id=u.id",
					)
				).rows,
			).toEqual([
				{ id: "legacy-id", revoked: true, username: "owner", read_only: true },
			]);
			expect(
				(
					await fixture.pool.query(
						`SELECT u.username,g.key,s.site_key FROM admin_users u
				JOIN admin_user_groups ug ON ug.user_id=u.id JOIN admin_groups g ON g.id=ug.group_id
				JOIN admin_user_site_access a ON a.user_id=u.id JOIN sites s ON s.id=a.site_id WHERE u.is_agent`,
					)
				).rows,
			).toEqual([
				{
					username: "assistant",
					key: "site_moderator",
					site_key: "private-site",
				},
			]);
			expect(
				(
					await fixture.pool.query(
						"SELECT from_version,to_version FROM __qingyan_upgrades WHERE name='automation:agent-identity'",
					)
				).rows,
			).toEqual([{ from_version: "0.4.0", to_version: "0.5.0" }]);
			const restore = new RestoreService({
				currentVersion: "0.5.0",
				currentConfigPath: fixture.configPath,
			});
			mkdirSync(path.dirname(target.configPath), { recursive: true });
			await restore.apply({
				backupPath: applied.backup.backupDirectory,
				database: target.config.database,
				outputConfigPath: path.join(
					path.dirname(target.configPath),
					"restored.yml",
				),
				confirm: "RESTORE QINGYAN",
			});
			expect((await getDatabaseMigrationState(target.pool)).pending).toEqual([
				"0003_agent_management.sql",
			]);
			expect(
				(await target.pool.query("SELECT username FROM admin_users")).rows,
			).toEqual([{ username: "owner" }]);
			expect(
				(await target.pool.query("SELECT id,revoked_at FROM automation_tokens"))
					.rows,
			).toEqual([{ id: "legacy-id", revoked_at: null }]);
		} finally {
			await target.cleanup();
			await fixture.cleanup();
		}
	});

	it("blocks a colliding username before taking over any account or revoking a credential", async () => {
		const fixture = await createLifecycleFixture({ empty: true });
		try {
			const upgrade = await publishedAutomationInstance(fixture);
			await fixture.pool.query(
				"UPDATE admin_users SET username='assistant' WHERE is_initial_admin",
			);
			expect(await upgrade.publicState()).toMatchObject({
				plan: {
					applicationUpgrades: expect.arrayContaining([
						expect.objectContaining({ blocker: "AGENT_USERNAME_CONFLICT" }),
					]),
				},
			});
			await expect(
				upgrade.apply({ confirm: "UPGRADE QINGYAN" }),
			).rejects.toThrow("AGENT_USERNAME_CONFLICT");
			expect(existsSync(fixture.markerPath)).toBe(false);
			expect((await getDatabaseMigrationState(fixture.pool)).pending).toEqual([
				"0003_agent_management.sql",
			]);
			expect(
				(
					await fixture.pool.query(
						"SELECT username,is_initial_admin FROM admin_users",
					)
				).rows,
			).toEqual([{ username: "assistant", is_initial_admin: true }]);
			expect(
				(await fixture.pool.query("SELECT revoked_at FROM automation_tokens"))
					.rows,
			).toEqual([{ revoked_at: null }]);
		} finally {
			await fixture.cleanup();
		}
	});

	it("initializes one unassigned assistant for multiple sites and preserves saved access on retry", async () => {
		const fixture = await createLifecycleFixture();
		try {
			await fixture.pool.query(
				"INSERT INTO sites(site_key,name,allowed_origins_json) VALUES('second','Second','[]')",
			);
			const [first, next] = await Promise.all([
				ensureAgentIdentity(fixture.db),
				ensureAgentIdentity(fixture.db),
			]);
			expect(first.id).toBe(next.id);
			const access = () =>
				fixture.pool.query(
					"SELECT s.site_key FROM admin_user_site_access a JOIN sites s ON s.id=a.site_id WHERE a.user_id=$1",
					[first.id],
				);
			expect((await access()).rows).toEqual([]);
			await fixture.pool.query(
				"INSERT INTO admin_user_site_access(user_id,site_id) SELECT $1,id FROM sites WHERE site_key='second'",
				[first.id],
			);
			await fixture.pool.query(
				"UPDATE admin_users SET status='disabled',display_name='我的助手',agent_badge=NULL WHERE is_agent",
			);
			expect(await ensureAgentIdentity(fixture.db)).toMatchObject({
				id: first.id,
				status: "disabled",
				displayName: "我的助手",
				agentBadge: null,
			});
			expect((await access()).rows).toEqual([{ site_key: "second" }]);
		} finally {
			await fixture.cleanup();
		}
	});
	it("backs up before writes and records the application version once", async () => {
		const fixture = await createLifecycleFixture({ version: "0.2.4" });
		try {
			const upgrade = service(fixture);
			const result = await upgrade.apply({
				confirm: "UPGRADE QINGYAN",
				backupDirectory: path.join(fixture.directory, "backup"),
			});
			expect(result.state).toBe("applied");
			expect(existsSync(result.backup.databaseBackupPath)).toBe(true);
			expect(existsSync(fixture.markerPath)).toBe(false);
			expect(await upgrade.detect()).toEqual({ state: "normal_current" });
			expect(
				(
					await fixture.pool.query(
						"SELECT name FROM __qingyan_upgrades WHERE name='application-version:0.2.5'",
					)
				).rowCount,
			).toBe(1);
			await expect(
				upgrade.apply({ confirm: "UPGRADE QINGYAN" }),
			).rejects.toThrow("UPGRADE_STATE_INVALID");
		} finally {
			await fixture.cleanup();
		}
	});
	it("does not mutate application state when backup fails", async () => {
		const fixture = await createLifecycleFixture({ version: "0.2.4" });
		try {
			const blocker = path.join(fixture.directory, "blocker");
			writeFileSync(blocker, "file");
			await expect(
				service(fixture).apply({
					confirm: "UPGRADE QINGYAN",
					backupDirectory: path.join(blocker, "backup"),
				}),
			).rejects.toThrow();
			expect(
				(
					await fixture.pool.query(
						"SELECT name FROM __qingyan_upgrades WHERE name='application-version:0.2.5'",
					)
				).rowCount,
			).toBe(0);
			expect(existsSync(fixture.markerPath)).toBe(true);
			expect(await service(fixture).detect()).toMatchObject({
				state: "recovery_required",
			});
		} finally {
			await fixture.cleanup();
		}
	});
	it("rolls back data and completion ledger together on application step failure", async () => {
		const fixture = await createLifecycleFixture({ version: "0.2.4" });
		try {
			const step: RegisteredApplicationUpgrade = {
				name: "fixture-failure",
				toVersion: "0.2.5",
				describe: () => ({ name: "fixture-failure", toVersion: "0.2.5" }),
				async apply(context) {
					await context.db.execute(sql`UPDATE sites SET name='must-rollback'`);
					throw new Error("APPLICATION_STEP_FAILED");
				},
			};
			await expect(
				service(fixture, [step]).apply({
					confirm: "UPGRADE QINGYAN",
					backupDirectory: path.join(fixture.directory, "backup"),
				}),
			).rejects.toThrow("APPLICATION_STEP_FAILED");
			expect(
				(await fixture.pool.query("SELECT name FROM sites")).rows[0].name,
			).toBe("Default");
			expect(
				(
					await fixture.pool.query(
						"SELECT name FROM __qingyan_upgrades WHERE name IN ('application-version:0.2.5','fixture-failure')",
					)
				).rowCount,
			).toBe(0);
			expect(existsSync(fixture.markerPath)).toBe(true);
		} finally {
			await fixture.cleanup();
		}
	});
	it("requires exact confirmation before starting a backup", async () => {
		const fixture = await createLifecycleFixture({ version: "0.2.4" });
		try {
			await expect(service(fixture).apply({ confirm: "yes" })).rejects.toThrow(
				"UPGRADE_CONFIRMATION_REQUIRED",
			);
			expect(existsSync(fixture.markerPath)).toBe(false);
		} finally {
			await fixture.cleanup();
		}
	});
	it("finishes a staged configuration switch only for the matching completed database", async () => {
		const fixture = await createLifecycleFixture();
		try {
			const stagedConfigPath = `${fixture.configPath}.staged`;
			renameSync(fixture.configPath, stagedConfigPath);
			writePartialUpgradeMarker({
				markerPath: fixture.markerPath,
				fromVersion: "not_installed",
				toVersion: "0.2.5",
				planPath: "",
				backupDirectory: "",
				currentStep: "database-completed",
				stagedConfigPath,
				targetIdentity: databaseIdentity(fixture.databaseUrl),
			});
			const recovery = new UpgradeService({
				configPath: fixture.configPath,
				configError: new Error("config missing"),
				currentApplicationVersion: "0.2.5",
				partialUpgradeMarkerPath: fixture.markerPath,
			});
			await recovery.recover({ confirm: "UPGRADE QINGYAN" });
			expect(existsSync(fixture.configPath)).toBe(true);
			expect(existsSync(stagedConfigPath)).toBe(false);
			expect(existsSync(fixture.markerPath)).toBe(false);
			expect(
				(
					await fixture.pool.query(
						"SELECT username,is_agent FROM admin_users ORDER BY is_agent",
					)
				).rows,
			).toEqual([
				{ username: "admin", is_agent: false },
				{ username: "assistant", is_agent: true },
			]);
		} finally {
			await fixture.cleanup();
		}
	});
});

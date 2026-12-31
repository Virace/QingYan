#!/usr/bin/env node
import { loadConfig } from "../config/load-config";
import type { AppConfig } from "../config/types";
import {
	readAdminInfo,
	resetAdminEntrance,
	resetAdminPasswordWithGenerated,
} from "../modules/admin/bootstrap-admin-ops";
import {
	createAutomationToken,
	listAutomationTokens,
	revokeAutomationToken,
	rotateAutomationToken,
} from "../modules/automation/tokens";
import { FullBackupService } from "../modules/backup/full-backup-service";
import { RestoreService } from "../modules/backup/restore-service";
import { GitHubReleaseClient } from "../modules/ops/github-release-client";
import { OpsStatusService } from "../modules/ops/ops-status-service";
import {
	UpdateCheckService as GitHubUpdateCheckService,
	type UpdateCheckService,
	type UpdateCheckState,
} from "../modules/ops/update-check-service";
import { PageRegistryService } from "../modules/page-registry/service";
import { SystemdServiceController } from "../modules/service-control/systemd-service";
import { AppError } from "../modules/shared/errors";
import { resolvePartialUpgradeMarkerPath } from "../modules/upgrade/partial-marker";
import { UpgradeService } from "../modules/upgrade/upgrade-service";
import {
	openCliRuntime,
	readPackageVersion,
	resolveCliConfigPath,
} from "./runtime";

export interface CliOutput {
	stdout: string[];
	stderr: string[];
}

export interface CliDeps {
	openRuntime?: typeof openCliRuntime;
	service?: SystemdServiceController;
	output?: CliOutput;
	environment?: NodeJS.ProcessEnv;
	updateCheckService?: Pick<UpdateCheckService, "check">;
	updatePlanService?: Pick<OpsStatusService, "getUpdatePlan">;
}

interface ParsedArgs {
	positionals: string[];
	flags: Map<string, string | boolean>;
}

function parseArgs(args: string[]): ParsedArgs {
	const positionals: string[] = [];
	const flags = new Map<string, string | boolean>();
	for (let index = 0; index < args.length; index += 1) {
		const arg = args[index] ?? "";
		if (arg === "-h") {
			flags.set("help", true);
			continue;
		}
		if (!arg.startsWith("--")) {
			positionals.push(arg);
			continue;
		}
		const name = arg.slice(2);
		if (positionals[0] === "automation" && flags.has(name)) {
			throw new Error("请勿重复传入令牌选项。");
		}
		if (
			name === "yes" ||
			name === "reply" ||
			name === "write" ||
			name === "instance" ||
			name === "dry-run" ||
			name === "help" ||
			name === "recover" ||
			name === "service-stopped"
		) {
			flags.set(name, true);
			continue;
		}
		if (name === "version") {
			flags.set("version", true);
			continue;
		}
		const value = args[index + 1];
		if (!value || value.startsWith("--")) {
			throw new Error(`--${name} requires a value.`);
		}
		flags.set(name, value);
		index += 1;
	}
	return { positionals, flags };
}

function flagString(parsed: ParsedArgs, name: string): string | undefined {
	const value = parsed.flags.get(name);
	return typeof value === "string" ? value : undefined;
}

function hasFlag(parsed: ParsedArgs, name: string): boolean {
	return parsed.flags.get(name) === true;
}

function flagStrings(parsed: ParsedArgs, name: string): string[] {
	const value = parsed.flags.get(name);
	if (typeof value !== "string") {
		return [];
	}
	return value
		.split(",")
		.map((item) => item.trim())
		.filter(Boolean);
}

function publicAdminUrl(publicBaseUrl: string, consolePath: string): string {
	return new URL(consolePath, publicBaseUrl).toString();
}

function cliUsage(): string[] {
	return [
		"Usage: qyctl <command> [options]",
		"",
		"Commands:",
		"  qyctl help",
		"  qyctl version",
		"  qyctl info",
		"  qyctl admin repass [password]",
		"  qyctl admin entrance [path]",
		"  qyctl automation create (--site-key <key> | --instance) --name <label> [--days <1-365>] [--write] --yes",
		"  qyctl automation list",
		"  qyctl automation rotate <id> [--days <1-365>] --yes",
		"  qyctl automation revoke <id> --yes",
		"  助手令牌默认只读、有效 30 天。--write 允许按角色修改数据，--instance 覆盖整个实例。",
		"  持有可写令牌的程序可在你不知情时执行操作。换发保留范围和读写模式，原令牌立即失效。",
		"  qyctl backup <file> --yes",
		"  qyctl restore <file> --dry-run | --yes --target-config <file> --output-config <file>",
		"  qyctl upgrade [--dry-run] [--yes]",
		"  qyctl update check",
		"  qyctl update plan",
		"  qyctl page-registry reconcile-pending [--site-key <key>] [--page-key <key>] [--yes]",
		"  qyctl status",
		"  qyctl start",
		"  qyctl stop",
		"  qyctl restart",
		"",
		"Options:",
		"  --config <file>   Use a specific QingYan config file",
		"  --dry-run         Preview without writing changes",
		"  --yes             Confirm write operations",
		"  -h, --help        Show this help",
		"  --version         Show the QingYan version",
	];
}

function commandHelp(deps: Required<CliDeps>): number {
	deps.output.stdout.push(...cliUsage());
	return 0;
}

function commandVersion(deps: Required<CliDeps>): number {
	deps.output.stdout.push(`QingYan ${readPackageVersion()}`);
	return 0;
}

async function withRuntime<T>(
	parsed: ParsedArgs,
	deps: Required<CliDeps>,
	action: (runtime: Awaited<ReturnType<typeof openCliRuntime>>) => Promise<T>,
): Promise<T> {
	const runtime = await deps.openRuntime({
		configPath: flagString(parsed, "config"),
		environment: deps.environment,
	});
	try {
		return await action(runtime);
	} finally {
		await runtime.close();
	}
}

async function withStoppedService<T>(
	parsed: ParsedArgs,
	deps: Required<CliDeps>,
	action: () => Promise<T>,
): Promise<T> {
	if (hasFlag(parsed, "service-stopped")) return action();
	return (await deps.service.runWithStoppedService(action)).result;
}

async function commandInfo(
	parsed: ParsedArgs,
	deps: Required<CliDeps>,
): Promise<number> {
	await withRuntime(parsed, deps, async (runtime) => {
		const state = await deps.service.status().catch(() => "unknown" as const);
		const admin = await readAdminInfo(runtime.db);
		deps.output.stdout.push(`QingYan ${runtime.packageVersion}`);
		deps.output.stdout.push("");
		deps.output.stdout.push(
			`服务状态：${state === "running" ? "运行中" : state === "stopped" ? "未运行" : "未知"}`,
		);
		if (admin) {
			deps.output.stdout.push(
				`控制台入口：${publicAdminUrl(runtime.config.server.publicBaseUrl, admin.consolePath)}`,
			);
			deps.output.stdout.push(`管理员用户：${admin.username}`);
		} else {
			deps.output.stdout.push("控制台入口：未初始化");
			deps.output.stdout.push("管理员用户：未初始化");
		}
		deps.output.stdout.push(`配置文件：${runtime.configPath}`);
		deps.output.stdout.push("数据库：PostgreSQL（连接信息已隐藏）");
		deps.output.stdout.push("数据状态：可读取");
	});
	return 0;
}

async function commandAdmin(
	parsed: ParsedArgs,
	deps: Required<CliDeps>,
): Promise<number> {
	const action = parsed.positionals[1];
	if (action !== "repass" && action !== "entrance") {
		throw new Error("Unknown admin command.");
	}
	await withRuntime(parsed, deps, async (runtime) => {
		await withStoppedService(parsed, deps, async () => {
			if (action === "repass") {
				const password = parsed.positionals[2];
				const result = await resetAdminPasswordWithGenerated(runtime.db, {
					password,
				});
				deps.output.stdout.push("管理员密码已重置。");
				deps.output.stdout.push(`用户名：${result.username}`);
				if (result.passwordGenerated && result.password) {
					deps.output.stdout.push(`新密码：${result.password}`);
					deps.output.stdout.push("请立即保存，新密码不会再次显示。");
				}
				return;
			}
			const result = await resetAdminEntrance(runtime.db, {
				path: parsed.positionals[2],
			});
			deps.output.stdout.push("后台入口已重置。");
			deps.output.stdout.push(
				`控制台入口：${publicAdminUrl(runtime.config.server.publicBaseUrl, result.consolePath)}`,
			);
		});
	});
	return 0;
}

async function commandAutomation(
	parsed: ParsedArgs,
	deps: Required<CliDeps>,
): Promise<number> {
	const [, action, id] = parsed.positionals;
	if (
		action !== "list" &&
		action !== "create" &&
		action !== "rotate" &&
		action !== "revoke"
	)
		throw new Error("Usage: qyctl automation <create|list|rotate|revoke>");
	if (parsed.flags.has("username") || parsed.flags.has("reply")) {
		throw new Error(
			"不再支持 --username 或 --reply。令牌仅签发给助手，--write 会授予角色范围内的全部写权限。",
		);
	}
	if (
		action !== "list" &&
		(!hasFlag(parsed, "yes") || hasFlag(parsed, "dry-run"))
	)
		throw new Error(
			"持有可写令牌的程序可直接修改数据。请核对授权后用 --yes 确认签发、换发或撤销。",
		);
	const allowed = {
		list: ["config"],
		create: ["config", "yes", "site-key", "instance", "name", "days", "write"],
		rotate: ["config", "yes", "days"],
		revoke: ["config", "yes"],
	};
	if ([...parsed.flags.keys()].some((key) => !allowed[action].includes(key))) {
		throw new Error("不支持该令牌选项，请查看 qyctl automation --help。");
	}
	if (action === "rotate" || action === "revoke") {
		if (!id || parsed.positionals.length !== 3)
			throw new Error("请指定一枚令牌的 ID。");
	} else if (parsed.positionals.length !== 2) {
		throw new Error("请检查令牌命令参数。");
	}
	const siteKey = flagString(parsed, "site-key")?.trim();
	const name = flagString(parsed, "name")?.trim();
	if (
		action === "create" &&
		(!name ||
			siteKey === "" ||
			Boolean(siteKey) === hasFlag(parsed, "instance"))
	) {
		throw new Error(
			"请指定 --name，并在 --site-key 和 --instance 中选择一个授权范围。",
		);
	}
	const days = flagString(parsed, "days") ?? "30";
	if (!/^\d{1,3}$/.test(days) || Number(days) < 1 || Number(days) > 365) {
		throw new Error("有效期必须为 1 到 365 天的整数。");
	}
	await withRuntime(parsed, deps, async ({ db }) => {
		try {
			if (action === "list") {
				deps.output.stdout.push(
					JSON.stringify(await listAutomationTokens(db), null, 2),
				);
			} else if (action === "revoke" && id) {
				await revokeAutomationToken(db, id);
				deps.output.stdout.push("令牌已撤销。");
			} else {
				const options = {
					days: Number(days),
					acknowledgeRisk: hasFlag(parsed, "yes"),
				};
				const result =
					action === "rotate" && id
						? await rotateAutomationToken(db, id, options)
						: await createAutomationToken(db, {
								...options,
								siteKey: siteKey ?? null,
								name: name ?? "",
								readOnly: !hasFlag(parsed, "write"),
							});
				deps.output.stdout.push(JSON.stringify(result));
			}
		} catch (error) {
			if (error instanceof AppError) throw error;
			throw new Error("令牌操作失败，请检查数据库连接和升级状态。");
		}
	});
	return 0;
}

async function commandService(
	command: string,
	deps: Required<CliDeps>,
): Promise<number> {
	if (command === "status") {
		const state = await deps.service.status();
		deps.output.stdout.push(
			state === "running" ? "服务状态：运行中" : "服务状态：未运行",
		);
		return 0;
	}
	if (command === "start") {
		await deps.service.start();
		deps.output.stdout.push("服务已启动。");
		return 0;
	}
	if (command === "stop") {
		await deps.service.stop();
		deps.output.stdout.push("服务已停止。");
		return 0;
	}
	if (command === "restart") {
		await deps.service.restart();
		deps.output.stdout.push("服务已重启。");
		return 0;
	}
	throw new Error("Unknown service command.");
}

async function commandUpgrade(
	parsed: ParsedArgs,
	deps: Required<CliDeps>,
): Promise<number> {
	const configPath = resolveCliConfigPath(
		flagString(parsed, "config"),
		deps.environment,
	);
	let loadedConfig: AppConfig | undefined;
	let configError: unknown;
	try {
		const runtime = await deps.openRuntime({
			configPath,
			environment: deps.environment,
		});
		loadedConfig = runtime.config;
		await runtime.close();
	} catch (error) {
		configError = error;
	}
	const service = new UpgradeService({
		configPath,
		loadedConfig,
		configError,
		currentApplicationVersion: readPackageVersion(),
		partialUpgradeMarkerPath: resolvePartialUpgradeMarkerPath(configPath),
	});
	const state = await service.publicState({ includeAgentTokenLabels: true });
	if (hasFlag(parsed, "recover")) {
		if (!hasFlag(parsed, "yes"))
			throw new Error("UPGRADE_CONFIRMATION_REQUIRED");
		await withStoppedService(parsed, deps, () =>
			service.recover({ confirm: "UPGRADE QINGYAN" }),
		);
		deps.output.stdout.push("升级恢复已完成，请启动服务。");
		return 0;
	}
	if (
		state.state === "broken_config" &&
		state.reason === "sqlite_offline_conversion_required"
	)
		throw new Error(
			"SQLITE_OFFLINE_CONVERSION_REQUIRED: 停止旧实例并运行独立 SQLite 转换，核对后再切换 PostgreSQL 配置。",
		);
	if (state.state !== "upgrade_required") {
		deps.output.stdout.push(`升级状态：${state.state}`);
		return state.state === "broken_config" ||
			state.state === "recovery_required"
			? 1
			: 0;
	}
	if (hasFlag(parsed, "dry-run")) {
		deps.output.stdout.push(JSON.stringify(state.plan, null, 2));
		return 0;
	}
	if (!hasFlag(parsed, "yes")) {
		throw new Error("UPGRADE_CONFIRMATION_REQUIRED");
	}
	await withStoppedService(parsed, deps, async () => {
		const result = await service.apply({
			confirm: "UPGRADE QINGYAN",
			backupDirectory: flagString(parsed, "backup-dir"),
		});
		deps.output.stdout.push(JSON.stringify(result, null, 2));
	});
	return 0;
}

async function commandBackup(
	parsed: ParsedArgs,
	deps: Required<CliDeps>,
): Promise<number> {
	const file = parsed.positionals[1];
	if (!file) {
		throw new Error("Usage: qyctl backup <file>");
	}
	if (!hasFlag(parsed, "yes")) {
		throw new Error("BACKUP_CONFIRMATION_REQUIRED");
	}
	await withRuntime(parsed, deps, async (runtime) => {
		await withStoppedService(parsed, deps, async () => {
			const backup = new FullBackupService({
				configPath: runtime.configPath,
				config: runtime.config,
				pool: runtime.pool,
				packageVersion: runtime.packageVersion,
				env: deps.environment,
			});
			const result = await backup.createBackup({ outputPath: file });
			deps.output.stdout.push(`整站备份已创建：${result.outputDirectory}`);
			if (result.manifest.environment.detected.length > 0) {
				deps.output.stdout.push("检测到环境变量：");
				for (const item of result.manifest.environment.detected) {
					deps.output.stdout.push(
						`- ${item.name}${item.secret ? "（敏感）" : ""}`,
					);
				}
			}
		});
	});
	return 0;
}

async function commandRestore(
	parsed: ParsedArgs,
	deps: Required<CliDeps>,
): Promise<number> {
	const file = parsed.positionals[1];
	if (!file) {
		throw new Error("Usage: qyctl restore <file>");
	}
	const configPath = resolveCliConfigPath(
		flagString(parsed, "config"),
		deps.environment,
	);
	const service = new RestoreService({
		currentVersion: readPackageVersion(),
		currentConfigPath: configPath,
	});
	const plan = service.plan({ backupPath: file });
	deps.output.stdout.push(`备份版本：${plan.backupVersion}`);
	deps.output.stdout.push(`当前程序：${plan.currentVersion}`);
	deps.output.stdout.push("数据库：PostgreSQL");
	deps.output.stdout.push(`配置文件：${plan.configPath}`);
	deps.output.stdout.push(
		`恢复后需要升级：${plan.upgradeRequired ? "是" : "否"}`,
	);
	if (hasFlag(parsed, "dry-run")) {
		return 0;
	}
	if (!hasFlag(parsed, "yes")) throw new Error("RESTORE_CONFIRMATION_REQUIRED");
	const targetConfigPath = flagString(parsed, "target-config");
	const outputConfigPath = flagString(parsed, "output-config");
	if (!targetConfigPath || !outputConfigPath)
		throw new Error("RESTORE_TARGET_CONFIG_REQUIRED");
	const target = await loadConfig(targetConfigPath, deps.environment);
	const result = await withStoppedService(parsed, deps, () =>
		service.apply({
			backupPath: file,
			database: target.database,
			outputConfigPath,
			confirm: "RESTORE QINGYAN",
		}),
	);
	deps.output.stdout.push(JSON.stringify(result, null, 2));
	return 0;
}

async function commandPageRegistry(
	parsed: ParsedArgs,
	deps: Required<CliDeps>,
): Promise<number> {
	const subcommand = parsed.positionals[1];
	if (subcommand !== "reconcile-pending") {
		throw new Error("Usage: qyctl page-registry reconcile-pending");
	}
	const siteKey = flagString(parsed, "site-key");
	const pageKeys = flagStrings(parsed, "page-key");
	const apply = hasFlag(parsed, "yes");
	await withRuntime(parsed, deps, async (runtime) => {
		const service = new PageRegistryService(runtime.db);
		const input = {
			siteKey,
			pageKeys: pageKeys.length > 0 ? pageKeys : undefined,
		};
		if (!apply) {
			const summary = await service.reconcileRegisteredPendingCandidates({
				...input,
				dryRun: true,
			});
			deps.output.stdout.push("已登记 pending 页面修复");
			deps.output.stdout.push("模式：dry-run");
			deps.output.stdout.push(JSON.stringify(summary, null, 2));
			deps.output.stdout.push("确认无误后追加 --yes 执行写入。");
			return;
		}
		await withStoppedService(parsed, deps, async () => {
			const summary = await service.reconcileRegisteredPendingCandidates(input);
			deps.output.stdout.push("已登记 pending 页面修复");
			deps.output.stdout.push("模式：apply");
			deps.output.stdout.push(JSON.stringify(summary, null, 2));
		});
	});
	return 0;
}

function formatUpdateCheckState(state: UpdateCheckState): string {
	return {
		not_checked: "尚未检查",
		no_release: "尚未发布 Release",
		current: "当前已是最新版本",
		update_available: "发现新版本",
		unsupported_release: "Release 不符合自动更新规则",
		check_failed: "检查失败",
	}[state];
}

async function commandUpdate(
	parsed: ParsedArgs,
	deps: Required<CliDeps>,
): Promise<number> {
	const subcommand = parsed.positionals[1];
	if (subcommand === "check") {
		const result = await deps.updateCheckService.check();
		deps.output.stdout.push("更新检测");
		deps.output.stdout.push(`当前版本：${result.currentVersion}`);
		if (result.latestVersion) {
			deps.output.stdout.push(`最新版本：${result.latestVersion}`);
		}
		deps.output.stdout.push(
			`更新源：GitHub Release / ${result.source.owner}/${result.source.repo}`,
		);
		deps.output.stdout.push(`状态：${formatUpdateCheckState(result.state)}`);
		deps.output.stdout.push(`说明：${result.message}`);
		return 0;
	}
	if (subcommand === "plan") {
		const plan = deps.updatePlanService.getUpdatePlan();
		deps.output.stdout.push("更新执行计划");
		deps.output.stdout.push(`执行入口：${plan.executor}`);
		deps.output.stdout.push(
			`预计不可用时间：${plan.estimatedRestartSeconds.min}-${plan.estimatedRestartSeconds.max} 秒`,
		);
		for (const [index, step] of plan.steps.entries()) {
			deps.output.stdout.push(`${index + 1}. ${step}`);
		}
		return 0;
	}
	throw new Error("Usage: qyctl update <check|plan>");
}

function createDefaultUpdateCheckService(): Pick<UpdateCheckService, "check"> {
	const client = new GitHubReleaseClient({
		owner: "Virace",
		repo: "QingYan",
	});
	return new GitHubUpdateCheckService({
		currentVersion: readPackageVersion(),
		source: {
			provider: "github-releases",
			owner: "Virace",
			repo: "QingYan",
			url: client.sourceUrl(),
		},
		fetchLatest: () => client.fetchLatest(),
	});
}

function createDefaultUpdatePlanService(): Pick<
	OpsStatusService,
	"getUpdatePlan"
> {
	return {
		getUpdatePlan() {
			return OpsStatusService.defaultUpdatePlan();
		},
	};
}

export async function runCli(
	args = process.argv.slice(2),
	deps: CliDeps = {},
): Promise<{ exitCode: number; output: CliOutput }> {
	const output = deps.output ?? { stdout: [], stderr: [] };
	const fullDeps: Required<CliDeps> = {
		openRuntime: deps.openRuntime ?? openCliRuntime,
		service: deps.service ?? new SystemdServiceController(),
		output,
		environment: deps.environment ?? process.env,
		updateCheckService:
			deps.updateCheckService ?? createDefaultUpdateCheckService(),
		updatePlanService:
			deps.updatePlanService ?? createDefaultUpdatePlanService(),
	};
	try {
		const parsed = parseArgs(args);
		const command = parsed.positionals[0];
		let exitCode: number;
		if (command === "version" || hasFlag(parsed, "version")) {
			exitCode = commandVersion(fullDeps);
		} else if (!command || command === "help" || hasFlag(parsed, "help")) {
			exitCode = commandHelp(fullDeps);
		} else if (command === "info") {
			exitCode = await commandInfo(parsed, fullDeps);
		} else if (command === "admin") {
			exitCode = await commandAdmin(parsed, fullDeps);
		} else if (command === "automation") {
			exitCode = await commandAutomation(parsed, fullDeps);
		} else if (
			command === "status" ||
			command === "start" ||
			command === "stop" ||
			command === "restart"
		) {
			exitCode = await commandService(command, fullDeps);
		} else if (command === "upgrade") {
			exitCode = await commandUpgrade(parsed, fullDeps);
		} else if (command === "backup") {
			exitCode = await commandBackup(parsed, fullDeps);
		} else if (command === "restore") {
			exitCode = await commandRestore(parsed, fullDeps);
		} else if (command === "page-registry") {
			exitCode = await commandPageRegistry(parsed, fullDeps);
		} else if (command === "update") {
			exitCode = await commandUpdate(parsed, fullDeps);
		} else {
			throw new Error("Unknown command.");
		}
		return { exitCode, output };
	} catch (error) {
		output.stderr.push(error instanceof Error ? error.message : String(error));
		return { exitCode: 1, output };
	}
}

if (require.main === module) {
	runCli().then(({ exitCode, output }) => {
		for (const line of output.stdout) {
			console.log(line);
		}
		for (const line of output.stderr) {
			console.error(line);
		}
		process.exitCode = exitCode;
	});
}

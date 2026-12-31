import type { Pool } from "pg";
import { AGENT_INTERNAL_EMAIL, AGENT_USERNAME } from "../automation/identity";
import type { UpgradePlan } from "./upgrade-plan";

export const AGENT_UPGRADE = "automation:agent-identity";

/** 在旧库上预检，只读已发布列。公开升级页不包含令牌名称或授权站点。 */
export async function describeAgentUpgrade(
	pool: Pool,
	tables: Set<string>,
	plan: UpgradePlan,
	includeLabels: boolean,
) {
	const conflict =
		tables.has("admin_users") &&
		(
			await pool.query(
				"SELECT 1 FROM admin_users WHERE username = $1 OR email = $2 LIMIT 1",
				[AGENT_USERNAME, AGENT_INTERNAL_EMAIL],
			)
		).rowCount === 1;
	const affected = tables.has("automation_tokens")
		? (
				await pool.query<{
					name: string;
					siteKey: string;
					allowReply: boolean;
				}>(
					`SELECT t.name, s.site_key AS "siteKey", t.allow_reply AS "allowReply"
			 FROM automation_tokens t JOIN sites s ON s.id = t.site_id
			 WHERE t.revoked_at IS NULL AND t.expires_at > CURRENT_TIMESTAMP
			 ORDER BY t.name, t.id`,
				)
			).rows
		: [];
	plan.applicationUpgrades.push({
		name: AGENT_UPGRADE,
		fromVersion: plan.currentVersion,
		toVersion: plan.targetVersion,
		...(conflict ? { blocker: "AGENT_USERNAME_CONFLICT" } : {}),
		summary: {
			activeCount: affected.length,
			...(includeLabels ? { affected } : {}),
		},
	});
	plan.dbSettingChanges.push({
		path: "admin_users.assistant",
		action: "add",
		after: { group: "site_moderator", login: false },
		note: "创建小助手，默认使用站点评论管理员。仅有一个站点时授权该站点，多站点需手动选择。",
	});
	plan.secretHandling.push(
		`撤销全部旧版自动化令牌，当前有效 ${affected.length} 枚。保留历史记录，升级后请按需重新签发。`,
	);
	plan.risks.push(
		"助手默认没有令牌。回滚需恢复升级前备份和对应程序版本，备份中的旧令牌可能重新生效。",
	);
	if (conflict)
		plan.risks.push(
			"助手的保留用户名或内部邮箱已被占用。请先处理冲突，升级不会接管已有账号。",
		);
}

import { TriangleAlertIcon } from "lucide-react";
import type {
	Agent,
	AgentAccess,
	AgentToken,
	AgentTokenRequest,
} from "@/api/agent";
import { groupLabel } from "../shared/user-access";
import { capabilities, scopeLabel, tokenStatus } from "./agent-model";

function RiskNotice({ readOnly = false }: { readOnly?: boolean }) {
	return (
		<strong className="flex items-start gap-2 rounded-md border border-destructive/40 bg-destructive/5 p-3 text-destructive">
			<TriangleAlertIcon aria-hidden className="mt-0.5 size-4 shrink-0" />
			{readOnly
				? "即使只读，Agent 也可能在你不知情时读取或转发敏感信息。请只将令牌交给可信的执行端。"
				: "Agent 可能在你不知情时直接执行操作。误判、恶意指令或令牌泄露都可能造成数据外泄或不可恢复的损失。"}
		</strong>
	);
}

export function accessConfirmation(saved: Agent, next: AgentAccess) {
	const instance = next.groupKey === "admin";
	const disabling = saved.enabled && !next.enabled;
	const added =
		saved.groupKey === "admin"
			? []
			: next.siteKeys.filter((key) => !saved.siteKeys.includes(key));
	const highRisk =
		next.groupKey !== "site_moderator" ||
		added.length > 0 ||
		(!saved.enabled && next.enabled);
	const active = saved.tokens.filter((token) => tokenStatus(token) === "有效");
	const revoked: AgentToken[] = [];
	const changed: AgentToken[] = [];
	for (const token of active) {
		if (
			!next.enabled ||
			(!instance && (!token.siteKey || !next.siteKeys.includes(token.siteKey)))
		) {
			revoked.push(token);
		} else if (saved.groupKey !== next.groupKey) {
			changed.push(token);
		}
	}
	const siteNames = (keys: string[]) =>
		keys.map((key) => scopeLabel(saved, key)).join("、");
	return {
		title: disabling
			? "确认停用 Agent？"
			: highRisk
				? "确认向 Agent 开放这些权限？"
				: "确认更改 Agent 权限？",
		destructive: disabling || highRisk || revoked.length > 0,
		confirmText: disabling
			? "确认停用"
			: highRisk
				? "了解风险，继续授权"
				: "确认保存权限",
		description: (
			<span className="grid min-w-0 gap-3 leading-6 [overflow-wrap:anywhere]">
				{highRisk && <RiskNotice />}
				<span>
					<strong>
						{groupLabel(saved.groupKey)} → {groupLabel(next.groupKey)} ·{" "}
						{next.enabled ? "启用" : "停用"}
					</strong>
					<span className="block">{capabilities(next.groupKey, instance)}</span>
					{!next.enabled && (
						<strong className="block">
							停用后无法调用，重新启用也不会恢复旧令牌。
						</strong>
					)}
				</span>
				<span>
					保存后授权范围为
					{instance
						? "整个实例（含所有站点）"
						: siteNames(next.siteKeys) || "无站点"}
					。{added.length > 0 && `新增授权站点为${siteNames(added)}。`}
					原单站令牌不会扩大到其他站点，只读令牌仍只读。
				</span>
				<span>
					当前有效 {active.length} 枚，权限变化 {changed.length} 枚，立即撤销{" "}
					{revoked.length} 枚。
					{changed.some((token) => !token.readOnly) && instance && (
						<span className="block">
							原有可写单站令牌将能永久删除本站评论。管理整个实例需单独生成令牌。
						</span>
					)}
					{[...changed, ...revoked].map((token) => (
						<span key={token.id} className="block">
							{revoked.includes(token) ? "撤销" : "权限变化"} · {token.name}（
							{token.id.slice(0, 8)}） · {scopeLabel(saved, token.siteKey)} ·{" "}
							{token.readOnly ? "只读" : "按角色"}
						</span>
					))}
				</span>
			</span>
		),
	};
}

export function tokenConfirmation(
	agent: Agent,
	request: AgentTokenRequest,
	rotate?: AgentToken,
) {
	const action = rotate ? "换发" : "生成";
	const highRisk =
		agent.groupKey !== "site_moderator" || request.siteKey === null;
	const { readOnly } = request;
	return {
		title: `确认${action}${highRisk ? "高权限" : ""}令牌？`,
		destructive: highRisk || Boolean(rotate) || !readOnly,
		confirmText: highRisk ? `了解风险，继续${action}` : `确认${action}`,
		description: (
			<span className="grid min-w-0 gap-3 leading-6 [overflow-wrap:anywhere]">
				{(highRisk || !readOnly) && <RiskNotice readOnly={readOnly} />}
				<span>
					<strong>
						「{request.name}」{rotate && `（${rotate.id.slice(0, 8)}）`} ·{" "}
						{request.days} 天 · {readOnly ? "只读" : "按角色"}
					</strong>
					<span className="block">
						{groupLabel(agent.groupKey)} · {scopeLabel(agent, request.siteKey)}
					</span>
					{capabilities(agent.groupKey, request.siteKey === null, readOnly)}
				</span>
				<span>
					{rotate
						? "换发后原令牌立即失效，请同步更新使用它的执行端。其他令牌不变。"
						: "将新增 1 枚令牌，已有令牌不变。"}
					密钥只显示一次。
				</span>
			</span>
		),
	};
}

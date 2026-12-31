import type { AdminGroupKey } from "@/api/admin";
import type { Agent, AgentAccess, AgentProfile, AgentToken } from "@/api/agent";
import { ApiError } from "@/api/client";

export const agentSections = ["profile", "access"] as const;
export type AgentSection = (typeof agentSections)[number];

export function agentProfile({
	displayName,
	badge,
	avatarUrl,
	website,
	email,
}: AgentProfile): AgentProfile {
	return { displayName, badge, avatarUrl, website, email };
}

export function agentAccess({
	enabled,
	groupKey,
	siteKeys,
}: AgentAccess): AgentAccess {
	return {
		enabled,
		groupKey,
		siteKeys: groupKey === "admin" ? [] : [...siteKeys].sort(),
	};
}

export function agentSection(section: AgentSection, agent: Agent) {
	return section === "profile" ? agentProfile(agent) : agentAccess(agent);
}

export function replaceAgentSection(
	draft: Agent,
	saved: Agent,
	section: AgentSection,
) {
	return { ...draft, ...agentSection(section, saved) };
}

export function tokenStatus(token: AgentToken, now = Date.now()) {
	if (token.revokedAt) return "已撤销";
	return Date.parse(token.expiresAt) > now ? "有效" : "已过期";
}

export function scopeLabel(agent: Agent, siteKey: string | null) {
	if (siteKey === null) return "整个实例（含所有站点）";
	const site = agent.sites.find((item) => item.siteKey === siteKey);
	return site ? `${site.name} / ${siteKey}` : siteKey;
}

export function capabilities(
	role: AdminGroupKey,
	instance: boolean,
	readOnly = false,
) {
	if (readOnly) {
		if (instance)
			return "仅可读取所有站点、系统设置和用户等敏感信息，不能修改。";
		return role === "site_moderator"
			? "仅可读取评论、评论者和访客资料等敏感信息，不能回复或修改。"
			: "仅可读取评论、访客资料、页面和站点设置等敏感信息，不能修改。";
	}
	switch (role) {
		case "site_moderator":
			return "可查看、回复、审核评论和移入回收站，不能永久删除评论。可查看访客资料、添加黑名单，黑名单可能同步到面板防护规则。";
		case "site_admin":
			return "除管理评论外，还能修改站点设置、删除页面、管理黑白名单。";
		case "admin":
			return instance
				? "可管理全部站点、永久删除评论、修改系统设置、管理用户和执行运维操作。"
				: "可修改本站设置和资料、删除页面、永久删除评论。不能管理其他站点、系统设置或用户。";
	}
}

const errors: Record<string, string> = {
	AGENT_NOT_FOUND: "助手尚未初始化，请联系管理员检查升级状态。",
	AGENT_CREDENTIAL_STORAGE_ERROR:
		"令牌操作失败。请联系管理员检查数据库连接后重试。",
	AGENT_TOKEN_FAILED: "签发失败，请检查权限后重试。",
	AGENT_CHANGED:
		"助手资料、授权或令牌已变更。请核对最新内容和保留的输入，再重新确认。",
	AGENT_RISK_CONFIRMATION_REQUIRED:
		"请重新核对本次授权范围，在弹窗中确认后再继续。",
	AGENT_SCOPE_INVALID: "站点授权已失效。请在「权限」核对并保存授权站点后重试。",
	AGENT_DISABLED: "助手已停用。请在「权限」启用并保存后重试。",
	AGENT_TOKEN_INVALID: "这枚令牌已失效。请核对最新列表，按需重新生成。",
	ADMIN_INITIAL_ADMIN_REQUIRED: "只有初始管理员可以授予或管理管理员级权限。",
	ADMIN_PERMISSION_REQUIRED: "当前账号没有管理权限，请联系管理员。",
	FORBIDDEN: "当前账号没有管理权限，请联系管理员。",
	UNAUTHORIZED: "登录已过期，请重新登录后重试。",
	ADMIN_CSRF_REQUIRED: "请刷新页面以更新登录状态后重试。",
	ADMIN_CSRF_INVALID: "登录状态已更新，请刷新页面后重试。",
};

export function agentError(error: unknown, fallback: string) {
	if (error instanceof ApiError) {
		if (error.statusCode === 401) return errors.UNAUTHORIZED;
		const message = errors[error.code ?? ""];
		if (message) return message;
	}
	return fallback;
}

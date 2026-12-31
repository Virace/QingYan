import { useState } from "react";
import { toast } from "sonner";
import { type Agent, type AgentToken, revokeAgentToken } from "@/api/agent";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { EmptyState } from "../shared/admin-ui";
import { useAdminConfirmDialog } from "../shared/confirm-dialog";
import { formatAdminDateTime } from "../shared/time-format";
import { agentError, scopeLabel, tokenStatus } from "./agent-model";
import { AgentTokenDialog } from "./agent-token-dialog";

export function AgentTokens({
	agent,
	siteKey,
	now,
	disabled,
	accessDirty,
	openAccess,
	refresh,
}: {
	agent: Agent;
	siteKey: string;
	now: number;
	disabled: boolean;
	accessDirty: boolean;
	openAccess: () => void;
	refresh: () => void;
}) {
	const confirm = useAdminConfirmDialog();
	const [dialog, setDialog] = useState<{ rotate?: AgentToken } | null>(null);
	const [revoking, setRevoking] = useState("");
	const [error, setError] = useState("");
	const reason = accessDirty
		? "权限有未保存的更改，请先保存或放弃后再签发。"
		: !agent.enabled
			? "助手已停用，请先启用后再签发。"
			: agent.groupKey !== "admin" && agent.siteKeys.length === 0
				? "尚未授权站点，请先选择站点并保存。"
				: "";
	const blocked = disabled || Boolean(revoking);
	const counts = { 有效: 0, 已过期: 0, 已撤销: 0 };
	for (const token of agent.tokens) counts[tokenStatus(token, now)]++;

	const revoke = async (token: AgentToken) => {
		if (
			blocked ||
			!(await confirm({
				title: "撤销这枚令牌？",
				description: (
					<span className="[overflow-wrap:anywhere]">
						「{token.name}」（{token.id.slice(0, 8)}） ·{" "}
						{scopeLabel(agent, token.siteKey)}{" "}
						将立即失效。使用它的执行端将无法继续访问，撤销后不能恢复。
					</span>
				),
				confirmText: "确认撤销",
				destructive: true,
			}))
		)
			return;
		setError("");
		setRevoking(token.id);
		try {
			await revokeAgentToken(token.id);
			toast.success("令牌已撤销");
		} catch (error) {
			setError(agentError(error, "未能确认撤销结果，请核对最新列表后重试。"));
		} finally {
			setRevoking("");
			refresh();
		}
	};

	return (
		<div className="grid min-w-0 gap-4">
			<div className="flex flex-wrap items-center justify-between gap-3">
				<p className="text-sm" role="status">
					累计签发 {agent.tokens.length} 枚 · 有效 {counts.有效} 枚 · 已过期{" "}
					{counts.已过期} 枚 · 已撤销 {counts.已撤销} 枚
				</p>
				{agent.canManage && (
					<Button
						disabled={blocked || Boolean(reason)}
						onClick={() => setDialog({})}
					>
						生成令牌
					</Button>
				)}
			</div>
			{reason && agent.canManage && (
				<div className="flex flex-wrap items-center gap-2 rounded-md border p-3 text-sm">
					{reason}
					<Button variant="outline" size="sm" onClick={openAccess}>
						查看权限
					</Button>
				</div>
			)}
			{error && (
				<p role="alert" className="text-sm text-destructive">
					{error}
				</p>
			)}
			{agent.tokens.length === 0 ? (
				<EmptyState text="尚未签发令牌" />
			) : (
				<ul className="divide-y rounded-md border">
					{agent.tokens.map((token) => {
						const status = tokenStatus(token, now);
						return (
							<li
								key={token.id}
								className="flex min-w-0 flex-wrap items-center justify-between gap-3 p-3"
							>
								<div className="grid min-w-0 flex-1 basis-80 gap-1 text-sm">
									<div className="flex items-center gap-2">
										<strong className="min-w-0 [overflow-wrap:anywhere]">
											{token.name}
										</strong>
										<code
											className="shrink-0 text-xs text-muted-foreground"
											title={token.id}
										>
											{token.id.slice(0, 8)}
										</code>
										<Badge
											className="shrink-0"
											variant={status === "有效" ? "secondary" : "outline"}
										>
											{status}
										</Badge>
									</div>
									<p>
										{scopeLabel(agent, token.siteKey)} ·{" "}
										{token.readOnly ? "只读" : "按角色"}
									</p>
									<div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
										<span>签发 {formatAdminDateTime(token.createdAt)}</span>
										<span>到期 {formatAdminDateTime(token.expiresAt)}</span>
										<span>
											{token.lastUsedAt
												? `最近使用 ${formatAdminDateTime(token.lastUsedAt)}`
												: "从未使用"}
										</span>
										{token.revokedAt && (
											<span>撤销 {formatAdminDateTime(token.revokedAt)}</span>
										)}
									</div>
								</div>
								{status === "有效" && agent.canManage && (
									<div className="flex shrink-0 gap-2">
										<Button
											variant="outline"
											size="sm"
											disabled={blocked || Boolean(reason)}
											onClick={() => setDialog({ rotate: token })}
										>
											换发
										</Button>
										<Button
											variant="outline"
											size="sm"
											className="text-destructive"
											disabled={blocked}
											onClick={() => void revoke(token)}
										>
											{revoking === token.id ? "撤销中" : "撤销"}
										</Button>
									</div>
								)}
							</li>
						);
					})}
				</ul>
			)}
			{dialog && (
				<AgentTokenDialog
					agent={agent}
					siteKey={siteKey}
					rotate={dialog.rotate}
					disabled={blocked || Boolean(reason)}
					refresh={refresh}
					onClose={() => setDialog(null)}
				/>
			)}
		</div>
	);
}

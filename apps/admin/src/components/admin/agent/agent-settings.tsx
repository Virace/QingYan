import { useQuery } from "@tanstack/react-query";
import { type AdminGroupKey, getNotificationDiagnostics } from "@/api/admin";
import type { Agent } from "@/api/agent";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Select, SelectItem } from "@/components/ui/select";
import { BooleanField, Field, SettingsSection } from "../shared/admin-ui";
import { groupOptions, SiteKeyPicker } from "../shared/user-access";
import { capabilities } from "./agent-model";

type FieldsProps = {
	saved: Agent;
	draft: Agent;
	onChange: (draft: Agent) => void;
	disabled: boolean;
};

function NotificationHint({ siteKey }: { siteKey: string }) {
	const diagnostics = useQuery({
		queryKey: ["admin", "notification-diagnostics", siteKey],
		queryFn: () => getNotificationDiagnostics(siteKey),
	});
	const missing = diagnostics.data?.flows.some(
		(flow) =>
			flow.key !== "commenter_reply_email" &&
			(flow.status === "not_sending" ||
				flow.status === "blocked" ||
				flow.recipients.length === 0),
	);
	return (
		<p className="text-sm leading-6 text-muted-foreground">
			{missing && (
				<strong className="text-destructive">
					当前站点部分评论通知已关闭、缺少接收人或发送条件未满足。
				</strong>
			)}
			访客回复助手时，邮件按当前站点的后台通知设置发送。请到
			<a
				className="text-foreground underline underline-offset-4"
				href={`?view=settings&siteKey=${encodeURIComponent(siteKey)}&siteTab=notifications`}
			>
				站点设置 → 通知
			</a>
			检查接收人。修改助手邮箱不会订阅通知。
		</p>
	);
}

export function AgentProfileFields({
	draft,
	saved,
	disabled,
	onChange,
	notificationSite,
}: FieldsProps & { notificationSite: string }) {
	return (
		<>
			<SettingsSection
				title="公开署名"
				description="助手仅通过令牌调用，不能用用户名或密码登录后台。"
			>
				<div className="grid max-w-3xl gap-4 md:grid-cols-2">
					<Field label="用户名" description="固定用户名，不可更改">
						<Input value={saved.username} readOnly />
					</Field>
					<Field label="昵称" description="公开回复时显示的名称">
						<Input
							required
							pattern=".*\S.*"
							maxLength={80}
							disabled={disabled}
							value={draft.displayName}
							onChange={(event) =>
								onChange({ ...draft, displayName: event.target.value })
							}
						/>
					</Field>
					<Field label="徽标" description="留空则不显示徽标">
						<Input
							maxLength={20}
							disabled={disabled}
							value={draft.badge ?? ""}
							onChange={(event) =>
								onChange({ ...draft, badge: event.target.value || null })
							}
						/>
					</Field>
					<Field
						label="署名预览"
						description="实际显示遵循站点的可信作者和昵称设置"
					>
						<div className="flex min-h-9 flex-wrap items-center gap-2 text-sm [overflow-wrap:anywhere]">
							<strong>{draft.displayName.trim() || "请填写昵称"}</strong>
							{draft.badge?.trim() && (
								<Badge variant="secondary">{draft.badge.trim()}</Badge>
							)}
						</div>
					</Field>
					<Field
						label="头像地址"
						description="填写 HTTP 或 HTTPS 地址，留空使用助手默认头像"
					>
						<Input
							type="url"
							maxLength={2048}
							disabled={disabled}
							value={draft.avatarUrl ?? ""}
							onChange={(event) =>
								onChange({ ...draft, avatarUrl: event.target.value || null })
							}
						/>
					</Field>
					<Field label="个人主页" description="可选，填写 HTTP 或 HTTPS 地址">
						<Input
							type="url"
							maxLength={2048}
							disabled={disabled}
							value={draft.website ?? ""}
							onChange={(event) =>
								onChange({ ...draft, website: event.target.value || null })
							}
						/>
					</Field>
				</div>
			</SettingsSection>
			<SettingsSection title="联系邮箱">
				<div className="max-w-md">
					<Field
						label="邮箱"
						description="留空跟随初始管理员，也可以单独指定相同地址"
					>
						<Input
							type="email"
							maxLength={254}
							disabled={disabled}
							value={draft.email ?? ""}
							onChange={(event) =>
								onChange({ ...draft, email: event.target.value || null })
							}
						/>
					</Field>
				</div>
				<p className="text-sm [overflow-wrap:anywhere]">
					当前{saved.email ? "单独指定" : "跟随初始管理员"} ·{" "}
					{saved.effectiveEmail || "未设置邮箱"}
				</p>
				{notificationSite && <NotificationHint siteKey={notificationSite} />}
			</SettingsSection>
		</>
	);
}

export function AgentAccessFields({
	draft,
	saved,
	disabled,
	onChange,
}: FieldsProps) {
	const instance = draft.groupKey === "admin";
	return (
		<SettingsSection
			title="访问权限"
			description="日常查看、回复和审核评论，推荐使用站点评论管理员。"
		>
			<div className="grid max-w-3xl gap-4 md:grid-cols-2">
				<BooleanField
					label="启用助手"
					description="停用会立即撤销所有有效令牌"
					disabled={disabled}
					checked={draft.enabled}
					onCheckedChange={(enabled) => onChange({ ...draft, enabled })}
				/>
				<Field
					label="用户组"
					description={
						saved.canGrantAdmin
							? "更改后已有令牌的权限会同步变化"
							: "只有初始管理员可以授予管理员权限"
					}
				>
					<Select
						value={draft.groupKey}
						disabled={disabled}
						onValueChange={(value) =>
							onChange({ ...draft, groupKey: value as AdminGroupKey })
						}
					>
						{groupOptions.map(({ key, label }) => (
							<SelectItem
								key={key}
								value={key}
								disabled={key === "admin" && !saved.canGrantAdmin}
							>
								{label}
							</SelectItem>
						))}
					</Select>
				</Field>
			</div>
			<p className="text-sm leading-6">
				{capabilities(draft.groupKey, instance)}
				{draft.groupKey !== "site_moderator" && (
					<strong className="block text-destructive">
						高权限可能让 Agent 在你不知情时修改重要数据，请按需授权。
					</strong>
				)}
			</p>
			{instance ? (
				<p className="text-sm">
					管理员可访问所有站点。单站令牌仍限原站点，访问整个实例需单独签发。
				</p>
			) : (
				<>
					<SiteKeyPicker
						siteOptions={saved.sites}
						siteKeys={draft.siteKeys}
						disabled={disabled}
						onChange={(siteKeys) => onChange({ ...draft, siteKeys })}
					/>
					<p className="text-sm text-muted-foreground">
						{draft.siteKeys.length === 0 && "未选站点时无法签发令牌。"}
						新增站点需要单独授权。取消授权会撤销该站点的有效令牌。
					</p>
				</>
			)}
		</SettingsSection>
	);
}

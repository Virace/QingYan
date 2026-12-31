import { Tabs } from "@radix-ui/themes";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { toast } from "sonner";
import {
	type AgentAccess,
	type AgentProfile,
	getAgent,
	saveAgentAccess,
	saveAgentProfile,
} from "@/api/agent";
import { ApiError } from "@/api/client";
import {
	Card,
	CardContent,
	CardDescription,
	CardHeader,
	CardTitle,
} from "@/components/ui/card";
import {
	countSettingsChanges,
	initialSettingsTab,
	replaceSettingsTabQuery,
	SettingsDraftActions,
	SettingsLoadError,
} from "../settings/settings-shared";
import { useSettingsDraft } from "../settings/use-settings-draft";
import { useAdminUnsavedChanges } from "../shared/admin-navigation-guard";
import { EmptyState } from "../shared/admin-ui";
import { useAdminConfirmDialog } from "../shared/confirm-dialog";
import { groupLabel } from "../shared/user-access";
import { accessConfirmation } from "./agent-confirmation";
import {
	agentAccess,
	agentError,
	agentProfile,
	type AgentSection,
	agentSection,
	agentSections,
	replaceAgentSection,
	tokenStatus,
} from "./agent-model";
import { AgentAccessFields, AgentProfileFields } from "./agent-settings";
import { AgentTokens } from "./agent-tokens";

const queryKey = ["admin", "agent"] as const;
const tabs = [...agentSections, "tokens"] as const;
const labels = { profile: "资料", access: "权限", tokens: "令牌" };
const currentTab = () => initialSettingsTab("agentTab", tabs, "profile");
type SaveRequest = { version: string } & (
	| { section: "profile"; payload: AgentProfile }
	| { section: "access"; payload: AgentAccess; acknowledgeRisk: true }
);

export function AgentPage({
	siteKey,
	canReadSettings,
}: {
	siteKey: string;
	canReadSettings: boolean;
}) {
	const confirm = useAdminConfirmDialog();
	const queryClient = useQueryClient();
	const query = useQuery({
		queryKey,
		queryFn: getAgent,
		refetchOnWindowFocus: false,
		gcTime: 0,
	});
	const {
		draft,
		saved,
		setDraft,
		dirtySections,
		acceptSavedSection,
		discardSection,
	} = useSettingsDraft(
		"agent",
		query.data,
		agentSections,
		agentSection,
		replaceAgentSection,
	);
	useAdminUnsavedChanges(dirtySections.length > 0);
	const [tab, setTab] = useState(currentTab);
	const [now, setNow] = useState(Date.now);
	useEffect(() => {
		const update = () => setTab(currentTab());
		window.addEventListener("admin:navigation", update);
		return () => window.removeEventListener("admin:navigation", update);
	}, []);
	useEffect(() => {
		const timer = window.setInterval(() => setNow(Date.now()), 30_000);
		return () => window.clearInterval(timer);
	}, []);
	const refresh = () => {
		void query.refetch();
	};
	const mutation = useMutation({
		meta: { suppressGlobalToast: true },
		mutationFn: (input: SaveRequest) =>
			input.section === "profile"
				? saveAgentProfile(input.version, input.payload)
				: saveAgentAccess(input.version, input.payload, input.acknowledgeRisk),
		onSuccess: (updated, input) => {
			acceptSavedSection(updated, input.section, input.payload);
			queryClient.setQueryData(queryKey, updated);
			toast.success(`助手${labels[input.section]}已保存`);
		},
		onError: (error) => {
			if (
				error instanceof ApiError &&
				["AGENT_CHANGED", "AGENT_SCOPE_INVALID"].includes(error.code ?? "")
			)
				refresh();
		},
	});
	if (!draft || !saved) {
		return query.isError ? (
			<SettingsLoadError
				message={agentError(query.error, "助手信息加载失败，请重试。")}
				pending={query.isFetching}
				onRetry={refresh}
			/>
		) : (
			<EmptyState text="加载中" />
		);
	}

	const disabled =
		!saved.canManage || mutation.isPending || query.isFetching || query.isError;
	const fields = { saved, draft, disabled, onChange: setDraft };
	const switchTab = (key: string) => {
		setTab(key as (typeof tabs)[number]);
		replaceSettingsTabQuery("agentTab", key);
	};
	const save = async (section: AgentSection) => {
		if (disabled || !dirtySections.includes(section)) return;
		const version = saved.version;
		if (section === "profile") {
			mutation.mutate({ section, version, payload: agentProfile(draft) });
			return;
		}
		const payload = agentAccess(draft);
		const acknowledgeRisk = await confirm(accessConfirmation(saved, payload));
		if (acknowledgeRisk)
			mutation.mutate({ section, version, payload, acknowledgeRisk });
	};
	const activeCount = saved.tokens.filter(
		(token) => tokenStatus(token, now) === "有效",
	).length;
	return (
		<Card className="min-w-0 [overflow-wrap:anywhere]">
			<CardHeader>
				<CardTitle className="text-lg">Agent</CardTitle>
				<CardDescription>
					{saved.displayName} · {saved.enabled ? "已启用" : "已停用"} ·{" "}
					{groupLabel(saved.groupKey)} · {activeCount} 枚有效令牌
				</CardDescription>
				{!saved.canManage && (
					<p className="text-sm text-muted-foreground">
						{saved.groupKey === "admin"
							? "只有初始管理员可管理管理员级助手。"
							: "当前账号仅可查看助手信息。"}
					</p>
				)}
			</CardHeader>
			<CardContent className="grid min-w-0 gap-4">
				{query.isRefetchError && (
					<SettingsLoadError
						message="助手信息未能更新，以下仍为上次读取的内容。请重试后再操作。"
						pending={query.isFetching}
						onRetry={refresh}
					/>
				)}
				<Tabs.Root value={tab} onValueChange={switchTab} className="min-w-0">
					<Tabs.List>
						{tabs.map((key) => (
							<Tabs.Trigger key={key} value={key} aria-label={labels[key]}>
								{labels[key]}
								{key !== "tokens" && dirtySections.includes(key)
									? " · 未保存"
									: ""}
							</Tabs.Trigger>
						))}
					</Tabs.List>
					{agentSections.map((section) => (
						<Tabs.Content key={section} value={section} className="pt-4">
							<form
								className="grid gap-4"
								onSubmit={(event) => {
									event.preventDefault();
									void save(section);
								}}
							>
								{section === "profile" ? (
									<AgentProfileFields
										{...fields}
										notificationSite={canReadSettings ? siteKey : ""}
									/>
								) : (
									<AgentAccessFields {...fields} />
								)}
								{mutation.isError && mutation.variables.section === section && (
									<p role="alert" className="text-sm text-destructive">
										{agentError(
											mutation.error,
											section === "profile"
												? "资料保存失败。请检查昵称、邮箱和网址。网址需为 HTTP 或 HTTPS，不能含账号密码。"
												: "权限保存失败。请核对用户组和授权站点后重试。",
										)}
									</p>
								)}
								{dirtySections.includes(section) && (
									<SettingsDraftActions
										changeCount={countSettingsChanges(
											agentSection(section, saved),
											agentSection(section, draft),
										)}
										totalDirtySections={dirtySections.length}
										pending={mutation.isPending}
										saveDisabled={disabled}
										saveLabel={`保存${labels[section]}`}
										onDiscard={() => {
											discardSection(section);
											mutation.reset();
										}}
									/>
								)}
							</form>
						</Tabs.Content>
					))}
					<Tabs.Content value="tokens" className="pt-4">
						<AgentTokens
							agent={saved}
							siteKey={siteKey}
							now={now}
							disabled={disabled}
							accessDirty={dirtySections.includes("access")}
							openAccess={() => switchTab("access")}
							refresh={refresh}
						/>
					</Tabs.Content>
				</Tabs.Root>
			</CardContent>
		</Card>
	);
}

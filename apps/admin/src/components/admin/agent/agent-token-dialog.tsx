import { Dialog } from "@radix-ui/themes";
import { useEffect, useRef, useState } from "react";
import { type Agent, type AgentToken, issueAgentToken } from "@/api/agent";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select, SelectItem } from "@/components/ui/select";
import { useAdminUnsavedChanges } from "../shared/admin-navigation-guard";
import { BooleanField, Field, textareaClass } from "../shared/admin-ui";
import { useAdminConfirmDialog } from "../shared/confirm-dialog";
import { formatAdminDateTime } from "../shared/time-format";
import { groupLabel } from "../shared/user-access";
import { tokenConfirmation } from "./agent-confirmation";
import { agentError, scopeLabel, tokenStatus } from "./agent-model";

function IssuedToken({
	secret,
	expiresAt,
}: {
	secret: string;
	expiresAt: string;
}) {
	const field = useRef<HTMLTextAreaElement>(null);
	const [message, setMessage] = useState("");
	useEffect(() => {
		field.current?.focus();
	}, []);
	const copy = async () => {
		try {
			await navigator.clipboard.writeText(secret);
			setMessage("令牌已复制，请妥善保管。");
		} catch {
			field.current?.select();
			setMessage("无法自动复制，请手动复制上方密钥。");
		}
	};
	return (
		<div className="mt-4 grid gap-3">
			<p className="text-sm">到期时间 · {formatAdminDateTime(expiresAt)}</p>
			<Field label="令牌密钥">
				<textarea
					ref={field}
					readOnly
					autoComplete="off"
					spellCheck={false}
					value={secret}
					className={`${textareaClass} resize-none break-all font-mono`}
				/>
			</Field>
			<p className="text-sm" role="status">
				{message}
			</p>
			<div className="flex flex-wrap justify-end gap-3">
				<Dialog.Close>
					<Button variant="outline" type="button">
						关闭
					</Button>
				</Dialog.Close>
				<Button type="button" onClick={copy}>
					复制令牌
				</Button>
			</div>
		</div>
	);
}

export function AgentTokenDialog({
	agent,
	siteKey,
	rotate,
	disabled,
	refresh,
	onClose,
}: {
	agent: Agent;
	siteKey: string;
	rotate?: AgentToken;
	disabled: boolean;
	refresh: () => void;
	onClose: () => void;
}) {
	const confirm = useAdminConfirmDialog();
	const instance = agent.groupKey === "admin";
	const sites = agent.sites.filter(
		(site) => instance || agent.siteKeys.includes(site.siteKey),
	);
	const selected =
		sites.find((site) => site.siteKey === siteKey) ??
		(sites.length === 1 ? sites[0] : undefined);
	const [name, setName] = useState(rotate?.name ?? "");
	const [scope, setScope] = useState(
		selected ? `site:${selected.siteKey}` : "",
	);
	const [days, setDays] = useState("30");
	const [readOnly, setReadOnly] = useState(rotate?.readOnly ?? true);
	const [pending, setPending] = useState(false);
	const [error, setError] = useState("");
	// 令牌只在当前弹窗持有，关闭即卸载，避免签发响应进入查询或变更缓存。
	const [issued, setIssued] = useState<Awaited<
		ReturnType<typeof issueAgentToken>
	> | null>(null);
	useAdminUnsavedChanges(
		!issued && (pending || Boolean(name && !rotate) || days !== "30"),
	);
	useEffect(() => {
		window.addEventListener("pagehide", onClose);
		return () => window.removeEventListener("pagehide", onClose);
	}, [onClose]);

	const target = rotate
		? rotate.siteKey
		: scope === "instance"
			? null
			: scope.slice(5);
	const allowed =
		target === null ? instance : sites.some((site) => site.siteKey === target);
	const expired =
		rotate &&
		!agent.tokens.some(
			(token) => token.id === rotate.id && tokenStatus(token) === "有效",
		);
	const blocked = disabled || pending || !agent.enabled || !allowed || expired;
	const action = rotate ? "换发" : "生成";
	const submit = async () => {
		if (blocked) return;
		const request = {
			name: name.trim(),
			siteKey: target,
			days: Number(days),
			readOnly,
		};
		const acknowledgeRisk = await confirm(
			tokenConfirmation(agent, request, rotate),
		);
		if (!acknowledgeRisk) return;
		setPending(true);
		setError("");
		try {
			const result = await issueAgentToken(
				agent.version,
				request,
				acknowledgeRisk,
				rotate?.id,
			);
			setIssued(result);
		} catch (error) {
			setError(
				agentError(
					error,
					"未能确认签发结果，请先核对令牌列表。若已签发但没有密钥，请撤销后重新生成。",
				),
			);
		} finally {
			setPending(false);
			refresh();
		}
	};
	return (
		<Dialog.Root
			open
			onOpenChange={(open) => {
				if (!open && !pending) onClose();
			}}
		>
			<Dialog.Content
				maxWidth="480px"
				className="[overflow-wrap:anywhere]"
				onInteractOutside={(event) => {
					if (issued || pending) event.preventDefault();
				}}
			>
				<Dialog.Title>
					{issued ? `令牌已${action}` : `${action}令牌`}
				</Dialog.Title>
				<Dialog.Description size="2">
					{issued
						? "密钥只显示一次，关闭后无法再次查看。请立即保存到安全位置，不要粘贴到聊天或日志中。"
						: rotate
							? "保留原名称、站点和访问方式。换发成功后原令牌立即失效。"
							: `当前为${groupLabel(agent.groupKey)}。建议为每个执行端单独签发，按需开放写入。`}
				</Dialog.Description>
				{issued ? (
					<IssuedToken secret={issued.token} expiresAt={issued.expiresAt} />
				) : (
					<form
						className="mt-3 grid gap-3"
						onSubmit={(event) => {
							event.preventDefault();
							void submit();
						}}
					>
						{rotate ? (
							<p className="text-sm">
								{name} · {scopeLabel(agent, target)} ·{" "}
								{readOnly ? "只读" : "按角色"}
							</p>
						) : (
							<>
								<Field label="令牌名称">
									<Input
										value={name}
										required
										pattern=".*\S.*"
										maxLength={80}
										autoComplete="off"
										placeholder="例如，远端助手"
										disabled={pending}
										onChange={(event) => setName(event.target.value)}
									/>
								</Field>
								<Field label="令牌范围">
									<Select
										value={allowed ? scope : ""}
										disabled={pending}
										onValueChange={setScope}
									>
										<SelectItem value="" disabled>
											请选择站点
										</SelectItem>
										{sites.map((site) => (
											<SelectItem
												key={site.siteKey}
												value={`site:${site.siteKey}`}
											>
												{scopeLabel(agent, site.siteKey)}
											</SelectItem>
										))}
										{instance && (
											<SelectItem value="instance">
												整个实例（含所有站点）
											</SelectItem>
										)}
									</Select>
								</Field>
								<BooleanField
									label="仅允许读取"
									description="只读仍可查看访客等敏感信息。关闭后按角色授权，可回复、审核或执行其他获准的操作"
									checked={readOnly}
									onCheckedChange={setReadOnly}
									disabled={pending}
								/>
							</>
						)}
						<Field
							label="有效期（天）"
							description="从签发时起计算，允许 1–365 天"
						>
							<Input
								type="number"
								min="1"
								max="365"
								step="1"
								required
								value={days}
								disabled={pending}
								onChange={(event) => setDays(event.target.value)}
							/>
						</Field>
						{error && (
							<p role="alert" className="text-sm text-destructive">
								{error}
							</p>
						)}
						<div className="mt-2 flex flex-wrap justify-end gap-3">
							<Dialog.Close>
								<Button type="button" disabled={pending} variant="outline">
									取消
								</Button>
							</Dialog.Close>
							<Button type="submit" disabled={blocked}>
								{pending ? `正在${action}` : `${action}令牌`}
							</Button>
						</div>
					</form>
				)}
			</Dialog.Content>
		</Dialog.Root>
	);
}

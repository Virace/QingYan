import type { AdminGroupKey } from "@/api/admin";

export const groupOptions: Array<{ key: AdminGroupKey; label: string }> = [
	{ key: "site_admin", label: "站点管理员" },
	{ key: "site_moderator", label: "站点评论管理员" },
	{ key: "admin", label: "管理员" },
];

export function groupLabel(groupKey: AdminGroupKey) {
	return (
		groupOptions.find((group) => group.key === groupKey)?.label ?? groupKey
	);
}

function toggleSiteKey(current: string[], siteKey: string, checked: boolean) {
	return checked
		? Array.from(new Set([...current, siteKey]))
		: current.filter((key) => key !== siteKey);
}

export function SiteKeyPicker({
	siteOptions,
	siteKeys,
	onChange,
	disabled = false,
}: {
	siteOptions: Array<{ siteKey: string; name: string }>;
	siteKeys: string[];
	onChange: (siteKeys: string[]) => void;
	disabled?: boolean;
}) {
	return (
		<fieldset className="grid min-w-0 gap-2 rounded-md border p-3">
			<legend className="px-1 text-sm font-medium">站点授权</legend>
			{siteOptions.map((site) => (
				<label
					key={site.siteKey}
					className="flex flex-wrap items-center gap-2 text-sm [overflow-wrap:anywhere]"
				>
					<input
						type="checkbox"
						disabled={disabled}
						checked={siteKeys.includes(site.siteKey)}
						onChange={(event) =>
							onChange(
								toggleSiteKey(siteKeys, site.siteKey, event.target.checked),
							)
						}
					/>
					<span>{site.name}</span>
					<span className="text-xs text-muted-foreground">{site.siteKey}</span>
				</label>
			))}
		</fieldset>
	);
}

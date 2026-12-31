import type { AdminGroupKey } from "./admin";
import { requestJson } from "./client";

export type AgentProfile = {
	displayName: string;
	badge: string | null;
	avatarUrl: string | null;
	website: string | null;
	email: string | null;
};

export type AgentAccess = {
	enabled: boolean;
	groupKey: AdminGroupKey;
	siteKeys: string[];
};

export type AgentToken = {
	id: string;
	name: string;
	siteKey: string | null;
	readOnly: boolean;
	createdAt: string;
	expiresAt: string;
	revokedAt: string | null;
	lastUsedAt: string | null;
};

export type Agent = AgentProfile &
	AgentAccess & {
		version: string;
		username: string;
		effectiveEmail: string;
		sites: Array<{ siteKey: string; name: string }>;
		canManage: boolean;
		canGrantAdmin: boolean;
		tokens: AgentToken[];
	};

export type AgentTokenRequest = Pick<
	AgentToken,
	"name" | "siteKey" | "readOnly"
> & {
	days: number;
};

const endpoint = "/api/admin/agent";

export function getAgent() {
	return requestJson<Agent>(endpoint, { cache: "no-store" });
}

export function saveAgentProfile(version: string, profile: AgentProfile) {
	return requestJson<Agent>(`${endpoint}/profile`, {
		method: "PATCH",
		body: JSON.stringify({
			version,
			displayName: profile.displayName.trim(),
			badge: profile.badge?.trim() || null,
			avatarUrl: profile.avatarUrl?.trim() || null,
			website: profile.website?.trim() || null,
			email: profile.email?.trim() || null,
		}),
	});
}

export function saveAgentAccess(
	version: string,
	access: AgentAccess,
	acknowledgeRisk: true,
) {
	return requestJson<Agent>(`${endpoint}/access`, {
		method: "PATCH",
		body: JSON.stringify({ version, ...access, acknowledgeRisk }),
	});
}

export function issueAgentToken(
	version: string,
	request: AgentTokenRequest,
	acknowledgeRisk: true,
	rotateId?: string,
) {
	const action = rotateId ? `/${encodeURIComponent(rotateId)}/rotate` : "";
	const payload = rotateId ? { days: request.days } : request;
	return requestJson<{ id: string; expiresAt: string; token: string }>(
		`${endpoint}/tokens${action}`,
		{
			method: "POST",
			cache: "no-store",
			body: JSON.stringify({ version, ...payload, acknowledgeRisk }),
		},
	);
}

export function revokeAgentToken(id: string) {
	return requestJson<{ ok: true }>(
		`${endpoint}/tokens/${encodeURIComponent(id)}`,
		{ method: "DELETE" },
	);
}

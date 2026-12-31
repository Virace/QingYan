import { NotificationChannelError } from "./error-classifier";
import type {
	ChannelSendResult,
	NotificationChannelAdapter,
	NotificationChannelSendInput,
} from "./types";

export type NotificationFetch = (
	url: string,
	init: {
		method: string;
		headers: Record<string, string>;
		body: string;
		signal: AbortSignal;
		redirect: "manual";
	},
) => Promise<{ status: number; body?: { cancel(): Promise<void> } | null }>;

export async function postNotification(
	fetcher: NotificationFetch,
	url: string,
	body: string,
	headers: Record<string, string> = {},
): Promise<ChannelSendResult> {
	const target = URL.parse(url);
	if (
		!target ||
		!["http:", "https:"].includes(target.protocol) ||
		target.username ||
		target.password
	) {
		throw new NotificationChannelError("config", "Invalid notification URL.");
	}
	// 不跟随重定向，防止渠道令牌或评论内容被转发给其他地址。
	const response = await fetcher(url, {
		method: "POST",
		headers: { "content-type": "application/json", ...headers },
		body,
		signal: AbortSignal.timeout(10_000),
		redirect: "manual",
	});
	await response.body?.cancel().catch(() => undefined);
	if (response.status < 200 || response.status >= 300) {
		throw { statusCode: response.status };
	}
	return { providerMessageId: null };
}

export class WebhookNotificationChannel implements NotificationChannelAdapter {
	public constructor(
		private readonly settings: {
			enabled: boolean;
			url: string;
			secret?: string;
		},
		private readonly fetcher: NotificationFetch = fetch,
	) {}

	public async send(
		input: NotificationChannelSendInput,
	): Promise<ChannelSendResult> {
		if (!this.settings.enabled || !this.settings.url) {
			throw new NotificationChannelError("config", "Webhook URL is required.");
		}
		return postNotification(this.fetcher, this.settings.url, input.body, {
			...input.headers,
			...(this.settings.secret
				? { "x-qingyan-webhook-token": this.settings.secret }
				: {}),
		});
	}
}

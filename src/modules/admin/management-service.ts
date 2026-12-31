import type { SecurityToolkit } from "../../plugins/security";
import { type AbusePolicy, readAbusePolicy } from "../comments/abuse-policy";
import { AbuseRepository } from "../comments/abuse-repository";
import { buildCommentForm } from "../comments/comment-form";
import { type EmailPolicy, readEmailPolicy } from "../comments/email-policy";
import { DefaultCommentMetadataResolver } from "../comments/metadata/resolver";
import {
	type CommentStatus,
	mergeSiteModerationSettings,
	type SiteModerationSettings,
	serializeSiteModerationSettings,
} from "../comments/moderation-types";
import { presentComments } from "../comments/presenter";
import {
	mergeStaffDisplaySettings,
	mergeVerifiedAuthorSettings,
	type StaffDisplaySettings,
	serializeStaffDisplaySettings,
	serializeVerifiedAuthorSettings,
	type VerifiedAuthorSettings,
} from "../comments/verified-author";
import {
	CommentsWriteRepository,
	type StaffReplyInput,
} from "../comments/write-repository";
import { CommentEmailDeliveryRepository } from "../notifications/comment-email-delivery-repository";
import { projectCommentEmailDelivery } from "../notifications/comment-email-delivery-status";
import type { SiteNotificationEventInput } from "../notifications/site-notification-events-repository";
import {
	AppError,
	InvalidRequestError,
	ResourceNotFoundError,
	ValidationFailedError,
} from "../shared/errors";
import {
	mergePageRegistrySettings,
	mergePageRegistrySettingsPatch,
	type PageRegistrySettings,
	type PageRegistrySettingsPatch,
	serializePageRegistrySettings,
} from "../shared/page-registry-settings";
import { buildPaginationResult } from "../shared/pagination";
import type { SiteRegistry } from "../shared/site-registry";
import {
	type CommentInputLimitsSettings,
	type CommentMetadataSettings,
	defaultCommentMetadata,
	type EngagementSettingsPatch,
	mergeCommentInputLimits,
	mergeEngagementSettings,
	mergeEngagementSettingsPatch,
	readPersistedBoolean,
	serializeCommentInputLimits,
	serializeEngagementSettings,
} from "../shared/site-settings-defaults";
import {
	normalizeOriginList,
	sanitizeOptionalSafeHttpUrl,
} from "../shared/url-policy";
import { RuntimeSystemSettingsService } from "../system-settings/service";
import { AdminTaskService } from "../tasks/admin-task-service";
import type { AdminRepository } from "./repository";

type CommentMetadataPatch = {
	collectIp?: boolean | 0 | 1;
	collectUserAgent?: boolean | 0 | 1;
	ipRegion?: {
		enabled?: boolean | 0 | 1;
		precision?: "country" | "province" | "city";
	};
	device?: {
		enabled?: boolean | 0 | 1;
		display?: {
			enabled?: boolean | 0 | 1;
		};
	};
};

function mergeCommentMetadata(
	payload?: string | null,
): CommentMetadataSettings {
	if (!payload) {
		return defaultCommentMetadata;
	}

	try {
		const parsed = JSON.parse(payload) as CommentMetadataPatch;
		return {
			...defaultCommentMetadata,
			...parsed,
			collectIp: readPersistedBoolean(
				parsed.collectIp,
				defaultCommentMetadata.collectIp,
			),
			collectUserAgent: readPersistedBoolean(
				parsed.collectUserAgent,
				defaultCommentMetadata.collectUserAgent,
			),
			ipRegion: {
				...defaultCommentMetadata.ipRegion,
				...parsed.ipRegion,
				enabled: readPersistedBoolean(
					parsed.ipRegion?.enabled,
					defaultCommentMetadata.ipRegion.enabled,
				),
			},
			device: {
				...defaultCommentMetadata.device,
				...parsed.device,
				enabled: readPersistedBoolean(
					parsed.device?.enabled,
					defaultCommentMetadata.device.enabled,
				),
				display: {
					...defaultCommentMetadata.device.display,
					...parsed.device?.display,
					enabled: readPersistedBoolean(
						parsed.device?.display?.enabled,
						defaultCommentMetadata.device.display.enabled,
					),
				},
			},
		};
	} catch {
		return defaultCommentMetadata;
	}
}

function isAllowlistMatchModeValid(input: {
	targetType: "ip" | "email" | "visitor";
	matchMode: "exact" | "cidr" | "domain";
}) {
	return (
		(input.targetType === "ip" &&
			(input.matchMode === "exact" || input.matchMode === "cidr")) ||
		(input.targetType === "email" &&
			(input.matchMode === "exact" || input.matchMode === "domain")) ||
		(input.targetType === "visitor" && input.matchMode === "exact")
	);
}

export class AdminManagementService {
	public constructor(
		private readonly security: SecurityToolkit,
		private readonly siteRegistry: SiteRegistry,
		private readonly repository: AdminRepository,
	) {}

	private async resolveSiteId(siteKey?: string) {
		if (!siteKey) {
			return undefined;
		}

		const site = this.siteRegistry.getRegisteredSite(siteKey);
		if (!site) {
			throw new ResourceNotFoundError("SITE_NOT_FOUND", "站点不存在。");
		}

		return site.id;
	}

	private resolveSite(siteKey: string) {
		const registeredSite = this.siteRegistry.getRegisteredSite(siteKey);
		if (!registeredSite) {
			throw new ResourceNotFoundError("SITE_NOT_FOUND", "站点不存在。");
		}

		return {
			registeredSite,
		};
	}

	public async listComments(input: {
		commentId?: string;
		siteKey?: string;
		pageKey?: string;
		status?: CommentStatus;
		statusGroup?: "hidden";
		search?: string;
		limit: number;
		offset: number;
	}) {
		const siteId = await this.resolveSiteId(input.siteKey);
		const systemSettings = new RuntimeSystemSettingsService(
			this.repository.database,
		);
		const result = await this.repository.listComments({
			commentId: input.commentId,
			siteId,
			pageKey: input.pageKey,
			status: input.status,
			statusGroup: input.statusGroup,
			avatar: await systemSettings.getAvatarSettings(),
			search: input.search,
			limit: input.limit,
			offset: input.offset,
		});
		const emailFacts = await new CommentEmailDeliveryRepository(
			this.repository.database,
		).listFactsByCommentIds(result.items.map((comment) => comment.id));
		const items = result.items.map((comment) => ({
			...comment,
			emailDelivery: projectCommentEmailDelivery(
				emailFacts.get(comment.id) ?? [],
			).summary,
		}));

		return buildPaginationResult(items, {
			limit: input.limit,
			offset: input.offset,
			totalCount: result.totalCount,
		});
	}

	public async listPages(input: {
		siteKey?: string;
		search?: string;
		status?:
			| "active"
			| "stale"
			| "unreachable"
			| "not_found"
			| "trash"
			| "deleted"
			| "ignored";
		sortBy:
			| "updatedAt"
			| "createdAt"
			| "commentCount"
			| "visitorCount"
			| "commenterCount"
			| "pageLikeCount"
			| "title"
			| "pageKey";
		sortOrder: "asc" | "desc";
		limit: number;
		offset: number;
	}) {
		const siteId = await this.resolveSiteId(input.siteKey);
		const result = await this.repository.listPages({
			siteId,
			search: input.search,
			status: input.status,
			sortBy: input.sortBy,
			sortOrder: input.sortOrder,
			limit: input.limit,
			offset: input.offset,
		});

		return buildPaginationResult(result.items, {
			limit: input.limit,
			offset: input.offset,
			totalCount: result.totalCount,
		});
	}

	public async listCommenters(input: {
		siteKey?: string;
		search?: string;
		limit: number;
		offset: number;
	}) {
		const siteId = await this.resolveSiteId(input.siteKey);
		const result = await this.repository.listCommenters({
			siteId,
			search: input.search,
			limit: input.limit,
			offset: input.offset,
		});

		return buildPaginationResult(result.items, {
			limit: input.limit,
			offset: input.offset,
			totalCount: result.totalCount,
		});
	}

	public async listVisitors(input: {
		siteKey?: string;
		search?: string;
		ip?: string;
		userAgent?: string;
		pageUrl?: string;
		device?: string;
		location?: string;
		blacklist?: "any" | "ip" | "visitor" | "none";
		limit: number;
		offset: number;
	}) {
		const siteId = await this.resolveSiteId(input.siteKey);
		if (siteId !== undefined) {
			const settings = await this.repository.getSiteSettings(siteId);
			const engagement = mergeEngagementSettings(settings?.engagementJson);
			if (!engagement.visitors.enabled) {
				return {
					enabled: false,
					trustMode: "lightweight" as const,
					items: [],
					pagination: {
						limit: input.limit,
						offset: input.offset,
						totalCount: 0,
					},
					message:
						"访客记录未启用。QingYan 当前不记录访客身份，也不提供访客画像。",
				};
			}
		}
		const result = await this.repository.listVisitors({
			siteId,
			search: input.search,
			ip: input.ip,
			userAgent: input.userAgent,
			pageUrl: input.pageUrl,
			device: input.device,
			location: input.location,
			blacklist: input.blacklist,
			limit: input.limit,
			offset: input.offset,
		});

		return {
			enabled: true,
			trustMode: "trusted" as const,
			...buildPaginationResult(result.items, {
				limit: input.limit,
				offset: input.offset,
				totalCount: result.totalCount,
			}),
		};
	}

	public async listSitesSummary(allowedSiteIds?: number[]) {
		const items = await this.repository.listSitesSummary(allowedSiteIds);

		return {
			items: items.flatMap((item) => {
				const registeredSite = this.siteRegistry.getRegisteredSite(
					item.siteKey,
				);
				if (!registeredSite) {
					return [];
				}

				return [
					{
						siteKey: item.siteKey,
						name: item.name,
						allowedOrigins: item.allowedOrigins,
						comments: {
							enabled: item.comments.enabled,
							defaultStatus: item.comments.defaultStatus,
							identity: buildCommentForm({
								allowWebsite: item.comments.allowWebsite,
								commentRequireJson: item.comments.commentRequireJson,
								commentInputLimitsJson: item.comments.commentInputLimitsJson,
							}),
							allowWebsite: item.comments.allowWebsite,
							captcha: item.comments.captcha,
							moderation: mergeSiteModerationSettings(
								item.comments.moderationJson,
								item.comments.defaultStatus as "pending" | "approved",
							),
						},
						pageFeedback: item.pageFeedback,
						engagement: item.engagement,
						notifications: item.notifications,
						pageCount: item.pageCount,
						commentCount: item.commentCount,
						commenterCount: item.commenterCount,
						visitorCount: item.visitorCount,
					},
				];
			}),
		};
	}

	public async createSite(input: {
		siteKey: string;
		name: string;
		allowedOrigins: string[];
		requestId?: string;
		actorUserId?: number;
	}) {
		const existingSite = await this.repository.getSiteByKey(input.siteKey);
		if (existingSite) {
			throw new InvalidRequestError({
				code: "SITE_KEY_EXISTS",
				message: "站点标识已存在。",
			});
		}

		const site = await this.repository.createSite({
			siteKey: input.siteKey,
			name: input.name,
			allowedOrigins: normalizeOriginList(input.allowedOrigins),
		});
		if (!site) {
			throw new ResourceNotFoundError("SITE_NOT_FOUND", "站点不存在。");
		}

		await this.siteRegistry.loadFromDatabase(this.repository.database);
		await this.security.writeAudit({
			requestId: input.requestId,
			siteKey: input.siteKey,
			actorType: input.actorUserId ? "admin_user" : "system",
			actorId: input.actorUserId ? String(input.actorUserId) : undefined,
			event: "sites.created",
			message: "站点已创建",
			targetType: "site",
			targetId: input.siteKey,
			payload: {
				name: input.name,
				allowedOrigins: input.allowedOrigins,
			},
		});

		return this.listSitesSummary();
	}

	public async updateSite(input: {
		allowedSiteIds?: number[];
		siteKey: string;
		name?: string;
		allowedOrigins?: string[];
		requestId?: string;
		actorUserId?: number;
	}) {
		const existingSite = await this.repository.getSiteByKey(input.siteKey);
		if (!existingSite) {
			throw new ResourceNotFoundError("SITE_NOT_FOUND", "站点不存在。");
		}

		const site = await this.repository.updateSite(input.siteKey, {
			name: input.name,
			allowedOrigins: input.allowedOrigins
				? normalizeOriginList(input.allowedOrigins)
				: undefined,
		});
		if (!site) {
			throw new ResourceNotFoundError("SITE_NOT_FOUND", "站点不存在。");
		}

		await this.siteRegistry.loadFromDatabase(this.repository.database);
		await this.security.writeAudit({
			requestId: input.requestId,
			siteKey: input.siteKey,
			actorType: input.actorUserId ? "admin_user" : "system",
			actorId: input.actorUserId ? String(input.actorUserId) : undefined,
			event: "sites.updated",
			message: "站点已更新",
			targetType: "site",
			targetId: input.siteKey,
			payload: {
				name: input.name,
				allowedOrigins: input.allowedOrigins,
			},
		});

		return this.listSitesSummary(input.allowedSiteIds);
	}

	public async getOverview(input: {
		allowedSiteIds?: number[];
		consolePath: string;
		devMode: boolean;
		logging: {
			level: string;
			retentionDays: number;
			directory: string;
		};
	}) {
		const stats = await this.repository.getOverviewStats(input.allowedSiteIds);

		return {
			console: {
				path: input.consolePath,
			},
			runtime: {
				devMode: input.devMode,
			},
			stats,
			logging: input.logging,
		};
	}

	public async updateComment(
		commentId: string,
		input: {
			status?: CommentStatus;
			isPinned?: boolean;
			isFolded?: boolean;
			contentRaw?: string;
			requestId?: string;
			actorUserId?: number;
		},
	) {
		const existingComment = await this.repository.getCommentById(commentId);
		const comment = await this.repository.updateComment(commentId, input);
		if (!comment) {
			throw new ResourceNotFoundError("COMMENT_NOT_FOUND", "评论不存在。");
		}

		await this.security.writeAudit(
			{
				requestId: input.requestId,
				actorType: input.actorUserId ? "admin_user" : "system",
				actorId: input.actorUserId ? String(input.actorUserId) : undefined,
				event: input.status ? "comments.status.changed" : "comments.updated",
				message: input.status ? "评论状态已更新" : "评论内容已更新",
				targetType: "comment",
				targetId: commentId,
				payload: {
					requestId: input.requestId,
					previousStatus: existingComment?.status,
					status: comment.status,
				},
			},
			this.repository.database,
		);
		return comment;
	}

	public async bulkUpdateComments(input: {
		commentIds: string[];
		patch: {
			status?: CommentStatus;
			isPinned?: boolean;
			isFolded?: boolean;
			contentRaw?: string;
		};
		requestId?: string;
		actorUserId?: number;
	}) {
		const comments = await this.repository.bulkUpdateComments(
			input.commentIds,
			{ ...input.patch, actorUserId: input.actorUserId },
		);

		await this.security.writeAudit(
			{
				requestId: input.requestId,
				actorType: input.actorUserId ? "admin_user" : "system",
				actorId: input.actorUserId ? String(input.actorUserId) : undefined,
				event: input.patch.status
					? "comments.status.changed"
					: "comments.updated",
				message: "批量更新评论",
				targetType: "comment",
				targetId: comments.map((comment) => comment.id).join(","),
				payload: {
					requestId: input.requestId,
					commentIds: comments.map((comment) => comment.id),
					patch: {
						status: input.patch.status,
						isPinned: input.patch.isPinned,
						isFolded: input.patch.isFolded,
						contentChanged: input.patch.contentRaw !== undefined,
					},
				},
			},
			this.repository.database,
		);
		return {
			comments,
			updatedCount: comments.length,
		};
	}

	public async refreshCommentMetadata(input: {
		commentId: string;
		requestId?: string;
		actorUserId?: number;
	}) {
		const commentId = input.commentId;
		const comment = await this.repository.getCommentById(commentId);
		if (!comment || comment.deletedAt) {
			throw new ResourceNotFoundError("COMMENT_NOT_FOUND", "评论不存在。");
		}
		const metadata = await this.repository.getCommentRequestMetadata(commentId);
		if (!metadata?.authorIp) {
			throw new AppError(
				400,
				"COMMENT_IP_METADATA_NOT_FOUND",
				"评论没有可刷新的 IP 数据。",
			);
		}

		const systemSettings = new RuntimeSystemSettingsService(
			this.repository.database,
		);
		const resolver = new DefaultCommentMetadataResolver();
		try {
			const snapshot = await resolver.resolve({
				ip: metadata.authorIp,
				metadata: defaultCommentMetadata,
				ipRegion: await systemSettings.getIpRegionSettings(),
			});
			const refreshed = await this.repository.updateCommentIpLocation(
				commentId,
				{
					country: snapshot.authorIpCountry,
					region: snapshot.authorIpRegion,
					city: snapshot.authorIpCity,
					isp: snapshot.authorIpIsp,
					raw: snapshot.authorIpLocationRaw,
					source: snapshot.authorIpLocationSource,
					dbHash: snapshot.authorIpLocationDbHash,
					error: snapshot.authorIpLocationError,
				},
			);
			if (!refreshed) {
				throw new ResourceNotFoundError("COMMENT_NOT_FOUND", "评论不存在。");
			}

			await this.security.writeAudit(
				{
					requestId: input.requestId,
					actorType: input.actorUserId ? "admin_user" : "system",
					actorId: input.actorUserId ? String(input.actorUserId) : undefined,
					event: "comments.updated",
					message: "评论地址信息已刷新",
					targetType: "comment",
					targetId: commentId,
					payload: { requestId: input.requestId },
				},
				this.repository.database,
			);

			return refreshed;
		} finally {
			resolver.close();
		}
	}

	public async bulkRefreshCommentMetadata(
		commentIds: string[],
		requestId?: string,
		actorUserId?: number,
	) {
		const items = [];
		for (const commentId of commentIds) {
			try {
				items.push(
					await this.refreshCommentMetadata({
						commentId,
						requestId,
						actorUserId,
					}),
				);
			} catch (error) {
				items.push({
					commentId,
					error: error instanceof Error ? error.message : String(error),
				});
			}
		}

		return {
			refreshedCount: items.filter((item) => !("error" in item)).length,
			failedCount: items.filter((item) => "error" in item).length,
			items,
		};
	}

	public async deleteComment(input: {
		commentId: string;
		requestId?: string;
		actorUserId?: number;
	}) {
		const commentId = input.commentId;
		const existingComment = await this.repository.getCommentById(commentId);
		if (!existingComment || existingComment.deletedAt) {
			throw new ResourceNotFoundError("COMMENT_NOT_FOUND", "评论不存在。");
		}
		if (existingComment.status !== "trash") {
			throw new AppError(
				400,
				"COMMENT_NOT_IN_TRASH",
				"评论需要先移入回收站，才能永久删除。",
			);
		}

		const comment = await this.repository.permanentlyDeleteComment(commentId);
		if (!comment) {
			throw new ResourceNotFoundError("COMMENT_NOT_FOUND", "评论不存在。");
		}

		await this.security.writeAudit(
			{
				requestId: input.requestId,
				actorType: input.actorUserId ? "admin_user" : "system",
				actorId: input.actorUserId ? String(input.actorUserId) : undefined,
				event: "comments.deleted",
				message: "评论已删除",
				targetType: "comment",
				targetId: commentId,
				payload: { requestId: input.requestId },
			},
			this.repository.database,
		);

		return comment;
	}

	public async moveCommentsToTrash(input: {
		commentIds: string[];
		requestId?: string;
		actorUserId?: number;
	}) {
		const movedComments = await this.repository.moveCommentsToTrash(
			input.commentIds,
		);

		await this.security.writeAudit(
			{
				requestId: input.requestId,
				actorType: input.actorUserId ? "admin_user" : "system",
				actorId: input.actorUserId ? String(input.actorUserId) : undefined,
				event: "comments.status.changed",
				message: "评论已移入回收站",
				targetType: "comment",
				targetId: movedComments.map((comment) => comment.id).join(","),
				payload: {
					requestId: input.requestId,
					commentIds: movedComments.map((comment) => comment.id),
					status: "trash",
				},
			},
			this.repository.database,
		);

		return {
			comments: movedComments,
			updatedCount: movedComments.length,
		};
	}

	public async clearTrash(input: {
		siteKey?: string;
		commentIds?: string[];
		requestId?: string;
		actorUserId?: number;
	}) {
		const siteId = await this.resolveSiteId(input.siteKey);
		const deletedCount = await this.repository.clearTrash(
			siteId,
			input.commentIds,
		);

		await this.security.writeAudit(
			{
				requestId: input.requestId,
				siteKey: input.siteKey,
				actorType: input.actorUserId ? "admin_user" : "system",
				actorId: input.actorUserId ? String(input.actorUserId) : undefined,
				event: "comments.deleted",
				message: input.commentIds ? "已删除选中的回收站评论" : "回收站已清空",
				targetType: "comment",
				targetId: input.commentIds?.join(",") ?? input.siteKey ?? "all",
				payload: {
					requestId: input.requestId,
					commentIds: input.commentIds,
					deletedCount,
				},
			},
			this.repository.database,
		);

		return {
			deletedCount,
		};
	}

	public async replyToComment(
		parentCommentId: string,
		input: StaffReplyInput & { requestId?: string },
	) {
		if (!input.actorUserId)
			throw new AppError(401, "ADMIN_AUTH_REQUIRED", "请先登录后回复。");
		const {
			target: context,
			commentId,
			replayed,
			agentProfile,
		} = await new CommentsWriteRepository(
			this.repository.database,
		).createStaffReply(parentCommentId, input);
		const verifiedAuthor = mergeVerifiedAuthorSettings(
			context.verifiedAuthorJson,
		);
		const comment = await this.repository.getCommentById(commentId);
		if (!comment) {
			throw new ResourceNotFoundError("COMMENT_NOT_FOUND", "评论不存在。");
		}

		if (!input.automation && !replayed)
			await this.security.writeAudit({
				requestId: input.requestId,
				siteKey: context.siteKey,
				pageKey: context.pageKey,
				actorType: "admin_user",
				actorId: String(input.actorUserId),
				event: "comments.created",
				message: "管理员已回复评论",
				targetType: "comment",
				targetId: commentId,
				payload: {
					parentCommentId,
					status: "approved",
				},
			});
		const [presentedComment] = presentComments(
			[
				{
					...comment,
					...agentProfile,
					parentId: null,
				},
			],
			new Map(),
			{
				verifiedAuthor: {
					enabled: verifiedAuthor.enabled,
					displayName: verifiedAuthor.displayName,
					badgeLabel: verifiedAuthor.badgeLabel,
				},
				staffDisplay: mergeStaffDisplaySettings(context.staffDisplayJson),
			},
		);
		if (presentedComment) {
			presentedComment.parentId = comment.parentId;
		}

		return {
			comment: presentedComment,
			replayed,
		};
	}

	public async listBlacklist(input: {
		siteKey?: string;
		search?: string;
		limit: number;
		offset: number;
	}) {
		const siteId = await this.resolveSiteId(input.siteKey);
		const result = await this.repository.listBlacklist({
			siteId,
			search: input.search,
			limit: input.limit,
			offset: input.offset,
		});
		const penalties = await new AbuseRepository(
			this.repository.database,
		).listByRuleIds(result.items.map((rule) => rule.id));
		const byRule = new Map(
			penalties.map((penalty) => [penalty.sourceRuleId, penalty]),
		);
		const items = result.items.map((rule) => {
			const penalty = byRule.get(rule.id);
			return {
				...rule,
				penalty: penalty
					? {
							releasedAt: penalty.releasedAt,
							releaseKind: penalty.releaseKind,
							releaseReason: penalty.releaseReason,
							stateVersion: penalty.stateVersion,
							startedAt: penalty.startedAt,
							expiresAt: penalty.expiresAt,
							evidence: JSON.parse(penalty.evidenceJson) as {
								count?: number;
								windowSec?: number;
								repeat?: boolean;
							},
						}
					: null,
			};
		});
		return buildPaginationResult(items, {
			limit: input.limit,
			offset: input.offset,
			totalCount: result.totalCount,
		});
	}

	public async releaseBlacklist(input: {
		ruleId: number;
		kind: "revoked" | "released";
		reason: string;
		actorUserId?: number;
	}) {
		const penalty = await new AbuseRepository(this.repository.database).release(
			input,
		);
		if (!penalty)
			throw new ResourceNotFoundError(
				"BLACKLIST_RULE_NOT_FOUND",
				"没有可解除的自动限制。",
			);
		const site = this.siteRegistry
			.listRegisteredSites()
			.find((site) => site.id === penalty.siteId);
		if (site) this.security.resetWriteState(site.siteKey, penalty.ip);
		await this.security.writeAudit({
			siteKey: site?.siteKey,
			actorType: input.actorUserId ? "admin_user" : "system",
			actorId: input.actorUserId ? String(input.actorUserId) : undefined,
			action:
				input.kind === "revoked"
					? "blacklist.penalty.revoked"
					: "blacklist.penalty.released",
			targetType: "blacklist_rule",
			targetId: String(input.ruleId),
			payload: { reason: input.reason },
		});
		return {
			released: true,
			kind: penalty.releaseKind,
			expiresAt: penalty.expiresAt,
		};
	}

	public async createBlacklist(input: {
		siteKey?: string;
		targetType: "ip" | "email" | "visitor";
		matchMode: "exact" | "cidr" | "wildcard";
		targetValue: string;
		scope: "post" | "all";
		reason?: string;
		expiresAt?: string;
		requestId?: string;
		actorUserId?: number;
	}) {
		const siteId = await this.resolveSiteId(input.siteKey);
		const rule = await this.repository.createBlacklistRule({
			siteId,
			scope: input.scope,
			targetType: input.targetType,
			matchMode: input.matchMode,
			targetValue: input.targetValue,
			reason: input.reason,
			expiresAt: input.expiresAt,
		});

		await this.security.writeAudit({
			requestId: input.requestId,
			siteKey: input.siteKey,
			actorType: input.actorUserId ? "admin_user" : "system",
			actorId: input.actorUserId ? String(input.actorUserId) : undefined,
			event: "security.blacklist.added",
			message: "已新增黑名单规则",
			targetType: input.targetType,
			targetId: input.targetValue,
			payload: {
				ruleId: rule?.id,
				scope: input.scope,
			},
		});

		return rule;
	}

	public async deleteBlacklist(input: {
		ruleId: number;
		requestId?: string;
		actorUserId?: number;
	}) {
		const rule = await this.repository.deleteBlacklistRule(input.ruleId);
		if (!rule) {
			throw new ResourceNotFoundError(
				"BLACKLIST_RULE_NOT_FOUND",
				"黑名单规则不存在。",
			);
		}
		if (rule.siteId && rule.targetType === "ip" && rule.matchMode === "exact") {
			const site = this.siteRegistry
				.listRegisteredSites()
				.find((site) => site.id === rule.siteId);
			if (site) this.security.resetWriteState(site.siteKey, rule.targetValue);
		}

		await this.security.writeAudit({
			requestId: input.requestId,
			actorType: input.actorUserId ? "admin_user" : "system",
			actorId: input.actorUserId ? String(input.actorUserId) : undefined,
			action: "blacklist.deleted",
			targetType: "blacklist_rule",
			targetId: String(input.ruleId),
		});

		return rule;
	}

	public async deleteBlacklistTarget(input: {
		targets?: Array<{ id: number; expectedCreatedAt: string }>;
		siteKey?: string;
		targetType: "ip" | "email" | "visitor";
		matchMode: "exact" | "cidr" | "wildcard";
		targetValue: string;
		requestId?: string;
		actorUserId?: number;
	}) {
		const siteId = await this.resolveSiteId(input.siteKey);
		const rules = await this.repository.deleteBlacklistRulesByTarget({
			targets: input.targets,
			siteId,
			targetType: input.targetType,
			matchMode: input.matchMode,
			targetValue: input.targetValue,
		});
		if (rules.length === 0) {
			throw new ResourceNotFoundError(
				"BLACKLIST_RULE_NOT_FOUND",
				"黑名单规则不存在。",
			);
		}
		for (const rule of rules) {
			if (
				rule.siteId &&
				rule.targetType === "ip" &&
				rule.matchMode === "exact"
			) {
				const site = this.siteRegistry
					.listRegisteredSites()
					.find((site) => site.id === rule.siteId);
				if (site) this.security.resetWriteState(site.siteKey, rule.targetValue);
			}
		}

		await this.security.writeAudit({
			requestId: input.requestId,
			siteKey: input.siteKey,
			actorType: input.actorUserId ? "admin_user" : "system",
			actorId: input.actorUserId ? String(input.actorUserId) : undefined,
			event: "security.blacklist.deleted",
			message: "已删除黑名单规则",
			targetType: input.targetType,
			targetId: input.targetValue,
			payload: {
				ruleIds: rules.map((rule) => rule.id),
				matchMode: input.matchMode,
			},
		});

		return rules;
	}

	public async listAllowlist(input: {
		siteKey?: string;
		targetType?: "ip" | "email" | "visitor";
		search?: string;
		q?: string;
		limit: number;
		offset: number;
	}) {
		const siteId = await this.resolveSiteId(input.siteKey);
		const result = await this.repository.listAllowlistRules({
			siteId,
			targetType: input.targetType,
			search: input.search ?? input.q,
			limit: input.limit,
			offset: input.offset,
		});

		return buildPaginationResult(result.items, {
			limit: input.limit,
			offset: input.offset,
			totalCount: result.totalCount,
		});
	}

	public async createAllowlist(input: {
		siteKey?: string;
		targetType: "ip" | "email" | "visitor";
		matchMode: "exact" | "cidr" | "domain";
		targetValue: string;
		scope: "post" | "all";
		reason?: string;
		expiresAt?: string;
		requestId?: string;
		actorUserId?: number;
	}) {
		const siteId = await this.resolveSiteId(input.siteKey);
		const rule = await this.repository.createAllowlistRule({
			siteId,
			scope: input.scope,
			targetType: input.targetType,
			matchMode: input.matchMode,
			targetValue: input.targetValue,
			reason: input.reason,
			expiresAt: input.expiresAt,
			createdByUserId: input.actorUserId,
		});

		await this.security.writeAudit({
			requestId: input.requestId,
			siteKey: input.siteKey,
			actorType: input.actorUserId ? "admin_user" : "system",
			actorId: input.actorUserId ? String(input.actorUserId) : undefined,
			event: "security.allowlist.added",
			message: "已新增白名单规则",
			targetType: input.targetType,
			targetId: input.targetValue,
			payload: {
				ruleId: rule?.id,
				scope: input.scope,
			},
		});

		return rule;
	}

	public async updateAllowlist(input: {
		ruleId: number;
		targetType?: "ip" | "email" | "visitor";
		matchMode?: "exact" | "cidr" | "domain";
		targetValue?: string;
		scope?: "post" | "all";
		reason?: string | null;
		expiresAt?: string | null;
		requestId?: string;
		actorUserId?: number;
	}) {
		const existingRule = await this.repository.getAllowlistRule(input.ruleId);
		if (!existingRule) {
			throw new ResourceNotFoundError(
				"ALLOWLIST_RULE_NOT_FOUND",
				"白名单规则不存在。",
			);
		}
		const targetType = input.targetType ?? existingRule.targetType;
		const matchMode = input.matchMode ?? existingRule.matchMode;
		if (
			!isAllowlistMatchModeValid({
				targetType: targetType as "ip" | "email" | "visitor",
				matchMode: matchMode as "exact" | "cidr" | "domain",
			})
		) {
			throw new InvalidRequestError({
				code: "ALLOWLIST_MATCH_MODE_INVALID",
				message: "匹配模式与目标类型不兼容。",
			});
		}
		const rule = await this.repository.updateAllowlistRule(input.ruleId, {
			targetType: input.targetType,
			matchMode: input.matchMode,
			targetValue: input.targetValue,
			scope: input.scope,
			reason: input.reason,
			expiresAt: input.expiresAt,
		});
		if (!rule) {
			throw new ResourceNotFoundError(
				"ALLOWLIST_RULE_NOT_FOUND",
				"白名单规则不存在。",
			);
		}

		await this.security.writeAudit({
			requestId: input.requestId,
			actorType: input.actorUserId ? "admin_user" : "system",
			actorId: input.actorUserId ? String(input.actorUserId) : undefined,
			action: "allowlist.updated",
			targetType: "allowlist_rule",
			targetId: String(input.ruleId),
		});

		return rule;
	}

	public async deleteAllowlist(input: {
		ruleId: number;
		requestId?: string;
		actorUserId?: number;
	}) {
		const rule = await this.repository.deleteAllowlistRule(input.ruleId);
		if (!rule) {
			throw new ResourceNotFoundError(
				"ALLOWLIST_RULE_NOT_FOUND",
				"白名单规则不存在。",
			);
		}

		await this.security.writeAudit({
			requestId: input.requestId,
			actorType: input.actorUserId ? "admin_user" : "system",
			actorId: input.actorUserId ? String(input.actorUserId) : undefined,
			action: "allowlist.deleted",
			targetType: "allowlist_rule",
			targetId: String(input.ruleId),
		});

		return rule;
	}

	public async getSettings(siteKey: string) {
		const { registeredSite } = this.resolveSite(siteKey);
		const settings = await this.repository.getSiteSettings(registeredSite.id);
		if (!settings) {
			throw new ResourceNotFoundError("SETTINGS_NOT_FOUND", "站点设置不存在。");
		}
		const events = await this.repository.listSiteNotificationEvents(
			registeredSite.id,
		);
		const channelConfigs =
			await this.repository.listNotificationChannelConfigs();
		const systemSettings = await new RuntimeSystemSettingsService(
			this.repository.database,
		).getSettings();
		const mailReady =
			systemSettings.mail.enabled &&
			Boolean(systemSettings.mail.smtp.host.trim()) &&
			Boolean(systemSettings.mail.smtp.from.trim());

		return {
			siteKey,
			comments: {
				enabled: settings.commentsEnabled,
				defaultStatus: settings.defaultStatus,
				maxDepth: settings.maxDepth,
				rootLimit: settings.rootLimit,
				identity: buildCommentForm({
					allowWebsite: settings.allowWebsite,
					commentRequireJson: settings.commentRequireJson,
					commentInputLimitsJson: settings.commentInputLimitsJson,
				}),
				allowWebsite: settings.allowWebsite,
				captcha: {
					mode: settings.captchaMode,
					thresholdWindowSec: settings.captchaThresholdWindowSec,
					thresholdMaxActions: settings.captchaThresholdMaxActions,
				},
				abuseGuard: {
					enabled: settings.abuseGuardEnabled,
					windowSec: settings.abuseGuardWindowSec,
					maxWriteActions: settings.abuseGuardMaxWriteActions,
					autoBlacklist: {
						enabled: settings.autoBlacklistEnabled,
						scope: settings.autoBlacklistScope as "post" | "all",
						ttlSec: readAbusePolicy(settings.abusePolicyJson).penaltyTtlSec,
					},
				},
				inputLimits: mergeCommentInputLimits(settings.commentInputLimitsJson),
				metadata: mergeCommentMetadata(settings.commentMetadataJson),
				verifiedAuthor: mergeVerifiedAuthorSettings(
					settings.verifiedAuthorJson,
				),
				staffDisplay: mergeStaffDisplaySettings(settings.staffDisplayJson),
				emailPolicy: readEmailPolicy(settings.emailPolicyJson),
				abusePolicy: readAbusePolicy(settings.abusePolicyJson),
				moderation: mergeSiteModerationSettings(
					settings.moderationJson,
					settings.defaultStatus as "pending" | "approved",
				),
			},
			pageFeedback: {
				allowLike: settings.allowPageLike,
			},
			engagement: mergeEngagementSettings(settings.engagementJson),
			pageRegistry: mergePageRegistrySettings(settings.pageRegistryJson),
			notifications: {
				capabilities: {
					mailReady,
					externalTargetCount: channelConfigs.filter(
						(config) => config.enabled && config.type !== "email",
					).length,
				},
				commenter: {
					replyEmailEnabled: settings.commenterReplyEmailEnabled,
					replyEmailDefaultChecked: settings.commenterReplyEmailDefaultChecked,
				},
				backend: {
					enabled: settings.backendNotificationsEnabled,
					events: events.map((event) => ({
						eventType: event.eventType,
						recipients: event.recipients.map((recipient) => ({
							assignmentId: recipient.assignmentId,
							userId: recipient.userId,
							username: recipient.username,
							email: recipient.email,
							displayName: recipient.displayName,
							includeCommentContent: recipient.includeCommentContent,
						})),
						externalChannelConfigIds: event.externalChannelConfigIds,
					})),
				},
				channelConfigs,
			},
		};
	}

	private async validateAuthoritativePageRegistrySettings(input: {
		siteId: number;
		siteKey: string;
		allowedOrigins: string[];
		settings: PageRegistrySettings;
	}) {
		if (input.settings.mode !== "authoritative") {
			return;
		}
		const fail = (message: string): never => {
			throw new ValidationFailedError([
				{
					path: "pageRegistry.authoritativeSitemapUrls",
					code: "AUTHORITATIVE_SOURCE_REQUIRED",
					message,
					received: "unknown",
				},
			]);
		};
		if (input.settings.authoritativeSitemapUrls.length === 0) {
			fail("Authoritative mode requires at least one sitemap URL.");
		}
		const allowedOrigins = new Set(
			input.allowedOrigins.map((origin) => {
				try {
					return new URL(origin).origin;
				} catch {
					return origin;
				}
			}),
		);
		for (const sitemapUrl of input.settings.authoritativeSitemapUrls) {
			try {
				const parsed = new URL(sitemapUrl);
				if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
					fail("Authoritative sitemap URL must use http or https.");
				}
				if (!allowedOrigins.has(parsed.origin)) {
					fail(
						"Authoritative sitemap source origin must be allowed for the site.",
					);
				}
			} catch {
				fail("Authoritative sitemap source URL is invalid.");
			}
		}
	}

	public async updateSettings(
		siteKey: string,
		input: {
			comments?: {
				enabled?: boolean;
				defaultStatus?: "pending" | "approved";
				maxDepth?: number;
				rootLimit?: number;
				identity?: {
					require?: Array<"nickname" | "email" | "website">;
				};
				allowWebsite?: boolean;
				captcha?: {
					mode?: "never" | "always" | "threshold";
					thresholdWindowSec?: number;
					thresholdMaxActions?: number;
				};
				abuseGuard?: {
					enabled?: boolean;
					windowSec?: number;
					maxWriteActions?: number;
					autoBlacklist?: {
						enabled?: boolean;
						scope?: "post" | "all";
						ttlSec?: number;
					};
				};
				inputLimits?: Partial<CommentInputLimitsSettings>;
				metadata?: CommentMetadataPatch;
				verifiedAuthor?: VerifiedAuthorSettings;
				staffDisplay?: StaffDisplaySettings;
				moderation?: SiteModerationSettings;
				emailPolicy?: EmailPolicy;
				abusePolicy?: AbusePolicy;
			};
			pageFeedback?: {
				allowLike?: boolean;
			};
			engagement?: EngagementSettingsPatch;
			notifications?: {
				commenter?: {
					replyEmailEnabled?: boolean;
					replyEmailDefaultChecked?: boolean;
				};
				backend?: {
					enabled?: boolean;
					events?: SiteNotificationEventInput[];
				};
			};
			pageRegistry?: PageRegistrySettingsPatch;
			requestId?: string;
			actorUserId?: number;
		},
	) {
		const { registeredSite } = this.resolveSite(siteKey);
		const existingSettings = await this.repository.getSiteSettings(
			registeredSite.id,
		);
		if (!existingSettings) {
			throw new ResourceNotFoundError("SETTINGS_NOT_FOUND", "站点设置不存在。");
		}
		const currentEngagement = mergeEngagementSettings(
			existingSettings.engagementJson,
		);
		const nextEngagement = input.engagement
			? mergeEngagementSettingsPatch(currentEngagement, input.engagement)
			: undefined;
		const currentPageRegistry = mergePageRegistrySettings(
			existingSettings.pageRegistryJson,
		);
		const nextPageRegistry = input.pageRegistry
			? mergePageRegistrySettingsPatch(currentPageRegistry, input.pageRegistry)
			: undefined;
		const nextCommentInputLimits = input.comments?.inputLimits
			? mergeCommentInputLimits({
					...mergeCommentInputLimits(existingSettings.commentInputLimitsJson),
					...input.comments.inputLimits,
				})
			: undefined;
		if (nextPageRegistry) {
			await this.validateAuthoritativePageRegistrySettings({
				siteId: registeredSite.id,
				siteKey,
				allowedOrigins: registeredSite.allowedOrigins,
				settings: nextPageRegistry,
			});
		}
		await this.repository.updateSiteSettings(registeredSite.id, {
			commentsEnabled: input.comments?.enabled,
			defaultStatus: input.comments?.defaultStatus,
			maxDepth: input.comments?.maxDepth,
			rootLimit: input.comments?.rootLimit,
			commentRequireJson: input.comments?.identity?.require
				? JSON.stringify(input.comments.identity.require)
				: undefined,
			allowWebsite: input.comments?.allowWebsite,
			allowPageLike:
				nextEngagement?.pageLikes.enabled ?? input.pageFeedback?.allowLike,
			captchaMode: input.comments?.captcha?.mode,
			captchaThresholdWindowSec: input.comments?.captcha?.thresholdWindowSec,
			captchaThresholdMaxActions: input.comments?.captcha?.thresholdMaxActions,
			abuseGuardEnabled: input.comments?.abuseGuard?.enabled,
			abuseGuardWindowSec: input.comments?.abuseGuard?.windowSec,
			abuseGuardMaxWriteActions: input.comments?.abuseGuard?.maxWriteActions,
			autoBlacklistEnabled: input.comments?.abuseGuard?.autoBlacklist?.enabled,
			autoBlacklistScope: input.comments?.abuseGuard?.autoBlacklist?.scope,
			autoBlacklistTtlSec: input.comments?.abuseGuard?.autoBlacklist?.ttlSec,
			commentInputLimitsJson: nextCommentInputLimits
				? serializeCommentInputLimits(nextCommentInputLimits)
				: undefined,
			commentMetadataJson: input.comments?.metadata
				? JSON.stringify(input.comments.metadata)
				: undefined,
			verifiedAuthorJson: input.comments?.verifiedAuthor
				? serializeVerifiedAuthorSettings({
						...input.comments.verifiedAuthor,
						website:
							sanitizeOptionalSafeHttpUrl(
								input.comments.verifiedAuthor.website,
							) ?? "",
					})
				: undefined,
			staffDisplayJson: input.comments?.staffDisplay
				? serializeStaffDisplaySettings(input.comments.staffDisplay)
				: undefined,
			moderationJson: input.comments?.moderation
				? serializeSiteModerationSettings(input.comments.moderation)
				: undefined,
			emailPolicyJson: input.comments?.emailPolicy
				? JSON.stringify(input.comments.emailPolicy)
				: undefined,
			abusePolicyJson:
				input.comments?.abusePolicy ||
				input.comments?.abuseGuard?.autoBlacklist?.ttlSec !== undefined
					? JSON.stringify(
							input.comments?.abusePolicy ?? {
								...readAbusePolicy(existingSettings.abusePolicyJson),
								penaltyTtlSec:
									input.comments?.abuseGuard?.autoBlacklist?.ttlSec,
							},
						)
					: undefined,
			engagementJson: nextEngagement
				? serializeEngagementSettings(nextEngagement)
				: undefined,
			pageRegistryJson: nextPageRegistry
				? serializePageRegistrySettings(nextPageRegistry)
				: undefined,
			commenterReplyEmailEnabled:
				input.notifications?.commenter?.replyEmailEnabled,
			commenterReplyEmailDefaultChecked:
				input.notifications?.commenter?.replyEmailDefaultChecked,
			backendNotificationsEnabled: input.notifications?.backend?.enabled,
			notificationEvents: input.notifications?.backend?.events,
		});

		await this.security.writeAudit({
			requestId: input.requestId,
			siteKey,
			actorType: input.actorUserId ? "admin_user" : "system",
			actorId: input.actorUserId ? String(input.actorUserId) : undefined,
			event: "settings.updated",
			message: "站点设置已更新",
			targetType: "site_settings",
			targetId: String(registeredSite.id),
			payload: {
				comments: input.comments,
				pageFeedback: input.pageFeedback,
				engagement: input.engagement,
				pageRegistry: input.pageRegistry,
				notifications: input.notifications,
			},
		});

		if (nextPageRegistry?.mode === "authoritative") {
			await new AdminTaskService(
				this.repository.database,
				this.siteRegistry,
			).ensureAuthoritativePageSourceRefreshTask({
				siteKey,
				sitemapUrls: nextPageRegistry.authoritativeSitemapUrls,
				actorUserId: input.actorUserId,
				requestId: input.requestId,
			});
		} else if (
			nextPageRegistry?.mode === "discovery" &&
			currentPageRegistry.mode === "authoritative"
		) {
			await new AdminTaskService(
				this.repository.database,
				this.siteRegistry,
			).disableAuthoritativePageSourceRefreshTask({
				siteKey,
				actorUserId: input.actorUserId,
				requestId: input.requestId,
			});
		}

		return this.getSettings(siteKey);
	}
}

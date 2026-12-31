import { and, eq, isNull, sql, type SQLWrapper } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { DatabaseExecutor } from "../../db/client";
import {
	comments,
	pageThreads,
	sitePageRegistry,
	siteSettings,
	sites,
} from "../../db/schema";
import { AppError, ResourceNotFoundError } from "../shared/errors";
import { lockPageKey } from "../shared/page-key";

// 只从可见根向下展开，隐藏父评论时一并隐藏整条子树。
export function publicCommentTree(
	scope: { siteId: number } | { pageThreadId: number },
) {
	const replies = alias(comments, "public_comment_replies");
	return sql`public_comment_tree(id, root_id) AS (
		SELECT ${comments.id}, ${comments.id} FROM ${comments}
		INNER JOIN ${pageThreads} ON ${pageThreads.id} = ${comments.pageThreadId}
		WHERE ${and(
			"siteId" in scope
				? eq(comments.siteId, scope.siteId)
				: eq(comments.pageThreadId, scope.pageThreadId),
			eq(pageThreads.kind, "public"),
			isNull(comments.parentId),
			eq(comments.status, "approved"),
			isNull(comments.deletedAt),
		)}
		UNION ALL
		SELECT ${replies.id}, public_comment_tree.root_id
		FROM ${comments} AS ${replies}
		INNER JOIN public_comment_tree ON ${replies.parentId} = public_comment_tree.id
		WHERE ${and(eq(replies.status, "approved"), isNull(replies.deletedAt))}
	)`;
}

export function staffReplyExists(commentId: SQLWrapper) {
	return sql<boolean>`EXISTS (
		SELECT 1 FROM ${comments} AS staff_reply
		WHERE staff_reply.parent_id = ${commentId}
			AND staff_reply.status = 'approved' AND staff_reply.deleted_at IS NULL
			AND (staff_reply.author_identity IN ('staff', 'verified') OR staff_reply.author_user_id IS NOT NULL)
	)`;
}

export async function getReplyTarget(
	db: DatabaseExecutor,
	commentId: string,
	options: { siteId?: number; pageKey?: string; lock?: boolean } = {},
) {
	const query = db
		.select({
			id: comments.id,
			parentId: comments.parentId,
			siteId: comments.siteId,
			pageThreadId: comments.pageThreadId,
			status: comments.status,
			authorIdentity: comments.authorIdentity,
			authorUserId: comments.authorUserId,
			updatedAt: comments.updatedAt,
			siteKey: sites.siteKey,
			pageKey: pageThreads.pageKey,
			pageKeyHash: pageThreads.pageKeyHash,
		})
		.from(comments)
		.innerJoin(sites, eq(sites.id, comments.siteId))
		.innerJoin(pageThreads, eq(pageThreads.id, comments.pageThreadId))
		.where(
			and(
				eq(comments.id, commentId),
				isNull(comments.deletedAt),
				eq(pageThreads.kind, "public"),
				options.siteId === undefined
					? undefined
					: eq(comments.siteId, options.siteId),
				options.pageKey === undefined
					? undefined
					: eq(pageThreads.pageKey, options.pageKey),
			),
		);
	const [target] = await (options.lock
		? query.for("update", { of: comments })
		: query);
	if (!target)
		throw new ResourceNotFoundError("COMMENT_NOT_FOUND", "评论不存在。");
	const settings = db
		.select({
			commentsEnabled: siteSettings.commentsEnabled,
			maxDepth: siteSettings.maxDepth,
			commentInputLimitsJson: siteSettings.commentInputLimitsJson,
			verifiedAuthorJson: siteSettings.verifiedAuthorJson,
			staffDisplayJson: siteSettings.staffDisplayJson,
		})
		.from(siteSettings)
		.where(eq(siteSettings.siteId, target.siteId));
	const [policy] = await (options.lock ? settings.for("share") : settings);
	if (!policy)
		throw new ResourceNotFoundError("SETTINGS_NOT_FOUND", "站点设置不存在。");
	return { ...target, ...policy };
}

type ReplyTarget = Awaited<ReturnType<typeof getReplyTarget>>;

async function replyBlock(
	db: DatabaseExecutor,
	target: ReplyTarget,
	source: "public" | "admin" | "automation",
	lock: boolean,
) {
	const unavailable = () =>
		new AppError(
			409,
			"COMMENT_REPLY_UNAVAILABLE",
			"该评论当前不可回复，请刷新后重试。",
		);
	if (
		!target.commentsEnabled ||
		target.status !== "approved" ||
		(source === "automation" &&
			(target.authorIdentity !== "visitor" || target.authorUserId !== null))
	)
		return unavailable();
	// 根评论是第一层。写入时依次锁定祖先，避免审核操作在检查后隐藏上级。
	let parentId = target.parentId;
	for (let depth = 1; ; depth++) {
		if (depth >= target.maxDepth)
			return new AppError(
				409,
				"COMMENT_REPLY_DEPTH_EXCEEDED",
				"已达到本站允许的最大回复层级。",
			);
		if (!parentId) break;
		const query = db
			.select({ parentId: comments.parentId })
			.from(comments)
			.where(
				and(
					eq(comments.id, parentId),
					eq(comments.pageThreadId, target.pageThreadId),
					eq(comments.status, "approved"),
					isNull(comments.deletedAt),
				),
			);
		const [parent] = await (lock ? query.for("share") : query);
		if (!parent) return unavailable();
		parentId = parent.parentId;
	}

	// 与页面写入使用相同锁序，避免页面被移入回收站后又被提交回复的请求激活。
	if (lock) await lockPageKey(db, target.siteId, target.pageKey);
	const query = db
		.select({
			status: sitePageRegistry.status,
			deletedAt: sitePageRegistry.deletedAt,
		})
		.from(sitePageRegistry)
		.where(
			and(
				eq(sitePageRegistry.siteId, target.siteId),
				eq(sitePageRegistry.pageKeyHash, target.pageKeyHash),
				eq(sitePageRegistry.pageKey, target.pageKey),
			),
		);
	const [page] = await (lock ? query.for("share") : query);
	// 旧版公开线程可能没有登记记录，保留人工后台处理入口。
	if (!page && source === "admin") return undefined;
	if (page?.status !== "active" || page.deletedAt !== null)
		return unavailable();
	return undefined;
}

async function hasStaffReply(db: DatabaseExecutor, commentId: string) {
	const result = await db.execute<{ replied: boolean }>(
		sql`SELECT ${staffReplyExists(sql`${commentId}`)} AS replied`,
	);
	return result.rows[0].replied;
}

export async function readCommentReplyState(
	db: DatabaseExecutor,
	commentId: string,
) {
	const target = await getReplyTarget(db, commentId);
	const replied = await hasStaffReply(db, commentId);
	return {
		hasStaffReply: replied,
		canReply: !replied && !(await replyBlock(db, target, "automation", false)),
	};
}

export async function assertReplyAllowed(
	db: DatabaseExecutor,
	target: ReplyTarget,
	source: "public" | "admin" | "automation",
	options: { lock?: boolean; expectedUpdatedAt?: string } = {},
) {
	const error = await replyBlock(db, target, source, options.lock ?? false);
	if (error) throw error;
	if (source !== "automation") return;
	// 等待父行锁后另起查询，确保看见先提交的人工回复。
	if (await hasStaffReply(db, target.id))
		throw new AppError(
			409,
			"COMMENT_ALREADY_REPLIED",
			"站点人员已回复该评论。",
		);
	if (target.updatedAt !== options.expectedUpdatedAt)
		throw new AppError(
			409,
			"COMMENT_CHANGED",
			"评论已更新，请重新确认回复内容。",
		);
}

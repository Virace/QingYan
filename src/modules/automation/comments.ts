import {
	and,
	desc,
	eq,
	inArray,
	isNull,
	not,
	type SQL,
	sql,
} from "drizzle-orm";
import { z } from "zod";
import type { DatabaseExecutor } from "../../db/client";
import {
	comments,
	pageThreads,
	sitePageRegistry,
	siteSettings,
	sites,
} from "../../db/schema";
import {
	publicCommentTree,
	readCommentReplyState,
	staffReplyExists,
} from "../comments/reply-policy";
import { InvalidRequestError, ResourceNotFoundError } from "../shared/errors";
import { resolvePublicPageUrl } from "../shared/page-url";

export const listQuery = z.strictObject({
	siteKey: z.string().min(1).optional(),
	status: z.enum(["approved", "pending"]).default("approved"),
	unhandled: z.enum(["true", "false"]).default("false"),
	limit: z.coerce.number().int().min(1).max(50).default(20),
	cursor: z.string().min(1).max(1024).optional(),
});

export const version = z.iso.datetime().regex(/\.(?:\d{3}|\d{6})Z$/);
export const commentId = z
	.string()
	.min(1)
	.max(256)
	.refine((value) => !value.includes("\0"));

function before(cursor: string) {
	try {
		const [createdAt, id] = z
			.tuple([version, commentId])
			.parse(JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")));
		return sql`(${comments.createdAt}, ${comments.id}) < (${createdAt}, ${id})`;
	} catch {
		throw new InvalidRequestError();
	}
}

const dialogueFields = {
	id: comments.id,
	parentId: comments.parentId,
	authorIdentity: comments.authorIdentity,
	authorName: comments.authorName,
	content: { raw: comments.contentRaw },
};

function readComments(
	db: DatabaseExecutor,
	siteId: number,
	condition: SQL | undefined,
) {
	return db
		.select({
			...dialogueFields,
			createdAt: comments.createdAt,
			updatedAt: comments.updatedAt,
			status: comments.status,
			hasStaffReply: staffReplyExists(comments.id),
			pageKey: pageThreads.pageKey,
			pageUrl: sitePageRegistry.pageUrl,
			pageTitle: sql<
				string | null
			>`coalesce(${sitePageRegistry.title}, ${pageThreads.pageTitle})`,
			allowedOrigins: sites.allowedOriginsJson,
		})
		.from(comments)
		.innerJoin(pageThreads, eq(pageThreads.id, comments.pageThreadId))
		.innerJoin(sites, eq(sites.id, comments.siteId))
		.innerJoin(siteSettings, eq(siteSettings.siteId, comments.siteId))
		.innerJoin(
			sitePageRegistry,
			and(
				eq(sitePageRegistry.siteId, comments.siteId),
				eq(sitePageRegistry.pageKeyHash, pageThreads.pageKeyHash),
				eq(sitePageRegistry.pageKey, pageThreads.pageKey),
			),
		)
		.where(
			and(
				eq(comments.siteId, siteId),
				eq(pageThreads.kind, "public"),
				eq(siteSettings.commentsEnabled, true),
				eq(sitePageRegistry.status, "active"),
				isNull(sitePageRegistry.deletedAt),
				isNull(comments.deletedAt),
				sql`(${comments.parentId} IS NULL OR ${comments.parentId} IN (
				WITH RECURSIVE ${publicCommentTree({ siteId })} SELECT id FROM public_comment_tree
			))`,
				condition,
			),
		);
}

function projectComment(row: Awaited<ReturnType<typeof readComments>>[number]) {
	const { allowedOrigins, pageUrl, ...comment } = row;
	const origins = JSON.parse(allowedOrigins) as string[];
	const url = resolvePublicPageUrl(pageUrl, origins);
	return {
		...comment,
		pageUrl:
			url && URL.canParse(url) && origins.includes(new URL(url).origin)
				? url
				: null,
	};
}

export async function listAutomationComments(
	db: DatabaseExecutor,
	siteId: number,
	query: z.infer<typeof listQuery>,
) {
	const rows = await readComments(
		db,
		siteId,
		and(
			eq(comments.status, query.status),
			eq(comments.authorIdentity, "visitor"),
			isNull(comments.authorUserId),
			query.unhandled === "true"
				? not(staffReplyExists(comments.id))
				: undefined,
			query.cursor ? before(query.cursor) : undefined,
		),
	)
		.orderBy(desc(comments.createdAt), desc(comments.id))
		.limit(query.limit + 1);
	const items = rows.slice(0, query.limit).map(projectComment);
	const last = items.at(-1);
	const nextCursor =
		last && rows.length > query.limit
			? Buffer.from(JSON.stringify([last.createdAt, last.id])).toString(
					"base64url",
				)
			: null;
	return { items, nextCursor };
}

export async function getAutomationComment(
	db: DatabaseExecutor,
	siteId: number,
	id: string,
) {
	const [row] = await readComments(
		db,
		siteId,
		and(eq(comments.id, id), inArray(comments.status, ["approved", "pending"])),
	);
	if (!row)
		throw new ResourceNotFoundError("COMMENT_NOT_FOUND", "评论不存在。");
	const state = await readCommentReplyState(db, id);
	const parents = [];
	let parentId = row.parentId;
	while (parentId && parents.length < 5) {
		const [parent] = await db
			.select(dialogueFields)
			.from(comments)
			.where(
				and(
					eq(comments.id, parentId),
					eq(comments.siteId, siteId),
					eq(comments.status, "approved"),
					isNull(comments.deletedAt),
				),
			);
		if (!parent) break;
		parents.unshift(parent);
		parentId = parent.parentId;
	}
	return { comment: { ...projectComment(row), ...state }, parents };
}

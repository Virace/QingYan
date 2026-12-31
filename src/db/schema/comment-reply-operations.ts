import { pgTable } from "drizzle-orm/pg-core";
import { exactText as text } from "./column-types";
import { comments } from "./comments";

export const commentReplyOperations = pgTable("comment_reply_operations", {
	keyHash: text("key_hash").primaryKey(),
	requestHash: text("request_hash").notNull(),
	replyId: text("reply_id")
		.notNull()
		.references(() => comments.id, { onDelete: "cascade" }),
});

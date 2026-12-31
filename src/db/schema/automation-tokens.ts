import { sql } from "drizzle-orm";
import { bigint, boolean, pgTable } from "drizzle-orm/pg-core";
import { adminUsers } from "./admin-users";
import { bytea, exactText as text, utcTimestamp } from "./column-types";
import { sites } from "./sites";

export const automationTokens = pgTable("automation_tokens", {
	id: text("id").primaryKey(),
	name: text("name").notNull(),
	tokenHash: bytea("token_hash").notNull().unique(),
	siteId: bigint("site_id", { mode: "number" })
		.notNull()
		.references(() => sites.id, { onDelete: "cascade" }),
	userId: bigint("user_id", { mode: "number" })
		.notNull()
		.references(() => adminUsers.id, { onDelete: "cascade" }),
	allowReply: boolean("allow_reply").notNull().default(false),
	expiresAt: utcTimestamp("expires_at").notNull(),
	revokedAt: utcTimestamp("revoked_at"),
	createdAt: utcTimestamp("created_at")
		.notNull()
		.default(sql`CURRENT_TIMESTAMP`),
});

import { randomBytes } from "node:crypto";

import { and, eq } from "drizzle-orm";

import type { DatabaseExecutor } from "../../db/client";
import {
	adminBootstrapState,
	adminSessions,
	adminUsers,
} from "../../db/schema";
import { assertAdminConsolePath } from "../../config/admin-console-path";
import { createAdminConsolePath } from "./bootstrap-utils";
import { resetAdminPassword } from "./bootstrap-service";

const PASSWORD_ALPHABET =
	"ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789";

export interface AdminInfo {
	consolePath: string;
	username: string;
	passwordRotatedAt: string | null;
}

function createRandomPassword(length: number): string {
	let value = "";
	const bytes = randomBytes(length);
	for (const byte of bytes) {
		value += PASSWORD_ALPHABET[byte % PASSWORD_ALPHABET.length];
	}
	return value;
}

export async function readAdminInfo(
	db: DatabaseExecutor,
): Promise<AdminInfo | null> {
	const [row] = await db
		.select({
			consolePath: adminBootstrapState.consolePath,
			username: adminUsers.username,
			passwordRotatedAt: adminUsers.passwordRotatedAt,
		})
		.from(adminBootstrapState)
		.innerJoin(
			adminUsers,
			eq(adminUsers.id, adminBootstrapState.initialAdminUserId),
		)
		.where(
			and(eq(adminBootstrapState.id, 1), eq(adminUsers.isInitialAdmin, true)),
		)
		.limit(1);

	return row ?? null;
}

export async function clearAdminSessions(db: DatabaseExecutor): Promise<void> {
	await db.delete(adminSessions);
}

export async function resetAdminPasswordWithGenerated(
	db: DatabaseExecutor,
	input: { password?: string; length?: number } = {},
): Promise<{
	username: string;
	password?: string;
	passwordGenerated: boolean;
}> {
	const info = await readAdminInfo(db);
	if (!info) {
		throw new Error("ADMIN_BOOTSTRAP_NOT_FOUND");
	}

	const password = input.password ?? createRandomPassword(input.length ?? 18);
	await db.transaction(async (tx) => {
		await resetAdminPassword(tx, password);
		await clearAdminSessions(tx);
	});

	return {
		username: info.username,
		password: input.password ? undefined : password,
		passwordGenerated: !input.password,
	};
}

export async function resetAdminEntrance(
	db: DatabaseExecutor,
	input: { path?: string } = {},
): Promise<{ consolePath: string; pathGenerated: boolean }> {
	const info = await readAdminInfo(db);
	if (!info) {
		throw new Error("ADMIN_BOOTSTRAP_NOT_FOUND");
	}

	const consolePath = input.path ?? createAdminConsolePath();
	assertAdminConsolePath(consolePath);
	await db
		.update(adminBootstrapState)
		.set({ consolePath })
		.where(eq(adminBootstrapState.id, 1));
	await clearAdminSessions(db);

	return {
		consolePath,
		pathGenerated: !input.path,
	};
}

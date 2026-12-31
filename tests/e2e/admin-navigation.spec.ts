import { selectAdminOption } from "../support/admin-select";
import { existsSync } from "node:fs";
import path from "node:path";

import { expect, type Page, test } from "@playwright/test";

const authStatePath = path.resolve(
	process.cwd(),
	".temp",
	"playwright",
	"admin-auth.json",
);

test.use({
	storageState: existsSync(authStatePath) ? authStatePath : undefined,
});

test("mail comment target survives login and reload and can return to the full list", async ({
	page,
}, testInfo) => {
	await page.context().clearCookies();
	await page.route("**/api/admin/comments?*", async (route) => {
		await route.fulfill({
			contentType: "application/json",
			body: JSON.stringify({
				items: [],
				pagination: { limit: 20, offset: 0, totalCount: 0 },
			}),
		});
	});
	await page.goto(
		"/qingyan/admin/?view=comments&siteKey=default&commentId=mail_target_older_than_first_page",
	);
	await expect(
		page.getByRole("img", { name: "管理员登录验证码", exact: true }),
	).toBeVisible();
	await page.getByLabel("用户名").fill("admin");
	await page.getByLabel("密码").fill("admin");
	await page.locator("#admin-captcha").fill("2468");
	const targetRequest = page.waitForRequest(
		(request) =>
			new URL(request.url()).pathname.endsWith("/api/admin/comments") &&
			new URL(request.url()).searchParams.get("commentId") ===
				"mail_target_older_than_first_page",
	);
	const loginResponse = page.waitForResponse(
		(response) =>
			response.request().method() === "POST" &&
			new URL(response.url()).pathname.endsWith("/api/admin/session/login"),
	);
	await page.getByRole("button", { name: "登录后台", exact: true }).click();
	expect((await loginResponse).status()).toBe(200);
	await expect(
		page.getByRole("button", { name: "退出", exact: true }),
	).toBeVisible();
	const query = new URL((await targetRequest).url()).searchParams;
	expect(query.get("offset")).toBe("0");
	expect(query.has("status")).toBe(false);
	await expect(
		page.getByText("当前显示链接中的评论", { exact: true }),
	).toBeVisible();
	await page.screenshot({
		path: testInfo.outputPath("mail-target-desktop.png"),
		fullPage: true,
	});
	await page.setViewportSize({ width: 390, height: 844 });
	await page.screenshot({
		path: testInfo.outputPath("mail-target-narrow.png"),
		fullPage: true,
	});
	await expect(
		page.getByText("该评论已删除或无权查看，请返回评论列表。", { exact: true }),
	).toBeVisible();
	await page.reload();
	await expect(page).toHaveURL(/commentId=mail_target_older_than_first_page/u);
	await expect(
		page.getByText("当前显示链接中的评论", { exact: true }),
	).toBeVisible();
	await page.getByRole("button", { name: "查看全部评论", exact: true }).click();
	await expect(page).not.toHaveURL(/commentId=/u);
});

async function openAdmin(page: Page) {
	await page.goto("/qingyan/admin/");
	const loginButton = page.getByRole("button", {
		name: "登录后台",
		exact: true,
	});
	await expect(
		loginButton.or(page.getByRole("button", { name: "退出", exact: true })),
	).toBeVisible();
	if (await loginButton.isVisible()) {
		await page.getByLabel("用户名").fill("admin");
		await page.getByLabel("密码").fill("admin");
		await page.locator("#admin-captcha").fill("2468");
		await loginButton.click();
	}
	await expect(
		page.getByRole("button", { name: "退出", exact: true }),
	).toBeVisible();
}

test("site context survives internal links, reload and browser history", async ({
	page,
}) => {
	await openAdmin(page);
	await page
		.getByRole("navigation")
		.getByRole("button", { name: "站点", exact: true })
		.click();
	await page.getByRole("button", { name: "新增站点", exact: true }).click();
	const siteKey = `navigation-${Date.now()}`;
	const siteName = `Navigation Site ${siteKey}`;
	const dialog = page.getByRole("dialog", { name: "新增站点" });
	await dialog.getByLabel("站点 key").fill(siteKey);
	await dialog.getByLabel("站点名称").fill(siteName);
	await dialog
		.getByLabel("前端站点 Origin")
		.fill("https://navigation.example.com");
	await dialog.getByRole("button", { name: "创建站点", exact: true }).click();
	await expect(dialog).not.toBeVisible();
	await selectAdminOption(
		page.getByLabel("当前站点", { exact: true }),
		siteName,
	);
	await page
		.getByRole("navigation")
		.getByRole("button", { name: "站点设置", exact: true })
		.click();
	await page.getByRole("tab", { name: "页面注册", exact: true }).click();
	await selectAdminOption(
		page.getByRole("combobox", { name: "模式", exact: true }),
		"权威模式",
	);
	await page.getByRole("link", { name: "打开任务中心", exact: true }).click();
	await page
		.getByRole("alertdialog", { name: "放弃未保存的更改？" })
		.getByRole("button", { name: "放弃更改并离开", exact: true })
		.click();
	await expect(page).toHaveURL(
		new RegExp(`view=tasks.*siteKey=${siteKey}|siteKey=${siteKey}.*view=tasks`),
	);
	await expect(page.getByLabel("当前站点", { exact: true })).toHaveText(
		siteName,
	);
	await page.reload();
	await expect(page.getByLabel("当前站点", { exact: true })).toHaveText(
		siteName,
	);
	await page.goBack();
	await expect(
		page.getByRole("tab", { name: "页面注册", exact: true }),
	).toHaveAttribute("data-state", "active");
	await expect(page.getByLabel("当前站点", { exact: true })).toHaveText(
		siteName,
	);
	await page.goForward();
	await expect(page.locator("header h1")).toHaveText("任务");
	await expect(page.getByLabel("当前站点", { exact: true })).toHaveText(
		siteName,
	);
});

test("canceling navigation or logout keeps unsaved settings", async ({
	page,
}) => {
	await openAdmin(page);
	await page
		.getByRole("navigation")
		.getByRole("button", { name: "站点设置", exact: true })
		.click();
	const comments = page.getByRole("switch", { name: "评论", exact: true });
	await expect(comments).toBeVisible();
	const wasChecked = await comments.isChecked();
	await comments.click();
	await page.evaluate(() => {
		const link = document.createElement("a");
		link.href = "?view=settings&siteTab=engagement";
		link.textContent = "查看访客设置";
		document.querySelector("header")?.append(link);
	});
	await page.getByRole("link", { name: "查看访客设置", exact: true }).click();
	await expect(
		page.getByRole("tab", { name: "访客与计数", exact: true }),
	).toHaveAttribute("data-state", "active");
	await expect(page.getByRole("alertdialog")).toHaveCount(0);
	await page.goBack();
	await expect(comments).toBeChecked({ checked: !wasChecked });
	await expect(page.getByRole("alertdialog")).toHaveCount(0);
	await page.goForward();
	await expect(
		page.getByRole("tab", { name: "访客与计数", exact: true }),
	).toHaveAttribute("data-state", "active");
	await expect(page.getByRole("alertdialog")).toHaveCount(0);
	await page.getByRole("tab", { name: "评论", exact: true }).click();
	await expect(comments).toBeChecked({ checked: !wasChecked });
	await page
		.getByRole("navigation")
		.getByRole("button", { name: "任务", exact: true })
		.click();
	const confirmation = page.getByRole("alertdialog", {
		name: "放弃未保存的更改？",
	});
	await expect(confirmation).toBeVisible();
	await confirmation
		.getByRole("button", { name: "继续编辑", exact: true })
		.click();
	await expect(comments).toBeChecked({ checked: !wasChecked });
	await expect(page.locator("header h1")).toHaveText("站点设置");
	await page.getByRole("button", { name: "退出", exact: true }).click();
	await confirmation
		.getByRole("button", { name: "继续编辑", exact: true })
		.click();
	await expect(comments).toBeChecked({ checked: !wasChecked });
	await page
		.getByRole("navigation")
		.getByRole("button", { name: "任务", exact: true })
		.click();
	await confirmation
		.getByRole("button", { name: "放弃更改并离开", exact: true })
		.click();
	await expect(page.locator("header h1")).toHaveText("任务");
});

test("deleted pages link scrolls to deletion recovery after SPA navigation", async ({
	page,
}) => {
	await openAdmin(page);
	await page
		.getByRole("navigation")
		.getByRole("button", { name: "页面", exact: true })
		.click();
	await selectAdminOption(
		page.getByLabel("页面状态", { exact: true }),
		"已删除",
	);
	await page.getByRole("link", { name: "查看删除恢复", exact: true }).click();
	await expect(page).toHaveURL(/view=ops.*#deletion-recovery$/);
	const recovery = page.locator("#deletion-recovery");
	await expect(recovery).toBeVisible();
	await expect
		.poll(async () =>
			recovery.evaluate((element) => element.getBoundingClientRect().top),
		)
		.toBeLessThan(40);
	await expect
		.poll(() => page.evaluate(() => window.scrollY))
		.toBeGreaterThan(0);
});

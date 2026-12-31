import { expect, type Page, test } from "@playwright/test";
import { selectAdminOption } from "../support/admin-select";

// 签发响应和弹窗都含一次性密钥，避免测试产物录入凭据。
test.use({ trace: "off", screenshot: "off", video: "off" });

async function closeIssuedToken(page: Page, title: string) {
	const result = page.getByRole("dialog", { name: title });
	const field = result.getByLabel("令牌密钥");
	await expect(field).toBeVisible();
	expect(
		await field.evaluate((node: HTMLTextAreaElement) => {
			const secret = node.value;
			return (
				secret.length > 0 &&
				!location.href.includes(secret) &&
				![localStorage, sessionStorage].some((storage) =>
					JSON.stringify(storage).includes(secret),
				)
			);
		}),
	).toBe(true);
	await result.getByRole("button", { name: "复制令牌" }).click();
	await expect(result.getByRole("status")).toContainText("令牌已复制");
	await result.getByRole("button", { name: "关闭" }).click();
	await expect(page.getByLabel("令牌密钥")).toHaveCount(0);
}

test("Agent 权限和高权限令牌须明确确认，换发与撤销保留脱敏历史", async ({
	page,
}) => {
	const name = `站点助手-${Date.now()}`;
	const writes: string[] = [];
	page.on("request", (request) => {
		const path = new URL(request.url()).pathname;
		if (path.includes("/api/admin/agent/") && request.method() !== "GET")
			writes.push(request.method());
	});
	// 检查复制的是本次密钥，不覆盖运行测试的机器上的剪贴板。
	await page.addInitScript(() => {
		Object.defineProperty(navigator, "clipboard", {
			value: {
				async writeText(text: string) {
					if (
						!text ||
						document.querySelector<HTMLTextAreaElement>("textarea[readonly]")
							?.value !== text
					)
						throw new Error("复制内容与弹窗不一致");
				},
			},
		});
	});
	await page.goto("/qingyan/admin/?siteKey=default");
	await page.getByLabel("用户名").fill("admin");
	await page.getByLabel("密码").fill("admin");
	await page.locator("#admin-captcha").fill("2468");
	await page.getByRole("button", { name: "登录后台", exact: true }).click();
	await page
		.getByRole("navigation")
		.getByRole("button", { name: "Agent", exact: true })
		.click();

	const tab = (name: string) => page.getByRole("tab", { name, exact: true });
	const button = (name: string) =>
		page.getByRole("button", { name, exact: true });
	const warning = page.getByRole("alertdialog");
	const role = page.getByLabel("用户组");
	await expect(page.getByLabel("用户名")).toHaveValue("assistant");
	await page.getByLabel("昵称").fill("待保存的小助手");
	await tab("权限").click();
	await expect(role).toHaveText("站点评论管理员");
	await selectAdminOption(role, "站点管理员");
	await tab("令牌").click();
	await expect(button("生成令牌")).toBeDisabled();
	await button("查看权限").click();
	await button("保存权限").click();
	await expect(warning).toContainText("在你不知情时");
	await expect(warning).toContainText("修改站点设置");
	await expect(warning).toContainText("default");
	await expect(warning.getByRole("button", { name: "取消" })).toBeFocused();
	await page.keyboard.press("Escape");
	await expect(warning).toBeHidden();
	expect(writes).toEqual([]);
	await button("保存权限").click();
	await button("了解风险，继续授权").click();
	await expect(tab("权限")).not.toContainText("未保存");
	await tab("资料").click();
	await expect(page.getByLabel("昵称")).toHaveValue("待保存的小助手");
	await button("放弃更改").click();
	await expect(page.getByLabel("昵称")).toHaveValue("小助手");
	await tab("令牌").click();

	await button("生成令牌").click();
	const form = page.getByRole("dialog", { name: "生成令牌" });
	await form.getByLabel("令牌名称").fill(name);
	await expect(form.getByLabel("有效期（天）")).toHaveValue("30");
	const readOnly = form.getByRole("switch", { name: "仅允许读取" });
	await expect(readOnly).toBeChecked();
	await readOnly.click();
	await form.getByRole("button", { name: "生成令牌" }).click();
	await expect(warning).toContainText("高权限");
	await expect(warning).toContainText("在你不知情时");
	await warning.getByRole("button", { name: "取消" }).click();
	await expect(form.getByLabel("令牌名称")).toHaveValue(name);
	expect(writes).toEqual(["PATCH"]);
	await form.getByRole("button", { name: "生成令牌" }).click();
	await button("了解风险，继续生成").click();
	await closeIssuedToken(page, "令牌已生成");
	const rows = page.getByRole("listitem").filter({ hasText: name });
	await expect(rows).toContainText("从未使用");

	await tab("权限").click();
	await selectAdminOption(role, "管理员");
	await button("保存权限").click();
	await expect(warning).toContainText("永久删除");
	await expect(warning).toContainText("系统设置");
	await expect(warning).toContainText("权限变化 1 枚");
	await expect(warning).toContainText(name);
	await warning.getByRole("button", { name: "取消" }).click();
	await button("放弃更改").click();
	await tab("令牌").click();
	await rows.getByRole("button", { name: "换发" }).click();
	await button("换发令牌").click();
	await expect(warning).toContainText("原令牌立即失效");
	await button("了解风险，继续换发").click();
	await closeIssuedToken(page, "令牌已换发");
	await expect(rows.filter({ hasText: "已撤销" })).toHaveCount(1);
	await rows.getByRole("button", { name: "撤销" }).click();
	await button("确认撤销").click();
	await expect(rows.filter({ hasText: "已撤销" })).toHaveCount(2);
	await tab("权限").click();
	await selectAdminOption(role, "站点评论管理员");
	await button("保存权限").click();
	await button("确认保存权限").click();
	await expect(tab("权限")).not.toContainText("未保存");
	expect(writes).toEqual(["PATCH", "POST", "POST", "DELETE", "PATCH"]);
	await tab("令牌").click();
	await page.reload();
	await expect(rows.filter({ hasText: "已撤销" })).toHaveCount(2);
	await expect(page.getByLabel("令牌密钥")).toHaveCount(0);
});

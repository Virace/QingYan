import type { Locator } from "@playwright/test";

export async function selectAdminOption(
	control: Locator,
	label: string,
	exact = true,
) {
	await control.click();
	await control.page().getByRole("option", { name: label, exact }).click();
}

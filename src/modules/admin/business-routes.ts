import type { FastifyPluginAsync } from "fastify";
import { adminAllowlistRoutes } from "./allowlist-routes";
import { adminBlacklistRoutes } from "./blacklist-routes";
import { adminCommentersRoutes } from "./commenters-routes";
import { adminNotificationTemplateRoutes } from "./notification-template-routes";
import { adminOpsRoutes } from "./ops-routes";
import { adminOverviewRoutes } from "./overview-routes";
import { adminPageRegistryRoutes } from "./page-registry-routes";
import { adminPagesRoutes } from "./pages-routes";
import { adminSettingsRoutes } from "./settings-routes";
import { adminSitesRoutes } from "./sites-routes";
import { adminSystemSettingsRoutes } from "./system-settings-routes";
import { adminTasksRoutes } from "./tasks-routes";
import { adminUsersRoutes } from "./admin-users-routes";
import { adminVisitorsRoutes } from "./visitors-routes";
import { adminWafRoutes } from "./waf-routes";
import { commentsAdminRoutes } from "../comments/admin-routes";

// 浏览器和自动化入口共用业务处理。登录、个人资料和颁发凭据只挂在人类后台。
export const adminBusinessRoutes: FastifyPluginAsync = async (app) => {
	await app.register(adminOverviewRoutes, { prefix: "/overview" });
	await app.register(adminOpsRoutes, { prefix: "/ops" });
	await app.register(adminTasksRoutes, { prefix: "/tasks" });
	await app.register(commentsAdminRoutes, { prefix: "/comments" });
	await app.register(adminPagesRoutes, { prefix: "/pages" });
	await app.register(adminPageRegistryRoutes, { prefix: "/page-registry" });
	await app.register(adminCommentersRoutes, { prefix: "/commenters" });
	await app.register(adminVisitorsRoutes, { prefix: "/visitors" });
	await app.register(adminBlacklistRoutes, { prefix: "/blacklist" });
	await app.register(adminWafRoutes, { prefix: "/waf" });
	await app.register(adminAllowlistRoutes, { prefix: "/allowlist" });
	await app.register(adminSitesRoutes, { prefix: "/sites" });
	await app.register(adminSettingsRoutes, { prefix: "/settings" });
	await app.register(adminSystemSettingsRoutes, { prefix: "/system-settings" });
	await app.register(adminNotificationTemplateRoutes, {
		prefix: "/notification-templates",
	});
	await app.register(adminUsersRoutes);
};

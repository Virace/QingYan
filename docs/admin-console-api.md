# Admin Console Web API

本文档记录 QingYan 自带 Admin Console Web 当前使用的 `/api/admin/*` 接口，供开发者调试、扩展内置后台或排查前后端调用时查询。

这些接口不进入公开 `docs/openapi.yaml`，也不作为第三方内容站点前端的稳定公共合同维护。它们不是禁止使用的接口，但主要服务内置 Admin Console，可能随后台页面、组件和数据模型一起调整；第三方站点前端不建议直接依赖这些路径或响应结构。

## 通用约定

- 运行时完整路径带 `server.publicPath` 前缀，默认是 `/qingyan/api/admin/*`；本文后续用 Admin Console 源码中的相对写法 `/api/admin/*` 表示同一组接口。
- Base URL 与服务部署地址一致，例如本地开发默认 `http://localhost:4401`。
- Admin Console Web 使用 same-origin fetch，请求默认携带 cookie：`credentials: "include"`。源码中的 `/api/*` 会通过页面注入的 `__QINGYAN_ADMIN__.apiBase` 解析到当前实例的 `${server.publicPath}/api`。
- 请求体和响应体默认是 JSON。
- 已登录接口使用后台会话 cookie，默认 cookie 名由 `admin.session.cookieName` 配置决定，示例为 `qingyan_admin`。
- 登录验证码是内置图片验证码，当前后台登录接口接受 `challengeId` 和 `captchaValue`。
- `POST`、`PUT`、`PATCH`、`DELETE` 写操作需要管理员会话和 CSRF token。登录和 `GET /api/admin/session/me` 会返回 `csrf.header` 与 `csrf.token`，Admin Console 后续写请求会把 token 放入对应 header。
- 错误响应沿用全局错误结构：

```json
{
  "error": {
    "code": "ERROR_CODE",
    "message": "错误说明",
    "requestId": "可选请求 ID",
    "fields": [],
    "details": {}
  }
}
```

前端类型来源：

- `apps/admin/src/api/session.ts`
- `apps/admin/src/api/overview.ts`
- `apps/admin/src/api/admin.ts`
- `apps/admin/src/api/ops.ts`

## Session

### `GET /api/admin/session/captcha`

获取后台登录验证码。

响应：

```ts
{
  challenge: {
    challengeId: string;
    mode: "inline_value";
    imageData: string;
    expiresAt: string;
  };
}
```

### `POST /api/admin/session/login`

创建后台登录会话。

请求：

```ts
{
  username: string;
  password: string;
  challengeId?: string;
  captchaValue?: string;
}
```

响应：

```ts
{
  authenticated: true;
  session: {
    expiresAt: string;
  };
  csrf: {
    header: string;
    token: string;
  };
}
```

### `POST /api/admin/session/logout`

清理当前后台会话 cookie。

响应：

```ts
{
  authenticated: false;
}
```

### `GET /api/admin/session/me`

获取当前后台会话和可管理站点摘要。

响应：

```ts
{
  authenticated: true;
  session: {
    expiresAt: string;
  };
  csrf: {
    header: string;
    token: string;
  };
  user: {
    id: number;
    username: string;
    email: string;
    displayName: string;
    groupKey: "admin" | "site_admin" | "site_moderator";
    groupName: string;
    isInitialAdmin: boolean;
    passwordChangeRequired: boolean;
  };
  permissions: string[];
  sites: Array<{
    siteKey: string;
    name: string;
    allowedOrigins: string[];
  }>;
}
```

## Agent

人类管理员从单独的「Agent」页管理专用助手。以下接口需要后台会话，写入还需现有 Origin 和 CSRF 校验。读取要求 `users.read`，修改要求 `users.update`。只有初始管理员能授予「管理员」或管理已具备该角色的助手。自动化 Bearer 不能进入本组接口，普通用户管理也不接受助手账号。

| 接口 | 请求和返回 |
| --- | --- |
| `GET /api/admin/agent` | 返回 `version`、`username`、`displayName`、`badge`、`avatarUrl`、`website`、`email`、`effectiveEmail`、`enabled`、`groupKey`、`siteKeys`、`sites`、`canManage`、`canGrantAdmin`、`tokens`。 |
| `PATCH /api/admin/agent/profile` | 提交 `version`、`displayName` 和可为 `null` 的 `badge`、`avatarUrl`、`website`、`email`。邮箱为空时跟随初始管理员，徽标为空时隐藏。返回最新页面。 |
| `PATCH /api/admin/agent/access` | 提交 `version`、`enabled`、`groupKey`、`siteKeys`、`acknowledgeRisk: true`。用户组可选 `site_moderator`、`site_admin`、`admin`，最后一项使用空的 `siteKeys` 表示全部站点。其他组的空数组表示无授权站点。返回最新页面。 |
| `GET /api/admin/agent/tokens` | 返回 `{tokens}`。每条有 `id`、`name`、`siteKey`、`readOnly`、`createdAt`、`expiresAt`、`lastUsedAt`、`revokedAt`。 |
| `POST /api/admin/agent/tokens` | 提交 `version`、`name`、`siteKey`、`readOnly`、`days`、`acknowledgeRisk: true`。仅「管理员」可以显式指定 `siteKey: null` 授予整个实例。默认只读，默认 30 天，允许 1–365 天的整数。 |
| `POST /api/admin/agent/tokens/{id}/rotate` | 提交 `version`、`days`、`acknowledgeRisk: true`。只允许换发有效令牌，保留名称、范围和只读状态。原令牌立即失效。 |
| `DELETE /api/admin/agent/tokens/{id}` | 撤销对应令牌，返回 `{"ok":true}`。保留脱敏记录。 |

签发和换发成功仅返回 `{id, expiresAt, token}`。响应为 `no-store`。密钥仅在当前结果弹窗中显示，关闭时清除。不可写入浏览器存储或查询缓存。若未收到响应，先刷新列表核对结果，必要时撤销后重新生成。每次变更后使用最新页面的 `version`，最近使用时间不影响此版本。`409 AGENT_CHANGED` 需刷新并重新核对输入。`400 AGENT_RISK_CONFIRMATION_REQUIRED` 表示缺少本次授权或签发的风险确认。该字段只用于管理端配置，不能代替[当前会话对实际业务操作的同意](automation.md)。

## Overview

### `GET /api/admin/overview`

获取后台首页概览、统计和运行时日志配置。

响应：

```ts
{
  console: {
    path: string;
  };
  runtime: {
    devMode: boolean;
  };
  stats: {
    siteCount: number;
    pageCount: number;
    commentCount: number;
    pendingCommentCount: number;
    commenterCount: number;
    visitorCount: number;
    blacklistRuleCount: number;
  };
  logging: {
    level: string;
    retentionDays: number;
    directory: string;
  };
}
```

## Comments

### `GET /api/admin/comments`

分页列出后台评论。

邮件后台链接使用实际 `consolePath`，并携带 `view=comments&siteKey=<站点>&commentId=<评论>`。`commentId` 精确筛选在分页前执行，仍要求目标站点权限；可以定位已转为垃圾或回收站的评论，已永久删除的评论不返回记录。

Query：

```ts
{
	commentId?: string;
  siteKey?: string;
  pageKey?: string;
  status?: "pending" | "approved" | "spam" | "trash";
  statusGroup?: "hidden"; // spam + trash，用于后台“垃圾与回收站”合并视图
  search?: string;
  limit?: number;  // default 20, max 100
  offset?: number; // default 0
}
```

响应：

```ts
{
  items: AdminComment[];
  pagination: {
    limit: number;
    offset: number;
    totalCount: number;
  };
}
```

`AdminComment`：

```ts
{
  id: string;
  parentId: string | null;
  status: "pending" | "approved" | "spam" | "trash";
  authorName: string;
  authorEmail: string | null;
  authorAvatarUrl: string | null;
  authorIp: string | null;
  authorUserAgent: string | null;
  blacklist: {
    email: boolean;
    ip: boolean;
  };
  contentRaw: string;
  isPinned: boolean;
  isFolded: boolean;
  replyCount: number;
  voteUpCount: number;
  voteDownCount: number;
  createdAt: string;
  updatedAt: string;
  pageKey: string;
  pageTitle: string | null;
  pageUrl: string | null;
  emailDelivery: {
    state: "accepted" | "failed" | "processing" | "not_sent" | "unknown";
    deliveryCount: number;
    acceptedCount: number;
    failedCount: number;
    processingCount: number;
    notSentDecisionCount: number;
    lastUpdatedAt: string | null;
  };
}
```

`emailDelivery` 是服务端按评论聚合的业务状态，不是最后一条投递记录的直接映射。只要任一邮件投递失败，聚合状态就是 `failed`；没有失败但仍有排队、执行或重试中的投递时为 `processing`；至少一条被邮件服务商接受且没有失败或处理中投递时为 `accepted`；只记录了明确“不发送”决策时为 `not_sent`；完全没有可审计事实时为 `unknown`。列表对一页评论批量读取任务与投递事实，不为每条评论单独查询。

### `GET /api/admin/comments/{commentId}/email-delivery-status`

读取单条评论的邮件通知业务明细。需要 `comments.read` 和目标站点访问权；响应始终经过服务端脱敏，不返回原始任务 payload、SMTP/Provider 错误、provider message id、secret、明文退订 token 或完整邮箱地址。

响应：

```ts
{
  commentId: string;
  summary: AdminComment["emailDelivery"];
  groups: Array<{
    flow: "site_staff_comment" | "commenter_reply";
    label: string;
    state: "accepted" | "failed" | "processing" | "not_sent";
    items: Array<{
      kind: "delivery" | "decision" | "incomplete";
      channel: "email";
      flow: "site_staff_comment" | "commenter_reply";
      state: "accepted" | "failed" | "processing" | "not_sent";
      phase: "queued" | "delayed" | "sending" | "retrying" | "accepted" | "failed" | "not_sent" | "incomplete";
      recipient: {
        label: string;
        address: string; // 掩码地址
      } | null;
      attemptCount: number;
      maxAttempts: number;
      acceptedAt: string | null;
      updatedAt: string;
      reasonCode: string | null;
      errorKind: "config" | "temporary" | "recipient_permanent" | "provider_auth" | "template" | null;
      message: string | null; // 稳定、安全的产品文案
    }>;
  }>;
  canViewTaskRecords: boolean;
}
```

`canViewTaskRecords` 只表示当前会话是否具备 `tasks.read`，供 Admin Console 决定是否展示跳转入口；它不会扩大评论明细接口本身的返回范围。邮件服务商接受请求只记为 `accepted`，不表示邮件已经进入收件箱。

Admin Console 仅在详情打开、页面可见且摘要仍为 `processing` 时有限轮询此端点；进入终态、关闭详情、页面隐藏或达到前端刷新上限后停止。评论回复、审核等可能产生通知任务的操作成功后，应使评论列表摘要和已缓存的评论邮件详情失效并重新读取。

### `PATCH /api/admin/comments/{commentId}`

更新评论状态、置顶、折叠或正文。

请求至少包含一个字段：

```ts
{
  status?: "pending" | "approved" | "spam" | "trash";
  isPinned?: boolean;
  isFolded?: boolean;
  contentRaw?: string;
}
```

响应：

```ts
{
  comment: AdminComment;
}
```

### `DELETE /api/admin/comments/{commentId}`

软删除评论。

响应：

```ts
{
  comment: AdminComment;
}
```

### `POST /api/admin/comments/{commentId}/reply`

可选请求头 `Idempotency-Key` 接受 1 到 128 个可见 ASCII 字符（不含空格）。同一账号重试同一次回复使用原键，改目标或正文需用新键。父链不可见或达到深度限制时拒绝回复。

使用当前有效账号资料回复评论，需要目标站点的 `comments.reply` 权限。回复绑定操作者账号并直接标记为 `approved`；可信作者展示开启时使用站点徽标，关闭时仍可回复且不展示徽标。

请求：

```ts
{
  content: {
    raw: string;
  };
}
```

响应：

```ts
{
  comment: PublicComment;
}
```

若目标评论不存在，返回 `COMMENT_NOT_FOUND`；账号停用、会话失效或缺少站点权限时拒绝写入。账号昵称、邮箱和网站从当前生效资料读取，表单不能冒用其他身份。

## Pages, Commenters, Visitors

以下三个列表接口共享分页 query：

```ts
{
  siteKey?: string;
  search?: string;
  limit?: number;  // default 20, max 100
  offset?: number; // default 0
}
```

响应均为：

```ts
{
  items: T[];
  pagination: {
    limit: number;
    offset: number;
    totalCount: number;
  };
}
```

### `GET /api/admin/pages`

支持按更新时间、创建时间、评论数、访客数、评论人数、点赞数、标题或页面标识排序，并在数据库中分页。标题和页面标识采用 PostgreSQL `C` 排序规则，空标题按空字符串处理。排序值相同时按更新时间降序、记录 ID 降序确定顺序。

页面聚合视图。单项结构：

```ts
{
  siteKey: string;
  pageKey: string;
  status:
    | "active"
    | "stale"
    | "unreachable"
    | "not_found"
    | "trash"
    | "deleted"
    | "ignored";
  pageTitle: string | null;
  pageUrl: string | null;
  commentCount: number;
  rootCommentCount: number;
  pageLikeCount: number;
  updatedAt: string;
  createdAt: string;
  trashedAt: string | null;
  deletedAt: string | null;
  titleRefreshAttemptedAt: string | null;
  titleRefreshedAt: string | null;
  titleRefreshStatusCode: number | null;
  titleRefreshError: string | null;
  visitorCount: number;
  commenterCount: number;
}
```

### `POST /api/admin/pages/{pageKey}/title/refresh`

为单个页面创建服务端异步 title 刷新任务。该接口只创建 `task_runs` 运行记录，页面 HTML 抓取由统一任务运行器执行。

请求：

```ts
{
  siteKey: string;
  runAfter?: string | null;
  maxAttempts?: number;
  retryDelaySec?: number;
}
```

响应：

```ts
{
  run: TaskRunProjection;
}
```

### `POST /api/admin/pages/{pageKey}/trash`

将页面移入回收站。

请求：

```ts
{
  siteKey?: string;
}
```

### `POST /api/admin/pages/{pageKey}/restore`

恢复回收站页面。

### `POST /api/admin/pages/{pageKey}/delete`

将回收站页面标记为删除。

## Page Registry

页面来源刷新不再提供 source CRUD API。权威模式的 sitemap 地址由站点设置
`pageRegistry.authoritativeSitemapUrls` 管理，并同步到系统托管的
`page_source_refresh` 任务 payload `sitemapUrls`。

### `GET /api/admin/page-registry/pending`

列出当前站点待审核未知页面。

Query：

```ts
{
  siteKey: string;
}
```

响应：

```ts
{
  items: Array<{
    siteKey: string;
    pageKey: string;
    pageUrl: string;
    hitCount: number;
    status: "pending" | "rejected" | "ignored";
    firstSeenAt: string;
    lastSeenAt: string;
  }>;
  pagination: {
    limit: number;
    offset: number;
    totalCount: number;
  };
}
```

### `POST /api/admin/page-registry/pending/approve`

批准待审核未知页面，并将待处理访问量合并到正式页面线程。

请求：

```ts
{
  siteKey: string;
  pageKey: string;
}
```

响应：

```ts
{
  page: SitePageRegistryProjection;
}
```

### `POST /api/admin/page-registry/pending/reject`

拒绝待审核未知页面。

请求：

```ts
{
  siteKey: string;
  pageKey: string;
  reason?: string;
}
```

### `POST /api/admin/page-registry/pending/ignore`

忽略待审核未知页面。

请求：

```ts
{
  siteKey: string;
  pageKey: string;
  reason?: string;
}
```

响应：

```ts
{
  candidate: PendingPageCandidateProjection;
}
```

### `GET /api/admin/commenters`

按评论邮箱聚合的匿名评论者视图。该接口不是后台登录用户、账号或权限主体。单项结构：

```ts
{
  email: string;
  emailVariants: string[];
  names: string[];
  commentCount: number;
  pendingCount: number;
  approvedCount: number;
  lastCommentAt: string | null;
  pageCount: number;
  siteCount: number;
  ips: string[];
  userAgents: string[];
  blacklist: {
    email: boolean;
  };
  isBlacklisted: boolean;
  notifications?: {
    notifyOnReply?: boolean | null;
    unsubscribedAt?: string | null;
    suppressedUntil?: string | null;
    reputationScore?: number | null;
    lastSuccessAt?: string | null;
    lastFailureAt?: string | null;
  };
}
```

`email` 是 trim + lower-case 后的聚合键；`emailVariants` 保留该聚合组中出现过的原始邮箱写法。搜索邮箱时同样按归一化值匹配，因此 `Virace@aliyun.com` 和 `virace@aliyun.com` 会归到同一个评论者视图。`/api/admin/users` 命名空间保留给未来真正的后台用户或账号系统。

`notifications` 汇总当前站点内该邮箱的普通评论者回复通知状态。`notifyOnReply=true` 表示该邮箱已选择接收已审核回复邮件；`unsubscribedAt` 来自全局退订链接；`suppressedUntil`、`reputationScore`、`lastSuccessAt` 和 `lastFailureAt` 来自投递 reputation，不等同于退订。明显占位或无效邮箱不会创建偏好，评论创建仍可继续。

### `GET /api/admin/visitors`

按 visitor key 聚合的访客视图。访客记录关闭时返回禁用元信息和空列表。

响应：

```ts
{
  enabled: boolean;
  trustMode: "trusted" | "lightweight";
  items: AdminVisitor[];
  pagination: {
    limit: number;
    offset: number;
    totalCount: number;
  };
  message?: string;
}
```

访客记录关闭时：

```ts
{
  enabled: false;
  trustMode: "lightweight";
  items: [];
  pagination: {
    limit: number;
    offset: number;
    totalCount: 0;
  };
  message: "访客记录未启用。QingYan 当前不记录访客身份，也不提供访客画像。";
}
```

`AdminVisitor`：

```ts
{
  siteKey: string;
  visitorKey: string;
  lastSeenAt: string;
  createdAt: string;
  commentCount: number;
  pageCount: number;
  emailCount: number;
  emails: string[];
  ips: string[];
  userAgents: string[];
  blacklist: {
    visitor: boolean;
  };
}
```

## Blacklist

### `GET /api/admin/blacklist`

列出黑名单规则。

Query：

```ts
{
  siteKey?: string;
}
```

响应：

```ts
{
  items: AdminBlacklistRule[];
}
```

`AdminBlacklistRule`：

```ts
{
  id: number;
  siteId: number | null;
  scope: "post" | "all";
  targetType: "ip" | "email" | "visitor";
  targetValue: string;
  matchMode: "exact" | "cidr" | "wildcard";
  reason: string | null;
  source: string;
  expiresAt: string | null;
  createdAt: string;
}
```

### `POST /api/admin/blacklist`

创建黑名单规则。

请求：

```ts
{
  siteKey?: string;
  targetType: "ip" | "email" | "visitor";
  matchMode?: "exact" | "cidr" | "wildcard"; // default "exact"
  targetValue: string;
  scope?: "post" | "all"; // default "post"
  reason?: string;
  expiresAt?: string;
}
```

响应：

```ts
{
  rule: AdminBlacklistRule;
}
```

### `DELETE /api/admin/blacklist/target`

按目标删除匹配的黑名单规则。

请求：

```ts
{
  siteKey?: string;
  targetType: "ip" | "email" | "visitor";
  matchMode?: "exact" | "cidr" | "wildcard"; // default "exact"
  targetValue: string;
}
```

响应：

```ts
{
  rules: AdminBlacklistRule[];
}
```

### `DELETE /api/admin/blacklist/{ruleId}`

按规则 ID 删除黑名单规则。

响应：

```ts
{
  rule: AdminBlacklistRule;
}
```

手工黑名单仍删除规则；自动处罚转为提前解除并保留台账，使用下方解除接口可明确区分误判。解除后重置该站点、IP 及其当前安全主体/账号的业务额度、验证码窗口与违规窗口，旧待处理操作失效；之后仍执行正常准入。

### `POST /api/admin/blacklist/{ruleId}/release`

需要 `blacklist.delete` 和目标站点访问权。请求为 `{ kind: "revoked" | "released", reason: string }`，原因必填（最多 500 字符）。`revoked` 撤销误判，不作为后续复犯依据；`released` 提前解除，保留已确认的历史。返回 `{ released: true, kind, expiresAt }`，`expiresAt` 保留原始绝对期限供审计。重复请求不重复增加状态版本。

黑名单列表中的 `penalty` 摘要包含开始/到期、解除时间、解除种类/原因、版本，以及有界的同类违规次数/窗口和复犯标记。只有实际处罚才出现该摘要；WAF 的提交申请、实际状态和同步结果分别从面板同步接口读取。解除本地处罚会产生独立的面板解除意图，面板失败不伪装成已解除。

## Allowlist

白名单规则优先于黑名单和自动黑名单计数：匹配白名单的 IP / email / visitor 不会被现有黑名单拦截，也不会因为公开写入次数触发自动黑名单。白名单不绕过后台认证、CSRF、页面注册状态、页面交互状态、功能开关、必填字段、输入长度、验证码或基础限流。

白名单匹配模式：

- `ip`: `exact` 或 `cidr`
- `email`: `exact` 或 `domain`
- `visitor`: `exact`

Query 列表、创建全局规则或管理全局规则需要对应的 `allowlist.*` 权限。系统管理员和初始管理员可管理全局和任意站点规则；站点管理员只能管理自己有访问权的站点规则；站点评论管理员默认没有白名单管理权限。

### `GET /api/admin/allowlist`

列出白名单规则。

Query：

```ts
{
  siteKey?: string;
  targetType?: "ip" | "email" | "visitor";
  search?: string;
  q?: string;
  limit?: number; // default 20, max 100
  offset?: number; // default 0
}
```

响应：

```ts
{
  items: AdminAllowlistRule[];
  pagination: {
    limit: number;
    offset: number;
    totalCount: number;
  };
}
```

`AdminAllowlistRule`：

```ts
{
  id: number;
  siteId: number | null;
  scope: "post" | "all";
  targetType: "ip" | "email" | "visitor";
  targetValue: string;
  matchMode: "exact" | "cidr" | "domain";
  reason: string | null;
  expiresAt: string | null;
  createdByUserId: number | null;
  createdAt: string;
  updatedAt: string;
  deletedAt: string | null;
}
```

### `POST /api/admin/allowlist`

创建白名单规则。

请求：

```ts
{
  siteKey?: string;
  targetType: "ip" | "email" | "visitor";
  matchMode?: "exact" | "cidr" | "domain"; // default "exact"
  targetValue: string;
  scope?: "post" | "all"; // default "all"
  reason?: string;
  expiresAt?: string;
}
```

响应：

```ts
{
  rule: AdminAllowlistRule;
}
```

### `PATCH /api/admin/allowlist/{ruleId}`

更新白名单规则。请求至少包含一个字段；如果更新后的 `targetType` 与 `matchMode` 不兼容，会返回 `ALLOWLIST_MATCH_MODE_INVALID` 或字段级校验错误。

请求：

```ts
{
  targetType?: "ip" | "email" | "visitor";
  matchMode?: "exact" | "cidr" | "domain";
  targetValue?: string;
  scope?: "post" | "all";
  reason?: string | null;
  expiresAt?: string | null;
}
```

响应：

```ts
{
  rule: AdminAllowlistRule;
}
```

### `DELETE /api/admin/allowlist/{ruleId}`

软删除白名单规则。删除后的规则不会再被列表、黑名单跳过或自动黑名单跳过逻辑使用。

响应：

```ts
{
  rule: AdminAllowlistRule;
}
```

## Sites

### `GET /api/admin/sites`

列出站点总览和设置摘要。

响应：

```ts
{
  items: AdminSite[];
}
```

`AdminSite`：

```ts
{
  siteKey: string;
  name: string;
  allowedOrigins: string[];
  comments: {
    enabled: boolean;
    defaultStatus: "pending" | "approved";
    moderation: {
      mode: "none" | "akismet_auto" | "manual_with_akismet" | "manual";
      provider: "none" | "akismet";
      localReviewEnabled: boolean;
      akismet: {
        failPolicy: "pending";
        discardBlatantSpam: boolean;
      };
    };
    identity: {
      allow: Array<"nickname" | "email" | "website">;
      require: Array<"nickname" | "email" | "website">;
    };
    allowWebsite: boolean;
    verifiedAuthor: {
      enabled: boolean;
      displayName: string;
      email: string;
      website: string;
      badgeLabel: string;
    };
    staffDisplay: {
      nameMode: "current_profile" | "snapshot";
    };
    captcha: {
      mode: "never" | "always" | "threshold";
    };
  };
  pageFeedback: {
    allowLike: boolean;
  };
  notifications: {
    commenter: {
      replyEmailEnabled: boolean;
      replyEmailDefaultChecked: boolean;
    };
    backend: {
      enabled: boolean;
      events: SiteNotificationEventSettings[];
    };
    channelConfigs: NotificationChannelConfig[];
  };
  pageCount: number;
  commentCount: number;
  commenterCount: number;
  visitorCount: number;
}
```

### `POST /api/admin/sites`

创建站点。

请求：

```ts
{
  siteKey: string;
  name: string;
  allowedOrigins: string[];
}
```

响应：

```ts
{
  items: AdminSite[];
}
```

### `PATCH /api/admin/sites/{siteKey}`

更新站点名称或允许来源。

请求至少包含一个字段：

```ts
{
  name?: string;
  allowedOrigins?: string[];
}
```

响应：

```ts
{
  items: AdminSite[];
}
```

## Site Settings

### `GET /api/admin/sites/{siteKey}/settings`

获取站点完整设置。

响应：

```ts
AdminSettings
```

### `PATCH /api/admin/settings/{siteKey}/sections/{section}`

保存单个站点设置分区。`section` 仅接受 `comments`、`engagement`、`notifications`、`pageRegistry`；请求体直接提交该分区的非空字段对象，不再包裹分区名，例如修改评论开关时提交 `{ "enabled": false }`。需要 `site_settings.update` 和目标站点访问权；成功返回完整、已持久化的 `AdminSettings`，字段校验失败返回 `VALIDATION_FAILED + fields[]`。未提交的分区保持原值。

### `PUT /api/admin/sites/{siteKey}/settings`

更新站点设置。请求至少包含 `comments`、`pageFeedback`、`engagement`、`pageRegistry`、`notifications` 之一；其中内部字段均可局部提交。`engagement.pageLikes.enabled` 是页面点赞的 canonical 开关，`pageFeedback.allowLike` 仅作为过渡显示字段同步。

Admin Settings API 的 canonical 开关路径：

- 评论：`comments.enabled`
- 评论验证码策略：`comments.captcha.mode`
- 评论投票：`engagement.commentVotes.enabled`
- 页面浏览量：`engagement.pageViews.enabled`
- 页面点赞：`engagement.pageLikes.enabled`
- 访客记录：`engagement.visitors.enabled`
- 页面来源模式：`pageRegistry.mode`
- 权威 sitemap URL 列表：`pageRegistry.authoritativeSitemapUrls`
- 评论者回复邮件通知：`notifications.commenter.replyEmailEnabled`
- 评论框“回复提醒”初始勾选：`notifications.commenter.replyEmailDefaultChecked`
- 后台用户通知：`notifications.backend.enabled`
- 当前站点两类评论通知：`notifications.backend.events`

`pageFeedback.allowLike` 是过渡同步字段；新 UI 和新调用代码应以 `engagement.pageLikes.enabled` 为页面点赞 canonical 开关。

页面来源权威模式说明：

- 公开运行时页面身份只来自允许 `Referer` 的 URL pathname。Canonical Page Key 保留前导 `/`、尾 `/`、大小写和重复斜杠，丢弃 query/hash；请求体或 query 中的 `pageKey` / `pageUrl` 只作为 dev/mock 兼容字段。
- `pageRegistry.mode="discovery"` 时，未登记页面保持发现模式：bootstrap 可写入 pending candidate / pending PV，等待后台审核。
- `pageRegistry.mode="authoritative"` 时，`authoritativeSitemapUrls` 必须至少包含一个当前站点允许 origin 下的 HTTP/HTTPS sitemap URL。
- 权威模式下未知页面默认按 `unknownPageResponse="inactive_payload"` 返回 200 inactive payload，`features.*.enabled=false` 且 `data={}`，不会创建 visitor、visitor metadata、pending candidate、pending PV、page thread、PV、captcha challenge、评论、投票或页面反馈记录。
- `unknownPageResponse="forbidden"` 或 `emergencyLockdown=true` 时，未知页面返回 403 `PAGE_NOT_REGISTERED`，同样不做业务写入。
- 非 active registry page 返回非交互行为或 403 `PAGE_NOT_INTERACTIVE`，公开写入口不会继续创建 visitor、captcha、thread 或业务记录。
- 保存 authoritative 设置会幂等 ensure 一个系统托管受保护的 `page_source_refresh` 任务，`systemKey` 固定为 `page_registry:authoritative_source_refresh:<siteKey>`，payload `sitemapUrls` 与 `pageRegistry.authoritativeSitemapUrls` 保持一致。
- 页面来源 source CRUD 属于 legacy compatibility / 调试入口，不是 authoritative mode 的推荐配置路径。权威模式应通过站点设置中的 `authoritativeSitemapUrls` 管理 sitemap URL。

请求：

```ts
Partial<AdminSettings>
```

响应：

```ts
AdminSettings
```

`AdminSettings`：

```ts
{
  siteKey: string;
  comments: {
    enabled: boolean;
    defaultStatus: "pending" | "approved";
    moderation: {
      mode: "none" | "akismet_auto" | "manual_with_akismet" | "manual";
      provider: "none" | "akismet";
      localReviewEnabled: boolean;
      akismet: {
        failPolicy: "pending";
        discardBlatantSpam: boolean;
      };
    };
    maxDepth: number;
    rootLimit: number;
    identity: {
      allow: Array<"nickname" | "email" | "website">;
      require: Array<"nickname" | "email" | "website">;
    };
    allowWebsite: boolean;
    verifiedAuthor: {
      enabled: boolean;
      displayName: string;
      email: string;
      website: string;
      badgeLabel: string;
    };
    staffDisplay: {
      nameMode: "current_profile" | "snapshot";
    };
    captcha: {
      mode: "never" | "always" | "threshold";
      thresholdWindowSec: number;
      thresholdMaxActions: number;
    };
    emailPolicy: {
      mode: "allow_all" | "allow_selected";
      allowed: EmailRule[];
      denied: EmailRule[];
      protectedDomains: Array<{ value: string; includeSubdomains: boolean }>;
    };
    abusePolicy: AbusePolicy;
    abuseGuard: {
      enabled: boolean;
      windowSec: number;
      maxWriteActions: number;
      autoBlacklist: {
        enabled: boolean;
        scope: "post" | "all";
        ttlSec: number;
      };
    };
    inputLimits: {
      authorNameMaxLength: number;
      authorWebsiteMaxLength: number;
      pageTitleMaxLength: number;
      pageKeyMaxLength: number;
      contentMaxLength: number;
    };
    metadata: {
      collectIp: boolean;
      collectUserAgent: boolean;
      ipRegion: {
        enabled: boolean;
        precision: "country" | "province" | "city";
      };
      device: {
        enabled: boolean;
        display: {
          enabled: boolean;
        };
      };
    };
  };
  pageFeedback: {
    allowLike: boolean;
  };
  engagement: {
    visitors: {
      enabled: boolean;
    };
    pageViews: {
      enabled: boolean;
    };
    pageLikes: {
      enabled: boolean;
    };
    commentVotes: {
      enabled: boolean;
    };
  };
  pageRegistry: {
    mode: "discovery" | "authoritative";
    authoritativeSitemapUrls: string[];
    unknownPageResponse: "inactive_payload" | "forbidden";
    requireHealthySource: boolean;
    sourceFreshnessGraceSec: number;
    emergencyLockdown: boolean;
  };
  notifications: {
    capabilities: {
      mailReady: boolean;
      externalTargetCount: number;
    };
    commenter: {
      replyEmailEnabled: boolean;
      replyEmailDefaultChecked: boolean;
    };
    backend: {
      enabled: boolean;
      events: Array<{
        eventType: "admin_comment_pending" | "admin_comment_approved";
        recipients: Array<{
          userId: number;
          username: string;
          email: string;
          displayName: string;
          includeCommentContent: "none" | "summary" | "full";
        }>;
        externalChannelConfigIds: string[];
      }>;
    };
    channelConfigs: NotificationChannelConfig[];
  };
}
```

`notifications.commenter.replyEmailDefaultChecked` 只控制公开评论框首次渲染时的
初始勾选状态。公开 bootstrap 只有在回复邮件能力实际可用时才返回保存值；能力被任一依赖
关闭时会返回 `defaultChecked=false`。该字段不会代替用户同意，评论创建请求仍必须显式提交
`options.notifyOnReply=true` 才会写入订阅偏好。

`comments.inputLimits` 是公开评论和页面反馈输入长度的站点级运行时上限。默认值为：

```ts
{
  authorNameMaxLength: 40;
  authorWebsiteMaxLength: 2048;
  pageTitleMaxLength: 200;
  pageKeyMaxLength: 512;
  contentMaxLength: 2000;
}
```

保存时会被后端硬上限截断到安全范围内：作者名 `100`、作者网站 / 页面 URL `4096`、页面标题 `500`、页面 key `1024`、评论正文 `10000`。公开 bootstrap 会在 `data.comments.form.limits` 返回当前生效值；公开写入口超过当前站点上限时返回字段级 `VALIDATION_FAILED`。

`comments.emailPolicy` 与评论分区原子保存，规则默认为空、`mode="allow_all"`。`EmailRule` 仅支持 `{type:"email",value}` 或 `{type:"domain",value,includeSubdomains}`；域名按 IDN ASCII 及小写规范化，禁止项优先，仅允许模式须至少一个允许项。可选邮箱空白仍按表单必填设置判断。受保护域名和指定作者邮箱要求有效账号、`comments.reply` 与目标站点访问权；账号使用自己的当前资料，不受访客来源允许/禁止项影响。

### `POST /api/admin/settings/{siteKey}/email-policy/preview`

需要 `site_settings.update` 与站点访问权。请求为 `{ email, policy, verifiedAuthorEmail?:string, identity?:"visitor"|"current_account" }`；`policy` 使用完整草稿，`verifiedAuthorEmail` 使用同一评论分区的指定作者邮箱草稿，非空时按邮箱规则校验与规范化，空串表示草稿已清空指定作者邮箱，省略时沿用已保存的指定作者邮箱。内置后台始终提交该草稿字段；邮箱、身份、来源规则或指定作者邮箱变化后，旧预览结果失效。`current_account` 另要求评论权限并仅使用当前会话账号邮箱，请求邮箱或指定作者邮箱不能替代账号身份。返回 `{result:"allowed"|"denied"|"login_required",matchedRule,source:"draft",saved:false}`。预览不写设置，实际提交继续使用已保存规则和指定作者邮箱。

`comments.abusePolicy` 统一拥有独立 IP/突发、验证码成本、持续违规、复犯及保留参数。默认值如下，均可在评论分区调整；它们是初始策略参数，不代表流量样本校准：

| 字段 | 默认值 | 含义 |
| --- | --- | --- |
| `commentIpMax` | 30 | 评论基础窗口的 IP 总量 |
| `commentBurstMax` / `ipBurstMax` / `burstWindowSec` | 2 / 12 / 10 | 主体/IP 评论突发额度及秒数 |
| `ipActionMultiplier` | 6 | 投票/点赞 IP 独立容量相对主体基础额度的倍数 |
| `captchaRequestMax` / `captchaIpMax` / `captchaWindowSec` | 30 / 180 / 60 | 验证码主体/IP 请求成本窗口 |
| `violationThreshold` / `violationWindowSec` | 10 / 60 | 同类拒绝升级为处罚所需次数及窗口 |
| `penaltyTtlSec` / `repeatPenaltyTtlSec` | 86400 / 604800 | 首次/复犯处罚秒数 |
| `repeatWindowSec` | 2592000 | 复犯判断窗口 |
| `evidenceRetentionDays` | 90 | 结束后的证据保留天数，至少覆盖复犯窗口 |
| `syncToWaf` | false | 是否提升有依据的持续超频处罚为站点访问限制 |

`abuseGuard.autoBlacklist.ttlSec` 是首次期限的旧读写别名，读取与 `abusePolicy.penaltyTtlSec` 一致。一次请求先整体预占独立业务维度，提交事务成功后结算；格式、邮箱、验证码拒绝、重复互动及事务回滚释放预占。普通首次 429 不封禁；同站点、IP、同类违规在窗口内持续达到阈值后创建持久处罚。白名单豁免处罚，不豁免业务额度。

`moderation.localReviewEnabled` 仅在 `akismet_auto` 可开启。Akismet 垃圾保持垃圾，故障待审，ham 才执行本地后置；没有足够证据则待审并按最终状态生成通知意图。当前策略使用同站点邮箱、昵称、IP、UA 一致的最多 50 条历史；有效人工批准、至少 30 天且跨两日的成熟批准，或成熟记录的有效站点人员直接回复提供公开依据。近期自动批准、未知旧批准来源、数字正文、删除或撤回批准不提供相应依据。

本地过期处罚在启动时和当前站点每日首次违规处理时最多清理 100 条；只处理已结束且超过保留/复犯期限、没有面板同步关联的记录及其过期自动规则。仍需恢复或解除的面板关联继续保留，由同步维护确认终态后清理。

`comments.abuseGuard.enabled=false` 关闭 IP 聚合写入累计和自动处罚；独立主体/IP 业务额度与验证码仍执行。`comments.abuseGuard.autoBlacklist.enabled=false` 只关闭自动创建黑名单规则，不影响手动黑名单、验证码策略、基础限流、页面状态或输入校验。`maxWriteActions` 统计评论创建、评论投票和页面点赞等公开写入动作。

评论通知的 canonical 模型是 `notifications.backend.events[]`，并且请求必须同时提交 `admin_comment_pending` 与 `admin_comment_approved` 两个固定事件。PATCH/PUT 输入中的每个事件使用独立的 `recipientUserIds[]` 与 `externalChannelConfigIds[]`；GET 会把人员解析为 `recipients[]`，同时保留已选的其他发送目标编号。示例：

```json
{
  "notifications": {
    "backend": {
      "enabled": true,
      "events": [
        {
          "eventType": "admin_comment_pending",
          "recipientUserIds": [1, 7],
          "externalChannelConfigIds": ["webhook:ops"]
        },
        {
          "eventType": "admin_comment_approved",
          "recipientUserIds": [],
          "externalChannelConfigIds": []
        }
      ]
    }
  }
}
```

人员引用 `admin_users.id`，不使用评论作者邮箱或任意手写邮箱作为长期接收人。全局 `admin` 组用户视为拥有所有站点访问权；其他候选人员必须显式拥有目标站点权限。空的人员和目标数组是有效配置，表示该事件当前不发送，不表示链路损坏。`admin_comment_pending` 在评论进入待审核时创建；直接通过审核的评论创建 `admin_comment_approved`；待审核评论后续通过审核不再追加第二条站点通知。

Engagement 语义：

- `visitors.enabled=true`：QingYan 记录访客 IP、UA 和访问页面，用 visitorId 对 PV、页面点赞、评论投票做服务端可信去重，后续可用于访客画像。
- `visitors.enabled=false`：QingYan 不创建 visitor row，不设置新的 `qingyan_visitor` cookie，不写 visitorId 关联记录。PV、页面点赞、评论投票如开启，只做轻量低可信计数。
- `pageViews.enabled=false`：不记录 PV，也不创建 pending page view session。
- `pageLikes.enabled=false`：公开页面点赞接口返回 `PAGE_FEEDBACK_DISABLED`。
- `commentVotes.enabled=false`：公开评论投票接口返回 `COMMENT_VOTE_DISABLED`。

Settings API 的双状态字段必须使用 JSON boolean。GET 会归一化历史持久化配置中的 `0` / `1`，响应永远返回 `true` / `false`；PUT 不接受数字布尔、字符串布尔或 `0` / `1`。数字布尔请求会返回字段级错误：

```json
{
  "error": {
    "code": "VALIDATION_FAILED",
    "message": "请求参数无效。",
    "requestId": "req_xxx",
    "fields": [
      {
        "path": "engagement.commentVotes.enabled",
        "code": "invalid_type",
        "expected": "boolean",
        "received": "number",
        "message": "必须是 JSON boolean，不能使用 0/1。"
      }
    ]
  }
}
```

公开 bootstrap 会把这些开关映射到 `features`：`comments.enabled=false` 时返回 `features.comments.enabled=false` 并省略 `data.comments`；`engagement.pageViews.enabled=false` 时省略 `data.pageViews`；`engagement.pageLikes.enabled=false` 时省略 `data.pageLikes`；`engagement.commentVotes.enabled=false` 时评论项不输出 `vote`。

Admin Settings API 的错误响应仍保留 `requestId`、`fields[]` 和 canonical `path`
供日志关联与开发调试；Admin Console 不直接展示这些内部字段，而是把已知场景转换成当前
控件旁的操作提示，未知场景使用不包含内部细节的恢复说明。

### `GET /api/admin/sites/{siteKey}/notification-diagnostics`

按当前数据库中已保存的设置检测三条评论邮件链路。需要有效后台会话、当前站点访问权和
`site_settings.read`。该接口不会创建评论、任务或邮件；Admin Console 中尚未保存的草稿不会
参与结果。

响应：

```ts
{
  generatedAt: string;
  overall: "ready" | "not_sending" | "conditional" | "blocked";
  savedConfigOnly: true;
  runtime: {
    notificationWorker: "ready" | "conditional" | "blocked";
    queueBackend: string;
    lastTickAt: string | null;
  };
  flows: Array<{
    key:
      | "admin_comment_pending_email"
      | "admin_comment_approved_email"
      | "commenter_reply_email";
    status: "ready" | "not_sending" | "conditional" | "blocked";
    recipients: Array<{
      userId?: number;
      displayName?: string;
      email: string;
      status: "ready" | "not_sending" | "conditional" | "blocked";
      notes: string[];
    }>;
    blockers: Array<{
      code: string;
      path?: string;
      message: string;
    }>;
    warnings: Array<{
      code: string;
      path?: string;
      message: string;
    }>;
  }>;
}
```

三条 flow 分别表示“待审核评论 → 站点人员”“直接发布评论 → 站点人员”和
“站点人员回复 → 原评论者”。检测会同时检查系统邮件和 SMTP、通知 worker/队列、站点后台
通知总开关、每个事件选择的站点人员和其他目标、后台用户状态/个人偏好，以及评论者回复能力。
`not_sending` 表示该事件没有目标或总开关已关闭，是有效但不会发送的状态；`blocked`
表示已选择发送但当前配置一定阻断；`conditional` 表示仍需具体评论者邮箱、订阅状态或真实
投递结果才能确认。`path` 仅用于 API 调试，Admin Console 会把它转换为用户可执行的中文提示。

### `POST /api/admin/sites/{siteKey}/notification-chain-tests`

创建一项真实评论邮件链路测试。需要有效后台会话、当前站点访问权和
`site_settings.update`。

请求：

```ts
{
  commenterEmail: string;
}
```

响应：

```ts
{
  runId: string;
  status: "queued";
}
```

该测试使用 QingYan 内置的 `notification_test` 逻辑页面/线程，不要求内容站点创建页面，
也不依赖评论前端。它通过生产 planner、数据库任务、通知 worker、模板渲染器和 email
adapter 执行：

1. 创建评论 A，并按当前站点默认评论状态向该事件选择的站点人员发送真实邮件。
2. 模拟站点人员回复评论 A，并把真实回复提醒发送到 `commenterEmail`。

真实测试只发送 email，不会触发该事件选择的 Webhook 或 WxPusher 目标。测试数据在终态
清理，普通公开/后台评论、页面和统计接口不会显示内部线程；任务和投递证据会保留供排障。
测试可临时准备评论者 opt-in，但不会绕过明确退订或 reputation suppression，终态会恢复原
偏好。每个站点同一时间只允许一个 active run，终态后还有短 cooldown。

请求邮箱无效时返回 `VALIDATION_FAILED`。已保存配置存在阻断项时返回
`NOTIFICATION_CHAIN_TEST_BLOCKED`，详情包含安全的 `blockers[]`；已有测试或仍在 cooldown
时分别返回 `NOTIFICATION_CHAIN_TEST_ACTIVE` 或 `NOTIFICATION_CHAIN_TEST_COOLDOWN`。

### `GET /api/admin/sites/{siteKey}/notification-chain-tests/{runId}`

读取并推进指定真实测试的结果。需要有效后台会话、当前站点访问权和
`site_settings.read`。Admin Console 应在 `checking | queued | running` 时轮询，在任一终态
停止。

响应：

```ts
{
  runId: string;
  status:
    | "checking"
    | "blocked"
    | "queued"
    | "running"
    | "passed"
    | "failed"
    | "timed_out";
  createdAt: string;
  finishedAt: string | null;
  flows: {
    adminComment: NotificationChainTestFlow;
    commenterReply: NotificationChainTestFlow;
  };
  message: string;
}

type NotificationChainTestFlow = {
  status:
    | "checking"
    | "blocked"
    | "queued"
    | "running"
    | "passed"
    | "failed"
    | "timed_out";
  taskIds: string[];
  deliveries: Array<{
    deliveryId: string;
    recipient: string;
    status: string;
    providerMessageId?: string;
    error?: {
      kind: string;
      message: string;
    };
  }>;
};
```

`passed` 和 delivery `sent` 只表示邮件服务商已接受发送请求，不证明邮件已进入收件箱。
最终验收仍需核对站点人员收件箱和 `commenterEmail` 收件箱；同时检查垃圾邮件、服务商
退信和延迟投递。终态轮询不会重复写 completed/failed 审计。

## System Settings

### `GET /api/admin/system-settings`

获取全局系统设置。secret 明文不会返回，只返回 `*Configured` 状态。

响应：

```ts
AdminSystemSettings
```

### `PUT /api/admin/system-settings`

更新全局系统设置。`logging` 当前为必填；`admin`、`mail`、`notifications`、`captcha`、`ipRegion`、`avatar`、`publicApi` 可按后台表单提交。secret 字段为空时前端会省略，后端保留已有值。

`mail.enabled`、`mail.smtp.*` 和 `mail.commentFormat` 是 system owner，影响实例级邮件发送能力。`commentFormat` 为 `text | html`，默认 `text`，决定三类评论邮件使用的已保存模板变体及 MIME 格式。模板与安全事件上下文在首次尝试时持久化，重试沿用；退订令牌仅临时签发，不写入任务 payload。站点级通知设置拆分为 `notifications.commenter.replyEmailEnabled` 和 `notifications.backend.enabled`：前者只控制普通评论者回复邮件订阅能力，后者只控制后台用户通知任务创建。

`notifications.delivery.queueBackend` 只允许写入 `database`。读到旧值 `bullmq` 时，后台提示切回内置处理。分区更新省略该字段即可保留原值。

Webhook 和 WxPusher 的 canonical 配置模型是 `notifications.channelConfigs[]`。每个元素是一条实例级发送目标，例如 `webhook:feishu`、`webhook:ops`、`wxpusher:audit`；站点设置再通过事件的 `externalChannelConfigIds[]` 选择目标。`email:default` 是只读默认邮件实例，GET 会返回，PUT 可原样带回但不会作为可编辑实例落库。Webhook/WxPusher 的 `secretConfig.secret`、`secretConfig.appToken` 是 secret 字段，GET 响应只返回 `secretConfigured` 状态；PUT 省略或提交空 `secretConfig` 会保留已有密钥。

`avatar.external.enabled` 控制外部头像 URL 生成。`avatar.display.*` 和 `publicApi.advisoryFields.enabled` 控制可选公开展示建议字段，不能简单视为 `avatar.external.enabled` 的子设置。

System Settings validation failure 同样返回 `VALIDATION_FAILED + fields[]`：

```json
{
  "error": {
    "code": "VALIDATION_FAILED",
    "message": "请求参数无效。",
    "requestId": "req_xxx",
    "fields": [
      {
        "path": "mail.enabled",
        "code": "invalid_type",
        "expected": "boolean",
        "received": "number",
        "message": "必须是 JSON boolean，不能使用 0/1。"
      }
    ]
  }
}
```

响应：

```ts
AdminSystemSettings
```

`AdminSystemSettings`：

```ts
{
  admin: {
    session: {
      ttlMinutes: number;
    };
  };
  logging: {
    level: "error" | "warn" | "info" | "debug";
    retentionDays: number;
    directory: string;
  };
  mail: {
    enabled: boolean;
	commentFormat: "text" | "html";
    smtp: {
      host: string;
      port: number;
      secure: boolean;
      username: string;
      password?: string;
      passwordConfigured: boolean;
      from: string;
    };
  };
  notifications: {
    delivery: {
      globalMaxPerMinute: number;
      perChannelMaxPerMinute: number;
      perSiteMaxPerHour: number;
      perRecipientMinIntervalSec: number;
      dailyChannelBudget: number;
      lowPriorityDelaySec: number;
      queueBackend: "database" | "bullmq";
    };
    channelConfigs: Array<{
      id: string;
      type: "email" | "webhook" | "wxpusher";
      name: string;
      description: string | null;
      enabled: boolean;
      config: Record<string, unknown>;
      secretConfig?: Record<string, unknown>;
      secretConfigured?: boolean;
      createdAt?: string | null;
      updatedAt?: string | null;
    }>;
    // compatibility settings, not the canonical Webhook/WxPusher model
    webhook: {
      enabled: boolean;
      url: string;
      secret?: string;
      secretConfigured: boolean;
    };
    wxpusher: {
      enabled: boolean;
      appToken?: string;
      appTokenConfigured: boolean;
      apiUrl: string;
    };
  };
  captcha: {
    provider: "image" | "turnstile" | "hcaptcha" | "recaptcha" | "geetest";
    image: {
      width: number;
      height: number;
      ttlSec: number;
    };
    turnstile: {
      siteKey: string;
      secretKey?: string;
      secretKeyConfigured: boolean;
      expectedAction: string;
      expectedHostname?: string;
    };
    hcaptcha: {
      siteKey: string;
      secretKey?: string;
      secretKeyConfigured: boolean;
      expectedHostname?: string;
    };
    recaptcha: {
      variant: "score_based" | "policy_based_challenge";
      projectId: string;
      siteKey: string;
      apiKey?: string;
      apiKeyConfigured: boolean;
      expectedAction: string;
      expectedHostname?: string;
      minScore: number;
    };
    geetest: {
      captchaId: string;
      captchaKey?: string;
      captchaKeyConfigured: boolean;
      apiServer: string;
    };
  };
  ipRegion: {
    enabled: boolean;
    cachePolicy: "file" | "vectorIndex" | "content";
    precision: "country" | "province" | "city";
    autoUpdate: {
      enabled: boolean;
      schedule: "monthly";
    };
    ipv4: {
      dbPath: string;
      sources: string[];
    };
    ipv6: {
      dbPath: string;
      sources: string[];
    };
  };
  avatar: {
    external: {
      enabled: boolean;
      baseUrl: string;
      hashAlgorithm: "sha256" | "md5";
      query: string;
    };
    display: {
      shape: "circle" | "rounded" | "square";
      sizePx: number;
    };
  };
  publicApi: {
    advisoryFields: {
      enabled: boolean;
    };
  };
  antiSpam: {
    akismet: {
      apiKey?: string;
      apiKeyConfigured: boolean;
    };
  };
}
```

### `PATCH /api/admin/system-settings/sections/{section}`

保存单个系统设置分区，需要 `system_settings.update`。请求体是非空字段对象；服务端从当前已保存设置合并本次字段，再校验、持久化并返回完整的 `AdminSystemSettings`，secret 仍只返回已配置状态。未提交的分区保持原值，校验失败返回 `VALIDATION_FAILED + fields[]`。

| `section` | 请求体对应的设置 |
| --- | --- |
| `security` | 可用 `{ admin, security, logging }` 分别提交；直接提交的安全字段合并到 `security` |
| `rate-limit` | `security.rateLimit` 的内部字段 |
| `mail` | `mail` 的内部字段，例如 `{ "enabled": true, "smtp": { "host": "smtp.example.test" } }` |
| `notifications` | `notifications` 的内部字段 |
| `captcha` | `captcha` 的内部字段 |
| `avatar` | 可用 `{ avatar, publicApi }` 分别提交；直接提交的头像字段合并到 `avatar` |
| `ip-region` | `ipRegion` 的内部字段 |
| `anti-spam` | `antiSpam` 的内部字段 |

对象字段递归合并，提交的数组整列表替换。通知渠道新增、编辑和删除均通过 `notifications` 分区提交 `{ channelConfigs: [...] }`，该数组必须包含需要保留的全部可编辑发送目标；遗漏的已保存目标视为删除，仍被站点通知或任务失败通知引用时返回 `NOTIFICATION_CHANNEL_CONFIG_IN_USE`。`email:default` 可随列表带回，但不会作为可编辑目标保存；省略目标的 secret 字段保留其已有密钥。

Admin Console 的渠道弹窗点击“保存”立即调用此接口，服务端成功后才关闭并更新列表；失败时保留弹窗和输入。渠道保存不依赖设置页另一次“应用更改”。其它设置分区的局部保存只应用对应分区，不提交其它分区尚未应用的草稿。

### `POST /api/admin/system-settings/notifications/channel-test`

创建通知通道测试任务。该接口需要 `system_settings.update` 权限，会创建 `channel_test` 类型的 `task_runs` 和对应 `notification_deliveries`，再由通知 worker 或测试流程投递。

请求：

```ts
{
  channelConfigId: string;
  // compatibility fallback; new clients should use channelConfigId
  channel?: "email" | "webhook" | "wxpusher";
  recipient?: string;
  siteKey?: string;
}
```

响应：

```ts
{
  taskId: string;
  deliveryId: string;
  queueBackend: "database" | "bullmq";
  channelConfigId: string;
  channelType: "email" | "webhook" | "wxpusher";
  channelName: string;
  channel: "email" | "webhook" | "wxpusher";
  recipient: string;
}
```

## Notification Templates

通知模板接口主要服务 Admin Console 的模板管理页。模板支持 `html`、`text` 和 `json` 输出格式；变量渲染会按目标格式进行 escaping，JSON 模板渲染后必须是合法 JSON。

### `GET /api/admin/notification-templates`

列出默认模板和数据库中的自定义覆盖。需要 `system_settings.read` 权限。

响应：

```ts
{
  templates: Array<{
    key: string;
    name: string;
    description: string;
    channel: "email" | "webhook" | "wxpusher";
    channelLabel: string;
    channelDescription: string;
    eventType: string;
    eventLabel: string;
    eventDescription: string;
    format: "html" | "text" | "json";
    formatLabel: string;
    subjectTemplate: string | null;
    bodyTemplate: string;
    isCustomized: boolean;
    updatedAt: string | null;
    updatedByUserId: number | null;
  }>;
}
```

`name`、`description`、`channelLabel`、`channelDescription`、`eventLabel`、`eventDescription` 和 `formatLabel` 均为中文展示文案，来自内置默认模板元数据；数据库自定义覆盖只覆盖格式和模板内容，不覆盖这些展示字段。

### `PUT /api/admin/notification-templates/{templateKey}`

保存模板覆盖。需要 `system_settings.update` 权限。

请求：

```ts
{
  format: "html" | "text" | "json";
  subjectTemplate?: string | null;
  bodyTemplate: string;
}
```

响应：

```ts
{
  template: NotificationTemplate;
}
```

### `POST /api/admin/notification-templates/{templateKey}/preview`

使用预置示例变量预览模板渲染结果。需要 `system_settings.read` 权限；请求体可为空，也可临时覆盖格式和模板内容。

响应：

```ts
{
  rendered: {
    subject?: string;
    body: string;
  };
}
```

### `POST /api/admin/notification-templates/{templateKey}/restore-default`

删除该模板的数据库覆盖，恢复默认模板。需要 `system_settings.update` 权限。

响应：

```ts
{
  template: NotificationTemplate;
}
```

### `POST /api/admin/notification-templates/{templateKey}/test-send`

创建模板测试发送任务。需要 `system_settings.update` 权限；`recipient` 省略时使用当前后台用户邮箱。

请求：

```ts
{
  recipient?: string;
}
```

响应：

```ts
{
  taskId: string;
  deliveryId: string;
  queueBackend: "database" | "bullmq";
  channel: "email" | "webhook" | "wxpusher";
  recipient: string;
  preview: {
    subject?: string;
    body: string;
  };
}
```

## 已退役的数据操作

`/api/admin/import-export/*`、后台导入导出页面、上传下载和独占 `data.*` / `wordpress_migration.*` 权限已退出。旧 SQLite 迁入由独立离线转换工具承担，不提供这些接口的兼容分支。所有 `backup` 定时任务类型退出，运维整实例备份与升级前备份继续通过停写运维入口执行。

## Task Scheduler

任务调度中心接口服务内置 Admin Console，不进入公开 OpenAPI。所有写操作需要已登录后台会话和 CSRF token；后端按当前用户的全局管理员、初始管理员、站点管理员、站点评论管理员和站点授权执行 ACL，不以前端隐藏作为权限边界。

任务调度中心只允许后端注册的内置 task type，不支持任意 Shell、Python、JavaScript、SQL、系统命令、容器命令或脚本库任务。

计划任务、运行记录、审计和删除快照四个列表共享以下 query：

```ts
{
  limit?: number;  // 默认 200，整数，范围 1–200
  offset?: number; // 默认 0，非负整数
  search?: string; // 去除首尾空白，最多 200 字符；空字符串不筛选
}
```

搜索不区分大小写，按字面子串匹配，`%` 和 `_` 不作为通配符。站点可见范围、业务筛选和搜索均在数据库分页前应用，`totalCount` 表示全部符合条件且当前用户可见的记录数量，与本页 `items.length` 分开计算。结果按创建时间倒序、ID 倒序排列；删除快照使用删除时间倒序、ID 倒序。超出末页时返回空 `items` 并保留准确的 `totalCount`，非法分页或筛选参数返回 `INVALID_REQUEST`。

Admin Console 显式传入每页条数和偏移，搜索、筛选、站点或评论范围变化后从第一页重新读取；轮询沿用当前查询与页码。

### `GET /api/admin/tasks/definitions`

列出后端权威 task type registry。

响应：
```ts
{
  items: Array<{
    type: string;
    label: string;
    description: string;
    category: "notification" | "import" | "maintenance" | "backup" | "upgrade" | "page" | "system";
    scope: "global" | "site" | "multi_site" | "page";
    defaultPayload: Record<string, unknown>;
    defaultPolicy: {
      maxAttempts?: number;
      retryDelaySec?: number;
      timeoutMs?: number;
      maxBytes?: number;
      concurrencyKey?: string;
    };
    schedule: {
      manual: boolean;
      presets: string[];
      cron: boolean;
      condition: boolean;
    };
    dangerous: boolean;
    reuse: {
      service: string;
      method: string;
      file: string;
    };
  }>;
}
```

当前内置 task type 包括：

- `page_source_refresh`
- `page_metadata_refresh`
- `comment_ip_refresh`
- `ip_region_update`
- `site_settings_action`
- `blacklist_automation`
- `daily_site_digest`

### `GET /api/admin/tasks/scheduled`

列出当前用户可见的计划任务定义。非 owner 的站点管理员和站点评论管理员只能看到摘要投影，不能看到 raw payload、policy、trigger 或日志。

除共享 query 外，支持：

```ts
{
  type?: string; // 精确任务类型
  status?: "queued" | "delayed" | "running" | "retrying" | "succeeded" | "failed" | "skipped" | "blocked" | "suppressed" | "cancelled";
  scopeKind?: "global" | "site";
  visibility?: "owned" | "summary";
}
```

`status` 筛选最近运行状态 `lastStatus`。`visibility="owned"` 表示当前会话可管理、返回 `definition` 投影的任务，包含符合权限的系统托管任务；`summary` 表示仅摘要可见的任务。`search` 匹配名称、描述、任务类型（含中文类型名）或负责人用户 ID，不搜索任务 payload。

响应：
```ts
{
  items: ScheduledTaskProjection[];
  totalCount: number;
}
```

### `POST /api/admin/tasks/scheduled`

创建计划任务定义。危险 task type 必须先以 `enabled=false` 创建；如果请求里传入 `enabled=true`，后端返回 `VALIDATION_FAILED`，字段路径为 `enabled`。

请求：
```ts
{
  name: string;
  description?: string | null;
  type: string;
  siteKey?: string | null;
  scopeKind: "global" | "site" | "multi_site" | "page";
  scope: Record<string, unknown>;
  enabled: boolean;
  scheduleKind: "manual_only" | "once" | "interval" | "daily" | "weekly" | "monthly" | "cron";
  schedulePreset?: string | null;
  cronExpression?: string | null;
  timezone?: string | null;
  payload: Record<string, unknown>;
  policy: {
    maxAttempts?: number;
    retryDelaySec?: number;
    timeoutMs?: number;
    maxBytes?: number;
    concurrencyKey?: string;
    failureNotification?: {
      enabled: boolean;
      channelConfigIds: string[];
      recipientIds: string[];
    };
  };
  trigger: {
    runAt?: string;
    everyMinutes?: number;
    time?: string;
    dayOfWeek?: number;
    dayOfMonth?: number;
  };
  retentionCount: number;
}
```

响应为 `ScheduledTaskProjection`。

### `GET /api/admin/tasks/scheduled/{taskId}`

读取单个计划任务定义。无可见权限时返回 `SCHEDULED_TASK_NOT_FOUND`；摘要可见但无管理权限时，响应不包含 raw payload/policy/trigger。

### `PATCH /api/admin/tasks/scheduled/{taskId}`

更新计划任务定义。只有 owner、初始管理员或具备全局管理权限的管理员可以更新。

### `DELETE /api/admin/tasks/scheduled/{taskId}`

删除计划任务定义并写入删除快照。历史 run 不会被删除；普通任务管理 UI 不提供恢复入口。

请求：
```ts
{
  reason?: string | null;
}
```

响应为 `ScheduledTaskDeletedSnapshot`。

### `POST /api/admin/tasks/scheduled/{taskId}/run`

立即创建一次手动运行记录。该接口只创建 `task_runs` 记录并写审计；执行由后端任务 runner/worker 后续处理。

响应为 `TaskRunProjection`，owner 和管理员可见 raw input；摘要用户只能看到脱敏投影。

### `POST /api/admin/tasks/scheduled/{taskId}/enable`

启用计划任务定义。任务 owner 权限变化导致自动停用后，需要具备管理权限的用户手动重新启用。

### `POST /api/admin/tasks/scheduled/{taskId}/disable`

禁用计划任务定义。

请求：
```ts
{
  reason: string;
}
```

### `POST /api/admin/tasks/scheduled/{taskId}/transfer-owner`

转移任务 owner。目标用户必须处于 active 状态，并具备目标任务作用范围所需权限；初始管理员可接管所有任务。

请求：
```ts
{
  ownerUserId: number;
}
```

### `POST /api/admin/tasks/owners/reconcile`

管理员或初始管理员用于处理 owner 被停用、删除、降权或失去站点权限后的任务。匹配的任务会自动 disabled，并转移给初始管理员。

请求：
```ts
{
  ownerUserId: number;
  reason: "owner_permission_changed" | "owner_disabled" | "owner_deleted" | string;
}
```

响应：
```ts
{
  updatedTaskIds: string[];
}
```

### `GET /api/admin/tasks/runs`

列出任务运行记录。

除共享 query 外，支持：

```ts
{
  type?: string; // 精确内部任务类型
  status?: "queued" | "delayed" | "running" | "retrying" | "succeeded" | "failed" | "skipped" | "blocked" | "suppressed" | "cancelled";
  siteKey?: string;
  scopeKind?: "global" | "site";
  commentId?: string;
}
```

`scopeKind="global"` 筛选没有 `siteKey` 的运行，`site` 筛选有 `siteKey` 的运行；传入 `siteKey` 时精确匹配该站点。`commentId` 只返回 `subject_type=comment` 且 `subject_id` 匹配的运行记录，可与其余筛选组合；站点权限先于分页执行。

普通任务的 `search` 匹配计划任务名称快照、任务类型（含中文类型名）、跳过原因或阻塞原因。通知任务仅匹配安全的业务流程名称及“邮件通知”“评论通知”，不匹配内部类型、任务 payload、收件地址或原始异常。

评论邮件详情中的“查看任务记录”使用该 query 进入任务中心；Admin Console 应明确显示当前处于评论范围过滤，并允许用户清除范围。通知运行在列表和详情中使用 `workflow`、安全 `deliveries` 与业务文案呈现，不把运行 ID 或底层任务类型显示为用户可见名称。

响应：
```ts
{
  items: TaskRunProjection[];
  totalCount: number;
}
```

### `GET /api/admin/tasks/runs/{runId}`

读取单个任务运行记录。非 owner 摘要用户不能看到 raw input/output/error。

通知类运行记录使用专门的安全投影：列表增加业务 `workflow`，兼容字段 `type` 也只返回相同的业务流程文案而非内部任务类型；详情增加脱敏 `deliveries`。两者都不返回内部任务类型、`payload`、`payloadSummary`、`input`、`actionConfigSnapshot`、`result` 或原始 `error`。`deliveries` 与评论邮件明细使用同一服务端状态聚合器，因此状态、重试次数、掩码收件人和安全原因文案保持一致。

### `GET /api/admin/tasks/runs/{runId}/events`

分页读取任务事件日志。只有具备日志权限的用户可以访问；站点摘要用户默认不能访问事件日志。显式标记 `visibleToSiteAdmin=true` 的事件仍需经过后端权限投影和脱敏。

响应：
```ts
{
  items: Array<{
    id: string;
    taskRunId: string;
    eventType: string;
    level: "debug" | "info" | "warn" | "error";
    message: string;
    data: unknown;
    visibleToSiteAdmin: boolean;
    createdAt: string;
  }>;
  totalCount: number;
}
```

### `GET /api/admin/tasks/runs/{runId}/logs`

按 sequence 增量读取任务 console 日志。任务详情 console 使用该接口轮询 stdout/stderr/system 日志流；只有具备日志权限的用户可以访问。

Query：

```ts
{
  afterSequence?: number;
  limit?: number; // default 100, max 500
}
```

响应：

```ts
{
  items: TaskRunLogLine[];
  nextSequence: number;
  hasMore: boolean;
}
```

### `POST /api/admin/tasks/runs/{runId}/cancel`

取消任务运行记录。当前实现写入 `cancelled` 状态和 `TASK_RUN_CANCELLED` 错误快照。

### `POST /api/admin/tasks/runs/{runId}/retry`

把任务运行记录标记为 `retrying`，并写入 `TASK_RUN_RETRY_REQUESTED` 错误快照。

### `GET /api/admin/tasks/audit`

列出任务相关审计记录。初始管理员和管理员可见全局任务审计；站点用户只能看到其授权站点范围内的任务审计摘要。

支持共享分页与搜索 query。数据库先限定 `task.*` 动作和当前用户可见范围，再搜索、计数和分页；其它后台动作不会占用任务审计的分页额度。站点用户的审计范围还限定 `actorType="admin_user"`。

`search` 匹配动作、操作者类型或 ID、目标类型或 ID、任务名、任务类型（含中文类型名）、站点、运行 ID 或计划任务 ID。响应为 `{ items: TaskAuditItem[], totalCount: number }`；单项只返回审计摘要，不返回任务执行输入、输出或错误详情。

### `GET /api/admin/tasks/deleted-snapshots`

列出计划任务删除快照。仅初始管理员可访问。

支持共享分页与搜索 query，`search` 匹配快照中的任务名、任务类型（含中文类型名）或删除原因。响应为 `{ items: ScheduledTaskDeletedSnapshot[], totalCount: number }`；保留删除快照的摘要投影，不返回完整原始任务配置。非初始管理员返回 `403 TASK_DELETED_SNAPSHOT_ACCESS_DENIED`，不会先返回可探测的分页总数。

### `GET /api/admin/tasks/deleted-snapshots/{snapshotId}`

读取单个计划任务删除快照。仅初始管理员可访问。

`ScheduledTaskProjection`：
```ts
{
  id: string;
  name: string;
  description: string | null;
  type: string;
  siteId: number | null;
  scopeKind: string;
  enabled: boolean;
  disabledReason: string | null;
  scheduleKind: string;
  schedulePreset: string | null;
  cronExpression: string | null;
  timezone: string | null;
  nextRunAt: string | null;
  lastRunAt: string | null;
  lastRunId: string | null;
  lastStatus: string | null;
  ownerUserId: number;
  createdByUserId: number | null;
  updatedByUserId: number | null;
  createdAt: string;
  updatedAt: string;
  canManage: boolean;
  canRun: boolean;
  canViewLogs: boolean;
  visibility: "summary" | "definition";
  scope?: unknown;
  payload?: Record<string, unknown>;
  policy?: Record<string, unknown>;
  trigger?: Record<string, unknown>;
  retentionCount?: number;
}
```

`TaskRunProjection`：
```ts
{
  id: string;
  scheduledTaskId: string | null;
  scheduledTaskNameSnapshot: string | null;
  type: string;
  category: "notification" | "import" | "maintenance" | "backup" | "upgrade" | "page" | "system";
  status: "queued" | "delayed" | "running" | "retrying" | "succeeded" | "failed" | "skipped" | "blocked" | "suppressed" | "cancelled";
  siteId: number | null;
  siteKey: string | null;
  scopeKind: string | null;
  trigger: string | null;
  ownerUserIdSnapshot: number | null;
  createdByUserId: number | null;
  skipReason: string | null;
  blockReason: string | null;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  updatedAt: string;
  canViewLogs: boolean;
  visibility: "run_summary" | "run_detail";
  scope?: unknown;
  triggerSnapshot?: unknown;
  input?: unknown;
  actionConfigSnapshot?: unknown;
  payloadSummary?: unknown;
  payload?: unknown;
  progress?: unknown;
  result?: unknown;
  error?: unknown;
  attempts?: number;
  maxAttempts?: number;
  retryDelaySec?: number;
  priority?: number;
  concurrencyKey?: string | null;
  workerId?: string | null;
  lockConflictWithRunId?: string | null;
  lockConflictWithTaskName?: string | null;
}
```

## WAF sync

### `GET /api/admin/waf`

需要当前站点 `blacklist.read`。Query 为 `siteKey`、`limit`（1–100，默认20）和 `offset`（默认0），权限先于服务端分页应用。

响应包含 `items`、`totalCount`、`limit`、`offset`、`configured`、`paused`、`capabilities` 和 `evidence`。记录投影包括 IP、本地 `localState`（`active/released/expired`）、到期时间、面板 `wafState`（`unknown/present/absent/conflict`）、`syncState`（`pending/synced/failed/conflict`）、安全原因码、最近尝试/确认时间及暂停标志。`present` 表示已核对面板配置存在，不能代替实际访问验证。

`evidence` 为已映射站点的 `{lastPollAt,gapReason}`，未配置时为 `null`。缺口记录最近发现的源保留、分页或时间证据问题，不表示之后所有日志均缺失。原始面板请求、密钥和 Nginx 日志不返回后台。

### `POST /api/admin/waf/{id}/retry|resume|release`

写请求沿用 Admin 会话、CSRF 和站点权限。`retry/resume` 需要 `blacklist.create`；`release` 需要 `blacklist.delete` 和 `{reason}`（1–500字符）。

- `retry` 仅重新请求同步；人工差异暂停时返回 `WAF_REVIEW_REQUIRED`。
- `resume` 明确确认按当前本地决定恢复同步，可以覆盖该受管规则的面板人工改动；共用出口确认也包含整站影响。
- `release` 解除本地处罚并复位该来源关联的写入/验证码窗口，再申请面板解除。已有人工差异时保留面板状态，必须核对后恢复同步；维护暂停时只记录决定，维护结束补齐。

响应 `{accepted:true,panelSync:"pending"|"paused"|"review_required"}` 只代表请求已接受，客户端重新读取实际状态。网关不可用、未配置或维护时同步动作返回 `WAF_SYNC_UNAVAILABLE`；本地解除仍可执行。所有动作写入站点审计，面板实际删除只管理受管名称及字段指纹一致的规则。

## Ops

### `GET /api/admin/ops/delayed-deletions`

分页读取延迟删除记录，需要 `ops.read` 和目标站点访问权；只有全局管理员可以省略 `siteKey` 查看全部站点。

Query：

```ts
{
  siteKey?: string;
  status?: "pending" | "restored" | "hard_deleted"; // 默认 pending
  limit?: number;  // 默认 20，整数，范围 1–100
  offset?: number; // 默认 0，非负整数
}
```

站点和状态筛选先于分页，结果按创建时间倒序、ID 倒序排列。响应：

```ts
{
  items: Array<Omit<DelayedDeletionRecord, "metadataJson"> & {
    siteKey: string | null;
    siteName: string | null;
    pageTitle: string | null;
    pageUrl: string | null;
    displayName: string;
    canRestore: boolean;
    metadata: unknown;
  }>;
  totalCount: number;
  limit: number;
  offset: number;
}
```

`displayName` 使用页面标题、页面地址或“已删除页面”，批量清空记录显示“清空页面回收站”。`metadata` 是解析后的删除元信息，无有效内容时为 `null`。`canRestore` 要求记录仍为 `pending`、当前时间早于 `hardDeleteAfter`，且至少一个页面当前仍为 `deleted` 并属于这次删除登记。服务端按页面身份、删除时间和最新删除登记核对归属；缺少快照的旧记录只在归属明确时可恢复。已经恢复、重建、重新删除或归属不明的页面不会使旧记录变得可恢复。执行恢复仍需单独通过 `ops.restore` 和站点权限检查。

`DelayedDeletionRecord`：

```ts
{
  id: number;
  resourceType: string;
  resourceId: string;
  siteId: number | null;
  requestedByUserId: number | null;
  requestedAt: string;
  hardDeleteAfter: string;
  restoredByUserId: number | null;
  restoredAt: string | null;
  hardDeletedAt: string | null;
  status: "pending" | "restored" | "hard_deleted";
  metadataJson: string | null;
  createdAt: string;
  updatedAt: string;
}
```

### `POST /api/admin/ops/delayed-deletions/{deletionId}/restore`

恢复保留期内的删除记录，需要 `ops.restore`、目标记录的站点访问权和 CSRF token。`deletionId` 必须是正整数，不需要请求体。当前支持单个页面 `page` 和清空页面回收站产生的 `page_trash` 记录；两者均只恢复当前仍为 `deleted` 且属于这次删除登记的页面。批量记录可以恢复其中仍符合条件的页面，`restoredCount` 返回实际恢复数量。

服务端在同一事务中锁定删除记录和候选页面，重新检查待恢复状态、截止时间及页面删除归属，恢复资源并写入 `restored` 状态。列表中的 `canRestore` 不替代执行时核验。成功后返回：

```ts
{
  deletion: DelayedDeletionRecord;
  resource: {
    resourceType: string;
    resourceId: string;
    restoredCount: number;
  };
}
```

`deletion` 是更新后的删除记录，包含 `restoredByUserId`、`restoredAt` 和原始 `metadataJson`，不带 GET 列表的展示字段。恢复成功会写入 `delayed_deletion.restored` 审计；Admin Console 随后重新读取列表和服务端计数。

错误：

- `400 INVALID_REQUEST`：记录 ID 无效。
- `403 ADMIN_PERMISSION_REQUIRED` / `ADMIN_SITE_ACCESS_REQUIRED`：缺少恢复权限或目标站点访问权。
- `404 DELAYED_DELETION_NOT_FOUND`：记录不存在。
- `409 DELAYED_DELETION_NOT_PENDING`：记录已恢复或已永久删除。
- `409 DELAYED_DELETION_EXPIRED`：当前时间已达到或超过 `hardDeleteAfter`，即使清理尚未执行也不能恢复。
- `409 DELAYED_DELETION_RESOURCE_UNSUPPORTED`：资源类型不支持恢复。
- `409 DELAYED_DELETION_RESOURCE_UNAVAILABLE`：单个或批量记录中没有仍属于这次删除登记的可恢复页面，包括页面已不存在、已恢复、重建或重新删除的情况。

### `GET /api/admin/ops/ip-region`

需 `ops.read`。返回当前激活库、最近检查与评论地址统计，手动维护任务通过 `recentJobs` 关联现有任务中心；不再返回独立 `recentRuns` 历史。

```ts
{
  databases: Array<{
    ipVersion: "v4" | "v6";
    filePath: string | null;
    fileHash: string | null;
    sourceUrl: string | null;
    cachePolicy: string | null;
    activatedAt: string | null;
    updatedAt: string;
    lastCheckedAt: string | null;
    lastCheckStatus: "success" | "skipped" | "failed" | null;
    lastCheckReason: string | null;
    lastCheckError: string | null;
  }>;
  commentMetadata: { totalWithIp: number; missingLocation: number; failedLocation: number };
  recentJobs: TaskRunProjection[];
}
```

尚无激活库也可保留最近检查失败；判断激活应同时确认文件路径、hash 与 activatedAt。检查失败不会清除原激活状态。Admin 按稳定状态映射安全提示，不直接展示 lastCheckError 原始异常。

`POST /api/admin/ops/ip-region/update` 与 `POST /api/admin/ops/comment-ip/refresh` 继续创建已有维护任务；执行日志通过任务中心读取。

### `GET /api/admin/ops/status`

获取运维页状态。

响应：

```ts
{
  version: {
    current: string;
  };
  update: {
    supported: boolean;
    entry: "compose-script";
    description: string;
    estimatedRestartSeconds: {
      min: number;
      max: number;
    };
    check: UpdateCheckResult;
  };
  upgrade: {
    state:
      | "not_installed"
      | "normal_current"
      | "upgrade_required"
      | "recovery_required"
      | "broken_config";
    plan?: unknown;
  };
  backup: {
    format: "qingyan.full-backup";
    provider: "postgresql";
  };
  recovery: {
    manualCommands: string[];
  };
}
```

### `POST /api/admin/ops/upgrade/dry-run`

返回与 Web Upgrade Mode 相同的公开升级状态和脱敏计划。

### `POST /api/admin/ops/update/plan`

返回程序更新计划。该接口只生成提示，不直接下载、替换或重启程序。

响应：

```ts
{
  kind: "program-update";
  executor: "./scripts/update.sh";
  description: string;
  estimatedRestartSeconds: {
    min: number;
    max: number;
  };
  steps: string[];
  manualCommands: string[];
}
```

### `POST /api/admin/ops/update/check`

检查 GitHub Releases 更新状态，不执行程序更新。

响应：

```ts
{
  state:
    | "not_checked"
    | "no_release"
    | "current"
    | "update_available"
    | "unsupported_release"
    | "check_failed";
  currentVersion: string;
  latestVersion?: string;
  releaseName?: string;
  releaseUrl?: string;
  tagName?: string;
  publishedAt?: string;
  prerelease?: boolean;
  autoUpdatable: boolean;
  source: {
    provider: "github-releases";
    owner: string;
    repo: string;
    url: string;
  };
  message: string;
  checkedAt?: string;
  errorCode?: string;
}
```

### `GET /api/admin/ops/service-control`

获取后台服务控制状态。默认 `QINGYAN_ADMIN_SERVICE_CONTROL` 未设置或不为
`systemd` 时禁用，不会调用 `systemctl`。

响应：

```ts
{
  enabled: boolean;
  mode: "disabled" | "systemd";
  unit: "qingyan.service";
  state: "running" | "stopped" | "unknown";
  restart: {
    confirmation: "RESTART QINGYAN";
  };
}
```

### `POST /api/admin/ops/service-control/restart`

重启 QingYan 服务。该接口需要管理员会话、CSRF token，并且后端启用
`QINGYAN_ADMIN_SERVICE_CONTROL=systemd`。请求会写入审计日志。

请求：

```ts
{
  confirm: "RESTART QINGYAN";
}
```

响应：

```ts
{
  ok: true;
  state: "running" | "stopped" | "unknown";
}
```

错误：

- `400 INVALID_REQUEST`：确认短语不匹配。
- `403 SERVICE_CONTROL_DISABLED`：服务控制未启用。

### `GET /api/admin/ops/tasks`

任务中心列表。该接口只读取 `task_runs` 投影；已退役的导入导出和定时备份不再提供执行入口。

Query：

```ts
{
  siteKey?: string;
  type?: string;
  status?: string;
  limit?: number; // default 20, max 100
}
```

响应：

```ts
{
  items: AdminTaskCenterItem[];
  totalCount: number;
  limit: number;
  offset: number;
}
```

`TaskRunCenterItem`：

```ts
{
  source: "task_run";
  id: string;
  queueBackend: "database" | "bullmq";
  queueMessageId: string | null;
  type: string;
  category:
    | "notification"
    | "import"
    | "maintenance"
    | "backup"
    | "upgrade"
    | "page"
    | "system";
  status:
    | "queued"
    | "delayed"
    | "running"
    | "retrying"
    | "succeeded"
    | "failed"
    | "suppressed"
    | "cancelled";
  siteId: number | null;
  siteKey: string | null;
  actorType: "admin_user" | "system" | "visitor" | null;
  actorId: string | null;
  subjectType: string | null;
  subjectId: string | null;
  payloadSummary: unknown;
  payload: unknown;
  scope: unknown;
  progress: unknown;
  result: unknown;
  error: unknown;
  idempotencyKey: string | null;
  runAfter: string | null;
  attempts: number;
  maxAttempts: number;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  updatedAt: string;
}
```

通知任务的内部 `payloadSummary` / `payload` / `result` 和 `notification_deliveries` 仍保存 adapter 执行所需或内部排障所需的快照，但 `/api/admin/tasks/runs`、`/api/admin/tasks/runs/{runId}` 与兼容的 `/api/admin/ops/tasks` 对通知任务统一返回安全业务投影。管理端不会收到内部任务类型、队列实现、完整 recipient address snapshot、原始错误或 provider message id；任务事件端点也只写稳定分类、安全计数和可理解的结果文案。secret 和明文退订 token 不会写入 task payload、日志、导出或 Admin API 响应。

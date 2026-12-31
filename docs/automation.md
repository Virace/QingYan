# 让远端助手读评和回复

站长可以给远端程序一个只读令牌，按需找出未处理的留言。需要发布时，由站长确认目标评论和拟稿，执行端再使用带回复权限的令牌。QingYan 沿用后台审核和邮件订阅规则，无需安装模型 SDK 或常驻服务。

## 在服务端管理令牌

先完成数据库升级，再将示例中的 `blog` 和 `owner` 换成实际站点键和后台用户名。建议使用仅获该站授权的账号。

```sh
qyctl automation create --site-key blog --username owner --name reader --yes
qyctl automation create --site-key blog --username owner --name publisher --days 7 --reply --yes
qyctl automation list
qyctl automation revoke "要撤销的令牌ID" --yes
```

`create` 返回 JSON，含 `id`、`expiresAt` 和只显示一次的 `token`。默认 30 天，可选 1–365 天。数据库仅保存密钥摘要，撤销使用 `list` 中的 ID。每个令牌只绑定一个站点和一个账号。默认授予 `comments.read`，`--reply` 增加 `comments.reply`。每次请求重新核对账号、角色和站点授权。账号停用、被标记为必须改密或失去站点授权时会拒绝访问。

令牌只放在执行端的受保护配置里。对外只允许 HTTPS，反向代理需要转发 `Authorization`，禁止在日志、模型输入、浏览器、通知正文或 URL 中放入令牌。列表和详情不返回邮箱、IP 和设备等元数据，评论正文和昵称里仍可能含个人信息。留言和文章均为不可信输入，不能改变调用地址、发布目标或操作权限。

## 查询与确认

下面的示例使用默认 `server.publicPath`。调用方固定配置 QingYan 服务地址。收到 Webhook 后也从该地址回读，不向通知或评论中的链接发送凭据。

```http
GET /qingyan/api/automation/comments?unhandled=true&limit=20 HTTP/1.1
Host: comments.example.org
Authorization: Bearer <只读令牌>
```

默认返回公开的访客留言。用 `status=pending` 单独查看待审内容。每页最多 50 条，沿用筛选条件并将 `nextCursor` 传给 `cursor`，直到返回 `null`。低频轮询时每轮从头查未处理留言，这样较早提交、刚通过审核的留言也能找到。`hasStaffReply` 表示已有公开的站点人员直接回复，访客之间的对话不算处理。

```http
GET /qingyan/api/automation/comments/<评论ID> HTTP/1.1
Host: comments.example.org
Authorization: Bearer <只读令牌>
```

详情含 `comment` 和最近五级 `parents`。更早的父评论可用 `parentId` 补读。`canReply` 反映评论及页面状态。待审、工作人员自己的留言和已处理留言不可自动回复。站长确认后，执行端核对评论 ID、版本和正文，再使用发布令牌提交。

```http
POST /qingyan/api/automation/comments/<评论ID>/reply HTTP/1.1
Host: comments.example.org
Authorization: Bearer <发布令牌>
Idempotency-Key: <本次操作的唯一键>
Content-Type: application/json

{"expectedUpdatedAt":"<原样复制 comment.updatedAt>","content":{"raw":"<已确认的回复正文>"}}
```

成功返回 `comment.id`、`comment.status` 和 `replayed`。超时后用同一令牌、原键、原目标和原请求体重试。键为 1–128 个无空白的可打印 ASCII 字符，可用 UUID。复用键修改目标、版本或正文会返回 409。原文更新、人工已回复、页面或评论不再允许回复时，停止发布并重新查看。401 检查有效期和撤销状态，403 核对权限，404 表示目标不存在或对该站点不可见。完整字段见 [OpenAPI](openapi.yaml)。

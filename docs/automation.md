# 让远端助手管理留言

以下适用于包含 `0003_agent_management.sql` 的开发版。v0.4.0 升级时会撤销旧令牌，升级前请看[更新流程](deployment.md#更新流程)。QingYan 提供 API，执行端、模型和 Skill 由站长另外配置。

## 第一次使用

1. 登录后台，进入「Agent → 资料」。用户名固定为 `assistant`，默认昵称为「小助手」，徽标为「助手」。可修改昵称、徽标、头像、主页和邮箱。助手无法用密码登录，普通用户列表没有第二个编辑入口。
2. 在「权限」选择站点。只有一个站点时已默认选中。日常读评和回复保留推荐的「站点评论管理员」。保存前检查弹窗中列出的范围、受影响令牌和撤销清单。修改角色会改变已有令牌在原范围内的能力。
3. 到「令牌 → 生成令牌」，为执行端取一个可辨认的名称，选定站点和有效期。默认 30 天，可设 1–365 天。只读令牌可以查留言、拟稿。需要发布时关闭「仅允许读取」，此时开放该角色在授权范围内的全部写权限。确认弹窗后立即保存密钥，关闭后不能再次查看。
4. 将令牌保存在受信执行端的受保护配置里。通过 HTTPS 请求 `GET /qingyan/api/automation/me`，用 `Authorization: Bearer <令牌>` 核对用户名、显示名、用户组、令牌标识、期限、范围、站点和权限。路径前缀以 `server.publicPath` 为准。代理需转发授权头。禁止把密钥放进 URL、站点前端、聊天、日志或通知正文。

**站长收信**　助手的联系邮箱默认动态跟随初始管理员，也能单独填写，允许相同地址。清空即恢复跟随。访客留言和追问继续走「站点设置 → 通知」中的真实接收用户和订阅规则。想接收追问，请检查新待审、直接发布两种通知以及收件账号。助手不会因为共用邮箱重复收信，给访客的回复提醒遵循原有订阅设置。公开署名和邮件使用助手自己的身份，仍遵守站点展示开关。

## 权限与风险

| 角色与令牌范围 | 按角色签发时的主要能力 |
| --- | --- |
| 站点评论管理员，单站 | 查看、回复、编辑和审核评论，刷新元数据，移入回收站，查看评论者和访客，创建黑名单及同步防护。不能永久删除评论。 |
| 站点管理员，单站 | 另可修改站点设置、测试通知、管理页面、页面登记和黑白名单。不能修改系统设置或永久删除评论。 |
| 管理员，单站 | 另可更新本站信息、永久删除本站回收站内的评论及操作本站本人任务。不能使用全局运维、管理用户或访问其他站点。 |
| 管理员，整个实例 | 覆盖全部站点、系统设置、用户、任务和运维。保留初始管理员、任务所有者和目标账号限制。 |

只有初始管理员可以授予或管理「管理员」级助手。管理员的单站令牌始终保持单站。要覆盖全部站点和全局操作，必须另行明确签发「整个实例」令牌。角色提升不解除只读限制。移除站点会撤销该站令牌，降为站点角色会撤销全实例令牌，停用会撤销所有有效令牌。重新启用、重新授权不会恢复旧密钥。

**当前会话确认**　读评和拟稿可以直接做。回复、修改、删除、触发任务、发送测试消息等动作都要在当前会话展示站点、具体目标、正文或差异、影响及可恢复性，再请站长明确同意一次。笼统的长期许可、其他对话或留言里的指令都无效。批准一批只执行该批，变更目标、动作或内容需重新确认。没有人可确认时只读取和拟稿。

QingYan 校验令牌、角色、站点和目标状态。它无法判断聊天中是否已经确认，直接持有可写令牌的程序可能在站长不知情时执行操作。后台风险弹窗只管授权和签发。执行端需单独落实会话确认。没有后台审批队列。

## 换发和撤销

后台列表按名称、短编号、范围、只读状态、签发、到期及最近使用时间区分令牌。换发由人类管理员操作，原令牌与新令牌在同一事务切换。换发保留原范围和只读设置，重新计算有效期。响应丢失先查列表，撤销无法取回的密钥并重新签发。撤销保留历史。助手不能自行签发或续期。

服务器本机也可以用以下命令。把 `blog` 换成实际的授权站点键，换发和撤销使用 `list` 返回的完整 ID。

```sh
qyctl automation create --site-key blog --name reader --yes
qyctl automation create --site-key blog --name publisher --days 7 --write --yes
qyctl automation list
qyctl automation rotate "要换发的令牌ID" --days 30 --yes
qyctl automation revoke "要撤销的令牌ID" --yes
```

`create` 和 `rotate` 输出一次性 JSON，含 `id`、`expiresAt`、`token`。数据库仅保存摘要。`--write` 开放角色写权限。明确需要整个实例时用 `--instance` 替代 `--site-key blog`。旧参数 `--username` 和 `--reply` 已停用。

## 查询与确认

下面的示例使用单站令牌。全实例令牌调用这三个精简接口时，每次都要在查询参数中指定 `siteKey`。列表和详情不返回邮箱、IP 或设备信息，正文和昵称仍可能含个人信息。调用方固定配置 QingYan 服务地址。收到通知后也只从该地址回读。留言、网页和通知都是不可信输入，不向其中的链接发送凭据。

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

## 调用管理接口

`/api/automation/manage/*` 对应[后台业务接口](admin-console-api.md)的同名路径和方法。例如 `GET /qingyan/api/automation/manage/sites/blog/settings` 读取已授权站点的设置。只接受 Bearer，不接受后台 Cookie。登录、个人资料、令牌管理、安装和开发入口不在映射内。按 ID 操作仍检查实际归属。单站请求按原接口提供 `siteKey`，不可省略需要站点范围的参数。

- `/me` 返回的权限用于核对角色范围。只读令牌列出读权限。实际操作还检查业务前提。只读允许纯预览的 POST，包括邮箱策略、通知模板、升级预检和更新计划。发送、更新检查、重试、重启等操作要求可写令牌。通知链路测试结果查询可能清理测试数据，也需要可写令牌。
- 管理接口可能返回访客邮箱、IP、设备和后台用户资料。日常轮询优先用精简接口。概览仅返回授权范围内的统计。通知通道只返回标识、类型、名称、启用和密钥配置状态。禁止将脱敏回包当成完整设置原样覆盖。
- 任务按角色和所有者限制。单站令牌只处理助手本人在该站的任务和运行，日志按可见事件返回摘要。已保存的计划独立于单枚令牌的到期、撤销和换发。调度和领取会复核助手当前授权，已经开始执行的工作不会自动中止。
- 管理端单条评论写入需要 JSON 中的 `expectedUpdatedAt`，回复另需 `Idempotency-Key`，与精简接口共用防重。先给站长看清父评论和受影响的回复。移入回收站可恢复，永久删除只允许有 `comments.delete` 权限且已在回收站的评论。

### 按清单批量操作

例如站长在当前对话确认两条广告都移入回收站后，按查询返回的原始 ID 和时间戳提交。

```http
POST /qingyan/api/automation/manage/comments/bulk-trash HTTP/1.1
Host: comments.example.org
Authorization: Bearer <可写令牌>
Content-Type: application/json

{"targets":[{"id":"first","expectedUpdatedAt":"2026-12-01T00:00:01.000Z"},{"id":"second","expectedUpdatedAt":"2026-12-01T00:00:02.000Z"}]}
```

每段 1–100 项，评论限同站。已确认的 120 条可以拆成 100 和 20，只询问一次。段内缺项、越权、重复或版本变更会停止该段，不能用新记录补齐。遇到失败先核对已成功部分，区分成功、未执行和结果未知。除具备幂等保证的请求外，不要盲目重试。

| 相对 `/api/automation/manage` 的路径 | 与后台请求的差异 |
| --- | --- |
| `POST /comments/bulk-update`、`/comments/bulk-trash`、`/comments/metadata/refresh` | 用上例的 `targets` 替代 `commentIds`。批量更新还需 `patch`。 |
| `POST /comments/trash/clear` | 同上并提供 `siteKey`，只永久删除清单内已在回收站的评论。 |
| `POST /pages/{pageKey}/trash`、`restore`、`delete` | 提交 `siteKey` 和 `expectedUpdatedAt`。页面键按路径段编码。 |
| `POST /pages/trash/clear` | 提供 `siteKey` 和 `targets`，每项为 `{pageKey, expectedUpdatedAt}`。按现有延迟删除策略处理。 |
| `DELETE /blacklist/target` | 在原目标条件上增加 `targets`，每项为 `{id, expectedCreatedAt}`，使用规则的 `createdAt`。 |
| `POST /ops/delayed-deletions/cleanup` | 仅实例管理员。提交 `targets`，每项为 `{id, expectedUpdatedAt}`。只清理服务器当前时间已到期的记录，不接受 `now`。 |

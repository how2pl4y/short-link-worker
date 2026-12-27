# Cloudflare Worker 短链生成器

基于 Cloudflare Workers + KV 的轻量短链接服务。支持有效期、访问次数限制，使用 1017K 统一通行证管理用户和管理员的操作权限。

## 功能

- 前台创建：1017K 普通用户组（`user`）和管理员组（`admin`），有效期最长 7 天，访问次数最多 100 次
- 管理后台：1017K 管理员组可查看、创建、编辑和删除短链，管理创建可使用自定义短码和更高限额
- 已分享的短链支持匿名访问
- 最多同时 100 条短链
- 过期或次数用尽后自动删除
- 自动短码为 6 位英文大小写字母或数字
- 可通过 `SHORT_HOST` 配置短链域名

## 部署

### 1. 准备仓库

新建 GitHub 仓库，上传本项目文件。

### 2. 创建 KV

Cloudflare Dashboard → Workers & Pages → KV → Create a namespace，记下 Namespace ID。

### 3. 连接 GitHub 部署

Workers & Pages → Create → Connect to Git，选择仓库：

| 配置项 | 值 |
|--------|-----|
| Project name | `short-link-worker` |
| Production branch | `main` |
| Build command | 留空 |
| Deploy command | `npx wrangler deploy` |

### 4. 绑定 KV

Worker → Settings → Bindings → Add → KV Namespace  
变量名：`LINKS`，选择刚创建的命名空间。

或在 `wrangler.toml` 中填写你的 KV ID 后重新推送。

### 5. 环境变量

Worker → Settings → Variables and Secrets：

| 名称 | 类型 | 必填 | 说明 |
|------|------|------|------|
| `APP_SECRET` | Secret | 是 | 1017K 应用密钥 |
| `TX_SECRET` | Secret | 是 | 独立的事务和 CSRF 密钥 |
| `SHORT_HOST` | Variable | 否 | 短链主机名，如 `https://s.example.com` |

保存后重新部署。

### 6. 访问

- 前台：`https://你的worker.workers.dev`
- 后台：`https://你的worker.workers.dev/admin`

## 配置

`wrangler.toml`：

```toml
name = "short-link-worker"
main = "src/worker.js"
compatibility_date = "2024-09-23"

[[kv_namespaces]]
binding = "LINKS"
id = "YOUR_KV_NAMESPACE_ID_HERE"
```

## 使用

**前台** `/`：登录并属于 `user` 或 `admin` 权限组后，输入链接，选有效期和次数，生成短链。页面先向 `/api/create-ticket` 提交 `url`、`expireDays`（1–7）与 `maxVisits`（1–100），再向 `/api/create` 提交原始 `url` 和返回的 `ticket`。两个接口均校验 1017K 会话、权限组映射的基础创建权限和 CSRF。Worker 生成短期凭证并绑定网址、有效期、访问次数及生成的短码。重复提交同一凭证会使用同一短码。

凭证使用现有 `TX_SECRET` 派生独立加密密钥。有效期及次数由服务端验证，基础与管理创建共用 100 条总量检查，并使用短期 KV 预留记录缓解并发超额。KV 为最终一致性存储，跨地区的并发总量与访问计数无法提供全局原子保证。

**后台** `/admin`：属于 `admin` 权限组的账号可查看、复制、新建（可永久/无次数限制/自定义短码）、编辑和删除全部短链。

## 项目结构

```
.
├── src/worker.js
├── src/link-policy.js
├── src/ui.js
├── src/ui-shared.js
├── wrangler.toml
├── package.json
└── README.md
```

使用 Node.js 22.15 或更新版本运行 `npm test`，在内存模拟 1017K 和 KV 的环境中验证权限组、CSRF、基础创建和管理接口。

## 安全建议

1. 通过 1017K 中心授予应用权限组。
2. 将 `APP_SECRET`、`TX_SECRET` 设为独立的运行时 Secret。
3. 设置 `SHORT_HOST` 为正式域名。



## 1017K 应用授权

- 应用 ID：`short-link`
- 正式地址：https://share.10171017.xyz/
- 回调地址：https://share.10171017.xyz/auth/callback
- 认证中心：https://key.10171017.xyz
- Service Binding：`AUTH` → `1017-key` / `AuthService`

| 路由 | 权限组 | 应用内功能权限与业务校验 |
| --- | --- | --- |
| `GET /`、`GET /signed-out`、`/assets/1017k-ui.js` | 公开 | 首页按有效权限组显示创建和管理入口 |
| 短链跳转 | 公开 | 校验短链存在、有效期和访问次数 |
| `/auth/*` | 由 SDK 管理 | 校验会话、回调事务、CSRF 等认证要求 |
| `POST /api/create-ticket`、`POST /api/create` | `user`、`admin` | `links.create.basic` + CSRF，最长 7 天、最多 100 次访问、总量上限 100 条 |
| `/admin`、`GET /admin/api/link`、`GET /admin/api/list` | `admin` | `links.read`，可查看共享短链 |
| `POST /admin/api/create` | `admin` | `links.create` + CSRF，校验网址、短码、有效期、访问次数和总量 |
| `POST /admin/api/update` | `admin` | `links.update` + CSRF，校验网址、短码、有效期及访问次数 |
| `POST /admin/api/delete` | `admin` | `links.delete` + CSRF，校验短码 |

首页和后台使用同版本 `1017k-ui.js` 的账号组件，支持统一登录、头像、账号菜单和退出登录。退出本应用后访问公开的 `/signed-out` 页面。

后台短链是共享的应用数据。账号身份和授权由中心实时验证，旧密码和旧 Cookie 已退出鉴权流程。

### 在 1017K 管理权限组

中心管理员打开 https://key.10171017.xyz/account/admin ，找到应用标识为 `short-link` 的服务，展开「授予或更新用户权限」，填写实际用户名和标准权限组。标准组的详细权限字段可留空，功能权限由 Worker 内的 `GROUP_PERMISSIONS` 映射。

| 授权对象 | 权限组 | 功能权限（应用端自动映射） |
| --- | --- | --- |
| 访客 | `guest` | 公开页面、短链跳转 |
| 普通用户 | `user` | `links.create.basic` |
| 管理员 | `admin` | `links.create.basic`、`links.read`、`links.create`、`links.update`、`links.delete` |

| 权限 | 允许的操作 |
| --- | --- |
| `links.create.basic` | 在首页创建满足 7 天、100 次限制的短链 |
| `links.read` | 访问后台并查看全部短链（仅 admin） |
| `links.create` | 在后台创建自定义短码、永久或不限次数的短链（仅 admin） |
| `links.update` | 编辑已有短链（仅 admin） |
| `links.delete` | 删除已有短链（仅 admin） |

中心的「应用授权」页面显示账号的权限组。标准组仅需组名，中心返回的详细权限数组为空时，应用仍按组授予对应功能。未登录、无应用授权、显式 `guest` 以及未知组仅能使用公开功能。受保护接口在缺少或过期会话时返回 401，权限不足时返回 403，认证服务不可用时返回 503。

旧 `member` 组应由中心管理员改授标准 `user` 组。旧 `admin` 组在新规范下拥有全部应用管理权限；迁移前应核对已有管理员授权范围。本应用的短链是共享数据，无需以用户名或用户 ID 迁移 KV 记录。匿名访客仍可打开已分享的短链，创建短链需要有效的普通用户或管理员组会话。

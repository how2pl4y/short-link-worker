# Cloudflare Worker 短链生成器

基于 Cloudflare Workers + KV 的轻量短链接服务。支持有效期、访问次数限制，使用 1017K 统一通行证管理用户和管理员的操作权限。

## 功能

- 前台创建：1017K 登录并获得基础创建权限，有效期最长 7 天，访问次数最多 100 次
- 管理后台：应用管理员按授权查看、创建、编辑和删除短链，管理创建可使用自定义短码和更高限额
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

**前台** `/`：登录获得应用权限后，输入链接，选有效期和次数，生成短链。页面先向 `/api/create-ticket` 提交 `url`、`expireDays`（1–7）与 `maxVisits`（1–100），再向 `/api/create` 提交原始 `url` 和返回的 `ticket`。两个接口均校验 1017K 会话、基础创建权限和 CSRF。Worker 生成短期凭证并绑定网址、有效期、访问次数及生成的短码。重复提交同一凭证会使用同一短码。

凭证使用现有 `TX_SECRET` 派生独立加密密钥。有效期及次数由服务端验证，基础与管理创建共用 100 条总量检查，并使用短期 KV 预留记录缓解并发超额。KV 为最终一致性存储，跨地区的并发总量与访问计数无法提供全局原子保证。

**后台** `/admin`：具有 `admin` 应用角色和 `links.read` 权限的账号可查看完整短链接、复制。新建（可永久/无次数限制/自定义短码）、编辑、删除分别需要对应权限。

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

## 安全建议

1. 通过 1017K 中心授予应用角色与权限。
2. 将 `APP_SECRET`、`TX_SECRET` 设为独立的运行时 Secret。
3. 设置 `SHORT_HOST` 为正式域名。



## 1017K 应用授权

- 应用 ID：`short-link`
- 正式地址：https://share.10171017.xyz/
- 回调地址：https://share.10171017.xyz/auth/callback
- 认证中心：https://key.10171017.xyz
- Service Binding：`AUTH` → `1017-key` / `AuthService`

| 路由 | 角色 | 权限 |
| --- | --- | --- |
| `/`、短链跳转 | 公开 | 首页按账号权限显示创建入口，短链访问按原有业务限制 |
| `POST /api/create-ticket`、`POST /api/create` | member / user / admin | links.create.basic + CSRF（最长 7 天、最多 100 次） |
| `/admin`、`GET /admin/api/link`、`GET /admin/api/list` | admin | links.read |
| `POST /admin/api/create` | admin | links.create + CSRF |
| `POST /admin/api/update` | admin | links.update + CSRF |
| `POST /admin/api/delete` | admin | links.delete + CSRF |

首页和后台使用同版本 `1017k-ui.js` 的账号组件，支持统一登录、头像、账号菜单和退出登录。退出本应用后访问公开的 `/signed-out` 页面。

后台短链是共享的应用数据。账号身份和授权由中心实时验证，旧密码和旧 Cookie 已退出鉴权流程。

### 在 1017K 分别授权用户和管理员

中心管理员打开 https://key.10171017.xyz/account/admin ，找到应用标识为 `short-link` 的服务，展开「授予或更新用户权限」。填写实际用户名、应用角色与权限字符串（逗号分隔，不加空格）。

| 授权对象 | 应用角色 | 应用权限 |
| --- | --- | --- |
| 普通用户 | `member`（也支持 `user`） | `links.create.basic` |
| 只读管理员 | `admin` | `links.read` |
| 完整权限管理员 | `admin` | `links.create.basic,links.read,links.create,links.update,links.delete` |

| 权限 | 允许的操作 |
| --- | --- |
| `links.create.basic` | 在首页创建满足 7 天、100 次限制的短链 |
| `links.read` | 访问后台并查看全部短链（仅 admin） |
| `links.create` | 在后台创建自定义短码、永久或不限次数的短链（仅 admin） |
| `links.update` | 编辑已有短链（仅 admin） |
| `links.delete` | 删除已有短链（仅 admin） |

中心的「应用授权」页面会显示实际授予的权限。显示「权限 · 无」表示该账号的应用权限列表为空，需要在中心重新授权。角色本身不自动授予权限。更新授权时填写账号所需的全部权限，因为中心会替换该账号在本应用的原权限列表。

升级前请为需要使用首页创建功能的已有账号补授 `links.create.basic`。已经授予的四项后台权限继续有效。匿名访客仍可打开已分享的短链，创建短链需要登录并获得基础创建权限。

# Cloudflare Worker 短链生成器

基于 Cloudflare Workers + KV 的轻量短链接服务。支持有效期、访问次数限制，带 1017K 统一通行证保护的管理后台。

## 功能

- 前台创建：有效期最长 7 天，访问次数最多 100 次
- 管理后台：1017K 登录，可无视前台限制创建/编辑/删除
- 最多同时 100 条短链
- 过期或次数用尽后自动删除
- 短码为 3 位英文大小写 + 数字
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

**前台** `/`：输入链接，选有效期和次数，生成短链。

**后台** `/admin`：登录后可查看完整短链接、复制、新建（可永久/无次数限制/自定义短码）、编辑、删除。

## 项目结构

```
.
├── src/worker.js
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
| `/`、`/api/create`、短链跳转 | 公开 | 原有业务限制 |
| `/admin`、`GET /admin/api/link` | admin | links.read |
| `POST /admin/api/create` | admin | links.create + CSRF |
| `POST /admin/api/update` | admin | links.update + CSRF |
| `POST /admin/api/delete` | admin | links.delete + CSRF |

首页和后台使用同版本 `1017k-ui.js` 的账号组件，支持统一登录、头像、账号菜单和退出登录。退出本应用后访问公开的 `/signed-out` 页面。

后台短链是共享的应用数据。账号身份和授权由中心实时验证，旧密码和旧 Cookie 已退出鉴权流程。

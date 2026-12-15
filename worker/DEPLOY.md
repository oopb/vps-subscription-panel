# Cloudflare Workers 部署说明

这个目录是 TypeScript 版订阅面板，使用 Cloudflare Worker + D1。

## 功能结构

- 前端位于 `web/`，通过 Workers Static Assets 分发，不需要独立 Pages 或前端构建。
- D1 保存用户、登录会话、展示文字、展示表格及首页订阅链接前缀。
- `ADMIN_USERNAME` 和 `ADMIN_PASSWORD` 只用于首次创建管理员：当 D1 里没有任何用户时，首次登录请求会自动创建第一个管理员。
- 订阅链接生成规则：如果前缀里包含 `{username}`，会替换成用户的订阅用户名；否则使用 `前缀 + 订阅用户名`。

## 1. 安装依赖

```bash
cd worker
npm install
```

## 2. 登录 Cloudflare

```bash
npx wrangler login
```

## 3. 创建 D1 数据库

```bash
npx wrangler d1 create vps_subscription_db
```

命令会输出类似：

```toml
[[d1_databases]]
binding = "DB"
database_name = "vps_subscription_db"
database_id = "xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx"
```

把输出里的 `database_id` 填到 `wrangler.toml`，替换：

```toml
database_id = "REPLACE_WITH_YOUR_D1_DATABASE_ID"
```

## 4. 配置首次管理员

有两种方式，二选一即可。

### 方式 A：用 Cloudflare Secret 自动创建

远程环境用 Wrangler Secrets：

```bash
npx wrangler secret put ADMIN_USERNAME
npx wrangler secret put ADMIN_PASSWORD
```

建议首次登录后立刻在后台修改管理员密码。D1 已经有管理员后，这两个 Secret 不会再覆盖现有账号；确认账号可用后，也可以在 Cloudflare 控制台删除或轮换 `ADMIN_PASSWORD`。

### 方式 B：直接写入 D1 管理员账号

如果不想配置 `ADMIN_USERNAME` / `ADMIN_PASSWORD`，可以本地生成管理员 SQL：

```bash
npm run admin:sql -- admin your-strong-password
```

把输出的 SQL 复制到 Cloudflare D1 Console 执行。密码会以 PBKDF2-SHA256 加盐哈希写入 `users.password_hash`，不是明文；迭代次数使用 Cloudflare Workers WebCrypto 支持的 `100000`。

本地开发可以复制示例：

```bash
copy .dev.vars.example .dev.vars
```

然后编辑 `.dev.vars`。这个文件已被 `.gitignore` 忽略。

## 5. 执行数据库迁移

本地：

```bash
npm run db:migrate:local
```

远程：

```bash
npm run db:migrate
```

迁移会创建这些表：

- `users`：用户和管理员账号
- `sessions`：登录会话
- `settings`：展示文字、展示表格、首页订阅链接前缀

## 6. 本地运行

```bash
npm run dev
```

打开：

```text
http://127.0.0.1:8787
```

如果使用本仓库附带的本地测试 `.dev.vars`，默认账号是：

```text
admin / admin123456
```

## 7. 部署

```bash
npm run deploy
```

部署成功后，Wrangler 会输出 `workers.dev` 地址。也可以在 Cloudflare 控制台给这个 Worker 绑定自定义域名。

## 8. 后台配置顺序

1. 管理员登录后，在“用户管理”创建或修改用户。
2. 进入“展示内容 → 主页按钮”，填写订阅链接前缀。
3. 编辑节点说明和表格后保存。
4. 普通用户登录后，首页固定显示一个“订阅链接”入口。

旧生成接口、IPv6 映射管理、旧订阅前缀管理、二维码和模板已删除。仅保留首页订阅链接前缀及当前面板功能。

## 9. 订阅前缀示例

直接拼接：

```text
https://example.com/sub/
```

用户订阅用户名是 `alice` 时，最终请求：

```text
https://example.com/sub/alice
```

占位符：

```text
https://example.com/api/sub?user={username}
```

用户订阅用户名是 `alice` 时，最终请求：

```text
https://example.com/api/sub?user=alice
```

## 10. 旧功能清理

不再提供旧版 YAML 生成、二维码或 IPv6 扩展接口。

## 11. 已部署用户的无损升级

不要重新创建 D1、不要删除表、不要重新执行初始化 SQL。保留现有 Wrangler 中的数据库绑定 DB、database_id、Worker 名称、域名及 Secrets。

在原有仓库升级后，从 worker 目录执行：

```bash
npm ci
npm run typecheck
npm run check:frontend
npm test
npm run check:deploy
npm run deploy
````

升级无需执行数据库迁移即可使用。建议部署前在 D1 控制台确认 Time Travel 恢复点，或者导出备份到受保护的本地路径。备份可能含密码哈希、会话与订阅配置，不得上传 GitHub。

若使用 Cloudflare Git 集成，根目录保持 worker，部署命令保持 npm run deploy（或 npx wrangler deploy）。新版使用 wrangler.toml 的 [assets] 配置，不能仅复制 index.ts 到在线编辑器而遗漏 web/。

部署后确认原账户可登录、首页仅有订阅链接按钮、订阅链接前缀与原值相同、节点展示和用户管理正常。若尚未执行下方可选清理迁移，回滚 Worker 版本即可。动态接口仍为 no-store，静态资源由 Cloudflare 分发。

## 12. 可选：彻底删除旧功能数据库记录

新版代码不读取旧表和开关。确认不再需要旧版生成 API、已备份 D1 后，可执行 `npm run db:migrate` 应用 0002_remove_legacy.sql。该迁移仅删除旧 subscription_prefixes 表及四个弃用 settings 项，保留 users、sessions、节点说明、表格和首页订阅前缀。执行前确认备份；迁移后回滚旧 Worker 需要同时恢复旧数据。正常部署不自动执行此迁移。

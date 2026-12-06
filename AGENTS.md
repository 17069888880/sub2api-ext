# sub2api-ext 项目约定

这是 sub2api 网关（`17069888880/sub2api`，线上 `max20.cc`）的二开管理后台，单独部署在 Cloudflare Worker 上（`ext.max20.cc`）。开始前先读 `CONTRACT.md`（接口约定）和 `README.md`。

## 边界

- **不碰网关的数据库和代码。** 网关数据只通过网关的 HTTP 管理接口读写，使用网关后台创建的管理员 API 密钥（Worker 密钥 `GATEWAY_ADMIN_KEY`）。需要网关改代码时，到网关的 fork 仓库里改。
- **这把密钥是"完全访问"权限。** 网关的小权限密钥调不了 OAuth 授权接口，所以所有者选择用一把完全访问的密钥，并在 `wrangler.jsonc` 里用 `ADMIN_KEY_FULL_ACCESS` 标明。它等同网关管理员，只能在 Worker 里用固定的接口路径调用，不能出现在日志、返回内容和浏览器里；新增对网关的写操作前先征得所有者同意。
- **唯一的写操作是"添加账号"。** 管理员和被允许的成员可以通过网关原有的 OAuth 接口授权添加 Anthropic 账号（`src/oauth.ts`）：令牌、授权码只在 Worker 和网关之间传递，新账号的分组、并发等设置照抄管理员指定的"参照账号"。
- **代理不照抄。** 新账号的代理由添加的人在弹窗里自己填写（或明确选择不使用代理），Worker 在网关上查找或新建这条代理后只保存它的编号。多个账号共用同一个代理正是所有者要避免的，不要改回从参照账号复制。代理密码不落库、不进日志。生成授权链接前，Worker 会让网关测试这条代理，测试不通过就不生成链接，并把刚建的代理记录删掉。
- **复用网关的账号密码。** 登录时把账号密码转交给网关验证，本服务只签发自己的会话 Cookie，不保存密码，也不把网关的令牌发给浏览器。
- **脱敏在服务器端完成。** 成员看到的名称、邮箱必须先在 Worker 里脱敏再返回，浏览器拿不到原始值。
- 本服务自己的数据（成员、分配关系、授权流程记录、审计日志）只存在 D1 `sub2api-ext`。
- D1 里还存着一份账号列表快照（表 `snapshots`，含未脱敏的账号名称和邮箱，不含任何令牌）。页面先显示快照，再在后台向网关刷新，这样网关慢的时候页面也能立刻打开。

## 部署

- **唯一的上线方式是推送到 `main`。** `.github/workflows/deploy.yml` 会跑检查、执行 D1 迁移、部署 Worker，并把 GitHub 里设置的 Worker 密钥同步过去。
- **不要连接 Cloudflare Workers Builds 或其他 Git 集成；不要手动运行 `wrangler deploy`。**
- **推送 `main` 就等于上线。** 没做完的改动放在分支上，通过 Pull Request 合并（会跑 CI）。
- Cloudflare 令牌只放在 GitHub 仓库密钥 `CLOUDFLARE_API_TOKEN` 里；`GATEWAY_ADMIN_KEY`、`SESSION_SECRET`（以及可选的 `GATEWAY_OAUTH_KEY`）也作为 GitHub 仓库密钥保存，部署时同步到 Worker。
- 改动这套流程之前，先征得仓库所有者同意。

## 检查

- `npm run check`、`npm test`。测试使用假网关和内存数据库，不访问真实服务。

# 隔离联调（P6）

本指南只针对与现网分离的私有测试数据或本项目生成的合成图片。不要绑定自定义域名，不套用正式 KV、CNB 仓库、备用站点、生产密码或密钥，默认关闭永久链接写入。

## 首次准备（需要对资源的授权）

1. **CNB**：建立或选中专用测试仓库（建议名称以 `-staging` 结尾），确认访问权限、对象存储额度和测试图片读写能力。不要用已存在的正式图片仓库作为测试桶。创建只对该仓库授予所需资产权限的凭据，在控制台配置，不在聊天、命令参数或 Git 中复制。允许上传之后仅用自己生成的一张小 PNG。
2. **EdgeOne Makers**：新建或选一个独立的免费预览项目，项目名建议 `assets-staging-demo`。只使用平台分配的临时 `.edgeone.app` 或 `.edgeone.run` 地址。先看当前账户剩余额度；如果页面要求购买、升级、开启计费或绑定正式域名，停止。当前 GitHub 仓库是公开的；在没有确认 Git 导入和分支触发条件前，不用推送代码来触发预览。
3. **KV 绑定**：在 [Makers KV 存储](https://pages.edgeone.ai/document/kv-storage)创建独立命名空间（例如 `isolated_image_records`），只绑定上述测试项目；变量名必须为 `IMG_RECORDS_KV`。命名空间仅使用字母、数字和下划线；命名空间名称与绑定变量是两件事，勿把正式命名空间绑定到新项目。KV 绑定是控制台资源，不能用普通字符串环境变量代替。应用同时依赖上游的 Blob 限流，保持原样，不借用生产项目仅为让本地 CLI 启动。
4. **预览环境变量**：参考 `.env.example`，用测试预览域设置 `BASE_IMG_URL`，测试仓库设置 `SLUG_IMG`，启用独立的测试登录密码。三个备份相关凭据使用独立高熵值，留在正式凭据管理位置；登记密钥匹配 Node 和 Edge，备份同步密钥匹配 Edge 和专用工作器，备用回源密钥匹配 Edge 和专用 HTTPS 源。初始 `PUBLIC_IMAGE_LINKS=0` 和 `BACKUP_WORKER_JOBS=0`。
5. **备用源**：尚无获授权的独立 HTTPS 站点时保持未配置，不借用正式 Nginx。用本地的独立合成副本和 Python 临时目录先验故障、恢复与拒绝路径。真实源须在后续获授权的独立虚拟主机部署，并核对未授权 403、已授权同一字节、管理 CLI 不对外开放。

## 可复跑检查

- 本地：`corepack pnpm install --frozen-lockfile`、`corepack pnpm run build-only`、`node scripts/local-disaster-drill.mjs`。正常不调用公网；测试只开环回、走实际业务入口。
- 官方 CLI：`edgeone validate` 只验证配置。已安装的 CLI 在本仓库未绑定时，`edgeone makers dev --skip-env-sync --skip-ai-gateway-sync` 因上游 Blob 限流依赖要求预览项目绑定；不要用 `--name` 猜测或借用现网项目。当前本地生成的通用路由文件不能证明云端函数打包成功，也不应随源码提交。
- 经明确批准选定测试项目后，用 Makers 的 Preview 而不是 Production 模式；[官方直接上传说明](https://pages.edgeone.ai/document/direct-upload)要求成品，不能把源码 ZIP 或仅含静态页面的 `dist` 当全站发布包。保留源仓库兼容命名，需在已绑定的预览上确认 `node-functions` 兼容层、Edge 路由和 SPA 回退；若打包器只识别新目录结构，在隔离构建目录转换并重验，不能绕过限流或裁掉现有路由。
- 获得已确认的预览域后运行：

      node scripts/staging-preflight.mjs https://assets-staging-demo.edgeone.app/ assets-staging-demo.edgeone.app

  用实际平台分配的精确测试主机替换两处；中国大陆带签名的访问链接应留在受控会话，勿把签名 URL 填入命令或日志；此工具不带凭据、不跟随跳转、不接受自定义域名、不改远端，12 项检查验证首页、管理页深链、Node 登录开关、未授权的三类 Edge 接口和 `i/t/o` 对不存在的固定测试 ID 有正确响应。通过只表示路由、登录门禁和 KV 读通，**不表示实际上传、配额、计费、真实备用或公网生产回滚通过**。
- 前项通过后才开启测试永久链接写入，用同一合成图逐项验：网页/PicGo → 登记 → 同 ID 主图/缩略图/原图 → 真实独立备份确认 → 单图主源丢失/人为中止模拟 → 冷缓存读备源且摘要一致 → 主源恢复，再更新回自动。只影响测试资源；没有可逆的测试故障开关或已核验备用时，保留该步骤为未验。
- 回滚演练：保留前一个具备 `/i` 等永久链接能力的预览版本/绑定。先关新写，按相同的公开测试 URL 各验证一张老图和新图；不要退到无法解析已经发布的新 URL 的版本。若有失败，停在预览，不切正式域名。
## 私有 CNB 主存储

本地已实测：专用私仓里的同一张 70 字节合成 PNG，匿名网站下载返回 404；通过 [CNB 官方 OpenAPI](https://docs.cnb.cool/zh/develops/openapi.html) 的 GET /{repo}/-/imgs/{imgPath} 使用该仓只读授权返回 200，内容 SHA-256 完全一致。CNB 会返回不透明对象路径，不保证保留应用上传文件名。

既有安装默认保留原行为。只在无旧链的新专用私仓同时为 Node 与 Edge 设置 CNB_ASSET_READ_MODE=private-api。CNB_READ_TOKEN 仅放 Edge 和私有备份工作器的安全环境变量，用独立、短期且只允许该仓 repo-code:r 的凭据；不要把现有个人 OAuth 会话、上传用令牌或平台登录 Cookie 搬上运行时。备份工作器的 IMGBED_CNB_SLUG 设置同一个精确仓库路径。Edge/备份只把只读鉴权发往 api.cnb.cool 的固定路径，不跟随带凭据跳转；401、403 和可能掩盖权限不足的 404 不切备源。默认已明确校验过的网络/服务故障才允许切备；客户端永远不见仓库读取凭据或回源 URL。非登记的旧代理、裸路径删除和 CNB 孤儿扫描在该专用私仓模式关闭；其他默认安装的旧链和 S3 不改。

官方 CLI 已在本地读取并初始化专用 KV 绑定；云端独立探针以明确 Preview 创建，控制面确认未用于生产。签名预览交换后静态页返回 200，Edge 探针返回 545，未写测试 KV 数据。不能把资源已绑定、构建或静态预览等同 Edge 读写或应用端到端验收。

## 直传产物安全检查（本地）

正式直传或隔离 Preview 上传前，对**最后要上传的已编译产物目录**运行：

    node scripts/check-deploy-artifact.mjs .edgeone

护栏失败就停止上传。它不读取 dotenv 文件内容，不打印凭据值；已知的 CNB、会话和备份相关变量一旦作为非空字面值进入编译产物（包括可读源码映射），就会被阻止。该检查不是通用秘密扫描，仍然不要把真实凭据拉到本地或传给客户端。可运行 `node --test scripts/check-deploy-artifact.test.mjs` 独立复验。

只读固定路径样本的验收仍由 平台控制台中的对应隔离部署记录 单独记录，不能由构建护栏替代。

## Optional private-CNB Cloud transport (local integration)

The default direct private mode is unchanged. The optional `CNB_PRIVATE_ORIGIN_TRANSPORT=cloud` mode applies only to `private-api` and requires an explicitly pinned canonical HTTPS application origin plus a separately approved CNB repository. Use Cloud runtime-only variables for the scope-limited CNB read token and separate random 32-byte lookup secret, encoded as lowercase hex. Edge gets the SHA-256 fingerprint of that 64-character text, not the secret. Never put raw values in build artifacts, command arguments or logs; both keys are checked by the artifact guard. Keep configuration isolated to the authorised stage while evaluating it.

Cloud accepts only canonical app image paths. It verifies that the resource is public and current through the protected Edge KV lookup before and after reading bounded, digest-verified image bytes. No redirects, client-provided repo/origin, or provider locations in responses. An authority error, private/deleted image, or CNB 404 cannot reach the backup. Genuine source availability or integrity errors may fall back only to an acknowledged same-digest copy. CDN/client URLs, ETags and rollback remain unchanged. KV is still eventually consistent; checks cannot revoke already-cached client bytes or guarantee global instant propagation. Do not enable before confirming the cross-function HTTP path, scoped runtime secret setup, private-source read, synthetic upload/one-object cleanup and proof of real backup on the isolated stage. The stable Preview origin for this feature and platform limits require independent verification.

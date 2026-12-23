# 自有服务器部署，EdgeOne 仅提供加速

生产程序不使用 Vite 开发服务器、Makers KV/Blob 或 S3 模拟器。独立 Node 进程挂载已有 Express API、同一套图片和记录路由，以 SQLite WAL 存图床记录。CNB 图片仓、站点原有域名、历史图片地址及 PicGo 协议不变。当前托管版仍保留。本方案只支持单实例写数据库，不允许多个 Node 进程或两套应用向同一正式目录同时写。

## 构建和启动

用 Node 22.12 或以上的 Node 22、实际安全更新的 Linux 和锁文件构建：

    corepack pnpm install --frozen-lockfile
    corepack pnpm run build:standalone
    node --test ops/server/server.test.mjs

部署夹带本次提交的明确产物：dist、dist-server、functions、ops/server/server.mjs、ops/server/kv.mjs、package.json、pnpm-lock.yaml、pnpm-workspace.yaml。依赖用锁文件安装运行时子集。配置通过系统服务的外部 EnvironmentFile 读取，不从站点根目录读取 dotenv。配置、SQLite、备份、私有日志和测试样本禁止放进产物。同步时保留 functions 的子目录结构。

    corepack pnpm install --prod --frozen-lockfile
    node ops/server/server.mjs

服务器仅监听 127.0.0.1；运维使用独立用户、目录、端口和 HTTPS vhost。用 ops/server 下的模板检查 systemd、Nginx/宝塔反代，再绑定批准的专用站点。不使用现有应用的端口或修改其他站点。真实密码放 0600 配置，环境变量样例里的占位值无效。若 Nginx 与 EdgeOne 之间变更真实客户端识别，使用平台最新可信回源地址清单；不能直接信任终端发来的转发头。服务启动后先走回环 /healthz，再走相同虚拟主机的 HTTPS /healthz。私有 API、记录、健康、登录、未知路径及可撤回图片遵循源站缓存策略；只给指纹化静态资源启用长缓存，不为所有路径配置忽略源站头的全局规则。

## 隔离验证

只有新建隔离目录时显式打开 IMGBED_ALLOW_EMPTY_CATALOG。初始化后移除。接入隔离 CNB 图片仓和独立备源，使用单独凭据。先对 Web/PicGo 各上传唯一合成图，逐一核对完整链接和相同字节；验证重启、撤回/恢复、真实主源受控故障/切换与回切、权限失败、匿名缓存及只清理本次对象。开发机器和 CI 仅用受控 CNB/备用源替身，另有环回真实 Python 备份 SQLite 演练，不等同于云端试运行。

## 从现网迁移或回滚

1. 明确旧域名/源站、现有数据权威来源、图床存储类型和权限，确认有可回退旧版本。在任何改动前做一致性目录备份、旧源站配置备份和历史链接抽样。Makers 的后台 CSV/分页管理导出不是完整 KV；还要保留原图、缩略图、撤回状态、备份确认、站点设置以及需要的存储配置。若没有完整访问或旧链接无法逐类证明，不得从空库接管正式域名。
2. 在隔离实例导入与读回，核对永久/旧代理 URL、权限、完整字节和摘要；备份服务器上的文件、副本元数据和授权仍单独管理，参见 ops/backup。SQLite 活库使用 SQLite 在线备份接口，不直接复制活跃数据库文件而忽略 WAL。把轮换前应用和一致性快照复制到受限备份位置，执行试恢复。
3. 排空写入后再做最终同步、抽样和受控切换。记录切换前后提交、构建、站点证书和回源设置。切换后先证实上传、历史链接、撤回与恢复，再解除写入暂停。不要同时保留两个接受写入的主服务。
4. 切换检查失败时暂停写入，把域名/回源或 release 指针恢复到旧服务，保留新数据库与日志。切换侧已经接收写入时不能直接还原旧快照并丢弃新数据：先保全并以批准流程合并增量。用相同典型 URL 和证书复测，确认后才恢复写入。

这里提供可部署的入口及运维模板，不自动改 DNS、证书、正式站点或任何图片仓，也不声称现网切换已经完成。

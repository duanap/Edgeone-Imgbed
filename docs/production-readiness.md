# 图床验证、部署与回滚

## 已核实和未核实

- MIT 上游基线：1.7.0，Commit 81375c9166aafd275a933db818e1745368b34578。保留 /api/img/ 历史访问、既有 S3 桶、原上传结果格式及数据。新增永久链接默认关闭。
- [CNB 社区版定价](https://docs.cnb.cool/zh/pricing.html)单列 100 GiB 对象存储额度；它不是本账户额度实测，也不是公开图床外链许可。匿名探测不能证明仓库不存在或已验证上传权限。不要开通预算或付费结算。
- [EdgeOne Makers KV](https://pages.edgeone.ai/document/kv-storage)是 Edge Functions 小型最终一致索引，不等同于 [Blob](https://pages.edgeone.ai/document/storage-overview)。[Free 套餐](https://pages.edgeone.ai/document/billing-plan-comparison)列出 Cloud Functions 5 GB 数据传输；新增永久图片正文不走 Node Functions，现有旧图片依原路径访问。
- [Edge Functions 文档](https://pages.edgeone.ai/document/edge-functions)支持多层动态路由、GET/HEAD、Cache API 和 KV。实际平台必须验证新目录与原函数目录的打包优先级、SPA 回退、实际 cache binding 和请求计量。不能从本地模拟推断免费配额、真实网络耗时、源站负载或 SLA。
- 拟用主、备域名都已解析并且有 HTTPS 网页响应，未确定各归属。不能认定空闲、覆盖已有绑定或既有站点。未改 DNS、证书、Nginx、云项目或生产服务。

## 本地验证

使用 Node 22、锁定的 pnpm 和 Python 3.10 以上：

    corepack pnpm install --frozen-lockfile
    corepack pnpm run type-check
    corepack pnpm run type-check:node
    corepack pnpm test --maxWorkers=1
    corepack pnpm run build-only
    python -m unittest discover -s ops/backup -p test_*.py
    node scripts/local-disaster-drill.mjs

最后一条开环回端口，调用真实 Express 上传接口和 Edge 入口；KV、CNB 及备用均为模拟。开发可以沿用 pnpm dev:api 和 pnpm dev，按 .env.example 配置。将样例文件复制到忽略的本地环境文件，实际密钥不要放到仓库。

## 隔离环境和生产门槛

1. 用隔离项目、数据和 KV，确认 /i、/t、/o、/image-records 与已有 /api/ 并存，图片正文不经过 Cloud Functions；比较控制台正常、Cache API 命中、主故障和恢复流量指标。CDN 外层缓存与程序 Cache API 分开验。
2. 在 Node 和 Edge 配置同一份登记密钥 IMAGE_REGISTRY_SECRET；在 Edge 和备份工具配置同一份 BACKUP_SYNC_SECRET；在 Edge 和新的专用备用 Nginx 站点配置 BACKUP_ORIGIN_SECRET。三个密钥均使用不同的独立高熵值，禁止日志或 Git 落密。生产管理权限须先启用。
3. 检查真实 CNB 返回路径、保留 imgbed-managed- 前缀的能力、5 MiB 单图和主/缩略/原图组合请求上限。备份工具仅按允许列表访问 HTTPS，跳转不会携带认证。私有专用仓使用已核定的官方 CNB 只读 API；真实 Edge/工作器凭据未配置并通过隔离验收前，不开启写入或公网发布。旧记录不自动迁移。
4. 需要账户权限、真实测试图、两域名归属、备用服务器 SSH、正式绑定与上线指令。临时目录不开公网、不接其他业务 Nginx 全局配置。仅在账户额度和平台使用条款验证后开启 PUBLIC_IMAGE_LINKS=1。
5. P6 隔离准备已开始，详情见本地验收记录；没有真实上传，资源与限额尚未实测，未绑定正式资源或修改 DNS。上生产前核验源站 HTTPS 和 EdgeOne 对外 HTTPS，且验证切换/回滚保持旧、新两类链接。

## 备份和恢复

- ops/backup 内提供 Python/SQLite 工具、独立 Nginx location 和 systemd 模板；不需要 Docker 或常驻备份后端。用专用低权限账户和已创建的数据目录，不把 SQLite 或快照暴露给 Nginx。
- sync 定时增量分页、reconcile 全量对账、snapshot 导出元数据。对象经长度与 SHA-256 校验后才原子替换，回报失败不重复下载已验证文件。SQLite 排他锁防止两个同类任务同时执行。配置容量预算、最低磁盘余量与限速；若容量不足不删除历史数据。
- 默认只允许 cnb.cool 后缀；实测后仅补已验证的 CNB/CDN 主机。不接收图床访客指定的回源 URL。备用只对受保护的 Edge 请求开放，私有 include 使用确切 Bearer 匹配，不匹配返回 403。验证运行账号的文件访问权限，不放开整个目录树。
- 只有清单明确删除才从对外目录移动到隔离区。源故障、404、空清单或索引丢失都不会删除备用。保留删除标记防止同一永久链接复活；不自动实施永久清理。
- 用 verify 对比副本完整性；extract --asset 路径 --output 新路径 提取核验副本且不覆盖现有文件。临时数据的模拟导出不是实服务器 SQL 恢复。可离线生成历史映射及索引恢复计划，自动换新 CNB 对象后重新绑定、历史映射迁移和恢复正式 KV 尚未接生产，需先审核授权、数据和覆盖策略。监控并保留快照，无实测负载前仅将模板参数视为初值。

离线生成计划（只写新报告文件，不联网、不会改原链接或 KV）：

    python ops/backup/recovery_plan.py legacy OLD_EXPORT.json legacy-plan.json
    python ops/backup/recovery_plan.py snapshot SNAPSHOT.json reviewed-index-plan.json --root BACKUP_ROOT

旧 URL 仍走原路由；计划只标记待对账项和保留删除标记。快照计划只接受真实磁盘长度与摘要一致的副本；删除、私有、缺文件或损坏记录不能标成公开。隔离演练可验证确切新索引键丢失 → 受认证重新导入同 ID → 原 URL 恢复；生产不得直接执行计划。

## 故障切换边界

访问每次先验证权威公开状态，再查基于规范路径和摘要的内部缓存。合法主源故障时，只读取已确认的备份，回复没有源站跳转。上游 401/403 不走备用。备用图片内部缓存短于主图；公开回复要求复验，仍必须实测平台外层是否绕过逻辑。最终一致的 KV、外部缓存、访客已保存的图片不承诺即时撤销。当前未声明无损任意并发写入：同进程合并重复请求，KV 跨边缘没有强一致 CAS，真实隔离对账仍是上线门禁。

若部署失败，先关新写入和新发布；若已写出永久链接，保留能接住新 URL 的版本和 KV，不能直接回仅识别 /api/img 的旧应用。切换备源前验证精确对象及校验，恢复后再回主源。未经授权不切换 DNS 或正式站。
后台的同步批次和副本检验使用经认证的定时工作器轮询，正式环境先保持关闭。浏览器仅能登记批准的两种作业或导出脱密索引，不能指定脚本、任意 URL 或恢复到正式存储。恢复仍走已核验、独立的命令行提取与隔离演练，不直接从后台写 CNB。
先按 [P6 隔离联调说明](staging.md) 验证指定 Preview；未通过隔离预检，不接入正式域名、真实仓库或正式备用源。Edge 上的主源和备源在写内部缓存前验证登记的完整 SHA-256；缓存命名空间已更新，旧的未验证版本不会被复用。

# 腾讯云备用源运维提要

此目录提供待审核模板，不执行安装、重启、域名绑定或数据清理。先用非生产域名、独立目录和一次性测试图跑完恢复，再申请上线。

- 建立专用系统用户，目录示例 /srv/imgbed-backup。images 供专用 Nginx 只读；quarantine、snapshots 和 SQLite 不对外暴露。
- 用 0600 配置保存 backup.env；在 Edge 和服务器只配这次任务的 BACKUP_SYNC_SECRET，图片回源另用不同密钥。启用定时任务前先运行 sync，检查退出状态、磁盘、镜像内容、图片摘要和真实回报。
- origin.nginx.example 放在新站点的 TLS 虚拟主机下。authorize-origin.conf 里设置不匹配 Authorization 即 return 403，例如在专用 location 内以 if ($http_authorization != "Bearer REPLACE_WITH_ORIGIN_SECRET") { return 403; } 做固定值拒绝。将实际文件和配置保留为运维私有，不提交真实值。请用配置检查和已认证/未认证对照验证权限，并确认 Nginx /backup/ 永远不能进入 quarantine 或快照。
- sync/reconcile 可以手动调用；verify 检查本地副本；snapshot 落独立的元数据快照；extract 仅输出已验证副本，不覆盖文件、不写生产桶。恢复流程须核对原路径、摘要、元数据、删除状态及权限，再进隔离环境验收。
- 停用时先停专用 timer 与服务并移除新增的站点路由，保留备份根、SQL 和快照。不要删除整个 Nginx 配置、其他项目或手工清空备份。每日快照保留期和 7 日完整性检查可独立由运维规划，模板不自动删除历史数据。
## 后台请求和恢复

确认专用定时任务每五分钟正常完成后，才同时启用 Edge 的 BACKUP_WORKER_JOBS=1 和备份程序的 IMGBED_BACKUP_JOBS=1。未配置或超过 20 分钟不见工作器心跳，后台不允许提交。后台显示等待、运行、完成或有异常；正常同步只是一批增量，不代表全部备份完成。部署约束是单一专用定时工作器和 KV 渐进一致，不能将它用作分布式事务队列。

永久链接元数据可在已登录后台分页导出。它不执行导入，不替代服务器上的 SQLite/快照。单张恢复执行 extract 到新文件，比较 SHA-256 和 MIME，在隔离环境按已确认的原存储位置恢复，禁止覆盖用户现有文件或发布私有/删除项。索引恢复用 recovery_plan.py snapshot 输入 避免覆盖的输出 --root 独立备份根，先生成候选而不是直接写远端。真实仓库的旧链迁移须先取得授权数据清单，并确认已存在项与期望映射；用 recovery_plan.py legacy 做只读盘点，不请求 CNB、不改 Markdown、不上传。

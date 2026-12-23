# 隔离 CI 与迁移检查

CNB 的 main 推送运行锁定依赖安装、完整依赖审计、ESLint、前后端类型检查、JS 与 Python 单元测试、站点构建、产物检查和三种环回灾备演练。不读取真实凭据，不部署，也不向真实 CNB 图片仓库写数据。

演练分别覆盖默认模式、私仓直读和可选 Cloud 私仓来源；合成 Web/PicGo 请求使用临时目录、真实 Python/SQLite 备份和受控环回服务。演练检查无权限写入被拒、故障切换与主源恢复、撤回隔离和稳定链接恢复。它们不能替代真实云端写入、实际独立备用源和生产上线验收。

    pnpm install --frozen-lockfile
    pnpm run build-only
    node --test scripts/check-deploy-artifact.test.mjs scripts/finalize-makers-preview-artifact.test.mjs
    node scripts/local-disaster-drill.mjs
    node scripts/local-disaster-drill.mjs --private-cnb --disk-standby
    node scripts/local-disaster-drill.mjs --private-cnb --disk-standby --cloud-origin

仅在为隔离验收生成路由清单的本机制品上使用 finalize-makers-preview-artifact.mjs。它不部署、不接触配置密钥，也不能把本地制品检查算作真实写入验收。私有诊断记录和真实样本路径不随代码迁移。

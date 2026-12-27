# Changelog

## 0.3.1 — 2026-12-28

兼容 DSH 0.4.0-rc.1：修复升级后插件完全未加载的问题。

### Fixed

- `engines.dsh` 从 `>=0.2.2-rc.5 <0.4.0-0` 改为 `^0.4.0-rc.1`。DSH 0.4.0-rc.1 曾以 `incompatible-version` 拒绝整个 bundle（bundle `rows` 为空、插件行不存在）；改后 bundle 与插件行恢复 active。
- 从 `dsh.client.inject` 移除 0.4.0 中已不存在的 `@deepseek-ai/dsh-client-runtime`（其余 3 个客户端包仍存在且 active）。
- 对照 DSH 0.4.0-rc.1 的升级指南并核对源码：`webServer.register`、`configEditor.edit`、`llm/stream`、`agent/status`、`credentials/reference-updated`、`conversation.input.right` / `settings.section` / `plugins.bundle.config` 槽位与 `modelDirectories.directoryFor(...).store` 均未变；本版未改 Host/Client 逻辑。

### Verified

- 单测 80/80；desktop profile 热重载 0.3.1 后 `list_plugins` 为 active、`list_bundles` 无 error。
- 临时 clean profile（隔离 `DSH_HOME`，`lockedIp` 预设为同一 IP）经 tarball 安装后，在 DSH 0.4.0-rc.1 上验证：启动清单含 `dsh-vercel-endpointlock` 的 client 行、client bundle 200、`/egress` / `/config` / `/status` 200 且 `/egress` 为 `action=locked`；无头 Chrome 打开「设置 → Vercel 端点 IP」并点「立即检查全部 IP」成功，控制台 0 error。

## 0.3.0 — 2026-12-26

首个以 `dsh-vercel-endpointlock` 名称发布的版本；由先前 0.3.0 的旧名改名而来，并承接上游 `dsh-vercel-tokenpass-usage` 0.2.2。

仓库：<https://github.com/IceyVanci/dsh-vercel-endpointlock> · Release：<https://github.com/IceyVanci/dsh-vercel-endpointlock/releases/tag/v0.3.0>

### Added

- 设置 → Vercel 端点 IP：汇总系统 DNS 与 1.1.1.1 / 8.8.8.8 / 223.5.5.5 / 9.9.9.9 的 `ai-gateway.vercel.sh` A 记录，逐 IP 做带 SNI 与证书校验的 TLS 握手，并列出可达性、TLS 建连耗时与 DNS 来源。
- 手动锁定一个可达 IP：复核后写入 `ai-gateway.vercel.sh` 的 hosts 托管块并保存 `lockedIp`；可解除锁定 / 恢复系统 DNS、清除托管块、修复 hosts 编码。
- 保留 Vercel Token Pass 用量条（5h 窗口与月度额度）。

### Changed

- 包名、插件 ID、client id、路由前缀（`/vercel-endpointlock/api`）、hosts 标记与测试断言已统一为 `dsh-vercel-endpointlock`。
- 补全仓库与 Release 元数据：`https://github.com/IceyVanci/dsh-vercel-endpointlock`。
- README 重写：只描述端点 IP 检查 / 锁定，并新增「参考项目与资料」；保留 MIT 归属。

### Notes

- 锁定只表示 SNI + 证书校验的 TLS 可达性，不调用模型 API、不测 TPS，不是提速器。受控实测未发现稳定的最快 IP 或模型间吞吐差异。
- 默认 `writeHosts=false`；手动锁定优先于自动回退写 hosts。

# Changelog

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
- README 重写：以端点 IP 检查 / 锁定为主功能，用量条标注为上游继承的附带功能；新增「参考项目与资料」，保留 MIT 归属。

### Notes

- 锁定只表示 SNI + 证书校验的 TLS 可达性，不调用模型 API、不测 TPS，不是提速器。受控实测未发现稳定的最快 IP 或模型间吞吐差异。
- 默认 `writeHosts=false`；手动锁定优先于自动回退写 hosts。

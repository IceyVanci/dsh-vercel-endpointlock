# dsh-vercel-endpointlock

DeepSeek Harness (DSH) Web 插件：在 **设置 → Vercel 端点 IP** 中检查 `ai-gateway.vercel.sh` 的候选 IP，并把一个可达 IP 写入本机 hosts 托管块。

[English](README.en.md) · [GitHub](https://github.com/IceyVanci/dsh-vercel-endpointlock) · [Issues](https://github.com/IceyVanci/dsh-vercel-endpointlock/issues) · [Release v0.3.1](https://github.com/IceyVanci/dsh-vercel-endpointlock/releases/tag/v0.3.1)

> **它是可用性 / 诊断工具，不是提速器。** 这里的探测只做一次带 SNI 与证书校验的 TLS 握手，不调用模型 API，不测 TPS，也不按速度给 IP 排名。锁定只是把你选中的一个 IP 固定下来；受控实测没有发现稳定的“最快 IP”。

## 功能

### 设置 → Vercel 端点 IP

入口：**设置 → Vercel 端点 IP**。插件详情页的配置卡里也是同一个面板。

- **立即检查全部 IP**：向系统 resolver 和 1.1.1.1、8.8.8.8、223.5.5.5、9.9.9.9 查询 `ai-gateway.vercel.sh` 的 A 记录（每路超时 2 秒、单次尝试），合并候选后逐 IP 并发做一次 TLS 握手：SNI 设为该域名并启用证书校验，总超时 3 秒。只建立 TLS 连接，不发送 HTTP 请求。
- **表格**：列为 端点 IP / 状态 / TLS 建连 / DNS 来源 / 操作。状态为 ✓ 可达，或 ✕ 不可达加错误码；TLS 建连是握手耗时（毫秒）；DNS 来源列出返回该 IP 的解析器（“系统”或公共 DNS 地址）。设置面板每 10 秒读取一次后台快照，并显示上次 / 下次检查时间、当前系统 DNS 答案与 warnings。
- **锁定**：只有本次检查可达、hosts 可写、未冻结且编码正常的 IP 才能点「锁定」。点击后会先对这个 IP 再做一次 SNI + 证书校验的 TLS 复核；通过后，把**这一个 IP** 写进 hosts 托管块并保存 `lockedIp`，同时刷新 DNS 缓存。写块或保存配置失败时不会显示为成功。
- **解除锁定 / 恢复系统 DNS**：清空 `lockedIp`、删除 hosts 托管块、刷新 DNS 缓存，并把 `writeHosts` 设为 false。按钮只在已有锁定或托管块时出现。
- **锁定之后**：后续检查始终会把 `lockedIp` 加入探测名单，即使系统 DNS 已不再返回它。它不可达时只产生 `locked_unhealthy` 警告，不会自动换 IP；`lockedIp` 非空时，`writeHosts` 自动回退逻辑不参与决策。
- **可选自动回退（默认关）**：同时开启 `probeEnabled` 与 `writeHosts` 后，系统 DNS 的候选全部健康时会删掉托管块；系统 DNS 有失败或无法确认健康时，会把至多 4 个健康候选写入托管块。此模式与手动锁定互斥，有 `lockedIp` 时被忽略。

### hosts 托管块与保护

- 只动自己的块：块由 `# >>> dsh-vercel-endpointlock egress begin >>>` 与 `# <<< dsh-vercel-endpointlock egress end <<<` 包围。块外若已有 `ai-gateway.vercel.sh` 的手写行，按冲突处理，不写。
- 写前有备份；写入带 journal / 串行队列；写后按字节回读校验；失败自动恢复并进入 frozen（写保护）。在面板里能看到备份路径、托管块预览、错误与 warnings。
- Windows 与 Linux 都支持写入。Windows 使用原地写，保留 ACL / 文件身份。写或删块后会尝试刷新 DNS；写块还会做 `dns.lookup` 确认和一次 HTTPS 验证，失败只记 warning，不回滚已写入的块。
- 能识别 hosts 的 NUL 前缀、UTF-16 BOM 等异常。「备份并修复 hosts 编码」先备份再修复；「已手工修复，确认并解冻」用于手工修好后解除 frozen。
- 当前无 hosts 写权限时仍可检查/查看表格，只是不能锁定。停用或卸载插件**不会**自动删掉托管块；请先点「解除锁定 / 恢复系统 DNS」。
- hosts 只在客户端确实按系统 hosts/DNS 解析时才影响连接。流量如果走代理/TUN、复用已有连接或采用别的解析方式，不保证生效。

### 配置

| 字段 | 默认 | 说明 |
|---|---|---|
| `probeEnabled` | `true` | 是否每隔 `intervalMinutes` 做一轮候选检查。为 `false` 但仍有 `lockedIp` 时，锁定路径仍会继续定时探测。 |
| `writeHosts` | `false` | 允许在系统 DNS 异常时自动回退写托管块。有 `lockedIp` 时被忽略。 |
| `intervalMinutes` | `5` | 检查间隔，1–60 分钟。 |
| `failThreshold` | `2` | 连续失败达到该次数后把 IP 标为 dead，1–5。 |
| `lockedIp` | 空字符串 | 已锁定的单个 IPv4。由「锁定」/「解除锁定 / 恢复系统 DNS」写入，通常不用手填。 |

在面板点「保存设置」后由 DSH 的配置编辑器写入 profile；界面会提示插件将自动重启生效。

## 安装

环境要求：DSH `^0.4.0-rc.1`（`engines.dsh`，已在 0.4.0-rc.1 上验证），Node.js `>=20.0.0`。0.3.1 起不再声明支持 0.4.0 之前的 DSH。

### 从 GitHub 仓库安装（推荐）

```bash
dsh plugin --profile <profile> add git+https://github.com/IceyVanci/dsh-vercel-endpointlock.git
```

或在 DSH 里：

```js
plugin_manager({
  action: "install_bundle",
  target: "git+https://github.com/IceyVanci/dsh-vercel-endpointlock.git",
})
```

### 从 GitHub Release 安装

下载 [dsh-vercel-endpointlock-0.3.1.tgz](https://github.com/IceyVanci/dsh-vercel-endpointlock/releases/download/v0.3.1/dsh-vercel-endpointlock-0.3.1.tgz)，然后：

```bash
dsh plugin --profile <profile> add ./dsh-vercel-endpointlock-0.3.1.tgz
```

也可以在 DSH 里把 tarball 的绝对路径传给插件管理器：

```js
plugin_manager({
  action: "install_bundle",
  target: "<tarball 的绝对路径>/dsh-vercel-endpointlock-0.3.1.tgz",
})
```

### 使用

1. 安装后打开 **设置 → Vercel 端点 IP**（若面板尚未出现，按 DSH 的提示重载插件或重启 DSH）。
2. 点「立即检查全部 IP」，看表格里的可达性、TLS 建连耗时和 DNS 来源。
3. 在想要固定的可达 IP 所在行点「锁定」。成功后顶部显示「已锁定：<IP> · 可达」，并出现 hosts 块预览。
4. 想恢复系统 DNS 时点「解除锁定 / 恢复系统 DNS」。这会清空 `lockedIp`、删除托管块并关闭自动回退；停用或卸载插件前也请先这样做。

端点面板不需要 Vercel API Key。

## 已知限制与实测结论

- “可达”只表示 SNI + 证书校验的 TLS 握手成功，不代表模型 API 一定可用；本插件不调用模型 API，也不测 TPS。TLS 建连耗时只是握手耗时，不是 TPS 的证据。
- 2026-12-25 的受控实测中，6 个可达 IP 没有稳定的最快排名（块内 p≈0.45，η²≈0.10）；`x-vercel-id` 全部是 `sin1::syd1::`；`64.239.{109,123}.129` 当时不可达。因此「锁定」是可用性 / 诊断工具，不是提速器。
- 实测只适用于 2026-12-25 的本机、单出口、单时段和固定提示词，不能外推到其他网络或时间。
- hosts 只在客户端确实按系统 hosts/DNS 解析时才影响连接；走代理 / TUN、复用已有连接或采用别的解析方式时不保证生效。

## 开发与测试

```bash
node --test "test/*.test.mjs"
```

无运行时依赖，不 import `@deepseek-ai/*`，只通过 `ctx.get(...)` / `ctx.webServer` 等服务访问宿主能力。`test/index.test.mjs` 顶部的 `SystemRoot` / `DSH_PROFILE_DIR` 临时隔离**不要删除**：否则 `apply()` 的清理逻辑会碰到真实 hosts。

兼容性：0.3.0 的 `engines.dsh`（`<0.4.0-0`）会被 DSH 0.4.0 以 `incompatible-version` 拒绝，整个 bundle 不加载；0.3.1 改为 `^0.4.0-rc.1`，并从 `dsh.client.inject` 移除了 0.4.0 已不存在的 `@deepseek-ai/dsh-client-runtime`。已在 DSH 0.4.0-rc.1 上验证：插件行 active、设置 → Vercel 端点 IP 面板正常渲染并可触发检查、`/egress` / `/config` / `/status` 均 200。

核心代码：`lib/egress-probe.js`（DNS / TLS 探测）、`lib/egress-monitor.js`（锁定与回退决策）、`lib/hosts-file.js`（hosts 托管块）、`lib/index.js`（路由）、`client.js`（设置面板）。

## 参考项目与资料

- **上游项目**：[zzl0244/dsh-vercel-tokenpass-usage](https://github.com/zzl0244/dsh-vercel-tokenpass-usage)（v0.2.2，commit `788ee2091dafd4b2cf14504ac7782ba10a584c52`，MIT，Copyright (c) 2026 zzl0244）。本插件的 DNS/TLS 候选探测，以及 hosts 托管块 / 备份 / journal / 冻结保护的基础实现参考自它；单 IP 手动锁定与「设置 → Vercel 端点 IP」面板是在它基础上的扩展。
- **DeepSeek Harness**：[deepseek-ai/deepseek-harness](https://github.com/deepseek-ai/deepseek-harness)。插件宿主与 Web 插件 API（`ctx.webServer`、client slots、config editor）的参考；0.3.1 对照的是安装版本 0.4.0-rc.1 的插件文档与升级指南。
- **实测记录**：2026-12-25 的 DNS 轮换采样与逐 IP TLS 实测记录；保存在本项目的交接资料中，不随 npm 包分发。

## License

MIT。原始版权与许可见 [LICENSE](LICENSE)。

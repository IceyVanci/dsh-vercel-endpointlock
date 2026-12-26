# dsh-vercel-endpointlock

DeepSeek Harness (DSH) Web 插件：在 **设置 → Vercel 端点 IP** 中检查 `ai-gateway.vercel.sh` 的候选 IP，并把一个可达 IP 写入本机 hosts 托管块。另保留 Vercel Token Pass 用量条。

[English](README.en.md) · [GitHub](https://github.com/IceyVanci/dsh-vercel-endpointlock) · [Issues](https://github.com/IceyVanci/dsh-vercel-endpointlock/issues) · [Release v0.3.0](https://github.com/IceyVanci/dsh-vercel-endpointlock/releases/tag/v0.3.0)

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

环境要求：DSH `>=0.2.2-rc.5 <0.4.0-0`（`engines.dsh`），Node.js `>=20.0.0`。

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

下载 [dsh-vercel-endpointlock-0.3.0.tgz](https://github.com/IceyVanci/dsh-vercel-endpointlock/releases/download/v0.3.0/dsh-vercel-endpointlock-0.3.0.tgz)，然后：

```bash
dsh plugin --profile <profile> add ./dsh-vercel-endpointlock-0.3.0.tgz
```

也可以在 DSH 里把 tarball 的绝对路径传给插件管理器：

```js
plugin_manager({
  action: "install_bundle",
  target: "<tarball 的绝对路径>/dsh-vercel-endpointlock-0.3.0.tgz",
})
```

### 使用

1. 安装后打开 **设置 → Vercel 端点 IP**（若面板尚未出现，按 DSH 的提示重载插件或重启 DSH）。
2. 点「立即检查全部 IP」，看表格里的可达性、TLS 建连耗时和 DNS 来源。
3. 在想要固定的可达 IP 所在行点「锁定」。成功后顶部显示「已锁定：<IP> · 可达」，并出现 hosts 块预览。
4. 想恢复系统 DNS 时点「解除锁定 / 恢复系统 DNS」。这会清空 `lockedIp`、删除托管块并关闭自动回退；停用或卸载插件前也请先这样做。

端点面板不需要 Vercel API Key。只有附带的用量条需要标准 AI Gateway API Key：在 **设置 → 模型** 里配置 `vercel-ai-gateway` 的 `VERCEL_AI_GATEWAY_API_KEY`，并把会话模型切到 `vercel-ai-gateway`。

## 附带的 Vercel Token Pass 用量条

用量条是保留的附带功能，不是这个插件的主功能；实现与数据模型来自上游 `dsh-vercel-tokenpass-usage`（见「参考项目与资料」）。

- 只在当前会话的模型 provider 是 `vercel-ai-gateway` 时显示，位置是模型选择器左侧；当前没有生效中的 Token Pass 时整个用量条隐藏。
- 显示 5 小时窗口和月度的剩余比例；悬停或键盘聚焦可看套餐、已用 / 额度、重置倒计时和读取时间；点击用量条会刷新。
- 数据来自 `GET https://ai-gateway.vercel.sh/v1/credits`。凭据先取 `VERCEL_AI_GATEWAY_API_KEY`（DSH credentials 优先，进程环境变量兜底），其次 `AI_GATEWAY_API_KEY`；Key 不会发到浏览器。
- Host 负责缓存、刷新调度与旧快照兜底。401/403/404 不会被旧快照掩盖；网络、超时、429、5xx 或响应结构异常在已有成功快照时可回退并标记「可能过期」。
- 该接口只给美元额度，没有 token 明细，显示的是团队级总览；字段变化时按结构校验报错。

## 实测结论与限制

- 2026-12-25 的受控实测（56 条有效样本，单机、单时段、固定提示词、512 output）没有发现模型名之间的吞吐差异：`flash` 的 decode TPS 中位为 300.43，`flash-1214` 为 294.84；48 条平衡数据里方向相反（296.76 vs 304.50）；max effort 复测为 91.2 vs 95.0（p≈0.36）。
- 当时 4 对 A 记录中 `64.239.{109,123}.129` 不可达；6 个可达 IP 没有稳定的最快排名（块内 p≈0.45，η²≈0.10），56 次生成的 `x-vercel-id` 全部是 `sin1::syd1::`。TLS 建连耗时只是握手耗时，不能当作 TPS 的证据。
- “可达”只表示 SNI + 证书校验的 TLS 握手成功，不代表模型 API 一定可用。本插件不调用模型 API，也不测 TPS。
- 实测只适用于 2026-12-25 的本机、单出口、单时段和该提示词，不能外推到其他网络或时间。
- 用量条：`/v1/credits` 只给美元额度、没有 token 明细，额度按团队共享；`granted` 等字段可能演进，结构不合法时只保留旧快照或报错。

## 源码结构与开发

```text
dsh-vercel-endpointlock/
├── package.json
├── CHANGELOG.md
├── cordis.patch.yml
├── client.js            浏览器端模块（__ModuleLoader__）
├── lib/
│   ├── credentials.js   Vercel API Key 解析
│   ├── egress-monitor.js 出口监控、锁定 / 解除、自动回退
│   ├── egress-probe.js  DNS 候选并集 + SNI/TLS 探测
│   ├── fetch.js         /v1/credits 请求与错误分类
│   ├── hosts-file.js    hosts 托管块、备份、journal、冻结保护
│   ├── index.js         路由注册与事件订阅（Host 入口）
│   ├── normalize.js     用量响应归一化与结构校验
│   ├── platform.js      Windows / Linux hosts 路径识别
│   ├── refresh.js       用量刷新调度
│   ├── service.js       凭据 / 拉取 / 快照 / 旧快照兜底
│   └── types.js         常量
└── test/                node:test 单测（80 项）
```

```bash
node --test "test/*.test.mjs"
```

无运行时依赖，不 import `@deepseek-ai/*`，只通过 `ctx.get(...)` / `ctx.webServer` 等服务访问宿主能力。`test/index.test.mjs` 顶部的 `SystemRoot` / `DSH_PROFILE_DIR` 临时隔离**不要删除**：否则 `apply()` 的清理逻辑会碰到真实 hosts。

## 参考项目与资料

- **上游项目**：[zzl0244/dsh-vercel-tokenpass-usage](https://github.com/zzl0244/dsh-vercel-tokenpass-usage)（v0.2.2，commit `788ee2091dafd4b2cf14504ac7782ba10a584c52`，MIT，Copyright (c) 2026 zzl0244）。本插件的用量条、`/v1/credits` 凭据与刷新、DNS/TLS 探测，以及 hosts 托管块 / 备份 / journal / 冻结保护都衍生自这个项目；单 IP 手动锁定与「设置 → Vercel 端点 IP」面板是在它基础上的扩展。
- **DeepSeek Harness**：[deepseek-ai/deepseek-harness](https://github.com/deepseek-ai/deepseek-harness)。插件宿主与 Web 插件 API（`ctx.webServer`、client slots、config editor）的参考；开发时对照的是安装版本 0.3.0-rc.5 的插件文档。
- **Vercel AI Gateway REST API**：[Credit balance](https://vercel.com/docs/ai-gateway/sdks-and-apis/rest-api#check-credit-balance)（`GET /v1/credits`）——用量条的接口字段依据。
- **实测评测记录**：2026-12-25 的 DNS 轮换采样、逐 IP TLS 与 56 次流式请求研究；记录保存在本项目的交接资料中，不随 npm 包分发。

## License

MIT。原始版权与许可见 [LICENSE](LICENSE)。

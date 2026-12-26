# dsh-vercel-endpointlock

> 在 DeepSeek Harness (DSH) Web UI 的对话框模型选择器旁显示 **Vercel Token Pass** 的
> 5 小时窗口与月度额度用量条：紧凑两行进度条、悬停看明细、点击立即刷新。零运行时依赖。

[English](README.en.md) · [GitHub](https://github.com/IceyVanci/dsh-vercel-endpointlock) · [Issues](https://github.com/IceyVanci/dsh-vercel-endpointlock/issues)

## 端点 IP：检查、列出、锁定（v0.3.0）

入口：**设置 → Vercel 端点 IP**（插件详情页的配置卡也使用同一个面板）。

- **立即检查全部 IP**：系统 + 1.1.1.1 / 8.8.8.8 / 223.5.5.5 / 9.9.9.9 的 A 记录并集，逐 IP 做一次带 SNI 与证书校验的 TLS 握手（3 秒超时）。
- **列表**：端点 IP、可达/不可达与错误码、TLS 建连耗时、DNS 来源（系统/公共解析器）、操作。设置面板每 10 秒同步一次后台状态；上次检查与下次检查时间会显示在表格下方。
- **锁定**：只有本次检查可达且 hosts 可写时才可点。锁定前会再次复核该 IP；成功后只把该 IP 写入 `ai-gateway.vercel.sh` 的 hosts 托管块，并保存 `lockedIp`。
- **解除锁定 / 恢复系统 DNS**：清空 `lockedIp`，删除 hosts 托管块，刷新 DNS；与原插件语义一致，同时关闭自动 `writeHosts`。
- 锁定时，定时检查仍会包含该 IP（即使当前 DNS 不返回它）；它不可达时只告警，不自动换 IP。`writeHosts` 自动回退会让位于手动锁定。
- **只表示 TLS 可达性**，不测 TPS，也不调用模型 API。TLS 建连耗时仅作诊断展示。
- hosts 读写沿用原项目的备份、journal、回读校验与冻结保护；宿主机权限不足时仍可检查/列出，但不能锁定。停用或卸载插件不会自动删掉 hosts 块，请先“解除锁定 / 恢复系统 DNS”。
- 配置字段新增 `lockedIp`（空字符串或 IPv4）；与 `probeEnabled`、`writeHosts`、`intervalMinutes`、`failThreshold` 一起由插件的 config editor 持久化。

插件读取官方文档化的 AI Gateway 额度接口
`GET https://ai-gateway.vercel.sh/v1/credits`（见 [AI Gateway REST API](https://vercel.com/docs/ai-gateway/sdks-and-apis/rest-api#check-credit-balance)），
密钥复用 DSH 里已经配置的 `VERCEL_AI_GATEWAY_API_KEY`，浏览器拿不到明文。

## 行为

- **内联用量条**：对话框模型选择器左侧（slot `conversation.input.right`）。
  - 标准 Token Pass：`5h` + `M` 两行，长度 = 剩余百分比；
  - Token Pass Plus：只有 `月` 一行（`window: null`）；
  - 旧版（无 `granted`、无 `window`）：只显示 `月` 行（灰色）与剩余金额，不画百分比；
  - 未加载完：两行加载态闪动条。
- **颜色**（按剩余比例）：`≥50%` 绿 / `20–50%` 琥珀 / `<20%` 红。
- **悬停/键盘聚焦详情**：套餐类型、月度 `剩余 x%` + `已用 / 总额 · 剩余`、5h 窗口
  `剩余 x%` + `已用 / 上限 · 剩余`、两个重置倒计时、AI Gateway 余额（仅详情里）、
  数据时间；旧快照标「可能过期」。
- **点击刷新**：`POST /vercel-endpointlock/api/refresh`，不改变模型选择。
- **显示范围**：只在当前会话 provider 为 `vercel-ai-gateway` 时显示；当前没有生效中的
  Token Pass 时隐藏整个用量条。
- **错误态**：未配置 Key / 401 Key 无效 / 403（多为 Token Pass 专属 Key）/ 404 接口不可用 /
  429 太频繁 / 5xx / 非 JSON / 字段结构不符，各有文案；网络、超时、429、5xx、解析/结构问题
  有旧成功快照时回退并标「可能过期」，401/403/404 不拿旧快照掩盖。
- **自动刷新**（Host 侧）：
  - 运行中且本轮用过 `vercel-ai-gateway` 的 Agent：每 30s 强制拉一次；
  - 整轮空闲且用过：15s 后补拉一次；空闲心跳从 2 分钟起翻倍，上限 24h；
  - 拿到 `window.resets_at` / `plan.resets_at` 后，在最早的重置时刻 + 30s 再拉一次；
  - 客户端每 15s 只读 Host 缓存。

## 接口语义

`GET https://ai-gateway.vercel.sh/v1/credits`，`Authorization: Bearer <标准 AI Gateway API Key>`。

```json
{
  "balance": "5",
  "token_pass": {
    "granted": "5",
    "remaining": "4.9358979506",
    "resets_at": "2027-01-23T08:00:00.000Z",
    "window": {
      "limit": "1",
      "used": "0.0641020494",
      "started_at": "2026-12-24T02:43:03.980Z",
      "resets_at": "2026-12-24T07:43:03.980Z"
    }
  },
  "total_used": "0.0641020494"
}
```

- 月度剩余% = `remaining / granted`；月度已用 = `max(0, granted - remaining)`。
- 5h 剩余% = `1 - used / limit`；窗口剩余金额 = `max(0, limit - used)`。
- **`total_used` 是累计至今，不是本月用量**，不参与计算。
- `granted` 官方样例未列、线上实测有：没有时用 `window.limit × 5` 推月额度
  （标准版 5h 窗口 = 月额度 20%）；`window` 也为空时按旧版处理，只显示剩余金额。
- `remaining` 为 `null` 表示 Gateway 暂时读不到余额，按读取失败交给旧快照兜底。
- 金额均为字符串，严格解析；非法 `window` 视为接口结构变化。
- Token Pass 专属 Key 不能调额度接口（403），必须用标准 AI Gateway Key。
- 额度是**团队共享**的，界面显示的是账号/团队级总览。

## 凭据

- 优先 `ctx.credentials.resolve('VERCEL_AI_GATEWAY_API_KEY')`，其次进程环境变量；
  再兜底 `AI_GATEWAY_API_KEY`（官方文档通用名）。
- 浏览器侧不接触 Key；快照 JSON 不含 Key。
- 路由默认 `auth: "required"`，同源已登录页面可直接 fetch，匿名请求被宿主拒绝。

## 网关出口健康（v0.2.2）

- 探测 `ai-gateway.vercel.sh` 的候选 IP（系统解析器 + 1.1.1.1 / 8.8.8.8 / 223.5.5.5 / 9.9.9.9），
  并发 TLS（SNI + 证书校验，3s 总超时）逐 IP 测健康度。
- 设置页 **设置 → Vercel 端点 IP**（另有插件详情页配置卡）：`probeEnabled`（默认 true，只探测）、
  `writeHosts`（默认 false，勾选后才允许写本机 hosts 托管块）、`intervalMinutes`（1–60，默认 5）、
  `failThreshold`（1–5，默认 2）；可看系统解析 / 健康与失败 IP / 托管块 / 备份路径 / 冻结状态，
  可点「立即探测」「清除 hosts 托管块」「已手工修复，确认并解冻」。
- hosts 托管块带起止标记（`# >>> dsh-vercel-endpointlock egress begin/end >>>`），只改自己的块；
  块外同域名手写行 ⇒ 冲突不写；写前备份 + journal，写后字节回读校验，失败自动恢复并冻结。
- **Windows 与 Linux 都支持自动写 hosts（v0.2.1 起）**：Windows 原地写保留 ACL/文件身份，
  写/删块后 `ipconfig /flushdns` → `dns.lookup` 确认 → 实际 HTTPS 验证（失败只告警）；
  UTF-16 BOM 等编码识别 + 「备份并修复 hosts 编码」入口；无权限只提示并给手动片段，不自动提权。
- v0.2.2：`repair()` 成功后立即按当前 hosts 重算编码异常/告警/托管块状态，无需再点「立即探测」；
  热升级（`plugin_manager` 热更新但未完整重启）会原地升级旧 `HostsStore` 原型并保留队列/冻结状态。
- 停用/卸载/崩溃时保留最后的托管块；停用前建议先关自动写或点清除。

## 安装

安装前确认 DSH 版本满足 `engines.dsh`（`>=0.2.2-rc.5 <0.4.0-0`）。

### 方式一：从 GitHub 仓库安装（推荐）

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

### 方式二：从 GitHub Release 预编译包安装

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

### 安装后

1. 确认 **设置 → 模型** 里 `vercel-ai-gateway` 已配置标准 AI Gateway API Key
   （`VERCEL_AI_GATEWAY_API_KEY`）。
2. 宿主插件需要**重启 DSH** 才生效。
3. 在会话里把模型切到 `vercel-ai-gateway`，模型选择器左侧即出现用量条。

## 目录

```
dsh-vercel-endpointlock/
├── package.json
├── CHANGELOG.md
├── cordis.patch.yml
├── client.js      浏览器 CLI 半（__ModuleLoader__ 格式）
├── lib/
│   ├── types.js        常量
│   ├── credentials.js  解析 Key
│   ├── fetch.js        GET /v1/credits + 错误分类
│   ├── normalize.js    响应归一化 + 结构校验
│   ├── service.js      凭据/拉取/快照/旧快照兜底
│   ├── refresh.js      刷新调度
│   ├── egress-probe.js    DNS 候选并集 + SNI/TLS 探测
│   ├── egress-monitor.js  出口监控、决策、手动锁定
│   ├── hosts-file.js      hosts 托管块、备份、冻结保护
│   ├── platform.js        平台识别
│   └── index.js        宿主入口：事件订阅 + 路由注册
└── test/               node:test 单测（80 项）
```

## 开发与测试

```bash
node --test "test/*.test.mjs"
```

无运行时依赖，不 import `@deepseek-ai/*`，能力走 `ctx.get(...)` / `ctx.webServer` 服务访问。

## 已知限制

- `/v1/credits` 只给美元额度，**没有 token 明细**；按模型/按 token 的统计属二期。
- `granted`、`resets_at` 等字段可能演进：结构校验失败时保留旧快照并提示，不展示错误数值。
- 只显示当前 provider 是 `vercel-ai-gateway` 的会话。

## License

MIT

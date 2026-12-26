/**
 * dsh-vercel-endpointlock client half — compact Vercel Token Pass quota
 * indicator beside the conversation model selector.
 *
 * Authored directly in the DSH client module format (window.__ModuleLoader__).
 * The Host half is the source of truth for the API key, caching and refresh
 * scheduling; this half only reads the plugin-owned JSON endpoints.
 *
 * 显示规则（用户 2026-12-24 裁定）：
 *   - 只在当前会话模型 provider === "vercel-ai-gateway" 时显示；
 *   - 进度条画「剩余」长度（与 dsh-minimax-usage 一致）；
 *   - 当前没有生效中的 Token Pass 时整个用量条隐藏（不显示余额）。
 */
window.__ModuleLoader__.load({
	id: "dsh-vercel-endpointlock",
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;
		Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
		const react = require("react");
		const createElement = react.createElement;

		const inject = ["slots"];
		const POLL_MS = 15000;
		const API_BASE = "/vercel-endpointlock/api";
		const PROVIDER = "vercel-ai-gateway";
		const PLAN_LABEL = {
			"token-pass": "Token Pass",
			"token-pass-plus": "Token Pass Plus",
			legacy: "旧版 Token Pass",
		};

		const css = [
			// === inline quota cell ===
			".vei_inline_host{display:inline-flex;position:relative;flex:none;align-items:center;height:28px;margin:0 2px;z-index:1}",
			".vei_inline{appearance:none;-webkit-appearance:none;display:inline-flex;align-items:center;justify-content:center;width:70px;min-height:28px;padding:0;border:0;border-radius:8px;background:transparent;color:var(--dsw-alias-label-secondary,#8b93a1);cursor:pointer;font:inherit;line-height:1;user-select:none;transition:background .14s ease,opacity .14s ease,transform .14s ease}",
			".vei_inline:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,.12))}",
			".vei_inline:focus-visible{outline:none;box-shadow:0 0 0 2px var(--dsw-alias-border-l3,#8ea3ff)}",
			".vei_inline:active{transform:scale(.98)}",
			".vei_inline[data-busy=true]{background:color-mix(in srgb,#818cf8 12%,transparent)}",
			".vei_inline_rows{display:inline-flex;flex-direction:column;align-items:center;justify-content:center;gap:3px;width:70px}",
			".vei_inline_line{display:inline-flex;align-items:center;gap:4px;width:70px;height:6px}",
			".vei_inline_label{display:inline-block;width:18px;color:var(--dsw-alias-label-tertiary,#8b93a1);font-size:9px;font-weight:600;line-height:10px;text-align:right;letter-spacing:.01em}",
			".vei_inline_track{display:block;width:48px;height:6px;border-radius:999px;background:var(--dsw-alias-border-l2,rgba(128,128,128,.28));overflow:hidden}",
			".vei_inline_fill{display:block;height:100%;min-width:0;border-radius:inherit;transition:width .45s cubic-bezier(.3,.7,.4,1),background-color .2s ease}",
			".vei_inline_fill.ok{background:var(--dsw-alias-state-success-primary,#22c55e)}",
			".vei_inline_fill.warn{background:var(--dsw-alias-state-warn-primary,#f59e0b)}",
			".vei_inline_fill.danger{background:var(--dsw-alias-state-error-primary,#ef4444)}",
			".vei_inline_fill.muted{background:var(--dsw-alias-label-tertiary,#64748b);opacity:.55}",
			".vei_inline_fill.loading{width:55%;background:linear-gradient(90deg,#7c8cff,#a5b4fc,#7c8cff);background-size:200% 100%;animation:vei_inline_loading 1.4s ease-in-out infinite}",
			"@keyframes vei_inline_loading{0%{background-position:100% 0;opacity:.42}50%{opacity:.9}100%{background-position:0 0;opacity:.42}}",

			// === compact tooltip ===
			".vei_inline_tip{pointer-events:none;position:absolute;right:0;bottom:calc(100% + 7px);width:296px;box-sizing:border-box;padding:12px 13px 10px;border:1px solid color-mix(in srgb,var(--dsw-alias-border-l1,#fff) 18%,transparent);border-radius:13px;background:var(--dsw-alias-bg-overlay,#16181d);color:var(--dsw-alias-label-primary,#e8eaed);box-shadow:0 14px 34px rgba(0,0,0,.28);z-index:1000;line-height:1.35}",
			".vei_inline_tip_head{display:flex;align-items:flex-start;justify-content:space-between;gap:10px;margin-bottom:8px}",
			".vei_inline_tip_title{font-size:12px;font-weight:700;letter-spacing:-.01em}",
			".vei_inline_tip_sub{margin-top:2px;color:var(--dsw-alias-label-secondary,#8b93a1);font-size:10px}",
			".vei_inline_tip_live{color:var(--dsw-alias-label-secondary,#8b93a1);font-size:10px;white-space:nowrap}",
			".vei_inline_tip_error{margin:0 0 8px;padding:6px 8px;border-radius:8px;background:color-mix(in srgb,#f43f5e 13%,transparent);color:#fda4af;font-size:10px;line-height:1.45}",
			".vei_inline_tip_empty{padding:8px 2px;color:var(--dsw-alias-label-secondary,#8b93a1);font-size:10px;text-align:center}",
			".vei_inline_account{margin-top:7px;padding:8px 9px;border-radius:9px;background:color-mix(in srgb,var(--dsw-alias-bg-layer-1,#fff) 7%,transparent);border:1px solid color-mix(in srgb,var(--dsw-alias-border-l1,#fff) 9%,transparent)}",
			".vei_inline_account_head{display:flex;align-items:center;gap:6px;margin-bottom:6px}",
			".vei_inline_chip{padding:2px 6px;border-radius:999px;background:color-mix(in srgb,#818cf8 16%,transparent);color:#a5b4fc;font-size:9px;font-weight:700}",
			".vei_inline_stale{margin-left:auto;color:#fbbf24;font-size:9px;white-space:nowrap}",
			".vei_inline_metric{display:flex;align-items:baseline;justify-content:space-between;gap:8px;margin-top:4px;color:var(--dsw-alias-label-secondary,#8b93a1);font-size:10px}",
			".vei_inline_metric b{color:var(--dsw-alias-label-primary,#f4f6f9);font-size:10px;font-weight:700;font-variant-numeric:tabular-nums}",
			".vei_inline_sub{margin-top:2px;color:var(--dsw-alias-label-secondary,#8b93a1);font-size:10px;font-variant-numeric:tabular-nums}",
			".vei_inline_hint{margin-top:8px;padding-top:7px;border-top:1px dashed color-mix(in srgb,var(--dsw-alias-border-l1,#fff) 14%,transparent);color:var(--dsw-alias-label-tertiary,#8b93a1);font-size:9.5px;line-height:1.45}",
			".vei_ep_scroll{width:100%;overflow-x:auto}",
			".vei_ep_table{width:100%;border-collapse:collapse;font-size:12px}",
			".vei_ep_table th{text-align:left;font-weight:600;color:var(--dsw-alias-label-secondary,#8b93a1);padding:4px 6px;border-bottom:1px solid var(--dsw-alias-border-l1,#333);white-space:nowrap}",
			".vei_ep_table td{padding:4px 6px;border-bottom:1px solid var(--dsw-alias-border-l1,#333);vertical-align:middle}",
			".vei_ep_ip{font-family:ui-monospace,SFMono-Regular,Consolas,monospace;white-space:nowrap}",
			".vei_ep_ok{color:var(--dsw-alias-text-l1);font-weight:600}",
			".vei_ep_bad{color:var(--dsw-alias-text-l1);font-weight:600}",
			".vei_ep_locked{background:color-mix(in srgb,#818cf8 10%,transparent)}",
			".vei_ep_badge{display:inline-block;margin-left:6px;padding:1px 5px;border-radius:999px;background:color-mix(in srgb,#818cf8 18%,transparent);font-size:10px;font-weight:600;line-height:1.4;white-space:nowrap}",
			".vei_ep_small{font-size:11px;word-break:break-word;color:inherit}",
		].join("");

		function ensureStyle() {
			if (typeof document === "undefined") return;
			const existing = document.querySelector('style[data-plugin-css="dsh-vercel-endpointlock"]');
			if (existing) {
				existing.textContent = css;
			} else {
				const tag = document.createElement("style");
				tag.dataset.plugin = "dsh-vercel-endpointlock";
				tag.dataset.pluginCss = "dsh-vercel-endpointlock";
				tag.textContent = css;
				document.head.appendChild(tag);
			}
		}

		function api(path, options) {
			return fetch(API_BASE + path, {
				headers: { "Content-Type": "application/json" },
				...options,
			}).then(async (resp) => ({
				ok: resp.ok,
				status: resp.status,
				body: await resp.json().catch(() => ({})),
			}));
		}

		function toneOf(remainingPercent) {
			if (typeof remainingPercent !== "number" || Number.isNaN(remainingPercent)) return "muted";
			if (remainingPercent < 20) return "danger";
			if (remainingPercent < 50) return "warn";
			return "ok";
		}

		function formatPercent(percent) {
			if (typeof percent !== "number" || Number.isNaN(percent)) return "—";
			return Math.round(percent) + "%";
		}

		function formatAmount(value) {
			if (typeof value !== "number" || !Number.isFinite(value)) return "—";
			const digits = Math.abs(value) >= 1 ? 2 : 4;
			return "$" + value.toFixed(digits);
		}

		function formatCountdown(endAt) {
			if (!endAt) return "";
			const remain = endAt - Date.now();
			if (remain <= 0) return "已重置";
			const totalMin = Math.floor(remain / 60000);
			const days = Math.floor(totalMin / (60 * 24));
			const hours = Math.floor((totalMin % (60 * 24)) / 60);
			const mins = totalMin % 60;
			if (days > 0) return days + "天" + hours + "小时";
			if (hours > 0) return hours + "小时" + mins + "分";
			if (mins > 0) return mins + "分";
			return Math.max(1, Math.floor(remain / 1000)) + "秒";
		}

		function formatFetchedAt(ts) {
			if (!ts) return "";
			try {
				return new Date(ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
			} catch {
				return "";
			}
		}

		function useUsage(enabled) {
			const [data, setData] = react.useState(null);
			const [busy, setBusy] = react.useState(false);
			const requestSeq = react.useRef(0);

			const load = react.useCallback((force) => {
				if (!enabled) return Promise.resolve();
				const seq = ++requestSeq.current;
				if (force) setBusy(true);
				return api(force ? "/refresh" : "/status", force ? { method: "POST" } : undefined)
					.then((response) => {
						if (seq !== requestSeq.current || !enabled) return;
						if (response.body && typeof response.body === "object") setData(response.body);
					})
					.catch(() => {})
					.finally(() => {
						if (seq === requestSeq.current && force) setBusy(false);
					});
			}, [enabled]);

			react.useEffect(() => {
				++requestSeq.current;
				if (!enabled) {
					setData(null);
					setBusy(false);
					return undefined;
				}
				load(false);
				return () => { ++requestSeq.current; };
			}, [enabled, load]);

			react.useEffect(() => {
				if (!enabled) return undefined;
				const id = setInterval(() => load(false), POLL_MS);
				return () => clearInterval(id);
			}, [enabled, load]);

			return { data, busy, load };
		}

		function CompactQuotaLine(props) {
			const percent = typeof props.percent === "number" && Number.isFinite(props.percent)
				? Math.max(0, Math.min(100, props.percent))
				: undefined;
			const tone = props.loading ? "muted" : (percent === undefined ? "muted" : toneOf(percent));
			const fillClass = "vei_inline_fill " + (props.loading ? "loading" : tone);
			const width = props.loading ? undefined : (percent === undefined ? "0%" : percent + "%");
			return createElement("span", { className: "vei_inline_line", "aria-hidden": "true" },
				createElement("span", { className: "vei_inline_label" }, props.label),
				createElement("span", { className: "vei_inline_track" },
					createElement("span", { className: fillClass, style: width === undefined ? undefined : { width } }),
				),
			);
		}

		function detailMetric(label, remainingPercent, reset) {
			const value = typeof remainingPercent === "number"
				? "剩余 " + formatPercent(remainingPercent)
				: "—";
			return createElement("div", { className: "vei_inline_metric" },
				createElement("span", null, label + (reset ? " · " + reset : "")),
				createElement("b", null, value),
			);
		}

		function detailAmount(used, total, remaining) {
			const text = typeof used === "number" && typeof total === "number"
				? "已用 " + formatAmount(used) + " / " + formatAmount(total) + " · 剩余 " + formatAmount(remaining)
				: "剩余 " + formatAmount(remaining);
			return createElement("div", { className: "vei_inline_sub" }, text);
		}

		function detailPlain(label, value) {
			return createElement("div", { className: "vei_inline_metric" },
				createElement("span", null, label),
				createElement("b", null, value),
			);
		}

		function DetailPanel(props) {
			const data = props.data;
			const loading = !data || data.phase === "init";
			const plan = data && data.plan ? data.plan : null;
			const win = data && data.window ? data.window : null;
			const kind = plan && plan.kind;
			return createElement("div", { className: "vei_inline_tip", role: "tooltip", id: props.id },
				createElement("div", { className: "vei_inline_tip_head" },
					createElement("div", null,
						createElement("div", { className: "vei_inline_tip_title" }, "Vercel Token Pass"),
						createElement("div", { className: "vei_inline_tip_sub" }, PLAN_LABEL[kind] || "AI Gateway"),
					),
					createElement("span", { className: "vei_inline_tip_live" },
						props.busy ? "刷新中…" : (loading ? "读取中…" : (data.fetchedAt ? "更新于 " + formatFetchedAt(data.fetchedAt) : "")),
					),
				),
				data && data.error ? createElement("div", { className: "vei_inline_tip_error" }, data.error) : null,
				loading ? createElement("div", { className: "vei_inline_tip_empty" }, "正在读取用量…") : null,
				plan ? createElement("div", { className: "vei_inline_account" },
					createElement("div", { className: "vei_inline_account_head" },
						createElement("span", { className: "vei_inline_chip" }, PLAN_LABEL[kind] || "Token Pass"),
						data.stale ? createElement("span", { className: "vei_inline_stale" }, "可能过期") : null,
					),
					detailMetric("月度额度", plan.remainingPercent, formatCountdown(plan.resetsAt)),
					detailAmount(plan.used, plan.granted, plan.remaining),
					win ? detailMetric("5 小时窗口", win.remainingPercent, formatCountdown(win.resetsAt)) : null,
					win ? detailAmount(win.used, win.limit, win.remaining) : null,
					typeof data.balance === "number" ? detailPlain("AI Gateway 余额", formatAmount(data.balance)) : null,
				) : null,
				!loading && !plan
					? createElement("div", { className: "vei_inline_tip_empty" }, data && data.error ? "读取失败，点击重试" : "当前没有生效中的 Token Pass")
					: null,
				createElement("div", { className: "vei_inline_hint" }, "点击立即刷新 · 仅当前 " + PROVIDER + " provider 显示"),
			);
		}

		const panelInput = { background: "var(--dsw-alias-bg-layer-1)", border: "1px solid var(--dsw-alias-border-l1)", borderRadius: "6px", color: "var(--dsw-alias-text-l1)", padding: "5px 8px", fontSize: "12px" };
		const panelBtn = Object.assign({}, panelInput, { cursor: "pointer" });
		const panelMuted = { color: "var(--dsw-alias-text-l1)", fontSize: "12px", lineHeight: 1.5 };

		const ipOrder = (ip) => String(ip).split(".").reduce((n, part) => n * 256 + Number(part), 0);

		// 从 egress 快照构建逐 IP 列表：probe.results 是精确来源，healthy/unhealthy 是旧字段兼容。
		function endpointRows(egress) {
			const probe = egress && egress.probe ? egress.probe : {};
			const map = new Map();
			for (const r of Array.isArray(probe.results) ? probe.results : []) {
				if (r && r.ip) map.set(r.ip, Object.assign({}, r, { ok: r.ok === true, error: r.ok ? null : (r.error || "error") }));
			}
			for (const ip of probe.healthy || []) if (!map.has(ip)) map.set(ip, { ip, ok: true, error: null, latencyMs: null });
			for (const u of probe.unhealthy || []) if (u && u.ip && !map.has(u.ip)) map.set(u.ip, { ip: u.ip, ok: false, error: u.error || "error", latencyMs: u.latencyMs });
			const locked = egress && (egress.lockedIp || (egress.config && egress.config.lockedIp));
			if (locked && !map.has(locked)) map.set(locked, { ip: locked, ok: false, error: "本次未探测", latencyMs: null, placeholder: true });
			return Array.from(map.values()).sort((a, b) => {
				if (a.ip === locked) return -1;
				if (b.ip === locked) return 1;
				if (Boolean(a.ok) !== Boolean(b.ok)) return a.ok ? -1 : 1;
				return ipOrder(a.ip) - ipOrder(b.ip);
			});
		}

		function sourceNames(egress, ip) {
			const names = [];
			for (const r of (egress && egress.resolvers) || []) {
				if (r && Array.isArray(r.ips) && r.ips.includes(ip)) names.push(r.server === "system" ? "系统" : r.server);
			}
			return names.length ? names.join(" / ") : "—";
		}

		function formatClock(ts) {
			if (!ts) return "尚未检查";
			try { return new Date(ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" }); }
			catch { return "—"; }
		}

		function warningLabel(w) {
			if (/^flushdns_failed/.test(w)) return "刷新 DNS 缓存失败";
			if (/^lookup_failed/.test(w)) return "解析确认失败";
			if (w === "aaaa_present") return "域名有 AAAA 记录，hosts 可能无法固定 IPv4";
			if (/^https_verify_failed/.test(w)) return "HTTPS 验证未通过";
			return w;
		}

		function SettingsPanel() {
			const [cfg, setCfg] = react.useState(null);
			const [platform, setPlatform] = react.useState(null);
			const [egress, setEgress] = react.useState(null);
			const [busy, setBusy] = react.useState(false);
			const [message, setMessage] = react.useState(null);
			const [messageError, setMessageError] = react.useState(false);
			const lockReasonId = react.useId();
			const load = react.useCallback(() => {
				return Promise.all([api("/config"), api("/egress")]).then(([c, e]) => {
					setCfg(c.body && c.body.config ? c.body.config : null);
					setPlatform(c.body && c.body.platform ? c.body.platform : null);
					setEgress(e.body || null);
				}).catch((err) => { setMessage(String(err && err.message ? err.message : err)); setMessageError(true); });
			}, []);
			const loadEgress = react.useCallback(() => {
				return api("/egress").then((resp) => { if (resp.ok && resp.body && typeof resp.body === "object") setEgress(resp.body); }).catch(() => {});
			}, []);
			react.useEffect(() => { void load(); }, [load]);
			react.useEffect(() => {
				const id = setInterval(() => { void loadEgress(); }, 10000);
				return () => clearInterval(id);
			}, [loadEgress]);
			const notify = (text, isError) => { setMessage(text); setMessageError(Boolean(isError)); };
			const update = (key, value) => setCfg((prev) => (prev ? Object.assign({}, prev, { [key]: value }) : prev));
			const applyResponse = (resp) => {
				if (resp && resp.body && resp.body.status) {
					if (resp.body.status.config) setCfg((prev) => (prev ? Object.assign({}, prev, resp.body.status.config) : prev));
					setEgress(resp.body.status);
				} else if (resp && resp.body && resp.body.probe) {
					setEgress(resp.body);
				}
			};
			const save = () => {
				if (!cfg) return;
				setBusy(true); notify(null, false);
				api("/config", { method: "PUT", body: JSON.stringify(cfg) }).then((resp) => {
					setBusy(false);
					if (resp.ok) notify("已保存，插件将自动重启生效。", false);
					else notify(String(resp.body && resp.body.error || "保存失败"), true);
				}).catch((err) => { setBusy(false); notify(String(err && err.message ? err.message : err), true); });
			};
			const act = (path, body, okMessage) => {
				setBusy(true); notify(null, false);
				return api(path, { method: "POST", body: JSON.stringify(body || {}) }).then((resp) => {
					setBusy(false);
					applyResponse(resp);
					if (!resp.ok) { notify(String(resp.body && resp.body.error || "操作失败"), true); return; }
					if (okMessage) notify(okMessage, false);
					if (!resp.body || (!resp.body.status && !resp.body.probe)) return load();
					return undefined;
				}).catch((err) => { setBusy(false); notify(String(err && err.message ? err.message : err), true); });
			};
			const writeDisabled = !platform || !platform.supported || !platform.writable || !platform.writeHostsSupported;
			const lockDisabled = writeDisabled || Boolean(egress && (egress.frozen || egress.encodingIssue || egress.action === "unsupported_hosts_encoding"));
			const locked = egress ? (egress.lockedIp || (egress.config && egress.config.lockedIp) || (cfg && cfg.lockedIp) || "") : ((cfg && cfg.lockedIp) || "");
			const rows = egress ? endpointRows(egress) : [];
			const lockRow = locked ? rows.find((r) => r.ip === locked) : null;
			const hasBlock = egress && egress.managedBlock && egress.managedBlock.present;
			const systemIps = egress && egress.systemAnswer && Array.isArray(egress.systemAnswer.ips) ? egress.systemAnswer.ips : [];
			const warnings = egress && Array.isArray(egress.warnings) ? egress.warnings : [];
			const visibleWarnings = warnings.filter((w) => w !== "unsupported_hosts_encoding" && w !== "locked_unhealthy").map(warningLabel);
			const verifyText = egress && egress.verify ? " · 生效验证：" + (egress.verify.lookup === "ok" ? "解析确认" : "解析未确认") + " / " + (egress.verify.https === "ok" ? "HTTPS 可达" : "HTTPS 未确认") : "";
			const nextText = egress && egress.nextRunAt ? " · 下次检查：" + formatClock(egress.nextRunAt) : "";
			const lockBlockReason = egress && egress.encodingIssue || egress && egress.action === "unsupported_hosts_encoding" ? "hosts 编码异常：修复前不可锁定。" : (egress && egress.frozen ? "hosts 处于写保护：解除前不可锁定。" : "当前无法写入 hosts：不可锁定。");
			const th = (text) => createElement("th", { key: text, scope: "col" }, text);
			return createElement("div", { className: "vei_settings", style: { display: "flex", flexDirection: "column", gap: "10px", padding: "4px 0", maxWidth: "680px" } },
				createElement("div", { style: { fontWeight: 600, fontSize: "13px" } }, "Vercel AI Gateway 端点 IP"),
				createElement("div", { style: panelMuted }, platform ? ("系统：" + platform.os + " · hosts：" + platform.hostsPath + (platform.writable ? "（可写）" : "（不可写）") + (platform.reason ? " · " + platform.reason : "")) : "加载中…"),
				createElement("div", { style: { fontSize: "12px", fontWeight: 600 } },
					locked
						? ("已锁定：" + locked + (lockRow ? (lockRow.ok ? " · 可达" : " · 当前不可达：" + (lockRow.error || "error")) : " · 尚未检查"))
						: "当前：跟随系统 DNS（未锁定）"),
				locked ? createElement("div", { style: panelMuted }, "解除锁定会删除 hosts 托管块并关闭自动回退；停用或卸载前请先解除锁定。") : null,
				createElement("div", { style: { display: "flex", gap: "8px", flexWrap: "wrap", alignItems: "center" } },
					createElement("button", { style: panelBtn, disabled: busy, onClick: () => { void act("/egress/probe", {}, "检查完成。"); } }, busy ? "处理中…" : "立即检查全部 IP"),
					(locked || hasBlock) ? createElement("button", { style: panelBtn, disabled: busy, onClick: () => { void act("/egress/restore", {}, locked ? "已解除锁定并恢复系统 DNS（自动回退已关闭）。" : "已清除 hosts 托管块并关闭自动写。"); } }, locked ? "解除锁定 / 恢复系统 DNS" : "清除 hosts 托管块（并关闭自动写）") : null),
				message ? createElement("div", { role: "status", "aria-live": "polite", style: { fontSize: "12px", fontWeight: messageError ? 600 : undefined, color: "var(--dsw-alias-text-l1)", whiteSpace: "pre-wrap", wordBreak: "break-word" } }, message) : null,
				createElement("div", { style: panelMuted }, "可达仅表示 SNI + 证书校验的 TLS 握手成功，不代表模型 API 可用；本插件不测 TPS。"),
				lockDisabled && egress ? createElement("div", { id: lockReasonId, style: { fontSize: "12px", fontWeight: 600 } }, lockBlockReason) : null,
				egress && rows.length ? createElement("div", { className: "vei_ep_scroll" },
					createElement("table", { className: "vei_ep_table" },
						createElement("thead", null, createElement("tr", null, ["端点 IP", "状态", "TLS 建连", "DNS 来源", "操作"].map(th))),
						createElement("tbody", null, rows.map((r) => {
							const isLocked = r.ip === locked;
							const lockDisabledForRow = busy || !r.ok || lockDisabled;
							return createElement("tr", { key: r.ip, className: isLocked ? "vei_ep_locked" : undefined },
								createElement("td", { className: "vei_ep_ip" }, r.ip, isLocked ? createElement("span", { className: "vei_ep_badge" }, "已锁定") : null),
								createElement("td", null,
									createElement("span", { className: r.ok ? "vei_ep_ok" : "vei_ep_bad" }, r.ok ? "✓ 可达" : "✕ 不可达"),
									!r.ok ? createElement("span", { className: "vei_ep_small" }, " " + (r.error || "error")) : null),
								createElement("td", null, typeof r.latencyMs === "number" ? Math.round(r.latencyMs) + " ms" : "—"),
								createElement("td", null, sourceNames(egress, r.ip)),
								createElement("td", null, isLocked
									? createElement("span", { className: "vei_ep_small" }, "当前锁定")
									: createElement("button", { style: Object.assign({}, panelBtn, lockDisabledForRow ? { opacity: 0.45, cursor: "not-allowed" } : {}), disabled: lockDisabledForRow, "aria-describedby": lockDisabled ? lockReasonId : undefined, "aria-label": "锁定 " + r.ip + (!r.ok ? "（IP 当前不可达）" : (lockDisabled ? "（hosts 当前不可锁定）" : "")), onClick: () => { void act("/egress/lock", { ip: r.ip }, "已锁定 " + r.ip + "；hosts 已写入。"); } }, "锁定"))
							);
						})))) : (egress ? createElement("div", { style: panelMuted }, "还没有探测结果。点击「立即检查全部 IP」列出候选。") : null),
				egress ? createElement("div", { style: panelMuted },
					"上次检查：" + formatClock(egress.lastRunAt) + nextText + " · 系统 DNS 当前返回：" + (systemIps.length ? systemIps.join(", ") : "无") + verifyText) : null,
				egress && egress.error ? createElement("div", { style: { fontSize: "12px", fontWeight: 600 } }, "问题：" + egress.error) : null,
				visibleWarnings.length ? createElement("div", { style: panelMuted }, "提示：" + visibleWarnings.join("; ")) : null,
				hasBlock ? createElement("pre", { style: Object.assign({}, panelMuted, { margin: 0, padding: "8px 10px", borderRadius: "8px", background: "var(--dsw-alias-bg-layer-1)", whiteSpace: "pre-wrap", wordBreak: "break-all", fontSize: "11px" }) }, egress.managedBlock.preview || (egress.managedBlock.ips || []).join(", ")) : null,
				writeDisabled && platform ? createElement("div", { style: { fontSize: "12px", fontWeight: 600 } },
					platform.writeHostsSupported ? "hosts 不可写，无法写 hosts 锁定；仍可检查并列出 IP。" : "当前平台不开放 hosts 写入。") : null,
				egress && (egress.encodingIssue || egress.action === "unsupported_hosts_encoding") ? createElement("div", { style: { fontSize: "12px", fontWeight: 600 } },
					"hosts 编码异常：" + (egress.encodingIssue && egress.encodingIssue.kind === "nul_prefix" ? "开头有 " + egress.encodingIssue.prefixBytes + " 个 NUL 字节" : (egress.encodingIssue && egress.encodingIssue.kind === "utf16le" ? "UTF-16LE BOM" : (egress.encodingIssue && egress.encodingIssue.kind === "utf16be" ? "UTF-16BE BOM" : "含 NUL 字节"))) + "；不会自动改动。点「备份并修复 hosts 编码」会先自动备份，再修复。") : null,
				egress && egress.frozen ? createElement("div", { style: { fontSize: "12px", fontWeight: 600 } }, "hosts 处于写保护（" + (egress.frozen.action || "frozen") + "）。请检查备份后解除；确认手工修复后可点「已手工修复，确认并解冻」。") : null,
				cfg ? createElement("label", { style: { display: "flex", gap: "8px", alignItems: "center", fontSize: "13px" } },
					createElement("input", { type: "checkbox", checked: Boolean(cfg.probeEnabled), onChange: (e) => update("probeEnabled", e.target.checked) }),
					"持续检查 ai-gateway.vercel.sh 的候选 IP（默认开）") : null,
				cfg ? createElement("label", { style: { display: "flex", gap: "8px", alignItems: "center", fontSize: "13px", opacity: writeDisabled ? 0.55 : 1 } },
					createElement("input", { type: "checkbox", checked: Boolean(cfg.writeHosts), disabled: writeDisabled, onChange: (e) => update("writeHosts", e.target.checked) }),
					"系统 DNS 异常时自动回退 hosts（默认关；有锁定 IP 时忽略）") : null,
				cfg ? createElement("div", { style: { display: "flex", gap: "10px", alignItems: "center", fontSize: "12px", flexWrap: "wrap" } },
					createElement("span", null, "检查间隔（分钟）"),
					createElement("input", { "aria-label": "检查间隔（分钟）", style: Object.assign({}, panelInput, { width: "56px" }), type: "number", min: 1, max: 60, value: cfg.intervalMinutes, onChange: (e) => update("intervalMinutes", Number(e.target.value)) }),
					createElement("span", null, "失败阈值"),
					createElement("input", { "aria-label": "失败阈值", style: Object.assign({}, panelInput, { width: "56px" }), type: "number", min: 1, max: 5, value: cfg.failThreshold, onChange: (e) => update("failThreshold", Number(e.target.value)) })) : null,
				createElement("div", { style: { display: "flex", gap: "8px", flexWrap: "wrap" } },
					createElement("button", { style: panelBtn, disabled: busy || !cfg, onClick: save }, busy ? "处理中…" : "保存设置"),
					egress && egress.frozen ? createElement("button", { style: panelBtn, disabled: busy, onClick: () => { void act("/egress/restore", { skipBackupRestore: true }, "已确认解冻。"); } }, "已手工修复，确认并解冻") : null,
					egress && (egress.encodingIssue || egress.action === "unsupported_hosts_encoding") ? createElement("button", { style: panelBtn, disabled: busy, onClick: () => { void act("/egress/repair", {}, "已尝试修复 hosts 编码。"); } }, "备份并修复 hosts 编码") : null),
			);
		}

		function VercelUsageIndicator(props) {
			const directory = props.directory;
			const directoryState = react.useSyncExternalStore(
				(listener) => directory.subscribe(listener),
				() => directory.getSnapshot(),
				() => directory.getSnapshot(),
			);
			const provider = directoryState && directoryState.current && directoryState.current.provider;
			const enabled = directoryState && directoryState.status === "ready" && provider === PROVIDER;
			const { data, busy, load } = useUsage(enabled);
			const [hovered, setHovered] = react.useState(false);
			const [focused, setFocused] = react.useState(false);
			const tooltipId = react.useId();

			if (!enabled) return null;

			const loading = !data || data.phase === "init";
			const error = data && data.error;
			const plan = data && data.plan ? data.plan : null;
			const win = data && data.window ? data.window : null;

			// 没有生效中的 Token Pass（且不是加载/错误态）⇒ 整个用量条隐藏。
			if (!loading && data && data.ok && plan === null) return null;

			let rows;
			if (loading) {
				rows = [{ label: "5h", loading: true }, { label: "M", loading: true }];
			} else if (plan) {
				rows = [];
				if (win) rows.push({ label: "5h", percent: win.remainingPercent });
				if (typeof plan.remainingPercent === "number") rows.push({ label: "M", percent: plan.remainingPercent });
				if (rows.length === 0) rows.push({ label: "M", percent: undefined });
			} else {
				rows = [{ label: "M", percent: undefined }];
			}

			const planName = plan ? (PLAN_LABEL[plan.kind] || "Token Pass") : "Vercel Token Pass";
			const summary = loading
				? "Vercel Token Pass 用量读取中"
				: error && !plan
					? "Vercel Token Pass 用量异常：" + error
					: planName + "："
						+ (win ? "5h 剩余 " + formatPercent(win.remainingPercent) + "，" : "")
						+ (typeof plan.remainingPercent === "number"
							? "月剩余 " + formatPercent(plan.remainingPercent)
							: "月度剩余 " + formatAmount(plan.remaining))
						+ "；点击刷新";

			const showTooltip = hovered || focused;
			return createElement("span", {
				className: "vei_inline_host",
				"data-vercel-endpointlock": "true",
				"data-vercel-tokenpass-provider": provider,
				onMouseEnter: () => setHovered(true),
				onMouseLeave: () => setHovered(false),
			},
				createElement("button", {
					type: "button",
					className: "vei_inline",
					"aria-label": summary,
					"aria-busy": busy || loading ? "true" : "false",
					"aria-describedby": showTooltip ? tooltipId : undefined,
					title: summary,
					"data-busy": busy ? "true" : undefined,
					onClick: () => { void load(true); },
					onFocus: () => setFocused(true),
					onBlur: () => setFocused(false),
				},
					createElement("span", { className: "vei_inline_rows" },
						rows.map((row, index) => createElement(CompactQuotaLine, {
							key: index,
							label: row.label,
							percent: row.percent,
							loading: row.loading,
						})),
					),
				),
				showTooltip ? createElement(DetailPanel, { id: tooltipId, data, busy }) : null,
			);
		}

		function apply(ctx) {
			ensureStyle();
			if (!ctx || typeof ctx.inject !== "function") return;
			ctx.inject(["slots", "modelDirectories"], (scope) => {
				if (!scope || !scope.slots || !scope.modelDirectories) return;
				scope.slots.inject("plugins.bundle.config", () => scope.slots.register({
					name: "plugins.bundle.config",
					key: "dsh-vercel-endpointlock",
				}, SettingsPanel));
				scope.slots.inject("settings.section", () => scope.slots.register({
					name: "settings.section",
					id: "vercel-endpointlock",
					order: 28,
					label: "Vercel 端点 IP",
				}, SettingsPanel));
				scope.slots.inject("conversation.input.right", () => scope.slots.register({
					name: "conversation.input.right",
					id: "vercel-endpointlock",
					order: 31,
					label: "Vercel Token Pass",
					inject: (sessionId) => ({
						directory: scope.modelDirectories.directoryFor(sessionId).store,
					}),
				}, VercelUsageIndicator));
			});
		}

		exports.apply = apply;
		exports.inject = inject;
		return module.exports;
	},
});

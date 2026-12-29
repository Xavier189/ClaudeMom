#!/usr/bin/env node
/**
 * Claude.app 桌面门控自动化审计脚本（ASAR 静态扫描，不执行任何打包代码）
 *
 * 用法：
 *   node scripts/audit-claude-gates.mjs [--asar <path>] [--json] [--strict]
 *
 * 输出：
 *   1. 已下线门控（proxy.mjs 仍在下发但当前 Claude.app app.asar 中已无读取点）
 *   2. 禁区门控告警（如 pageCodeCacheOffLatched、自动更新、云端桥接开启、Spare 预热池等）
 *   3. 官方 3P forced=true / forcedFor 分组但尚未评估的新增门控
 *   4. 1P 专属 latched 启动性能门控对照表
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DEFAULT_ASAR_PATH = "/Applications/Claude.app/Contents/Resources/app.asar";
const PROXY_PATH = path.join(REPO_ROOT, "crates/claude-local/runtime/proxy.mjs");

// 明确禁止在 1P 托管模式开启的桌面门控（防止关闭 Code Cache、触发静默更新、401 云桥风暴或模型改写）
export const FORBIDDEN_ENABLED_GATES = new Map([
  ["1817273986", "pageCodeCacheOffLatched（会设 v8CacheOptions:'none' 关闭 V8 Code Cache）"],
  ["4293378213", "shouldAnnounceBridgeComputerUse（云端 wss://bridge 401 重连风暴）"],
  ["574954405", "反转 killswitch（true 会关闭 Bash 子进程内存压力监控）"],
  ["2341459129", "反转 killswitch（true 会关闭 NetworkService 崩溃恢复与旧请求清理）"],
  ["2543758118", "Spare 预热池（16GB 机器内存颠簸）"],
  ["1703762832", "CLI 拒答回退改写会话模型（与代理模型映射冲突）"],
  ["1951152674", "云端会话远程操控本机浏览器"],
  ["3366735351", "自动更新门控（防静默升级破坏按版本适配）"],
  ["3023518717", "自动更新门控"],
  ["3691521536", "自动更新门控（stealth-update）"],
  ["1460276729", "自动更新门控"],
  ["476513332", "自动更新门控"],
  ["1131777852", "自动更新门控"],
  ["3721802999", "自动更新门控"],
]);

// 已审阅并确认有意不开启的官方 forced=true 门控（云端协同、3P 网关专属、孤儿项或已有替代方案）
export const KNOWN_SKIPPED_FORCED_GATES = new Set([
  // 孤儿项（注册表存在但无读取点）
  "1422813386", "2137940347", "3308822215", "3580627877", "3586389629", "3761172943",
  // 自动更新
  "3366735351", "3023518717", "3691521536", "1460276729", "476513332", "1131777852", "3721802999",
  // 云端协同 / 远程会话宿主 / Handoff
  "2049450122", "1096961350",
  // 1P OAuth / 3P 组织策略 / 3P 网关专属 / WSL
  "884132720", "2186216562", "2703322314", "1809310457", "1215234211",
  "1143815894", "2715281412", "3724674924", "1338660703", "2794454688", "2109448860", "2019751727",
  // 拒答改写模型 / 原生 Frame Artifacts 窗格 / git 维护与内存/网络恢复反转 killswitch
  "1703762832", "2115990222", "3298709439", "574954405", "2341459129",
  // 19.9903.1 审阅确认有意跳过：限制性站点/工具/worktree 拦写、云端跳转/SSH 组织策略、实验参数与多噪音弹窗
  // - 2051942385 (cicCanUseToolEnabled)：对 Chrome MCP 增加额外站点拒绝校验
  // - 3424551112 (autoModeCheckDecidesCoworksOwnTools)：对 Cowork 自有工具额外跑 auto-mode 分类检查
  // - 2393677837：开启严格 worktree 写入拦截（evaluateSessionWorktreeGuard）
  // - 1743527783 / 3419852220：限额自动续跑及其反转关闭开关（switched_off）
  // - 1002551493 / 3821337517 / 4273280045：SSH 远端预览关闭 / dev CLI 远端门控 / SSH 托管 deny 策略读取
  // - 2307090146：组织策略加密 CLI 权限表（cowork-enabled-cli-ops）
  // - 3695635861 / 947940350：云端 /epitaxy/ 跳转与 MCP 预览 iframe 反转策略
  // - 1772661387 / 3961433847：find-in-page 实验查询参数与额外 MCP 失败弹窗
  // - 3045399524 / 3229517805：未来模型名专属对象门控与实验性 artifact verifyTools
  // - 503539712 (19.28495.1)：SSH worktree host-hook 组织策略守卫（与 2703322314 配套）
  // - 1319166319 (20.3155.1)：RemotePluginSync 远端 SSH 插件 hooks 同步宽容项（本地 macOS 不走远端 SSH 插件同步）
  // - 2114777685 (20.3155.1)：Cowork 引导工具 show_onboarding_role_picker（本地托管模式无云端商店自动装插件，避免空增工具 schema token）
  "2051942385", "3424551112", "2393677837", "1743527783", "3419852220",
  "1002551493", "3821337517", "4273280045", "2307090146", "3695635861",
  "947940350", "1772661387", "3961433847", "3045399524", "3229517805",
  "503539712", "1319166319", "2114777685",
]);

// 已审阅并确认有意整组跳过的官方 forcedFor 分组（本地 1P 不适用）
export const KNOWN_SKIPPED_FORCED_FOR_GROUPS = new Set([
  // 云端远程会话宿主设备体系（sessionHostDevice）
  "sessionHostDevice",
]);

// 已审阅并确认有意不开启的官方 forcedFor 门控（按分组归档，防止未来新增同类门控漏审）
export const KNOWN_SKIPPED_FORCED_FOR_GATES = new Set([
  // builtinBrowser (20.3155.2 审阅)：密码/验证码自动填充（formToolsOn / chromeFill*）、Touch ID 填密与实验 UI 参数，非内置浏览核心能力
  "161716843", "166642959", "274468252", "447418480", "511199567",
  "1088218817", "1534888562", "1755705823", "1818847113", "1906965202",
  "2107007814", "2359567675", "2633226894", "2658633724", "2665595471",
  "2719864919", "2752279777", "2752563396", "2926988231", "2931027989",
  "2993351602", "3053581040", "3056701297", "3197767574", "3448309137",
  "3478433205", "3566283568", "3596291580", "3782398516", "3979481272",
  "4044371988", "4109604997",
  // iosSimulator (20.3155.2 审阅)：次要模拟 watch 模式参数
  "1837970226",
]);

function readExactly(fd, length, position) {
  const buf = Buffer.allocUnsafe(length);
  let offset = 0;
  while (offset < length) {
    const n = fs.readSync(fd, buf, offset, length - offset, position + offset);
    if (n === 0) throw new Error("Unexpected EOF reading ASAR");
    offset += n;
  }
  return buf;
}

export function readAsarViteBuildChunks(asarPath) {
  const fd = fs.openSync(asarPath, "r");
  try {
    const pre = readExactly(fd, 16, 0);
    const headerPayloadLen = pre.readUInt32LE(4);
    const jsonLen = pre.readUInt32LE(12);
    const headerBuf = readExactly(fd, jsonLen, 16);
    const header = JSON.parse(headerBuf.toString("utf8"));
    const dataOffset = 8 + headerPayloadLen;
    const chunks = new Map();

    const walk = (node, prefix) => {
      if (!node?.files) return;
      for (const [name, child] of Object.entries(node.files)) {
        const rel = prefix ? `${prefix}/${name}` : name;
        if (child.files) {
          walk(child, rel);
        } else if (rel.startsWith(".vite/build/") && rel.endsWith(".js") && !child.unpacked && typeof child.size === "number") {
          const offset = Number(child.offset);
          if (Number.isFinite(offset) && child.size > 0 && child.size <= 32 * 1024 * 1024) {
            chunks.set(rel, readExactly(fd, child.size, dataOffset + offset).toString("utf8"));
          }
        }
      }
    };
    walk(header, "");
    return chunks;
  } finally {
    fs.closeSync(fd);
  }
}

export function extractProxyDesktopGates(proxySource) {
  const start = proxySource.indexOf('p === "/api/desktop/features"');
  if (start < 0) throw new Error("proxy.mjs 中未找到 /api/desktop/features 路由");
  const end = proxySource.indexOf("return json(res, { features });", start);
  if (end < 0) throw new Error("proxy.mjs 中未找到 /api/desktop/features 结尾");
  const block = proxySource.slice(start, end);

  // 去掉注释行，防止注释中提到的已下线/禁用 id 被误计为下发项
  const codeOnly = block.replace(/\/\/[^\n]*/g, "").replace(/\/\*[\s\S]*?\*\//g, "");

  const disabledIds = new Set();
  for (const m of codeOnly.matchAll(/features\["(\d{7,10})"\]\s*=\s*forcedDesktopFeature\(\s*false\s*\)/g)) {
    disabledIds.add(m[1]);
  }
  const allIds = new Set();
  for (const m of codeOnly.matchAll(/"(\d{7,10})"/g)) {
    allIds.add(m[1]);
  }
  const enabledIds = new Set([...allIds].filter((id) => !disabledIds.has(id)));
  return { allIds, enabledIds, disabledIds };
}

export function extractBundleGateFacts(chunks) {
  const forcedTrue = new Set();
  const forcedObject = new Set();
  const forcedFor = new Map(); // id -> { group, value }
  const latchedGates = new Map(); // id -> preferenceName
  const registryIds = new Set();
  const readHits = new Map(); // id -> count outside registry table

  for (const [, text] of chunks) {
    // 1. 提取注册表条目：<id>:{rule:"forced"|"forcedOnMac"|"forcedExceptOnWindows"|"forcedFor"|"remote",...}
    for (const m of text.matchAll(/(?:^|[,{\s])"?(\d{7,10})"?:\{rule:"(forced|forcedOnMac|forcedExceptOnWindows|forcedFor|remote)"(?:,group:"([^"]+)")?(?:,value:([^,}]+|\{[^}]*\}))?/g)) {
      const [, id, rule, group, rawVal] = m;
      registryIds.add(id);
      if (rule === "forced" || rule === "forcedOnMac" || rule === "forcedExceptOnWindows") {
        if (rawVal === "!0" || rawVal === "true") forcedTrue.add(id);
        else if (rawVal && rawVal.startsWith("{")) forcedObject.add(id);
      } else if (rule === "forcedFor" && group) {
        forcedFor.set(id, { group, value: rawVal ?? "" });
      }
    }

    // 2. 提取 1P latched 门控：任意压缩函数名 X("id","xxxLatched") 或 {gate:"id",preference:"xxxLatched"}
    for (const m of text.matchAll(/[A-Za-z_$][\w$]*\("(\d{7,10})","([A-Za-z0-9_]+Latched)"\)/g)) {
      latchedGates.set(m[1], m[2]);
    }
    for (const m of text.matchAll(/\{gate:"(\d{7,10})",preference:"([A-Za-z0-9_]+Latched)"/g)) {
      latchedGates.set(m[1], m[2]);
    }

    // 3. 统计所有被引用的 7-10 位门控字面量（排除注册表键位置）
    for (const m of text.matchAll(/"(\d{7,10})"/g)) {
      const id = m[1];
      readHits.set(id, (readHits.get(id) || 0) + 1);
    }
  }

  return { forcedTrue, forcedObject, forcedFor, latchedGates, registryIds, readHits };
}

export function auditGates(proxySource, chunks) {
  const proxy = extractProxyDesktopGates(proxySource);
  const bundle = extractBundleGateFacts(chunks);

  const retired = [...proxy.allIds].filter((id) => !bundle.readHits.has(id)).sort();
  const forbiddenEnabled = [...proxy.enabledIds]
    .filter((id) => FORBIDDEN_ENABLED_GATES.has(id))
    .map((id) => ({ id, reason: FORBIDDEN_ENABLED_GATES.get(id) }))
    .sort((a, b) => a.id.localeCompare(b.id));

  const unreviewedForced = [...bundle.forcedTrue]
    .filter((id) => !proxy.allIds.has(id) && !KNOWN_SKIPPED_FORCED_GATES.has(id) && bundle.readHits.has(id))
    .sort();

  const unreviewedForcedObjects = [...bundle.forcedObject]
    .filter((id) => !proxy.allIds.has(id) && !KNOWN_SKIPPED_FORCED_GATES.has(id) && bundle.readHits.has(id))
    .sort();

  const unreviewedForcedFor = [];
  const groupStats = new Map();
  for (const [id, info] of bundle.forcedFor.entries()) {
    const stat = groupStats.get(info.group) || {
      group: info.group,
      total: 0,
      emitted: 0,
      skipped: 0,
      unreviewed: 0,
      groupSkipped: KNOWN_SKIPPED_FORCED_FOR_GROUPS.has(info.group),
    };
    stat.total += 1;
    if (proxy.allIds.has(id)) {
      stat.emitted += 1;
    } else if (
      stat.groupSkipped ||
      KNOWN_SKIPPED_FORCED_FOR_GATES.has(id) ||
      KNOWN_SKIPPED_FORCED_GATES.has(id) ||
      !bundle.readHits.has(id)
    ) {
      stat.skipped += 1;
    } else {
      stat.unreviewed += 1;
      unreviewedForcedFor.push({ id, group: info.group, value: info.value });
    }
    groupStats.set(info.group, stat);
  }
  unreviewedForcedFor.sort((a, b) => a.group.localeCompare(b.group) || a.id.localeCompare(b.id));
  const forcedForSummary = [...groupStats.values()].sort((a, b) => a.group.localeCompare(b.group));

  const latchedSummary = [...bundle.latchedGates.entries()]
    .map(([id, preference]) => ({
      id,
      preference,
      emitted: proxy.enabledIds.has(id),
      isKillswitch: /(?:Disabled|Off)Latched$/.test(preference),
    }))
    .sort((a, b) => a.preference.localeCompare(b.preference));

  return {
    proxyGateCount: proxy.allIds.size,
    bundleRegistryCount: bundle.registryIds.size,
    retired,
    forbiddenEnabled,
    unreviewedForced,
    unreviewedForcedObjects,
    unreviewedForcedFor,
    forcedForSummary,
    latchedSummary,
  };
}

export function parseAuditArgs(argv) {
  let asarPath = DEFAULT_ASAR_PATH;
  let json = false;
  let strict = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--json") json = true;
    else if (arg === "--strict") strict = true;
    else if (arg === "--asar" && argv[i + 1]) asarPath = argv[++i];
    else if (arg === "--help" || arg === "-h") return { help: true };
    else throw new Error(`未知参数: ${arg}`);
  }
  return { asarPath, json, strict, help: false };
}

function main() {
  const opts = parseAuditArgs(process.argv.slice(2));
  if (opts.help) {
    console.log("用法：node scripts/audit-claude-gates.mjs [--asar <app.asar>] [--json] [--strict]");
    return;
  }
  if (!fs.existsSync(opts.asarPath)) {
    throw new Error(`未找到 Claude.app 资源包：${opts.asarPath}`);
  }
  const proxySource = fs.readFileSync(PROXY_PATH, "utf8");
  const chunks = readAsarViteBuildChunks(opts.asarPath);
  const report = auditGates(proxySource, chunks);

  if (opts.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(`• 已审计 proxy.mjs 桌面门控：${report.proxyGateCount} 项 | app.asar 注册表：${report.bundleRegistryCount} 项`);
    console.log(`• 已下线门控 (${report.retired.length})：${report.retired.length ? report.retired.join(", ") : "无"}`);
    console.log(`• 禁区误开门控 (${report.forbiddenEnabled.length})：${report.forbiddenEnabled.length ? report.forbiddenEnabled.map((x) => `${x.id}(${x.reason})`).join("; ") : "无"}`);
    console.log(`• 未审阅的官方 forced=true 门控 (${report.unreviewedForced.length})：${report.unreviewedForced.length ? report.unreviewedForced.join(", ") : "无"}`);
    console.log(`• 未审阅的官方 forced 对象门控 (${report.unreviewedForcedObjects.length})：${report.unreviewedForcedObjects.length ? report.unreviewedForcedObjects.join(", ") : "无"}`);
    console.log(`• 未审阅的官方 forcedFor 门控 (${report.unreviewedForcedFor.length})：${report.unreviewedForcedFor.length ? report.unreviewedForcedFor.map((x) => `${x.group}:${x.id}(${x.value})`).join(", ") : "无"}`);
    const activeLatched = report.latchedSummary.filter((x) => x.emitted).map((x) => `${x.id}(${x.preference})`);
    console.log(`• 已开启的 1P latched 门控 (${activeLatched.length})：${activeLatched.join(", ") || "无"}`);
  }

  if (opts.strict && (report.retired.length > 0 || report.forbiddenEnabled.length > 0)) {
    process.exit(1);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main();
  } catch (err) {
    console.error(`✗ 门控审计失败：${err.message || err}`);
    process.exit(1);
  }
}

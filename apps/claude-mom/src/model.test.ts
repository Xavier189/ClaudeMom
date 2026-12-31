import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { SECRET_MASK, applyFetchedModels, canRepairDictation, claudeState, compareVersions, configInputText, configValues, emptyProfile, extensionRuntimeNote, formatBytes, formatWindow, hostOf, localizedText, modelLabel, needsDictationDownload, normalizeModels, parseConfigInput, profileProblem, reconcileStorageSelection, restartMessage, sanitizeSmallModel, selectableStorageItems, setupSteps, templateLabel, type ClaudeStatus, type ExtensionConfigField, type ExtensionInfo, type StorageItem } from "./model.ts";

const status = (patch: Partial<ClaudeStatus> = {}): ClaudeStatus => ({
  supported: true, sourceApp: "", version: "1.0", claudeRunning: false, running: false, connected: false,
  caReady: true, caTrusted: true, caMachineSupported: true, caMachineTrusted: false, nodeAvailable: true, dictationReady: true, models: [], needsRestart: false,
  config: { enabled: true, model: "", localization: true, voiceInput: false, computerUse: false, backgroundMode: false },
  ...patch,
});

test("上游表单：要有效的 Base URL 和默认模型，不能写到 /v1/messages", () => {
  const profile = { ...emptyProfile(), baseUrl: "https://api.example.com", model: "glm-5" };
  assert.equal(profileProblem(profile), null);
  assert.equal(profileProblem({ ...profile, baseUrl: "" }), "填一个 Base URL");
  assert.equal(profileProblem({ ...profile, baseUrl: "api.example.com" }), "Base URL 不是有效地址");
  assert.equal(profileProblem({ ...profile, baseUrl: "ftp://x" }), "Base URL 要以 http:// 或 https:// 开头");
  assert.match(profileProblem({ ...profile, baseUrl: "https://x/v1/messages" }) ?? "", /不要带/);
  assert.equal(profileProblem({ ...profile, model: " " }), "选一个默认模型");
  assert.equal(hostOf("http://127.0.0.1:3425"), "127.0.0.1:3425");
});

test("模型列表去重，默认模型排第一", () => {
  assert.deepEqual(normalizeModels(["b", " a ", "b", ""], "a"), ["a", "b"]);
});

test("拉取模型时自动清理已失效的默认模型和快速模型，防止幽灵模型残留", () => {
  const current = {
    ...emptyProfile(),
    model: "old/default-model",
    smallModel: "old/small-model",
    models: ["old/default-model", "old/small-model"],
    contextWindow: 200_000,
    modelNames: { "old/small-model": "Old Small" },
  };
  const fetched = [
    { id: "new/a", displayName: "Model A", contextWindow: 1_000_000 },
    { id: "new/b", displayName: "Model B", contextWindow: 200_000 },
  ];
  const updated = applyFetchedModels(current, fetched);
  assert.equal(updated.model, "new/a");
  assert.equal(updated.smallModel, "");
  assert.deepEqual(updated.models, ["new/a", "new/b"]);
  assert.equal(updated.contextWindow, 1_000_000);
  assert.equal(updated.modelNames["new/a"], "Model A");

  // 仍在最新列表里的默认模型和快速模型应保持原选择
  const kept = applyFetchedModels({ ...updated, model: "new/b", smallModel: "new/a" }, fetched);
  assert.equal(kept.model, "new/b");
  assert.equal(kept.smallModel, "new/a");
  assert.deepEqual(kept.models, ["new/b", "new/a"]);

  // 上游返回空列表时不破坏已有手填模型，同时清理不在池内的快速模型
  const emptyResult = applyFetchedModels(
    { ...emptyProfile(), model: "manual/a", smallModel: "stale/b", models: ["manual/a"] },
    [],
  );
  assert.equal(emptyResult.model, "manual/a");
  assert.equal(emptyResult.smallModel, "");
  assert.deepEqual(emptyResult.models, ["manual/a"]);

  assert.equal(sanitizeSmallModel("new/a", ["new/b", "new/a"], "new/b"), "new/a");
  assert.equal(sanitizeSmallModel("stale/x", ["new/b", "new/a"], "new/b"), "");
  assert.equal(sanitizeSmallModel("  ", ["new/a"], "new/a"), "");
});

test("模型展示名对带前缀的裸名称自动补齐来源，避免同名供应商混淆", () => {
  const profile = {
    modelNames: {
      "zhipu/glm-5.4": "GLM-5.4",
      "joycode/glm-5.4-hash": "GLM-5.4 · JoyCode",
      "deepseek-flash": "DeepSeek Flash",
    },
  };
  assert.equal(modelLabel(profile, "zhipu/glm-5.4"), "GLM-5.4 · zhipu");
  assert.equal(modelLabel(profile, "joycode/glm-5.4-hash"), "GLM-5.4 · JoyCode");
  assert.equal(modelLabel(profile, "deepseek-flash"), "DeepSeek Flash");
  assert.equal(modelLabel(profile, "other/model-x"), "other/model-x");
});

test("Responses 接口保留 /v1，Anthropic 仍使用根地址", () => {
  const profile = { ...emptyProfile(), baseUrl: "https://responses.example/v1", model: "gpt-6-astra", apiFormat: "openai_responses" as const };
  assert.equal(profileProblem(profile), null);
  assert.match(profileProblem({ ...profile, baseUrl: "https://responses.example/v1/responses" }) ?? "", /不要带 \/responses/);
  assert.match(profileProblem({ ...profile, apiFormat: "anthropic" }) ?? "", /不要带 \/v1/);
  assert.equal(emptyProfile().apiFormat, "anthropic");
});

test("状态文案：已连接、运行中、外部打开、未启动", () => {
  assert.deepEqual(claudeState(null, null), { text: "正在检测 Claude…", tone: "busy" });
  assert.equal(claudeState(status({ connected: true }), null).tone, "ok");
  assert.equal(claudeState(status({ claudeRunning: true }), null).tone, "warn");
  assert.equal(claudeState(status(), null).text, "未启动");
  assert.equal(claudeState(status(), "launch").text, "正在启动…");
  assert.equal(claudeState(status({ supported: false }), null).text, "没有找到 Claude Desktop");
});

test("启动前清单按顺序列出缺的步骤", () => {
  const ready = { ...emptyProfile(), baseUrl: "https://a.example", model: "m" };
  assert.deepEqual(setupSteps(status(), ready), []);
  assert.deepEqual(setupSteps(status({ caTrusted: false, nodeAvailable: false }), null).map((step) => step.id), ["upstream", "node", "trust"]);
  // 没认出 Claude 时缺 Node 的提示也要在（#46）。
  assert.deepEqual(setupSteps(status({ supported: false, nodeAvailable: false }), ready).map((step) => step.id), ["node"]);
  // 第三方模式不经代理：不要求信任证书。
  assert.deepEqual(setupSteps(status({ caTrusted: false, config: { ...status().config, threePMode: true } }), null).map((step) => step.id), ["upstream"]);
});

test("配置变化、服务未响应和未连接显示各自原因", () => {
  const attached = status({ claudeRunning: true, localProcess: true, running: true, needsRestart: true });
  assert.equal(restartMessage(null), null);
  assert.equal(restartMessage(status()), null);
  assert.match(restartMessage(attached) ?? "", /连接配置已变更/);
  const unavailable = { ...attached, running: false };
  assert.match(restartMessage(unavailable) ?? "", /本地服务未响应/);
  assert.equal(claudeState(unavailable, null).tone, "warn");
  assert.equal(claudeState(attached, null).text, "运行中");
  assert.match(restartMessage({ ...attached, localProcess: false }) ?? "", /尚未连接/);
});

test("窗口显示", () => {
  assert.equal(formatWindow(null), "200k");
  assert.equal(formatWindow(1_000_000), "1M");
  assert.equal(formatWindow(1_100_000), "1.1M");
  assert.equal(formatWindow(400_000), "400k");
});

test("前端调用的命令都在后端注册了", () => {
  const app = readFileSync(new URL("./ClaudeMomApp.tsx", import.meta.url), "utf8");
  const lib = readFileSync(new URL("../src-tauri/src/lib.rs", import.meta.url), "utf8");
  // 命令名有的直接传给 invoke，有的经 bookCall 转一手：按字面量收。
  const called = new Set([...app.matchAll(/"(claude_(?:mom|local)_[a-z_]+)"/g)].map((match) => match[1]));
  assert.ok(called.size >= 9, [...called].join(","));
  for (const command of called) assert.ok(new RegExp(`::${command},`).test(lib), `${command} 没有注册`);
});

test("recorded template versions are labelled by build date and id", () => {
  const label = templateLabel({ build: "a4ced7f85b", builtAt: 1794603257 });
  assert.match(label, /^2026-11-1[34] · a4ced7f85b$/);
  assert.equal(templateLabel({ build: "x1", builtAt: null }), "x1");
});

test("扩展版本按语义化版本比较", () => {
  const ordered = ["0.9.10", "1.0.0-alpha", "1.0.0-alpha.1", "1.0.0-alpha.beta", "1.0.0-beta.2", "1.0.0-beta.11", "1.0.0-rc.1", "1.0.0", "1.0.1", "1.10.0", "2.0.0"];
  for (let index = 1; index < ordered.length; index++) {
    assert.equal(compareVersions(ordered[index], ordered[index - 1]), 1, `${ordered[index]} > ${ordered[index - 1]}`);
    assert.equal(compareVersions(ordered[index - 1], ordered[index]), -1);
  }
  assert.equal(compareVersions("1.0.0+build.5", "1.0.0"), 0);
  assert.equal(compareVersions("abc", "1.0.0"), 0);
});

const field = (extra: Partial<ExtensionConfigField>): ExtensionConfigField => ({
  key: "x", type: "string", title: "X", description: "", default: "", options: [], secret: false, ...extra,
});

test("extension config inputs round-trip through text and say what is wrong", () => {
  assert.equal(localizedText({ en: "Minutes", zh: "分钟" }), "分钟");
  assert.equal(localizedText({ en: "Minutes" }), "Minutes");
  assert.equal(localizedText("T"), "T");
  assert.equal(localizedText(null), "");

  const number = field({ type: "number", title: { zh: "分钟" }, min: 1, max: 60 });
  assert.deepEqual(parseConfigInput(number, configInputText(number, 25)), { value: 25 });
  assert.deepEqual(parseConfigInput(number, ""), { error: "「分钟」要填数字" });
  assert.deepEqual(parseConfigInput(number, "0"), { error: "「分钟」不能小于 1" });
  assert.deepEqual(parseConfigInput(number, "61"), { error: "「分钟」不能大于 60" });
  assert.deepEqual(parseConfigInput(field({ type: "boolean" }), "true"), { value: true });
  const select = field({ type: "select", options: [{ value: 1, label: "一" }, { value: "b", label: "B" }] });
  assert.deepEqual(parseConfigInput(select, "1"), { value: 1 }, "选项的值保留原来的类型");
  assert.ok("error" in parseConfigInput(select, "c"));
  const list = field({ type: "array" });
  assert.equal(configInputText(list, undefined), "[]");
  assert.deepEqual(parseConfigInput(list, configInputText(list, ["a", "b"])), { value: ["a", "b"] });
  assert.ok("error" in parseConfigInput(list, "{}"));
  assert.ok("error" in parseConfigInput(field({ type: "object" }), "[1]"));
  assert.ok("error" in parseConfigInput(field({ type: "object" }), "{bad"));

  const schema = [number, field({ key: "token", secret: true }), field({ key: "untouched" })];
  assert.deepEqual(configValues(schema, { x: "5", token: SECRET_MASK }), { values: { x: 5, token: SECRET_MASK } });
  assert.deepEqual(configValues(schema, { x: "abc", token: "" }), { error: "「分钟」要填数字" });
});

import { encodeQr, qrSvgData } from "./qr.ts";

test("the extension row says how a codexpp package is doing in the Claude page", () => {
  const item = (extra: Partial<ExtensionInfo>): ExtensionInfo => ({
    id: "demo", name: "Demo", version: "1.0.0", author: "", description: "", builtin: false, enabled: true, error: null,
    format: "codexpp", capabilities: ["page"], notes: [], configSchema: [], config: {}, runtime: null, ...extra,
  });
  const runtime = (extra: object) => ({ status: "loaded" as const, error: "", unsupported: [], loadedAt: "", ...extra });
  assert.equal(extensionRuntimeNote(item({ format: "manifest" })), null);
  assert.equal(extensionRuntimeNote(item({ enabled: false })), null);
  assert.equal(extensionRuntimeNote(item({ error: "bad" })), null);
  assert.equal(extensionRuntimeNote(item({}))?.tone, "muted");
  assert.deepEqual(extensionRuntimeNote(item({ runtime: runtime({}) })), { tone: "ok", text: "已加载" });
  assert.deepEqual(extensionRuntimeNote(item({ runtime: runtime({ status: "failed", error: "SyntaxError: x\n    at y" }) })), { tone: "error", text: "加载失败：SyntaxError: x" });
  assert.deepEqual(extensionRuntimeNote(item({ runtime: runtime({ error: "page: boom" }) })), { tone: "error", text: "已加载，运行中出错：page: boom" });
  assert.match(extensionRuntimeNote(item({ runtime: runtime({ unsupported: ["registerComposerAction"] }) }))!.text, /registerComposerAction/);
});

test("QR encoder produces valid ISO 18004 matrices with finder/timing patterns and SVG paths", () => {
  const url = "http://192.168.1.42:54321/#pair=abcDEF1234567890";
  const qr = encodeQr(url);
  assert.equal(qr.size, qr.version * 4 + 17);
  assert.ok(qr.version >= 2 && qr.version <= 10);
  // Top-left 7x7 finder outer border and 3x3 center
  for (let i = 0; i < 7; i++) {
    assert.equal(qr.modules[0][i], true);
    assert.equal(qr.modules[6][i], true);
    assert.equal(qr.modules[i][0], true);
    assert.equal(qr.modules[i][6], true);
  }
  assert.equal(qr.modules[3][3], true);
  // Dark module at (size - 8, 8)
  assert.equal(qr.modules[qr.size - 8][8], true);
  // Timing pattern alternates
  assert.equal(qr.modules[6][8], true);
  assert.equal(qr.modules[6][9], false);
  const svg = qrSvgData(url, 2);
  assert.equal(svg.viewBoxSize, qr.size + 4);
  assert.ok(svg.path.startsWith("M2,2h1v1h-1z"));
});

test("formatBytes formats byte sizes cleanly across B/KB/MB/GB", () => {
  assert.equal(formatBytes(0), "0 B");
  assert.equal(formatBytes(512), "512 B");
  assert.equal(formatBytes(1536), "1.5 KB");
  assert.equal(formatBytes(156 * 1024 * 1024), "156 MB");
  assert.equal(formatBytes(Math.round(9.9 * 1024 * 1024 * 1024)), "9.9 GB");
});

test("storage selection reconciles defaults once, preserves user choices on rescan, and excludes running-blocked items", () => {
  const items: StorageItem[] = [
    { id: "cache", title: "旧缓存", description: "", pathDisplay: "~/.cache", bytes: 100, recommended: true, requiresStopped: false },
    { id: "legacy_3p", title: "旧 3P", description: "", pathDisplay: "~/Claude-3p", bytes: 200, recommended: true, requiresStopped: true },
    { id: "optional", title: "可选", description: "", pathDisplay: "~/opt", bytes: 300, recommended: false, requiresStopped: false },
  ];

  // 首次扫描（Claude 运行中）：只默认勾选推荐且不要求停止的条目
  const initialRunning = reconcileStorageSelection(items, new Set(), true, false);
  assert.deepEqual([...initialRunning], ["cache"]);

  // 首次扫描（Claude 未运行）：勾选全部推荐条目
  const initialStopped = reconcileStorageSelection(items, new Set(), false, false);
  assert.deepEqual([...initialStopped].sort(), ["cache", "legacy_3p"]);

  // 后续重扫：保留用户手工取消的项与手工勾选的项，过滤已消失条目
  const userChoice = new Set(["optional", "legacy_3p", "gone"]);
  const afterRescan = reconcileStorageSelection(items, userChoice, false, true);
  assert.deepEqual([...afterRescan].sort(), ["legacy_3p", "optional"]);

  // Claude 启动后，即使 legacy_3p 仍在 selected 中，selectableStorageItems 也必须将其排除
  const actionableWhenRunning = selectableStorageItems(items, afterRescan, true);
  assert.deepEqual(actionableWhenRunning.map((item) => item.id), ["optional"]);
  const actionableWhenStopped = selectableStorageItems(items, afterRescan, false);
  assert.deepEqual(actionableWhenStopped.map((item) => item.id), ["legacy_3p", "optional"]);
});

test("个人 Fork 禁用上游自动更新且所有版本声明保持一致", () => {
  const tauriConf = JSON.parse(readFileSync(new URL("../src-tauri/tauri.conf.json", import.meta.url), "utf8"));
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  const cargoToml = readFileSync(new URL("../../../Cargo.toml", import.meta.url), "utf8");
  const capabilities = JSON.parse(readFileSync(new URL("../src-tauri/capabilities/default.json", import.meta.url), "utf8"));
  const libRs = readFileSync(new URL("../src-tauri/src/lib.rs", import.meta.url), "utf8");

  const workspaceVersion = cargoToml.match(/\[workspace\.package\][\s\S]*?^version\s*=\s*"([^"]+)"/m)?.[1];
  assert.ok(workspaceVersion, "Cargo.toml 缺少 workspace.package.version");
  assert.equal(tauriConf.version, workspaceVersion);
  assert.equal(pkg.version, workspaceVersion);

  assert.equal(tauriConf.bundle?.createUpdaterArtifacts, false);
  assert.equal(tauriConf.plugins?.updater, undefined);
  assert.doesNotMatch(JSON.stringify(tauriConf), /BigPizzaV3\/ClaudeMom\/releases/);
  assert.ok(!capabilities.permissions.includes("updater:default"));
  assert.doesNotMatch(libRs, /tauri_plugin_updater/);
});

test("dictation repair and download entries stay available after interrupted setup", () => {
  const withVoice = (patch: Partial<ClaudeStatus> = {}) => status({
    config: { ...status().config, voiceInput: true },
    ...patch,
  });
  assert.equal(canRepairDictation(withVoice({ dictationCompatReady: false })), true);
  assert.equal(canRepairDictation(withVoice({ dictationCompatReady: true })), false);
  assert.equal(canRepairDictation(withVoice({ dictationCompatReady: false, config: { ...status().config, voiceInput: false } })), false);
  assert.equal(needsDictationDownload(withVoice({ dictationReady: false })), true);
  assert.equal(needsDictationDownload(withVoice({ dictationReady: true })), false);
  for (const mode of [{ threePMode: true }, { enabled: false }]) {
    const inactive = withVoice({ config: { ...status().config, voiceInput: true, ...mode }, dictationReady: false, dictationCompatReady: false });
    assert.equal(canRepairDictation(inactive), false);
    assert.equal(needsDictationDownload(inactive), false);
  }
});

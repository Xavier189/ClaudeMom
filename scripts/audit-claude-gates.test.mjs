import assert from "node:assert/strict";
import test from "node:test";
import { auditGates, extractProxyDesktopGates, parseAuditArgs } from "./audit-claude-gates.mjs";

test("parseAuditArgs parses flags and rejects unknown arguments", () => {
  assert.deepEqual(parseAuditArgs(["--json", "--strict", "--asar", "/tmp/a.asar"]), {
    asarPath: "/tmp/a.asar",
    json: true,
    strict: true,
    help: false,
  });
  assert.throws(() => parseAuditArgs(["--bogus"]));
});

test("auditGates detects retired, forbidden, unreviewed forced, and latched gates", () => {
  const fakeProxy = `
    if (method === "GET" && p === "/api/desktop/features") {
      const features = { "1978029737": forcedDesktopFeature({ coworkNativeFilePreview: true }) };
      // 1817273986 in comment should NOT count
      features["4293378213"] = forcedDesktopFeature(false);
      features["2751228931"] = forcedDesktopFeature(true);
      features["999999999"] = forcedDesktopFeature(true);
      features["3366735351"] = forcedDesktopFeature(true);
      return json(res, { features });
    }
  `;
  const extracted = extractProxyDesktopGates(fakeProxy);
  assert.equal(extracted.disabledIds.has("4293378213"), true);
  assert.equal(extracted.enabledIds.has("1817273986"), false);
  assert.equal(extracted.enabledIds.has("2751228931"), true);

  const chunks = new Map([
    [
      ".vite/build/index.chunk-test.js",
      `var IBo={1978029737:{rule:"forced",value:{coworkNativeFilePreview:!0}},777777777:{rule:"forced",value:!0},
        3824484105:{rule:"forcedFor",group:"builtinBrowser",value:!0},
        161716843:{rule:"forcedFor",group:"builtinBrowser",value:!0},
        49458538:{rule:"forcedFor",group:"sessionHostDevice",value:!0},
        555555555:{rule:"forcedFor",group:"builtinBrowser",value:!0}};
       Y("1978029737");Y("4293378213");Y("777777777");Y("3366735351");
       Y("3824484105");Y("161716843");Y("49458538");Y("555555555");
       D_("2751228931","largerThreadPoolLatched");D_("1817273986","pageCodeCacheOffLatched");
       F_("859980972","macOneProcessLatched");F_("123456789","coworkLocalTasksOffLatched");`,
    ],
  ]);

  const report = auditGates(fakeProxy, chunks);
  assert.deepEqual(report.retired, ["999999999"]);
  assert.deepEqual(report.forbiddenEnabled.map((x) => x.id), ["3366735351"]);
  assert.deepEqual(report.unreviewedForced, ["777777777"]);
  assert.deepEqual(report.unreviewedForcedFor, [
    { id: "3824484105", group: "builtinBrowser", value: "!0" },
    { id: "555555555", group: "builtinBrowser", value: "!0" },
  ]);
  const browserGroup = report.forcedForSummary.find((g) => g.group === "builtinBrowser");
  assert.deepEqual(browserGroup, {
    group: "builtinBrowser",
    total: 3,
    emitted: 0,
    skipped: 1,
    unreviewed: 2,
    groupSkipped: false,
  });
  const hostGroup = report.forcedForSummary.find((g) => g.group === "sessionHostDevice");
  assert.equal(hostGroup.groupSkipped, true);
  assert.equal(hostGroup.unreviewed, 0);
  const pool = report.latchedSummary.find((x) => x.id === "2751228931");
  assert.equal(pool.emitted, true);
  assert.equal(pool.isKillswitch, false);
  const codeCacheOff = report.latchedSummary.find((x) => x.id === "1817273986");
  assert.equal(codeCacheOff.emitted, false);
  assert.equal(codeCacheOff.isKillswitch, true);
  const macOneProc = report.latchedSummary.find((x) => x.id === "859980972");
  assert.equal(macOneProc.preference, "macOneProcessLatched");
  assert.equal(macOneProc.emitted, false);
  assert.equal(macOneProc.isKillswitch, false);
  const tasksOff = report.latchedSummary.find((x) => x.id === "123456789");
  assert.equal(tasksOff.preference, "coworkLocalTasksOffLatched");
  assert.equal(tasksOff.isKillswitch, true);
});

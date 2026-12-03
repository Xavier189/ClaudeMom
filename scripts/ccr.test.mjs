import test from "node:test";
import assert from "node:assert/strict";
import { filterSessions, parseCcrArgs } from "./ccr.mjs";

test("parseCcrArgs parses subcommands, flags, and positional queries", () => {
  assert.deepEqual(parseCcrArgs([]), {
    subcommand: null,
    query: "",
    last: false,
    json: false,
    print: false,
    all: false,
    force: false,
    magpie: false,
    install: false,
    help: false,
    model: null,
    limit: 30,
  });

  const ls = parseCcrArgs(["ls", "招行", "--json", "-n", "10"]);
  assert.equal(ls.subcommand, "ls");
  assert.equal(ls.query, "招行");
  assert.equal(ls.json, true);
  assert.equal(ls.limit, 10);

  const resume = parseCcrArgs(["--last", "--magpie", "--model", "opus", "--print"]);
  assert.equal(resume.last, true);
  assert.equal(resume.magpie, true);
  assert.equal(resume.model, "opus");
  assert.equal(resume.print, true);

  assert.throws(() => parseCcrArgs(["--unknown"]), /未知参数/);
  assert.throws(() => parseCcrArgs(["--model"]), /缺少 --model/);
});

test("filterSessions hides archived by default and matches title, project, cwd, or uuid", () => {
  const sample = [
    {
      sessionId: "local_11111111-1111-4111-8111-111111111111",
      cliSessionId: "11111111-1111-4111-8111-111111111111",
      title: "重写 DCE 与 IVR 随路数据传递",
      projectName: "alpha-bot",
      cwd: "/tmp/alpha-bot",
      isArchived: false,
    },
    {
      sessionId: "local_22222222-2222-4222-8222-222222222222",
      cliSessionId: "22222222-2222-4222-8222-222222222222",
      title: "已归档旧任务",
      projectName: "legacy-repo",
      cwd: "/tmp/legacy-repo",
      isArchived: true,
    },
  ];

  assert.equal(filterSessions(sample, "").length, 1);
  assert.equal(filterSessions(sample, "", { includeArchived: true }).length, 2);
  assert.equal(filterSessions(sample, "legacy").length, 1);
  assert.equal(filterSessions(sample, "11111111").length, 1);
  assert.equal(filterSessions(sample, "dce").length, 1);
});

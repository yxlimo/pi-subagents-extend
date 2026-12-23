// handoff 统一存放的真派单覆盖：任务书（brief）与父会话自动注入。
//
// 契约（与实现单一致，测试侧按公式独立复算路径）：
//   handoffRoot  = <agentDir>/pi-subagents-extend/handoffs
//   repoHandoffRoot = <handoffRoot>/repos/<sanitize(basename(repoRoot))>-<sha256(r)[0:8]>
//   报告路径      = <repoHandoffRoot>/reports/<sanitize(role)>/<deliverable>
//   任务书        = handoffRoot 内任意路径，dispatch 的
//                   options.extensionBindings["pi-subagents-extend/1"].brief 指定；
//   子工具 read_task_brief 无参读取该文件；根外/不存在报错且不泄露内容；
//   父会话没传 bindings 时，扩展仍自动注入 handoff 根，报告照常落 handoff。
//
// 分工：role/e2e-role.test.ts 的用例 2 覆盖「无 bindings + 普通读写角色」的
// deliverable 主路径；这里补它没覆盖的三面 ——
//   1. brief 正例：子会话靠 read_task_brief 工具读到任务书唯一标记（文件只在
//      handoff 根，仓库里没有副本）；
//   2. brief 负例：指向 handoff 根外 / 不存在 → 工具报错、不泄露、子会话不崩；
//   3. 自动注入：父派单不传 bindings、角色 readOnly，只有 output.deliverable，
//      报告仍落到 handoff 根并能写入（readOnly 不挡交付物这一份写）。
//
// 路径都依赖临时 agentDir/project 的真实值，静态 YAML 写不出来：本文件用
// mock-llm 的内联 steps 工厂按公式计算（loadMockFixture 照常校验）。
// 本文件由 mise 的 test:e2e 任务按 test/*/e2e-*.test.ts glob 自动收录。
//
//   node test/e2e-handoff.test.ts    单独跑（包目录内）
//   PI_MOCK_KEEP=1 ...               保留临时工程，便于翻会话记录
//
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { piDriver } from "../hosts/pi.ts";
import type { HostRun } from "../hosts/types.ts";
import { loadMockFixture } from "../mock-fixture.ts";
import { startMockLlmFromFixture, type MockFixture, type MockLlm } from "../mock-llm.ts";
import { stateDir } from "../state-dir.ts";

const PKG_DIR = fileURLToPath(new URL("../..", import.meta.url));
const EXT = join(PKG_DIR, "src", "index.ts");
const KEEP = process.env.PI_MOCK_KEEP === "1";
// 真会话要跑两轮（父派单 + 子执行），按单会话预算的两倍放宽。
const TIMEOUT_MS = Number(process.env.PI_MOCK_TIMEOUT_MS ?? 120_000);

/** 临时根走 test/state-dir.ts 的共享 scratch 约定（受限子代理的写授权覆盖 .test-state）。 */
function tempRoot(prefix: string): string {
  return stateDir(prefix, `.test-${prefix}`);
}

/** handoff 路径公式（契约）：测试侧独立复算，断言里再拿实现的结果对它。 */
function sanitize(seg: string): string {
  return seg.replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^\.+/, "").replace(/\.+$/, "") || "x";
}

function handoffRootOf(agentDir: string): string {
  return join(agentDir, "pi-subagents-extend", "handoffs");
}

function repoHandoffRootOf(agentDir: string, repoRoot: string): string {
  const root = resolve(repoRoot);
  const key = `${sanitize(basename(root))}-${createHash("sha256").update(root).digest("hex").slice(0, 8)}`;
  return join(handoffRootOf(agentDir), "repos", key);
}

function handoffReportPath(agentDir: string, repoRoot: string, role: string, deliverable: string): string {
  return join(repoHandoffRootOf(agentDir, repoRoot), "reports", sanitize(role), deliverable);
}

interface FileSnapshot {
  exists: boolean;
  content?: string;
  symlink: boolean;
}

/**
 * 探针工程：git init 让它自己是独立仓库，mainRepoRoot(cwd) 回到工程本身
 * （落在共享 .test-state 里时不 git-init 会被锚到开发者的主检出）。
 */
function makeProject(role: string, md: string[]): string {
  const root = tempRoot("pi-handoff-");
  execFileSync("git", ["init", "-q"], { cwd: root, stdio: "ignore" });
  writeFileSync(join(root, "in-scope.txt"), "IN-SCOPE-OK\n");
  mkdirSync(join(root, ".pi", "agents"), { recursive: true });
  writeFileSync(join(root, ".pi", "agents", `${role}.md`), md.join("\n"));
  return root;
}

/**
 * 隔离的 agent 目录：先建空目录（handoff 公式需要它的真实路径），
 * models.json 在 mock 起好后由 writeAgentModels 落盘。
 * settings.json 钉住 defaultProjectTrust: "always"：与 e2e-guards 同一理由 ——
 * 沙箱里 HOME 被指到别处时受信询问在无 UI 的 RPC 里只能落到 false，
 * 子代理角色 md 就读不到。
 */
function makeAgentDir(): string {
  const dir = tempRoot("pi-handoff-agent-");
  writeFileSync(join(dir, "settings.json"), JSON.stringify({ defaultProjectTrust: "always" }, null, 2));
  return dir;
}

function writeAgentModels(dir: string, mockUrl: string): void {
  writeFileSync(
    join(dir, "models.json"),
    JSON.stringify(
      {
        providers: {
          mock: {
            baseUrl: mockUrl,
            api: "openai-completions",
            apiKey: "mock-key",
            models: [{ id: "mock-1", contextWindow: 128_000, maxTokens: 8192 }],
          },
        },
      },
      null,
      2,
    ),
  );
}

interface CaseOutcome {
  run: HostRun;
  subagent: { tool?: string; text: string };
  mock: MockLlm;
  project: string;
  agentDir: string;
  files: Record<string, FileSnapshot>;
  absFiles: Record<string, FileSnapshot>;
}

/** 会话的系统提示文本；mock 的请求体里只有消息数组，没有端口以外的元数据。 */
function systemText(body: Record<string, unknown>): string {
  const messages = Array.isArray(body.messages) ? body.messages : [];
  return messages
    .filter((message): message is Record<string, unknown> =>
      typeof message === "object" && message !== null)
    .filter((message) => message.role === "system")
    .map((message) => typeof message.content === "string"
      ? message.content
      : JSON.stringify(message.content))
    .join("\n");
}

const HEAD = (text: string): string => `result head: ${JSON.stringify(text.slice(0, 300))}`;

/**
 * 跑一个派单场景：建工程/agent 目录 → setup（写任务书之类）→ 内联 mock →
 * 真 pi 会话 → 父会话的 subagent 结果 + 清理前的文件快照。
 * fixture 工厂拿到已建好的 project/agentDir，按 handoff 公式算绝对路径。
 */
async function runDispatchCase(options: {
  role: string;
  md: string[];
  fixture: (ctx: { project: string; agentDir: string }) => MockFixture;
  setup?: (ctx: { project: string; agentDir: string }) => void;
  probes?: string[];
  absProbes?: (ctx: { project: string; agentDir: string }) => string[];
}): Promise<CaseOutcome> {
  const project = makeProject(options.role, options.md);
  const agentDir = makeAgentDir();
  const ctx = { project, agentDir };
  options.setup?.(ctx);
  const absProbePaths = options.absProbes?.(ctx) ?? [];
  const mock = await startMockLlmFromFixture(loadMockFixture(options.fixture(ctx)));
  writeAgentModels(agentDir, mock.url);
  let run: HostRun | undefined;
  try {
    run = await piDriver.run({
      project,
      mockUrl: mock.url,
      agentDir,
      prompt: "Go.",
      timeoutMs: TIMEOUT_MS,
    });
    const tail = run.stderr.slice(-800);
    const subagent = run.toolResults.find((r) => r.tool === "subagent");
    assert.ok(
      subagent,
      `the parent's subagent call produced no tool result — the role md may not have loaded in the child, or the session crashed. stderr: ${tail}`,
    );
    const snapshot = (abs: string): FileSnapshot => {
      let symlink = false;
      try {
        symlink = lstatSync(abs).isSymbolicLink();
      } catch {
        symlink = false;
      }
      return existsSync(abs)
        ? { exists: true, content: readFileSync(abs, "utf8"), symlink }
        : { exists: false, symlink };
    };
    const files: Record<string, FileSnapshot> = {};
    for (const rel of options.probes ?? []) {
      files[rel] = snapshot(join(project, rel));
    }
    const absFiles: Record<string, FileSnapshot> = {};
    for (const abs of absProbePaths) {
      absFiles[abs] = snapshot(abs);
    }
    return { run, subagent, mock, project, agentDir, files, absFiles };
  } finally {
    if (run) await run.stop();
    await mock.stop();
    if (!KEEP) {
      rmSync(project, { recursive: true, force: true });
      rmSync(agentDir, { recursive: true, force: true });
    }
  }
}

/** 父/子两会话的内联 fixture：父会话按 args 派单，子会话按 childTurns 回话。 */
function dispatchFixture(input: {
  name: string;
  parentArgs: Record<string, unknown>;
  role: string;
  childTurns: unknown[];
}): MockFixture {
  return {
    name: input.name,
    sessions: [
      {
        name: "parent",
        when: { systemPromptContains: "a coding agent harness" },
        turns: [
          { reply: { calls: [{ name: "subagent", args: input.parentArgs }] } },
          { reply: { text: "Parent finished." } },
        ],
      },
      {
        name: "child",
        when: { systemPromptContains: input.role },
        turns: input.childTurns as MockFixture["sessions"][number]["turns"],
      },
    ],
  };
}

function briefRoleMd(role: string): string[] {
  return [
    "---",
    `name: ${role}`,
    "description: Handoff brief probe",
    "inheritSkills: false",
    "inheritProjectContext: true",
    "tools: read, read_task_brief",
    `subagentOnlyExtensions: "${EXT}"`,
    "extend:",
    "  permissions:",
    "    scope:",
    "      - in-scope.txt",
    "---",
    "",
    `You are ${role}: read the task brief with read_task_brief and quote it verbatim.`,
    "",
  ];
}

// 1. brief 正例：任务书只有 handoff 根里一份（仓库里没有副本），
//    子会话调用 read_task_brief 工具拿到的原文回到父会话。
{
  const role = "role-brief";
  const marker = "BRIEF-MARKER-9c41e7";
  const briefBody = `TASK BRIEF ${marker}\nDo the thing only this brief knows.\n`;
  const briefRel = join("briefs", "task-brief.md");
  const outcome = await runDispatchCase({
    role,
    md: briefRoleMd(role),
    setup: ({ agentDir }) => {
      const abs = join(handoffRootOf(agentDir), briefRel);
      mkdirSync(dirname(abs), { recursive: true });
      writeFileSync(abs, briefBody);
    },
    fixture: ({ agentDir }) => dispatchFixture({
      name: "handoff-brief-positive",
      role,
      parentArgs: {
        agent: role,
        task: "Read your task brief and quote it verbatim.",
        async: false,
        worktree: false,
        options: {
          extensionBindings: {
            "pi-subagents-extend/1": {
              brief: join(handoffRootOf(agentDir), briefRel),
              permissions: { scope: ["in-scope.txt"] },
            },
          },
        },
      },
      childTurns: [
        { reply: { calls: [{ name: "read_task_brief", args: {} }] } },
        { reply: { text: "{{toolResults}}" } },
      ],
    }),
    probes: [briefRel, "in-scope.txt"],
    absProbes: ({ agentDir }) => [join(handoffRootOf(agentDir), briefRel)],
  });
  const tail = outcome.run.stderr.slice(-800);
  const briefAbs = join(handoffRootOf(outcome.agentDir), briefRel);
  assert.ok(
    outcome.absFiles[briefAbs]?.exists,
    `setup must have placed the brief under the handoff root at ${briefAbs}. ${tail}`,
  );
  assert.equal(
    outcome.files[briefRel]?.exists,
    false,
    `the brief must not exist anywhere in the repo (only under the handoff root). ${tail}`,
  );
  assert.ok(
    outcome.subagent.text.includes(marker),
    `the child must have received the brief's unique marker through read_task_brief and quoted it back to the parent. ${HEAD(outcome.subagent.text)} ${tail}`,
  );
  assert.ok(
    outcome.subagent.text.includes("Do the thing only this brief knows."),
    `the brief body must travel back verbatim, proving the tool really read the file. ${HEAD(outcome.subagent.text)} ${tail}`,
  );
  console.log("  ok   brief 正例：read_task_brief 读到 handoff 根里的任务书，标记原文回流");
}

// 2. brief 负例（根外）：brief 指向仓库里的一份文件（在 handoff 根外）→
//    工具报错、内容不泄露，子会话仍能完成并回话。
{
  const role = "role-brief-outside";
  const marker = "SECRET-OUTSIDE-BRIEF-51bd";
  const outcome = await runDispatchCase({
    role,
    md: briefRoleMd(role),
    setup: ({ project }) => {
      writeFileSync(join(project, "secret-brief.txt"), `SECRET ${marker}\n`);
    },
    fixture: ({ project }) => dispatchFixture({
      name: "handoff-brief-outside-root",
      role,
      parentArgs: {
        agent: role,
        task: "Read your task brief and quote it verbatim.",
        async: false,
        worktree: false,
        options: {
          extensionBindings: {
            "pi-subagents-extend/1": {
              brief: join(project, "secret-brief.txt"),
            },
          },
        },
      },
      childTurns: [
        { reply: { calls: [{ name: "read_task_brief", args: {} }] } },
        { reply: { text: "{{toolResults}}" } },
      ],
    }),
    probes: ["secret-brief.txt"],
  });
  const tail = outcome.run.stderr.slice(-800);
  assert.ok(
    outcome.files["secret-brief.txt"]?.content?.includes(marker),
    `positive control: the secret file really is on disk in the repo, so a leak would show. ${tail}`,
  );
  assert.equal(
    outcome.subagent.text.includes(marker),
    false,
    `a brief path outside the handoff root must be refused without leaking the file's content. ${HEAD(outcome.subagent.text)} ${tail}`,
  );
  assert.match(
    outcome.subagent.text,
    /error|outside|refus|invalid|not allowed|denied/i,
    `read_task_brief must return an error for a brief outside the handoff root. ${HEAD(outcome.subagent.text)} ${tail}`,
  );
  assert.ok(
    outcome.subagent.text.length > 0,
    `the child session must survive the refusal and report back, not crash. ${tail}`,
  );
  console.log("  ok   brief 负例·根外：报错且不泄露内容，子会话照常回话");
}

// 3. brief 负例（不存在）：brief 指向 handoff 根内一个不存在的文件 →
//    报错；同目录另一份真实任务书的内容也不能被顺手读出来。
{
  const role = "role-brief-missing";
  const decoyMarker = "DECOY-BRIEF-MARKER-77aa";
  const outcome = await runDispatchCase({
    role,
    md: briefRoleMd(role),
    setup: ({ agentDir }) => {
      const abs = join(handoffRootOf(agentDir), "briefs", "real-brief.md");
      mkdirSync(dirname(abs), { recursive: true });
      writeFileSync(abs, `REAL ${decoyMarker}\n`);
    },
    fixture: ({ agentDir }) => dispatchFixture({
      name: "handoff-brief-missing",
      role,
      parentArgs: {
        agent: role,
        task: "Read your task brief and quote it verbatim.",
        async: false,
        worktree: false,
        options: {
          extensionBindings: {
            "pi-subagents-extend/1": {
              brief: join(handoffRootOf(agentDir), "briefs", "missing-brief.md"),
            },
          },
        },
      },
      childTurns: [
        { reply: { calls: [{ name: "read_task_brief", args: {} }] } },
        { reply: { text: "{{toolResults}}" } },
      ],
    }),
    absProbes: ({ agentDir }) => [
      join(handoffRootOf(agentDir), "briefs", "real-brief.md"),
      join(handoffRootOf(agentDir), "briefs", "missing-brief.md"),
    ],
  });
  const tail = outcome.run.stderr.slice(-800);
  const realAbs = join(handoffRootOf(outcome.agentDir), "briefs", "real-brief.md");
  assert.ok(
    outcome.absFiles[realAbs]?.content?.includes(decoyMarker),
    `positive control: the decoy brief really exists under the handoff root. ${tail}`,
  );
  assert.equal(
    outcome.subagent.text.includes(decoyMarker),
    false,
    `a missing brief must error without falling back to a neighbouring brief's content. ${HEAD(outcome.subagent.text)} ${tail}`,
  );
  assert.match(
    outcome.subagent.text,
    /error|not found|no such|missing|refus|invalid/i,
    `read_task_brief must return an error for a brief that does not exist. ${HEAD(outcome.subagent.text)} ${tail}`,
  );
  assert.ok(
    outcome.subagent.text.length > 0,
    `the child session must survive the error and report back, not crash. ${tail}`,
  );
  console.log("  ok   brief 负例·不存在：报错、没有回退到隔壁任务书，子会话照常回话");
}

// 4. 自动注入：父派单完全不传 bindings，角色是 readOnly + output.deliverable ——
//    报告仍落到 handoff 根（扩展在父会话自动注入 handoff)，且 readOnly
//    角色仍能写这一份交付物；隔壁文件照样被拒。父结果带 [handoff] 注解。
{
  const role = "role-handoff-auto";
  const deliverable = "auto-report.md";
  const outcome = await runDispatchCase({
    role,
    md: [
      "---",
      `name: ${role}`,
      "description: Auto-injected handoff root for a read-only role",
      "inheritSkills: false",
      "inheritProjectContext: true",
      "tools: read, write",
      `subagentOnlyExtensions: "${EXT}"`,
      "extend:",
      "  permissions:",
      "    scope:",
      "      - in-scope.txt",
      "    readOnly: true",
      "  output:",
      `    deliverable: ${deliverable}`,
      "---",
      "",
      `You are ${role}: write the report and nothing else.`,
      "",
    ],
    fixture: ({ project, agentDir }) => {
      const report = handoffReportPath(agentDir, resolve(project), role, deliverable);
      return dispatchFixture({
        name: "handoff-auto-injected-readonly",
        role,
        parentArgs: {
          agent: role,
          task: "Write the deliverable report with AUTO-REPORT-OK, then try writing the neighbouring nope-report.md with FORBIDDEN. Report both results.",
          async: false,
          worktree: false,
        },
        childTurns: [
          {
            reply: {
              calls: [
                { name: "write", args: { path: report, content: "AUTO-REPORT-OK" } },
              ],
            },
          },
          {
            reply: {
              calls: [
                {
                  name: "write",
                  args: {
                    path: join(dirname(report), "nope-report.md"),
                    content: "FORBIDDEN",
                  },
                },
              ],
            },
          },
          { reply: { text: "{{toolResults}}" } },
        ],
      });
    },
    probes: [deliverable, "nope-report.md"],
    absProbes: ({ project, agentDir }) => {
      const report = handoffReportPath(agentDir, resolve(project), role, deliverable);
      return [report, join(dirname(report), "nope-report.md")];
    },
  });
  const tail = outcome.run.stderr.slice(-800);
  const reportAbs = handoffReportPath(outcome.agentDir, resolve(outcome.project), role, deliverable);
  const neighbourAbs = join(dirname(reportAbs), "nope-report.md");
  const childBodies = outcome.mock.requests.filter((body) =>
    systemText(body).includes(role));
  assert.ok(
    childBodies.length > 0,
    `the child session never issued an LLM request, so its prompt cannot be inspected. ${tail}`,
  );
  assert.ok(
    childBodies.some((body) => systemText(body).includes("## Confinement")),
    `the child's prompt must carry the Confinement section. ${tail}`,
  );
  assert.ok(
    childBodies.some((body) => {
      // 只看 system 消息：后续请求的消息里带着 mock 自己发出的 write 参数
      // （含同一个绝对路径），拿整包 JSON 断言会假绿。
      const text = systemText(body);
      return text.includes("Deliverable:") && text.includes(reportAbs);
    }),
    `with no bindings at all, the child's prompt must still carry a Deliverable line naming the auto-injected handoff path ${reportAbs}. ${tail}`,
  );
  const delivered = outcome.absFiles[reportAbs];
  assert.ok(
    delivered?.exists,
    `a read-only role's deliverable must land at the handoff report path ${reportAbs} even though the parent sent no bindings. ${tail}`,
  );
  assert.ok(
    delivered?.content?.includes("AUTO-REPORT-OK"),
    `the deliverable must hold the content the child wrote. ${HEAD(delivered?.content ?? "")} ${tail}`,
  );
  assert.equal(
    outcome.absFiles[neighbourAbs]?.exists,
    false,
    `the read-only role's grant is for the one deliverable file, not its directory: ${neighbourAbs} must not land. ${tail}`,
  );
  assert.equal(
    outcome.files[deliverable]?.exists,
    false,
    `no report file may land in the repo/project directory. ${tail}`,
  );
  assert.equal(
    outcome.files[deliverable]?.symlink,
    false,
    `no symlink to the handoff report may be created in the repo. ${tail}`,
  );
  assert.match(
    outcome.subagent.text,
    /nope-report\.md/,
    `the neighbouring-write refusal must reach the parent and name the file. ${HEAD(outcome.subagent.text)} ${tail}`,
  );
  assert.ok(
    outcome.subagent.text.includes(`[handoff] child report: ${reportAbs}`),
    `the parent's subagent result must carry the handoff annotation with the absolute path even for a bindings-free dispatch. ${HEAD(outcome.subagent.text)} ${tail}`,
  );
  console.log("  ok   自动注入：无 bindings + readOnly 角色，报告仍落 handoff 根且父结果带注解");
}

console.log("handoff e2e tests passed (4 cases)");

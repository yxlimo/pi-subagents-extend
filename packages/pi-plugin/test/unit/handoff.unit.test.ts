// Handoff store units: path rules, block-only payloads, brief resolution and
// the single-file report grant. These functions are pure except for the env
// read (PI_CODING_AGENT_DIR) and the filesystem fixtures built below, so each
// case sets the env explicitly and restores it.
//
//   node test/unit/handoff.unit.test.ts

import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { extractCallConfig } from "../../src/policy/index.ts";
import { scopeText } from "../../src/scope-prompt.ts";
import { wireDeliverable } from "../../src/wiring/agent-start.ts";
import { outputFromBlock } from "../../src/role-config.ts";

const handoff = await import("../../src/handoff.ts");
const { agentDir, handoffRoot, repoRoot, sanitize, repoKey, repoHandoffRoot, reportTarget, resolveBriefPath, inspectHandoffBlocks } = handoff;

let passed = 0;
function ok(label: string): void {
	passed += 1;
	console.log(`  ok   ${label}`);
}

const NS = "pi-subagents-extend/1";
const scratch = join(tmpdir(), `pi-subagents-extend-handoff-unit-${process.pid}`);
mkdirSync(scratch, { recursive: true });
const agentHome = join(scratch, "agent-home");
mkdirSync(agentHome, { recursive: true });
const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
process.env.PI_CODING_AGENT_DIR = agentHome;

function git(args: string[], cwd: string): void {
	execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

// 1. PI_CODING_AGENT_DIR wins (trimmed); otherwise ~/.pi/agent.
{
	process.env.PI_CODING_AGENT_DIR = `  ${agentHome}  `;
	assert.equal(agentDir(), agentHome);
	assert.equal(handoffRoot(), join(agentHome, "pi-subagents-extend", "handoffs"));
	delete process.env.PI_CODING_AGENT_DIR;
	assert.equal(agentDir(), join(homedir(), ".pi", "agent"));
	process.env.PI_CODING_AGENT_DIR = "   ";
	assert.equal(agentDir(), join(homedir(), ".pi", "agent"));
	// 相对 PI_CODING_AGENT_DIR 必须立刻 resolve 成绝对路径：之后进程 cwd 怎么变，根都不跟着变。
	process.env.PI_CODING_AGENT_DIR = "relative-agent-dir";
	assert.ok(isAbsolute(agentDir()), agentDir());
	assert.equal(agentDir(), resolve("relative-agent-dir"));
	assert.ok(isAbsolute(handoffRoot()), handoffRoot());
	process.env.PI_CODING_AGENT_DIR = agentHome;
	ok("agentDir honours PI_CODING_AGENT_DIR and falls back to ~/.pi/agent");
}

// 2. A linked worktree and the main checkout share one repo key / handoff root.
{
	const main = join(scratch, "main");
	const linked = join(scratch, "linked");
	mkdirSync(main, { recursive: true });
	git(["init", "-q"], main);
	writeFileSync(join(main, "seed.txt"), "seed\n");
	git(["add", "seed.txt"], main);
	git(["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-q", "-m", "init"], main);
	git(["worktree", "add", "-q", "-b", "handoff-unit", linked], main);

	assert.equal(repoRoot(linked), main);
	assert.equal(repoKey(linked), repoKey(main));
	assert.equal(repoHandoffRoot(linked), repoHandoffRoot(main));
	assert.ok(repoHandoffRoot(linked).startsWith(`${handoffRoot()}${"/"}`));
	ok("repoKey is identical for a linked worktree and the main checkout");
	// 软链别名与真实路径是同一个仓库；非 git 目录走 cwd 锚点时别名也必须 canonical（钉住 repoRoot 的 canonical）。
	const alias = join(scratch, "main-alias");
	symlinkSync(main, alias);
	assert.equal(repoRoot(alias), repoRoot(main));
	assert.equal(repoKey(alias), repoKey(main));
	assert.equal(repoHandoffRoot(alias), repoHandoffRoot(main));
	const plain = join(scratch, "plain-real");
	const plainAlias = join(scratch, "plain-alias");
	mkdirSync(plain, { recursive: true });
	symlinkSync(plain, plainAlias);
	assert.equal(repoRoot(plainAlias), repoRoot(plain), "a symlinked non-git dir canonicalizes to the real dir");
	assert.equal(repoKey(plainAlias), repoKey(plain));
}

// 3. sanitize + reportTarget: under the handoff root, agent segment sanitized,
//    unsafe deliverables refused.
{
	assert.equal(sanitize("..."), "x");
	assert.equal(sanitize("a/b c"), "a_b_c");
	const target = reportTarget(scratch, "co/der x", "notes/out.md");
	assert.equal(target, join(repoHandoffRoot(scratch), "reports", "co_der_x", "notes", "out.md"));
	assert.ok(target.startsWith(`${handoffRoot()}/`));
	assert.throws(() => reportTarget(scratch, "coder", "../escape.md"));
	assert.throws(() => reportTarget(scratch, "coder", "/abs/out.md"));
	ok("reportTarget lives under the handoff root and refuses unsafe deliverables");
}

// 4. resolveBriefPath: inside accepted (relative, absolute, in-root symlink),
//    outside / missing / escaping symlink / directory / empty rejected.
{
	const root = handoffRoot();
	mkdirSync(join(root, "briefs"), { recursive: true });
	writeFileSync(join(root, "briefs", "task.md"), "brief body\n");
	const outside = join(scratch, "outside.md");
	writeFileSync(outside, "outside\n");

	assert.equal(resolveBriefPath("briefs/task.md").path, join(root, "briefs", "task.md"));
	assert.equal(resolveBriefPath(join(root, "briefs", "task.md")).path, join(root, "briefs", "task.md"));

	const inRootLink = join(root, "briefs", "link-in.md");
	symlinkSync(join(root, "briefs", "task.md"), inRootLink);
	assert.ok(resolveBriefPath("briefs/link-in.md").path?.endsWith("task.md"));

	for (const [raw, pattern] of [
		["../outside.md", /outside/],
		[outside, /outside/],
		["briefs/missing.md", /no such|missing|does not exist/i],
		["", /empty/],
	] as const) {
		const res = resolveBriefPath(raw);
		assert.equal(res.path, undefined, `${raw} must not resolve`);
		assert.match(res.error ?? "", pattern);
	}
	const escapeLink = join(root, "briefs", "escape.md");
	symlinkSync(outside, escapeLink);
	const escaped = resolveBriefPath("briefs/escape.md");
	assert.equal(escaped.path, undefined);
	assert.match(escaped.error ?? "", /outside/);

	const dirRes = resolveBriefPath("briefs");
	assert.equal(dirRes.path, undefined);
	assert.match(dirRes.error ?? "", /not a (regular )?file/);
	assert.equal(resolveBriefPath(42).path, undefined);
	ok("resolveBriefPath accepts in-root files and refuses escape, missing and non-file targets");
}

// 5. Payload: blocks-only namespaces are accepted without becoming a policy;
//    no-permissions-without-blocks keeps the missing-permissions error;
//    unknown namespace keys still refuse.
{
	const onlyHandoff = extractCallConfig(JSON.stringify({ [NS]: { handoff: { root: "/somewhere" } } }));
	assert.equal(onlyHandoff.error, undefined);
	assert.equal(onlyHandoff.config, undefined);
	assert.deepEqual(onlyHandoff.blocks?.handoff, { root: "/somewhere" });

	const onlyBrief = extractCallConfig(JSON.stringify({ [NS]: { brief: "briefs/task.md" } }));
	assert.equal(onlyBrief.error, undefined);
	assert.equal(onlyBrief.config, undefined);
	assert.equal(onlyBrief.blocks?.brief, "briefs/task.md");

	const empty = extractCallConfig(JSON.stringify({ [NS]: {} }));
	assert.match(empty.error ?? "", /missing "permissions" object/);

	const unknownOnly = extractCallConfig(JSON.stringify({ [NS]: { bogus: true } }));
	assert.match(unknownOnly.error ?? "", /missing "permissions" object/);

	const blockPlusUnknown = extractCallConfig(JSON.stringify({ [NS]: { handoff: { root: "/x" }, bogus: true } }));
	assert.match(blockPlusUnknown.error ?? "", /unknown namespace key/);

	// 只有 setup/output 这类忽略键不是块：不变成 blocks-only 接受，仍报 missing permissions。
	const onlySetup = extractCallConfig(JSON.stringify({ [NS]: { setup: { preExec: "true" } } }));
	assert.match(onlySetup.error ?? "", /missing "permissions" object/);
	const onlyOutput = extractCallConfig(JSON.stringify({ [NS]: { output: { deliverable: "r.md" } } }));
	assert.match(onlyOutput.error ?? "", /missing "permissions" object/);
	// 真块键在场时忽略键照常随行：worktree 接受、setup 进 ignored。
	const blockPlusIgnored = extractCallConfig(
		JSON.stringify({ [NS]: { worktree: { enabled: true }, setup: { preExec: "true" } } }),
	);
	assert.equal(blockPlusIgnored.error, undefined);
	assert.equal(blockPlusIgnored.config, undefined);
	assert.deepEqual(blockPlusIgnored.blocks?.worktree, { enabled: true });
	assert.deepEqual(blockPlusIgnored.ignored, ["setup"]);
	const withPerms = extractCallConfig(
		JSON.stringify({ [NS]: { permissions: { scope: ["src/**"] }, brief: "b.md", handoff: { root: "/x" } } }),
	);
	assert.equal(withPerms.error, undefined);
	assert.deepEqual(withPerms.config?.scope, ["src/**"]);
	assert.equal(withPerms.blocks?.brief, "b.md");
	ok("blocks-only namespaces are accepted without config; unknown keys and bare namespaces still refuse");
}

// 6. Block inspection: bad brief / handoff.root warn and fall back.
{
	const bad = inspectHandoffBlocks({ brief: 42, handoff: { root: 42 } }, scratch);
	assert.equal(bad.brief, undefined);
	assert.equal(bad.handoffRoot, repoHandoffRoot(scratch));
	assert.ok(bad.warnings.some((w) => w.includes("brief")), bad.warnings.join("\n"));
	assert.ok(bad.warnings.some((w) => w.includes("handoff.root")), bad.warnings.join("\n"));

	const outsideRoot = inspectHandoffBlocks({ handoff: { root: scratch } }, scratch);
	assert.equal(outsideRoot.handoffRoot, repoHandoffRoot(scratch));
	assert.ok(outsideRoot.warnings.some((w) => w.includes("handoff.root")));

	const goodRoot = join(handoffRoot(), "repos", "custom");
	const good = inspectHandoffBlocks({ brief: "briefs/task.md", handoff: { root: goodRoot } }, scratch);
	assert.equal(good.brief, "briefs/task.md");
	assert.equal(good.handoffRoot, goodRoot);
	assert.deepEqual(good.warnings, []);
	// root 两端空白先 trim 再 resolve，与判空口径一致。
	const spaced = inspectHandoffBlocks({ handoff: { root: `  ${goodRoot}  ` } }, scratch);
	assert.equal(spaced.handoffRoot, goodRoot);
	assert.deepEqual(spaced.warnings, []);
	ok("inspectHandoffBlocks warns and falls back for bad brief/handoff blocks, accepts good ones");
}

// 7. wireDeliverable: single-file grant at reportTarget, empty file created,
//    nothing created or linked inside the repo/worktree.
{
	const proj = join(scratch, "proj");
	mkdirSync(proj, { recursive: true });
	const policy = { absoluteWrite: [] as string[] };
	const warnings: string[] = [];
	const result = wireDeliverable(proj, { output: { deliverable: "notes/out.md" } }, policy, (m) => warnings.push(m), {
		role: "coder",
	});
	const target = reportTarget(proj, "coder", "notes/out.md");
	assert.equal(result.target, target);
	assert.equal(result.deliverable, target);
	assert.deepEqual(policy.absoluteWrite, [target]);
	assert.ok(lstatSync(target).isFile(), "the report file is created");
	assert.equal(readFileSync(target, "utf8"), "");
	assert.equal(existsSync(join(proj, "notes")), false, "no deliverable directory inside the repo");
	assert.equal((result as { link?: unknown }).link, undefined, "no symlink is created any more");
	ok("wireDeliverable grants exactly the handoff report file and creates nothing in the repo");
}

// 8. wireDeliverable refuses a directory and a symlink at the report path.
{
	const proj = join(scratch, "proj-deny");
	mkdirSync(proj, { recursive: true });

	const dirTarget = reportTarget(proj, "coder", "dist");
	mkdirSync(dirTarget, { recursive: true });
	const dirPolicy = { absoluteWrite: [] as string[] };
	const dirWarnings: string[] = [];
	const dirResult = wireDeliverable(proj, { output: { deliverable: "dist" } }, dirPolicy, (m) => dirWarnings.push(m), {
		role: "coder",
	});
	assert.equal(dirResult.deliverable, undefined);
	assert.deepEqual(dirPolicy.absoluteWrite, []);
	assert.ok(dirWarnings.some((m) => m.includes("not a regular file")), dirWarnings.join("\n"));

	const outsideFile = join(scratch, "outside-report.md");
	writeFileSync(outsideFile, "keep me\n");
	const linkTarget = reportTarget(proj, "coder", "leak.md");
	mkdirSync(join(linkTarget, ".."), { recursive: true });
	symlinkSync(outsideFile, linkTarget);
	const linkPolicy = { absoluteWrite: [] as string[] };
	const linkResult = wireDeliverable(proj, { output: { deliverable: "leak.md" } }, linkPolicy, () => {}, { role: "coder" });
	assert.equal(linkResult.deliverable, undefined);
	assert.deepEqual(linkPolicy.absoluteWrite, []);
	assert.equal(readFileSync(outsideFile, "utf8"), "keep me\n");
	ok("wireDeliverable refuses a directory and a symlink at the report path");
}

// 9. Scope text carries only the absolute report path.
{
	const text = scopeText({
		source: "test",
		read: ["src/**"],
		write: [],
		budgets: { deny: 5, write: 2 },
		deliverable: { target: "/agent/handoffs/repos/x/reports/coder/report.md" },
	});
	assert.ok(
		text.includes("- Deliverable: write the report to `/agent/handoffs/repos/x/reports/coder/report.md`; the parent reads it there."),
		text,
	);
	ok("scopeText prints only the absolute deliverable path");
}

// 10. NUL in deliverable: outputFromBlock reports a problem, wireDeliverable
//     warns and grants nothing instead of throwing from reportTarget.
{
	const nul = outputFromBlock({ output: { deliverable: "a\0b.md" } });
	assert.equal(nul.output?.deliverable, undefined);
	assert.ok(nul.problems.some((p) => p.includes("output.deliverable")), nul.problems.join("\n"));

	const proj = join(scratch, "proj-nul");
	mkdirSync(proj, { recursive: true });
	const policy = { absoluteWrite: [] as string[] };
	const warnings: string[] = [];
	let result: ReturnType<typeof wireDeliverable> | undefined;
	assert.doesNotThrow(() => {
		result = wireDeliverable(proj, { output: { deliverable: "a\0b.md" } }, policy, (m) => warnings.push(m), { role: "coder" });
	});
	assert.equal(result?.deliverable, undefined);
	assert.equal(result?.target, undefined, "an unsafe deliverable is not announced as a target");
	assert.deepEqual(policy.absoluteWrite, []);
	assert.ok(warnings.some((m) => m.includes("output.deliverable")), warnings.join("\n"));
	ok("a NUL deliverable warns and grants nothing instead of throwing");
}

// 11. Concurrent creation race: several processes call wireDeliverable at
//     once on one fresh target; the EEXIST loser re-checks the file and is
//     granted it instead of failing. Children line up on a go-file so their
//     lstat/open windows actually overlap; a deep path widens the window.
{
	const srcPath = fileURLToPath(new URL("../../src/wiring/agent-start.ts", import.meta.url));
	const childScript = join(scratch, "race-child.mjs");
	writeFileSync(
		childScript,
		[
			"import { existsSync, writeFileSync } from 'node:fs';",
			"const { wireDeliverable } = await import(process.argv[2]);",
			"const [readyDir, idx, goFile, cwd, root, deliverable] = process.argv.slice(3);",
			"writeFileSync(`${readyDir}/ready-${idx}`, 'ready');",
			"const sab = new Int32Array(new SharedArrayBuffer(4));",
			"while (!existsSync(goFile)) Atomics.wait(sab, 0, 0, 1);",
			"const policy = { absoluteWrite: [] };",
			"const warnings = [];",
			"const result = wireDeliverable(cwd, { output: { deliverable } }, policy, (m) => warnings.push(m), { role: 'coder', handoffRoot: root });",
			"writeFileSync(`${readyDir}/result-${idx}.json`, JSON.stringify({ deliverable: result.deliverable, target: result.target, absoluteWrite: policy.absoluteWrite, warnings }));",
			"",
		].join("\n"),
	);
	const proj = join(scratch, "race-proj");
	mkdirSync(proj, { recursive: true });
	const workers = 6;
	for (let round = 0; round < 2; round += 1) {
		const readyDir = join(scratch, `race-ready-${round}`);
		mkdirSync(readyDir, { recursive: true });
		const goFile = join(readyDir, "go");
		const root = join(scratch, `race-root-${round}`);
		const deliverable = `deep/a/b/c/d/e/f/race-${round}.md`;
		const expected = join(root, "reports", "coder", ...deliverable.split("/"));
		const running = Array.from({ length: workers }, (_, idx) =>
			new Promise<{ code: number | null; stderr: string }>((resolvePromise) => {
				const child = spawn(process.execPath, [childScript, srcPath, readyDir, String(idx), goFile, proj, root, deliverable], {
					stdio: ["ignore", "pipe", "pipe"],
				});
				let stderr = "";
				child.stderr.on("data", (chunk: Buffer) => {
					stderr += chunk.toString();
				});
				const timer = setTimeout(() => child.kill("SIGKILL"), 60_000);
				child.on("close", (code) => {
					clearTimeout(timer);
					resolvePromise({ code, stderr });
				});
			}),
		);
		const deadline = Date.now() + 60_000;
		while (Array.from({ length: workers }, (_, idx) => existsSync(join(readyDir, `ready-${idx}`))).some((ready) => !ready)) {
			if (Date.now() > deadline) throw new Error("race children never became ready");
			await new Promise((r) => setTimeout(r, 10));
		}
		writeFileSync(goFile, "go");
		const outcomes = await Promise.all(running);
		for (const [idx, outcome] of outcomes.entries()) {
			assert.equal(outcome.code, 0, `race child ${idx} exited ${outcome.code}: ${outcome.stderr}`);
			const result = JSON.parse(readFileSync(join(readyDir, `result-${idx}.json`), "utf8")) as {
				deliverable?: string;
				absoluteWrite: string[];
				warnings: string[];
			};
			assert.equal(result.deliverable, expected, `race child ${idx} (round ${round}) must be granted the created file`);
			assert.deepEqual(result.absoluteWrite, [expected]);
			assert.deepEqual(result.warnings, [], `race child ${idx} warns: ${result.warnings.join("\n")}`);
		}
		assert.ok(lstatSync(expected).isFile(), "the raced report file exists as a regular file");
	}
	ok("concurrent wireDeliverable racers all get the grant (EEXIST loser re-checks instead of failing)");
}

if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
console.log(`\npi-subagents-extend handoff unit tests passed (${passed} cases)`);

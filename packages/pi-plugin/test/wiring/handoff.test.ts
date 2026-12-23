// Handoff unification through the real handler path: the read_task_brief tool,
// its always-allow verdict, the parent-side handoff injection, and the
// tool_result report annotation.
//
//   node test/wiring/handoff.test.ts

import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { childRun, handler, workdir, writeAgentMd } from "../harness.ts";
import type { PromptOptions } from "../types.ts";
import { handoffRoot, repoHandoffRoot, reportTarget } from "../../src/handoff.ts";

const NS = "pi-subagents-extend/1";
let passed = 0;
function ok(label: string): void {
	passed += 1;
	console.log(`  ok   ${label}`);
}

const briefBody = "HANDOFF-BRIEF-BODY-42\nsecond line\n";
mkdirSync(join(handoffRoot(), "briefs"), { recursive: true });
writeFileSync(join(handoffRoot(), "briefs", "task-brief.md"), briefBody);

const toolCtx = { cwd: workdir, ui: { notify: () => {} } };

async function executeBrief(h: Awaited<ReturnType<typeof handler>>): Promise<{ text: string; isError?: boolean }> {
	const tool = h.tools.read_task_brief;
	assert.ok(tool, "read_task_brief was registered");
	const out = (await tool.execute("call-1", {}, undefined, undefined, toolCtx)) as {
		content: Array<{ type: string; text: string }>;
		isError?: boolean;
	};
	return { text: out.content.map((c) => c.text).join("\n"), isError: out.isError };
}

// 1. The tool is registered with the fixed no-parameter schema and returns the
//    configured brief verbatim.
{
	const h = await handler({
		bindings: JSON.stringify({
			[NS]: { permissions: { scope: ["src/**"] }, brief: "briefs/task-brief.md" },
		}),
		rawBindings: true,
	});
	try {
		const tool = h.tools.read_task_brief;
		assert.ok(tool, "read_task_brief was registered");
		assert.deepEqual(tool.parameters, { type: "object", properties: {}, additionalProperties: false });
		const res = await executeBrief(h);
		assert.equal(res.isError, undefined);
		assert.equal(res.text, briefBody);
		ok("read_task_brief is registered and returns the configured brief verbatim");
	} finally {
		h.restore();
	}
}

// 2. Missing file, escaping path and unconfigured brief are visible errors,
//    never another file's content.
{
	const missing = await handler({
		bindings: JSON.stringify({ [NS]: { permissions: { scope: ["src/**"] }, brief: "briefs/nope.md" } }),
		rawBindings: true,
	});
	try {
		const res = await executeBrief(missing);
		assert.equal(res.isError, true);
		assert.match(res.text, /briefs\/nope\.md/);
	} finally {
		missing.restore();
	}
	const escaping = await handler({
		bindings: JSON.stringify({ [NS]: { permissions: { scope: ["src/**"] }, brief: "../outside-brief.md" } }),
		rawBindings: true,
	});
	try {
		const res = await executeBrief(escaping);
		assert.equal(res.isError, true);
		assert.match(res.text, /outside/);
	} finally {
		escaping.restore();
	}
	const unconfigured = await handler({
		bindings: JSON.stringify({ [NS]: { permissions: { scope: ["src/**"] } } }),
		rawBindings: true,
	});
	try {
		const res = await executeBrief(unconfigured);
		assert.equal(res.isError, true);
		assert.match(res.text, /no task brief was configured/);
		ok("read_task_brief errors visibly for a missing, escaping, or unconfigured brief");
	} finally {
		unconfigured.restore();
	}
}

// 3. The verdict always allows read_task_brief: denyTools, allowTools and a
//    stopped session do not gate it, and it does not reset the denial count.
{
	const h = await handler({
		bindings: JSON.stringify({
			[NS]: {
				permissions: {
					scope: ["src/**"],
					allowTools: ["read"],
					denyTools: ["read_task_brief"],
					maxDenies: 2,
				},
				brief: "briefs/task-brief.md",
			},
		}),
		rawBindings: true,
	});
	try {
		assert.equal(await h.call("read_task_brief", {}), undefined, "denyTools/allowTools do not gate the brief tool");

		const first = await h.call("read", { path: "docs/outside.md" });
		assert.equal(first?.block, true);
		assert.equal(await h.call("read_task_brief", {}), undefined);
		const second = await h.call("read", { path: "docs/outside2.md" });
		assert.match(second?.reason ?? "", /Refusal 2 in a row/, "the brief call must not reset the denial counter");

		const third = await h.call("read", { path: "docs/outside3.md" });
		assert.equal(third?.terminate, true, "the third consecutive refusal stops the session");
		assert.equal(await h.call("read_task_brief", {}), undefined, "even a stopped session may read its brief");
		ok("read_task_brief bypasses deny/allow/stop gates and does not reset the denial counter");
	} finally {
		h.restore();
	}
}

// 4. Parent side: subagent dispatch with no bindings at all gets the handoff
//    root injected, without inventing permissions.
{
	const h = await handler({ cwd: workdir });
	try {
		const input: Record<string, unknown> = { agent: "handoff-no-such-role", task: "x" };
		assert.equal(await h.call("subagent", input, "disp-inject"), undefined);
		const options = input.options as { extensionBindings: Record<string, Record<string, unknown>> };
		assert.equal((options.extensionBindings[NS].handoff as { root?: unknown }).root, repoHandoffRoot(workdir));
		assert.equal("permissions" in (options.extensionBindings[NS] ?? {}), false, "no pseudo permissions are invented");
		ok("a binding-less subagent dispatch gets handoff.root injected under options");
	} finally {
		h.restore();
	}
}

// 5. Parent side: existing namespace fields (permissions, worktree, brief) and
//    other namespaces are preserved; the legacy top-level shape is reused
//    when there is no options object.
{
	const h = await handler({ cwd: workdir });
	try {
		const input: Record<string, unknown> = {
			agent: "handoff-no-such-role",
			options: {
				extensionBindings: {
					[NS]: { permissions: { scope: ["src/**"] }, worktree: true, brief: "briefs/task-brief.md" },
					"other-ext/1": { keep: 1 },
				},
			},
		};
		await h.call("subagent_workflow", input, "disp-preserve");
		const bindings = (input.options as { extensionBindings: Record<string, Record<string, unknown>> }).extensionBindings;
		assert.deepEqual(bindings[NS].permissions, { scope: ["src/**"] });
		assert.equal(bindings[NS].worktree, true);
		assert.equal(bindings[NS].brief, "briefs/task-brief.md", "the parent's brief is not overwritten");
		assert.equal((bindings[NS].handoff as { root?: unknown }).root, repoHandoffRoot(workdir));
		assert.deepEqual(bindings["other-ext/1"], { keep: 1 });

		const legacy: Record<string, unknown> = {
			agent: "handoff-no-such-role",
			extensionBindings: { [NS]: { permissions: { scope: ["src/**"] } } },
		};
		await h.call("subagent", legacy, "disp-legacy");
		const legacyNs = (legacy.extensionBindings as Record<string, Record<string, unknown>>)[NS];
		assert.equal((legacyNs.handoff as { root?: unknown }).root, repoHandoffRoot(workdir));
		assert.equal(legacy.options, undefined, "the legacy shape is kept instead of creating options");
		ok("injection preserves existing namespace fields and reuses the legacy top-level shape");
	} finally {
		h.restore();
	}
}

// 6. subagent_launch is not injected.
{
	const h = await handler({ cwd: workdir });
	try {
		const input: Record<string, unknown> = { agent: "handoff-no-such-role", task: "x" };
		await h.call("subagent_launch", input, "disp-launch");
		assert.equal(input.options, undefined, "subagent_launch gets no handoff injection");
		assert.equal(input.extensionBindings, undefined);
		ok("subagent_launch is not injected");
	} finally {
		h.restore();
	}
}

// 7. tool_result annotates the recorded report paths (single and multi-role)
//    and the entry is consumed, so a second result is not annotated again.
{
	const proj = join(workdir, "handoff-dispatch-proj");
	mkdirSync(join(proj, "src"), { recursive: true });
	writeAgentMd({ cwd: proj, role: "report-a", extend: { output: { deliverable: "report-a.md" } } });
	writeAgentMd({ cwd: proj, role: "report-b", extend: { output: { deliverable: "notes/report-b.md" } } });
	const h = await handler({ cwd: proj });
	try {
		const single: Record<string, unknown> = { agent: "report-a", task: "x" };
		await h.call("subagent", single, "disp-single");
		const annotated = await h.result("subagent", [{ type: "text", text: "done" }], false, "disp-single");
		const text = (annotated?.content ?? []).map((c) => c.text).join("\n");
		assert.ok(text.includes(`[handoff] child report: ${reportTarget(proj, "report-a", "report-a.md")}`), text);
		const again = await h.result("subagent", [{ type: "text", text: "done again" }], false, "disp-single");
		assert.equal(again, undefined, "the dispatch entry is consumed after annotating once");

		const workflow: Record<string, unknown> = { tasks: [{ agent: "report-a" }, { agent: "report-b" }, { agent: "report-a" }] };
		await h.call("subagent_workflow", workflow, "disp-multi");
		const multi = await h.result("subagent_workflow", [{ type: "text", text: "done" }], false, "disp-multi");
		const multiText = (multi?.content ?? []).map((c) => c.text).join("\n");
		assert.ok(multiText.includes(reportTarget(proj, "report-a", "report-a.md")), multiText);
		assert.ok(multiText.includes(reportTarget(proj, "report-b", "notes/report-b.md")), multiText);
		ok("tool_result annotates deduplicated per-role report paths once, then cleans up");
	} finally {
		h.restore();
	}
}

// 8. A dispatch without a concrete role annotates the reports directory.
{
	const h = await handler({ cwd: workdir });
	try {
		const workflow: Record<string, unknown> = { tasks: [{ prompt: "no agent named" }] };
		await h.call("subagent_workflow", workflow, "disp-dir");
		const annotated = await h.result("subagent_workflow", [{ type: "text", text: "done" }], false, "disp-dir");
		const text = (annotated?.content ?? []).map((c) => c.text).join("\n");
		assert.ok(text.includes(`[handoff] child reports directory: ${join(repoHandoffRoot(workdir), "reports")}`), text);
		ok("a role-less dispatch annotates the reports directory");
	} finally {
		h.restore();
	}
}

// 9. A read-only child is granted exactly its report file (outside the repo),
//    and requests for the old in-repo path gain nothing.
{
	const proj = join(workdir, "handoff-readonly-proj");
	const home = join(workdir, "handoff-readonly-home");
	mkdirSync(join(proj, "src"), { recursive: true });
	writeAgentMd({
		cwd: proj,
		role: "handoff-readonly",
		extend: { permissions: { scope: ["src/**"], readOnly: true }, output: { deliverable: "report.md" } },
	});
	const options: PromptOptions = {};
	const run = await childRun({
		cwd: proj,
		home,
		systemPrompt: '<active_agent name="handoff-readonly"/>\nhello',
		systemPromptOptions: options,
	});
	try {
		const target = reportTarget(proj, "handoff-readonly", "report.md");
		assert.ok(existsSync(target), "the empty report file was created under the handoff root");
		assert.equal(existsSync(join(proj, "report.md")), false, "nothing is created in the repo");
		assert.equal(await run.call("write", { path: target, content: "report\n" }), undefined, "the report file itself is writable");
		const inRepo = await run.call("write", { path: "report.md", content: "x" });
		assert.equal(inRepo?.block, true, "the in-repo path is not granted");
		const section = ((options.sections ?? {}) as unknown as Record<string, string>).pi_subagents_extend_scope ?? "";
		assert.ok(section.includes(`- Deliverable: write the report to \`${target}\`; the parent reads it there.`), section);
		ok("a read-only child writes only its handoff report file");
	} finally {
		run.restore();
	}
}

// 10. A child whose bindings carry only blocks is still wired, and bad block
//     values warn instead of refusing the whole dispatch.
{
	const proj = join(workdir, "handoff-blocks-proj");
	const home = join(workdir, "handoff-blocks-home");
	mkdirSync(join(proj, "src"), { recursive: true });
	writeAgentMd({
		cwd: proj,
		role: "handoff-blocks",
		extend: { permissions: { scope: ["src/**"] } },
	});
	const run = await childRun({
		cwd: proj,
		home,
		systemPrompt: '<active_agent name="handoff-blocks"/>\nhello',
		bindings: JSON.stringify({ [NS]: { brief: 42, handoff: { root: 42 } } }),
		rawBindings: true,
	});
	try {
		assert.ok(run.ui.some((m) => m.includes("brief")), run.ui.join("\n"));
		assert.ok(run.ui.some((m) => m.includes("handoff.root")), run.ui.join("\n"));
		const outside = await run.call("read", { path: "docs/outside.md" });
		assert.equal(outside?.block, true, "the role md scope still confines this blocks-only child");
		assert.equal(readFileSync(join(proj, ".pi", "agents", "handoff-blocks.md"), "utf8").includes("src/**"), true);
		ok("a blocks-only child is wired and bad block values warn without refusing");
	} finally {
		run.restore();
	}
}

console.log(`\npi-subagents-extend handoff wiring tests passed (${passed} cases)`);

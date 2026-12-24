// Main-session subagent_wait guard: a background subagent completion wakes the
// parent automatically, so a wait that already returned window_elapsed must not
// become a polling loop. Children keep their wait tool because nothing wakes them.
//
//   node test/wiring/main-wait-guard.test.ts

import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { childRun, childSystemPrompt, workdir, writeAgentMd } from "../harness.ts";

const WINDOW_ELAPSED =
	"Wait window elapsed after 1.0s with 1 async run(s) and 0 provider item(s) still active: run-1 (running). The work keeps going; call subagent_wait again or inspect subagent_status.";

// 1. Main session: the first wait is allowed; after window_elapsed a second wait
//    is refused with a reminder, not a terminate, so the main agent keeps control.
{
	const home = join(workdir, "main-wait-home-1");
	const proj = join(workdir, "main-wait-proj-1");
	mkdirSync(home, { recursive: true });
	mkdirSync(proj, { recursive: true });
	const run = await childRun({
		cwd: proj,
		home,
		systemPrompt: "ORDINARY MAIN SESSION PROMPT for the wait guard with no active_agent tag",
		foreground: true,
		bindings: undefined,
	});
	try {
		const first = await run.call("subagent_wait", { timeoutMs: 1000 });
		assert.equal(first, undefined, "the first main-session subagent_wait is allowed");
		await run.result("subagent_wait", [{ type: "text", text: WINDOW_ELAPSED }]);
		const second = await run.call("subagent_wait", { timeoutMs: 1000 });
		assert.ok(second && second.block, `a second wait after window_elapsed must be refused, got: ${JSON.stringify(second)}`);
		assert.match(String(second.reason), /window_elapsed|end your turn/i);
		assert.doesNotMatch(String(second.reason), /async:\s*false/i, "the reminder never tells the main agent to block synchronously");
		assert.notEqual(second.terminate, true, "the refusal does not terminate the main agent");
	} finally {
		run.restore();
	}
	console.log("  ok   main session blocks a repeated subagent_wait after window_elapsed");
}

// 2. Child session: the same sequence is not touched — nested children have no
//    completion wake and rely on subagent_wait to collect their own work.
{
	const home = join(workdir, "main-wait-home-2");
	const proj = join(workdir, "main-wait-proj-2");
	mkdirSync(home, { recursive: true });
	mkdirSync(proj, { recursive: true });
	const role = "wait-child";
	writeAgentMd({
		cwd: proj,
		role,
		extend: { permissions: { scope: ["**"], allowTools: ["subagent"] } },
	});
	const run = await childRun({
		cwd: proj,
		home,
		systemPrompt: childSystemPrompt(role, "Stay inside the task scope."),
		bindings: undefined,
	});
	try {
		const first = await run.call("subagent_wait", { timeoutMs: 1000 });
		assert.equal(first, undefined, "a child's first subagent_wait is allowed");
		await run.result("subagent_wait", [{ type: "text", text: WINDOW_ELAPSED }]);
		const second = await run.call("subagent_wait", { timeoutMs: 1000 });
		assert.equal(second, undefined, "a child may call subagent_wait again after window_elapsed");
	} finally {
		run.restore();
	}
	console.log("  ok   child session subagent_wait is not blocked by the main-session guard");
}

/**
 * HANDOFF 存储：派单的任务书与子代理报告统一放在用户目录下的一个根里，
 * 不进任何检出。检出位置（含每次新建的链接工作树）会变，报告却要能被父代理
 * 在收尾后找到——放进 git 的东西会被工作树清理带走，放进工作树的东西会在
 * 检出时丢失；用户目录下的 handoff 根两者都不沾。
 *
 * 根的推导只认 PI_CODING_AGENT_DIR（与 pi 自己放 agent 配置的目录同源），
 * 缺省回退 ~/.pi/agent。仓库身份用主检出根的 basename 加其路径哈希，
 * 链接工作树与主检出因此落在同一个仓库目录里。
 *
 * 本模块是纯路径逻辑：不持有会话状态，不读、不写配置（brief 文件的校验
 * 在这里，内容读取留给调用方）。
 */

import { createHash } from "node:crypto";
import { lstatSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, isAbsolute, join, resolve, sep } from "node:path";
import { isSafeDeliverable, mainRepoRoot } from "./deliverable.ts";
import { canonical } from "./paths/index.ts";

/** pi 的 agent 目录：PI_CODING_AGENT_DIR 优先，缺省 ~/.pi/agent。 */
export function agentDir(): string {
	// 相对值立刻 resolve 成绝对：调用方之后换 cwd 也不会让根漂移。
	return resolve(process.env.PI_CODING_AGENT_DIR?.trim() || join(homedir(), ".pi", "agent"));
}

/** 全部 handoff 的根：<agentDir>/pi-subagents-extend/handoffs。 */
export function handoffRoot(): string {
	return join(agentDir(), "pi-subagents-extend", "handoffs");
}

/** 仓库根：能锚到主检出就用主检出，否则退回 cwd 本身。 */
export function repoRoot(cwd: string): string {
	const anchor = mainRepoRoot(cwd);
	// 主检出根先 canonical 再 resolve：软链别名与真实路径落在同一个仓库键下。
	return anchor.root === null ? resolve(cwd) : resolve(canonical(anchor.root));
}

/** 路径片段清洗：非 [A-Za-z0-9._-] 折成下划线，两端点去掉，全点名退回 "x"。 */
export function sanitize(seg: string): string {
	return seg.replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^\.+/, "").replace(/\.+$/, "") || "x";
}

/** 仓库键：<basename>-<sha256(仓库根) 前 8 位>。与检出位置无关，只与仓库是谁有关。 */
export function repoKey(cwd: string): string {
	const root = repoRoot(cwd);
	const digest = createHash("sha256").update(root).digest("hex").slice(0, 8);
	return `${sanitize(basename(root))}-${digest}`;
}

/** 某个仓库的 handoff 根（任务书与报告都在它下面）。 */
export function repoHandoffRoot(cwd: string): string {
	return join(handoffRoot(), "repos", repoKey(cwd));
}

/**
 * 子代理报告的真实路径：<仓库 handoff 根>/reports/<角色>/<deliverable>。
 * root 可选：父代理派单注入的 handoff.root 合法时用它，否则用 repoHandoffRoot(cwd)。
 * deliverable 仍必须是相对安全路径（与旧交付物同一套规则），不安全时抛错，
 * 由调用方决定是拒绝派单还是只告警。
 */
export function reportTarget(cwd: string, agentName: string, deliverable: string, root?: string): string {
	if (!isSafeDeliverable(deliverable)) {
		throw new Error(`invalid deliverable "${deliverable}": expected a relative path inside the handoff root`);
	}
	return join(root ?? repoHandoffRoot(cwd), "reports", sanitize(agentName), deliverable);
}

const insideRoot = (canonicalRoot: string, candidate: string): boolean =>
	candidate === canonicalRoot || candidate.startsWith(canonicalRoot + sep);

/**
 * 解析任务书的 raw 路径。相对路径相对于 handoffRoot()，绝对路径按绝对解析。
 * 目标必须存在、是普通文件，且真实路径落在 canonical 的 handoffRoot 之内：
 * 校验走最深已存在祖先的 realpath，软链只要最终真实路径仍在根内可接受，
 * 指向根外必须拒绝。不抛错——失败以 { error } 返回，交调用方报给用户看。
 */
export function resolveBriefPath(raw: unknown): { path?: string; error?: string } {
	if (typeof raw !== "string" || !raw.trim()) {
		return { error: "the brief path is empty; configure a non-empty brief path inside the handoff root" };
	}
	const value = raw.trim();
	const root = handoffRoot();
	const canonicalRoot = canonical(root);
	const candidate = resolve(isAbsolute(value) ? value : join(root, value));
	if (!insideRoot(canonicalRoot, canonical(candidate))) {
		return { error: `the brief path "${value}" resolves outside the handoff root (${canonicalRoot}); refusing to read it` };
	}
	let stat: ReturnType<typeof lstatSync>;
	try {
		stat = lstatSync(candidate);
	} catch {
		return { error: `the brief file "${value}" does not exist under the handoff root (${candidate})` };
	}
	if (stat.isSymbolicLink()) {
		let real: string;
		try {
			real = realpathSync(candidate);
		} catch {
			return { error: `the brief file "${value}" is a dangling symbolic link` };
		}
		if (!insideRoot(canonicalRoot, real)) {
			return { error: `the brief path "${value}" is a symbolic link to ${real}, outside the handoff root (${canonicalRoot}); refusing to read it` };
		}
		try {
			if (!statSync(real).isFile()) return { error: `the brief path "${value}" is not a regular file` };
		} catch {
			return { error: `the brief file "${value}" does not exist under the handoff root (${candidate})` };
		}
		return { path: real };
	}
	if (!stat.isFile()) {
		return { error: `the brief path "${value}" is not a regular file` };
	}
	return { path: candidate };
}

export interface HandoffBlockInfo {
	/** 校验通过的 brief 原始路径字符串（仍是相对/绝对原样，读取时再走 resolveBriefPath）。 */
	brief?: string;
	/** 本次会话该用的仓库 handoff 根：合法的 handoff.root 或缺省 repoHandoffRoot(cwd)。 */
	handoffRoot: string;
	/** 块写坏时的告警文案，逐条给 UI；块本身不让整份配置作废。 */
	warnings: string[];
}

/**
 * 检视派单块里的 brief / handoff：类型不对或根越界只告警并忽略，
 * 绝不让一块写坏的元数据把整份派单变成全拒。handoff.root 的合法形态是
 * 绝对路径，或相对于 handoffRoot() 的相对路径，且 canonical 后必须仍在
 * handoffRoot 之内。
 */
export function inspectHandoffBlocks(
	blocks: Record<string, unknown> | undefined,
	cwd: string,
): HandoffBlockInfo {
	const warnings: string[] = [];
	let brief: string | undefined;
	const rawBrief = blocks?.brief;
	if (rawBrief !== undefined) {
		if (typeof rawBrief === "string" && rawBrief.trim()) brief = rawBrief.trim();
		else warnings.push("pi-subagents-extend: the brief block in extensionBindings must be a non-empty string path; ignoring it");
	}

	const fallback = repoHandoffRoot(cwd);
	let root = fallback;
	const handoff = blocks?.handoff;
	if (handoff !== undefined) {
		const record = handoff && typeof handoff === "object" && !Array.isArray(handoff) ? (handoff as Record<string, unknown>) : undefined;
		if (!record) {
			warnings.push("pi-subagents-extend: the handoff block in extensionBindings must be an object; ignoring it and using the default handoff root");
		} else if (record.root !== undefined) {
			if (typeof record.root !== "string" || !record.root.trim()) {
				warnings.push("pi-subagents-extend: handoff.root must be a non-empty string path; ignoring it and using the default handoff root");
			} else {
				const rootValue = record.root.trim();
				const resolved = resolve(isAbsolute(rootValue) ? rootValue : join(handoffRoot(), rootValue));
				if (!insideRoot(canonical(handoffRoot()), canonical(resolved))) {
					warnings.push(`pi-subagents-extend: handoff.root ${resolved} is outside the handoff root; ignoring it and using the default handoff root`);
				} else {
					root = resolved;
				}
			}
		}
	}
	return { brief, handoffRoot: root, warnings };
}

/**
 * 主仓库锚点：主仓库路径按四级依次尝试，都没有证据时退回会话 cwd。
 * handoff 报告与任务书的路径逻辑在 handoff.ts；这里只留主仓库定位与交付物路径安全规则。
 */

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";

export type MainRepoAnchor =
	| { root: string; via: "common-dir" | "gitfile" | "worktree-list" | "cwd" }
	| { root: null; tried: string[] };

/** 四级锚点，按这个顺序试；四级都失败时不猜。 */
export function mainRepoRoot(cwd: string): MainRepoAnchor {
	const start = resolve(cwd);
	const tried: string[] = [];
	if (!isDirectory(start)) return { root: null, tried: [`${start}: not a directory`] };

	const gitDir = gitDirFromFile(start, tried);
	if (gitDir) {
		// 链接工作树：<main>/.git/worktrees/<name>/commondir 指回 <main>/.git。
		const commonFile = join(gitDir, "commondir");
		if (existsSync(commonFile)) {
			try {
				const common = readFileSync(commonFile, "utf8").trim();
				if (!common) tried.push(`${commonFile}: empty commondir`);
				else {
					const root = dirname(resolve(gitDir, common));
					if (isDirectory(root)) return { root, via: "common-dir" };
					tried.push(`${root}: commondir target is not a directory`);
				}
			} catch (error) {
				tried.push(`${commonFile}: ${errorText(error)}`);
			}
		} else {
			tried.push(`${commonFile}: missing`);
		}

		// 普通 gitfile（submodule / --separate-git-dir）：gitdir 本身就是仓库的 .git。
		if (existsSync(join(gitDir, "HEAD"))) return { root: dirname(gitDir), via: "gitfile" };
		tried.push(`${gitDir}: no HEAD, not a standalone gitdir`);
	}

	// 在链接工作树的子目录里，cwd 没有 .git，但 git 自己知道主工作树在哪。
	try {
		const output = execFileSync("git", ["worktree", "list", "--porcelain"], {
			cwd: start,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "ignore"],
			timeout: 5000,
		});
		const entries = output.split(/\r?\n/).filter((entry) => entry.startsWith("worktree "));
		if (entries.length === 0) {
			tried.push("git worktree list --porcelain: no worktree entry");
		} else {
			for (const entry of entries) {
				const candidate = entry.slice("worktree ".length).trim();
				if (!candidate) continue;
				const root = resolve(candidate);
				// 只有主检出才有 .git 目录；链接工作树的 .git 是文件，不能当锚点。
				if (!isDirectory(join(root, ".git"))) {
					tried.push(`${root}: git worktree list entry is not the main checkout (no .git directory)`);
					continue;
				}
				if (isDirectory(root)) return { root, via: "worktree-list" };
				tried.push(`${root}: git worktree list target is not a directory`);
			}
		}
	} catch (error) {
		tried.push(`git worktree list --porcelain: ${errorText(error)}`);
	}

	// 没有 git 证据就是没有工作树：主仓库与当前目录同一处。
	return { root: start, via: "cwd" };
}

const isDirectory = (path: string): boolean => {
	try {
		return statSync(path).isDirectory();
	} catch {
		return false;
	}
};

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** 读 cwd 的 .git 文件里的 gitdir；.git 是目录或读不出来时返回 undefined。 */
const gitDirFromFile = (cwd: string, tried: string[]): string | undefined => {
	const dotGit = join(cwd, ".git");
	if (isDirectory(dotGit)) {
		tried.push(`${dotGit}: a directory, not a gitfile`);
		return undefined;
	}
	let text: string;
	try {
		text = readFileSync(dotGit, "utf8");
	} catch (error) {
		tried.push(`${dotGit}: ${errorText(error)}`);
		return undefined;
	}
	const match = /^gitdir:\s*(.+?)\s*$/m.exec(text);
	if (!match?.[1]) {
		tried.push(`${dotGit}: no gitdir entry`);
		return undefined;
	}
	return resolve(cwd, match[1]);
};

export const isSafeDeliverable = (deliverable: string): boolean =>
	deliverable.length > 0 &&
	!isAbsolute(deliverable) &&
	!/^[a-zA-Z]:[\\/]/.test(deliverable) &&
	!deliverable.split(/[\\/]/).includes("..") &&
	!deliverable.includes("\0");

/** 配置里的交付物必须是工作树之内的相对路径。 */

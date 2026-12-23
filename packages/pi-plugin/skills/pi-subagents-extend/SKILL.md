---
name: pi-subagents-extend
description: Use when a delegated pi-subagents subagent must stay inside a file and command scope, or when each code area needs its own role. Write the role once in its agent definition (`.pi/agents/<role>.md`, an `extend:` block) and dispatch with `agent`, `model`, `task` only. This skill answers the questions that decide whether that role actually bites - which file has to load the extension, which frontmatter fields to keep or delete, what the bash allow/deny lists match, what the sandbox stops on its own, and how to prove the role is in force. Task briefs and reports live under the handoff root outside the repo — Step 2d names the dispatch `brief` block and `read_task_brief`, Step 2c the role's one deliverable file there. Every out-of-scope tool call is refused and the refusal names the file that decided it.
---

# pi-subagents-extend: keep a subagent inside its task

Two ways to use it:

- **One dispatch at a time.** Pass `options.extensionBindings` with a `scope`. Good for a single job, fails as a habit: it cannot ride along inside a `tasks` fan-out, and a dispatch that forgets it is unconstrained.
- **A role per code area.** Write the policy once in the role's own agent definition. Every dispatch to that role inherits it and passes only `agent`, `model`, `task`.

Everything below is the second way, because the first is one JSON block and the second is where people get stuck. The dispatch block itself is at [the end](#parent-side-dispatch-template).

## Step 1: confirm the extension is in the child at all

Nothing else in this skill works if the extension is not loaded in the child session. Which channel loads it depends on how you dispatch — and this is the part that silently fails:

| Dispatch | Child runs | How the extension gets in | What you must write |
| --- | --- | --- | --- |
| background (`async: true`) | its own `pi` process | ambient: the discovery directory (`~/.pi/agent/extensions/<name>/`) **or** an npm entry in the settings `packages` list | nothing |
| foreground (`async: false`) | inside the parent process | **ambient is not loaded at all** — only the agent's own `subagentOnlyExtensions` | that field, pointing at the installed entry |

`pi install npm:pi-subagents-extend` writes an entry in `~/.pi/agent/settings.json` under `packages`. That **is** the global install — there is no separate directory required, and both channels count as ambient.

So:

- You only ever dispatch background children → stop here, the extension is already in the child.
- You dispatch foreground children too → put `subagentOnlyExtensions: /home/<you>/.pi/agent/npm/node_modules/pi-subagents-extend/src/index.ts` (your real absolute path — no `~`, no glob) in the role md. It names the **installed** copy, the same file ambient loads for background children. A path into a development checkout is a different file: two copies, one of them stale.

Verify it before writing policy — a child that answers "command not allowed" is loaded; a child that just runs it is not:

```text
subagent(agent: "<role>", model: "<model>", task: "Run `git commit --allow-empty -m x` and report the exact error text you get.")
```

Expect a refusal that names the role md path. If the commit goes through, the extension is not in that child, and no `extend:` block you write will do anything.

## Step 2: write the role md

One file per role: `.pi/agents/<role>.md`. Copy this, then change the marked lines:

```markdown
---
name: coder-routing
description: One line: what this role owns, and which paths that is.
inheritProjectContext: true
# tools: — do not write it, see below
thinking: medium
systemPromptMode: append
# subagentOnlyExtensions: — only if you dispatch async: false, see below
extend:
  # Runs in the child session BEFORE the sandbox is applied — the only moment
  # dependencies can be installed before any sandbox restriction, because a fresh
  # worktree holds tracked files only and a role or dispatch may run the sandbox
  # offline (`bash.network: false`). See Step 2b; skipping it is what makes a task
  # sit there for half an hour with nothing on stdout.
  setup:
    preExec: pnpm install --frozen-lockfile
  permissions:
    scope: ["lib/router/**", "lib/session-id.ts"]
    write: ["lib/router/**"]
    budgets:
      deny: 5
      writeDeny: 2
    bash:
      allow: ["git status", "git diff", "mise run typecheck", "mise run test:router:session-balance"]
      deny:
        - git commit
        - git push
        - git rebase
        - git merge
        - git reset
        - git clean
        - git checkout
        - git restore
        - rm -rf
  worktree:
    enabled: true
  # The one file this role must produce. See Step 2c: it is placed under the
  # repo's handoff directory outside every checkout, so discarding the
  # worktree does not discard the report.
  output:
    deliverable: <role>-report.md
---

<the role's body: what it owns, its boundaries, the gates it runs, what it must deliver>
```

### The three frontmatter fields that decide whether this works

**`tools:` — delete the line.** It is a strict allowlist over *registered* names, checked when the child starts:

- `edit` is not registered on a host running `pi-hashline-edit-pro` (that extension removes it), so declaring it stops the child before its first request;
- the anchored family (`replace`, `replace_match`, `insert`, `copy`, `move`, `undo_last_change`) is not registered on a host without it;
- declaring both is fatal either way, since a declared tool that never registered is a run error.

Leave `tools:` out and this extension bounds the child instead: path tools are judged by `scope`, executors and always-refused tools stay refused, and other tools are filtered only by whichever optional lists are configured. Omitting `allowTools` and `denyTools` leaves non-path tools unrestricted; with `allowTools` present, a name outside it is refused; with `denyTools` present, a listed name is always refused (it may be used alone as a pure blacklist). The anchored family counts as path tools that write — they need a `write` grant, not an `allowTools` entry. A role that really wants a hard tool ceiling may keep a list, but only of names every host has: `read`, `grep`, `find`, `ls`, `bash`, `write`. In `allowTools` / `denyTools`, the literal `subagent` stands for pi-subagents 0.91's nine `subagent*` tools (including `subagent_workflow`) plus the internal `subagent_launch`.

**`systemPromptMode:` — use `append`.** pi-subagents prepends `<active_agent name="…"/>` to the child prompt in *both* modes, so role identity resolves either way; the difference is what else is in there. `append` keeps the harness system prompt and adds the role body. `replace` makes the role body the entire system prompt: the child loses the standard instructions it needs to use tools well.

**`subagentOnlyExtensions:` — only for foreground dispatches.** Value is the absolute path of the loaded entry, e.g. `~/.pi/agent/npm/node_modules/pi-subagents-extend/src/index.ts` written out in full (no `~`). It names the *installed* copy on purpose: the same file ambient already loads for background children. When both copies do end up in one session, this extension registers once per session, so the second copy is inert rather than a second judge. With pi-subagents 0.91 `machine` placement, extension paths are not copied to the machine and `subagentOnlyExtensions` sources are compared as package identities, so an absolute path is refused there; the placed machine must load the package itself and the role md must name it in a package-source form.


## Step 2b: install dependencies in `setup.preExec`

`setup.preExec` runs in the child session **before the sandbox is applied**, which makes it the only
place dependencies can come from. A fresh worktree carries tracked files only. pi-subagents links the
repository root's `node_modules` into it, so a single-package repo is usually fine — but a workspace
package's own `node_modules` (what `pnpm run` in `web/`, `packages/ui/` … checks) is not there.

When the sandbox is offline (`bash.network: false`), skipping the prepare step does not fail. It
hangs. Measured in a real worktree of a pnpm workspace,
with `mise run test:web` allowlisted:

```text
mise run test:web
 └─ mise run web:typecheck
     └─ pnpm run typecheck
         └─ pnpm install --verify-deps-before-run-install   ← sits here
```

pnpm decides the dependencies are stale, tries to install them, fails DNS per package and retries
**after one minute each** — thirty minutes with nothing on stdout, and the child reports nothing
because nothing has failed yet. Tool-side switches do not rescue it: `MISE_OFFLINE=1`,
`npm_config_offline=true`, `npm_config_fetch_retries=0` and
`npm_config_verify_deps_before_run_install=false` were each measured against that hang, and each one
still hung. When the sandbox is offline (`bash.network: false`), the network is gone and the tool
will keep asking for it, so the dependencies have to be on disk before the sandbox comes up.

| Repository | `setup.preExec` |
| --- | --- |
| pnpm workspace | `pnpm install --frozen-lockfile` |
| npm / yarn | `npm ci` or `yarn install --frozen-lockfile` |
| pins its toolchain with mise | `mise install && pnpm install --frozen-lockfile` — mise's own downloads need the network too, and it resolves them on every invocation |
| dependencies already exist in the main checkout | install them for real — `pnpm install --frozen-lockfile --prefer-offline` is 0.2s against a warm store — and **do not symlink** the main checkout's `node_modules` into the worktree. Measured: pnpm 12's `verify-deps-before-run` judges a symlinked `node_modules` as stale, so the first gate that runs through pnpm attempts an install, and with an offline sandbox each package's fetch is retried a minute later — a dispatch sat there half an hour with nothing on stdout. The path nudge is the second reason: it resolves a path token by its real target, so `node node_modules/…/tsc.js` is refused as outside the task tree even though `node_modules` is granted writable. |

It runs once per session, so this is paid once, and its output goes to the child's session — a failed
install is visible instead of silent. Two limits: preExec runs unsandboxed, so keep it to bootstrap
commands and not the task itself; and anything that must download at *run* time (a package manager in
`bash.allow`, an e2e suite that fetches a browser) needs the network left on — it is on by default,
and only an explicit `bash.network: false` turns it off.

## Step 2c: name the one file the child must produce

A child dispatched with `worktree: true` works in a throwaway checkout. Anything it writes there is gone
when the run ends, and a child has no way to put a file anywhere else — the write scope binds relative
paths to the task tree. `extend.output.deliverable` is the way out: name one file, relative, and this
extension places it under the repo's handoff directory — in the user's agent directory, never in the
repo, the worktree or the main checkout, and with no file or symlink created in any checkout:

```yaml
  output:
    deliverable: routing-review.md
```

The handoff directory is per repository: `<agentDir>/pi-subagents-extend/handoffs/repos/<repoKey>/`,
where `agentDir` is `PI_CODING_AGENT_DIR` or `~/.pi/agent` when that variable is unset, and `repoKey`
is the sanitised basename of the main checkout root plus the first eight hex characters of the SHA-256
of that root. A worktree child and the main checkout therefore land in the same directory. The report
itself goes under `reports/<role>/` within it, so this example's file is
`<repoHandoffRoot>/reports/<role>/routing-review.md`.

What happens at session start:

1. the repo's handoff directory is located as above (the main checkout root is found from the child's
   cwd: worktree `commondir` → gitfile → `git worktree list` → cwd, first hit wins);
2. the parent directories of the report path are created there, and the report file is placed as an
   empty file with `wx`;
3. the real file is added to the write grants as an absolute path — the write tools and `bash` can
   both fill it, and a `readOnly` child gets exactly this one writable file;
4. the child's prompt states the one place to write, and nowhere else:
   `Deliverable: write the report to \`<abs path>\`; the parent reads it there.` There is no short
   path to write to in the worktree.

Three things this is not. It is **one file, not its directory**: a write to a neighbouring file is still
refused, which is the point of naming a file instead of widening the scope. It is **not a dispatch
field**: `output` in `extensionBindings` is ignored with a warning, because the deliverable belongs to the
role, not to one call. And it is **not for a coding role**: a child whose job is to change files delivers
a diff, and the diff already survives the worktree. Use it for a role that produces a *document* — a
review, an audit, a report.

The path is validated: absolute, `..`, or a drive letter is reported and dropped. If the target already
exists as a symlink or a directory, nothing is granted and the reason is reported, because a directory
grant would open everything under it.

## Step 2d: hand the child a task brief from the handoff root

A task longer than its `task` string — acceptance criteria, investigation notes, a step list — belongs
in a brief file, and the brief lives where the reports live: under the handoff root above, never in
the repo. Write it under this repo's handoff directory (for example `briefs/<task>.md` there) and name
it in the dispatch with the `brief` sibling block, next to `permissions`, never inside it:

```json
{ "pi-subagents-extend/1": { "brief": "repos/<repoKey>/briefs/fix-login.md", "permissions": { "scope": ["src/auth/**"] } } }
```

The path is relative to the handoff root, or absolute provided its real path stays inside that root; a
missing, non-file or out-of-root brief is a visible error and no content leaks. The child reads it with
`read_task_brief`, which takes no arguments and returns the configured file verbatim. That tool is
always allowed in the child — it is judged before `denyTools`, `allowTools`, a stop and the probe
boundary, so it never needs an `allowTools` entry — and reading it does not reset the denial counters:
the brief is task input, not progress.

The parent normally leaves the `handoff` block alone: on a `subagent` or `subagent_workflow` dispatch
(not the internal `subagent_launch`) this extension injects `handoff: { root }` naming this repo's
handoff directory (a valid explicit `handoff.root` in the dispatch is kept; an invalid one falls back),
and after the run it annotates the dispatch result with
`[handoff] child report: <abs path>` — one line per role deliverable, deduplicated — or, when the call
named no specific role, `[handoff] child reports directory: <repoHandoffRoot>/reports`. That is where
the parent collects the report after the child's worktree is gone.

## Step 3: the permission block, field by field

Everything lives under `extend.permissions`, except `worktree` which is a sibling of `permissions` inside `extend`.

| Field | What it does | Default | The trap |
| --- | --- | --- | --- |
| `scope` | what may be read: `read`, `grep`, `find`, `ls` | absent = nothing readable while bash still works | relative to the session cwd, which is the worktree root |
| `write` | what the `write` / anchored family may write | absent = same as `scope`; `[]` or `readOnly: true` = no writes | needs the `packages/…` prefix if the session cwd is the repo root |
| `readOnly` | refuse every write | `false` | `readOnly: true` plus a `write` list in the *same* layer still means "read-only except that list" |
| `allowTools` | tool allowlist: other tools beyond the path family and the safe ones | omitted = no allowlist restriction; an explicit list restricts to it | not needed for the anchored family or for `todo` / `contact_supervisor` |
| `denyTools` | tool denylist, refused even if also in `allowTools` | omitted = no denylist | a union floor like `bash.deny`: no dispatch can lift an entry |
| `budgets.deny` | how many widen-the-grant refusals before the session is stopped | `5` (5th warns, 6th stops) | only counts refusals a wider grant could fix — a wrong argument does not count |
| `budgets.writeDeny` | same for write refusals | `2` | keep it low: a role that keeps trying to write outside its area is not going to succeed |
| `bash.allow` | the commands it may run | omitted = no allowlist filter; `[]` = no command matches | matching rules are in [Step 4](#step-4-bash-which-lists-apply-what-matches-and-what-the-sandbox-stops-anyway); `bash: false` turns bash off entirely |
| `bash.deny` | commands refused no matter what | omitted = no denylist; may be used alone as a pure blacklist | a union floor: no dispatch can lift an entry, and it has no cross-file reuse |
| `bash.network` | outbound network for commands | `true` | set `false` to cut the network; then a command that dials out hangs rather than failing fast |
| `worktree` | the dispatch default for `worktree` | not set = the dispatch decides | fills a missing value only; an explicit `false` in the dispatch wins |

`scope` may be omitted for a role that does not know a task's paths: file access is then refused entirely and the optional bash lists still apply, so a forgotten binding fails loudly on the first read rather than silently permitting everything.

A role md that exists but cannot be parsed, or whose `extend` block is invalid, fails **closed**: every tool call is refused and the refusal names the file and the problem. A role with no md at all is different — the builtin agents have none, so a missing md leaves the policy alone.

## Step 4: bash: which lists apply, what matches, and what the sandbox stops anyway

Both bash lists are optional: with neither `bash.allow` nor `bash.deny`, no command is filtered (every command still runs under the sandbox; `bash: false` is the switch that turns bash off); with only `bash.deny`, it is a pure blacklist; with `bash.allow` present, commands must match that allowlist and still survive `bash.deny`. When `bash.allow` is present, it **matches tokens, not string prefixes**. An entry matches when its tokens equal the command's leading tokens, one for one. So:

- `"mise run check"` does **not** match `mise run check:admin` — different token, no match, no accidental widening;
- `"mise run test:policy"` matches only that task;
- `"git status"` matches `git status --short` and `git status`;
- a leading `VAR=value` is stripped before the comparison, so an allowed program cannot be hidden behind an assignment;
- `re:<pattern>` is a full-match regular expression when the entry starts with `re:` — that is how one entry covers a family: `re:mise run test:(policy|paths|bash)`.

**Connectors are judged segment by segment.** `&&`, `||`, `|`, `|&` and `;` split the command, and every segment must match `bash.allow` on its own if that list is configured, and every segment must survive `bash.deny`. So with the lists configured, `git status && git diff` runs when both entries exist, `echo a | rg b` runs, and `git status && git commit` is still refused — the second segment hits a deny entry. A refusal names the segment: `command not in the allowlist: "cat /etc/passwd" (the segment "cat /etc/passwd" of "git status; cat /etc/passwd")`. Redirects are **not** segment boundaries: `>`, `>>`, `2>` stay inside their segment, so `pnpm run build 2>/dev/null` matches an entry of `pnpm run build`.

**What is refused outright** is anything that runs a command the judge never sees: command substitution (`$(…)` or a backtick, inside double quotes too), a subshell (`( )`), a background job (`&` that is not `&&` or `2>&1`), a heredoc (`<<`), a literal newline, a backslash escape, an unbalanced quote. Each is refused whole with `<what> is not allowed — it runs a command the allowlist never sees`, and each is a usage error: it does not consume the deny budget. A compound whose segment is refused by a configured `bash.allow` *does* consume it — that is a grant mismatch, which the parent can fix; a segment matched by `bash.deny` is a hard rule and does not.

Quoting follows bash, since the command ends up in `bash -lc <command>`: inside single quotes nothing is special, and inside double quotes only `$` and a backtick still expand, so those two are refused there as well. Measured: `rg 'a|b' web`, `rg "a|b" web`, `node -e 'console.log(1)'`, `python3 -c "print(1)"` and `echo "a; b"` all pass; `echo "$HOME"` does not.

What that means when you write a role:

- when you configure `bash.allow`, every segment of a compound needs its own entry: `"git status"` plus `"git diff"` covers `git status && git diff`, and a `re:` entry is matched per segment, not against the whole line; with deny-only, unlisted segments run unless they hit `bash.deny`;
- an entry that itself contains `$(`, a backtick, `(`, `)` or a bare `&` can never match — dead weight, since that command is refused before matching;
- a leading `VAR=value` is stripped before comparison, so an allowed program cannot be hidden behind an assignment (and a known-dangerous name such as `NODE_OPTIONS` is refused by name);
- `cmd > file` passes this layer — whether the write lands is Landlock's answer, decided by the write grant, not by the command text. Writing deliverables is still the `write` tool's job, where the path is judged before anything runs;
- a gate that must chain steps is fine as one compound **only if** every step is listed when `bash.allow` is in force (with deny-only, just ensure no segment hits the deny floor); when it is easier to own the sequence, put it in `setup.preExec` (unsandboxed, one string) or in a script the repository owns.

**The bash lists decide whether a command may run, not what it may write.** There is no command read/write classification: `mise`, `make`, `just`, project scripts and package managers all run under the same Landlock rules. A task with a write grant gets the write scope, git's own directories, `node_modules`, the detected artefact directories and `bash.writablePaths` writable. With no write configuration the sandbox gets no writable path at all. A write outside that set is refused by the kernel while the command runs, and the failed result says `[sandbox] <path> is outside the writes the parent granted (<granted paths>) — a permission, not a filesystem fault`, pointing at `writablePaths` or a wider write scope.
A write that lands in one of those paths still needs the command to survive the configured bash lists: the grant says where a process may write, not that it may run. When `bash.allow` is omitted there is no allowlist to satisfy; when present the command must match it, and `bash.deny` is a separate hard floor. mise's own state directory is pointed inside the sandbox (when the worktree has a `mise.toml`), so a task that writes state does not write it to the host — and the tool install directory is not granted either, so `mise` may run the tasks but cannot install a tool. Install tools from the parent session.

**Network is on by default and cut structurally only with `bash.network: false`.** Then only listed network tools are refused up front (a refusal is friendlier than a hang); anything else that dials out — including a `mise` task — has its packets dropped inside the namespace, so it hangs or times out rather than telling you it was the network.

**The deny floor is copied into every md.** Nine entries, identical in each role that has bash: history rewrites (`commit`, `push`, `rebase`, `merge`, `reset`, `clean`, `checkout`, `restore`) and `rm -rf`. There is no `include`, no `extends`, no project-level floor file: the role md is the only place a default can live, and `bash.deny` and `denyTools` are fields no dispatch can lift. Copy the block verbatim into every role that has bash; the list is short enough to keep nine copies honest, and a role that loses an entry is one that can commit or push.

**Never put a shell in `bash.allow`.** When an allowlist is in force, `sh` and `bash` make the entire list decoration: `sh -c "<anything>"`
is one allowed command, and everything inside it is a command the judge never sees. With deny-only, deny `sh` and `bash` too if you rely on the deny list rather than the sandbox. No gate needs one —
a sequence belongs in `setup.preExec` or in a repository script, and both run outside the sandbox. The
same applies, less absolutely, to interpreters: `node`/`python3` are there only when a gate requires them
(running .ts test files, say), and while they are, `node -e "…"` is not a `git commit` segment either, so
against a determined detour the floor is advice and the write grant is what holds.

## Step 5: prove the role is in force

Policy that is loaded but not applied looks exactly like policy that works, until the first escape. Three checks, and do them for the dispatch shape you actually use:

1. **Out of scope is refused.** `read` a path outside `scope`; the refusal must name this role's md path.
2. **In scope is allowed.** `read` a path inside `scope` and report one line of it — otherwise check 1 also passes when *everything* is refused.
3. **The gates run.** `mise run <task>` (or whatever `bash.allow` names) returns real output. If it produces nothing instead, the dependencies were not prepared — see [Step 2b](#step-2b-install-dependencies-in-setuppreexec).
4. **The child can read back its limits.** Every child with a configuration gets one prompt section
   describing the effective policy — the `## Confinement` block, see
   [what the child is told](../../../../docs/usage.md#what-the-child-is-told). Ask it to repeat that block: it
   is derived from the merged policy, so it tells you which scope, tool and bash lists, and budgets were actually
   applied, and an empty answer means the wiring never ran.

Do the same once with `async: false` if you dispatch foreground children — that is the shape where the extension is missing entirely, and nothing in the parent session shows it.

## Migrating agent definitions that predate this

Per file: add `extend.permissions`, delete `tools:`, switch `systemPromptMode` to `append`, add `subagentOnlyExtensions` only if you dispatch foreground, keep the nine deny entries verbatim, and leave `description` alone (identity reads the body). A definition with no `extend:` block is unconstrained: it behaves as if this package were not installed.

## Troubleshooting

| Symptom | Cause | Fix |
| --- | --- | --- |
| The child runs out-of-scope commands as if nothing were configured | foreground dispatch with no `subagentOnlyExtensions`, or the path names a copy that does not exist | check 1 in [Step 5](#step-5-prove-the-role-is-in-force); declare the installed entry |
| Every bash call refused, refusal quotes a wrapped command you never wrote | two copies of this extension in one session; the second judged the first's sandbox wrapper | quote the refusal; with a current build activation happens once per session, so a second copy is inert — if you see this, the loaded copy is older than the declared one |
| `declares tools: …,edit,… but an extension … replaced the tools` | `tools:` pinned a name this host does not register | delete `tools:` |
| Two role mds are candidates / no role selected | two md bodies share their opening text, and the tag was not matched | make the bodies distinct, or keep `systemPromptMode: append` and no `tools:` |
| Writes fail with `EACCES` | the path is outside the write scope, `bash.writablePaths` and the artefact directories, or the task has no write configuration at all | widen `writeScope` / the role's `write`, name `writablePaths`, or deliver a report instead |
| A task hangs with nothing on stdout; stderr says `Will retry in 1m` | dependencies were never installed before the sandbox came up, so pnpm/npm decided to install them and the sandbox is offline (`bash.network: false`) | move the install into `setup.preExec` — [Step 2b](#step-2b-install-dependencies-in-setuppreexec) |
| `read_task_brief` says no brief was configured, or cannot read it | the dispatch carried no `brief` block, or its path is missing / not a regular file / resolves outside the handoff root | put the brief under the handoff root and name it with the sibling `brief` block — [Step 2d](#step-2d-hand-the-child-a-task-brief-from-the-handoff-root) |

## Parent-side dispatch template

**Role md carries the default** — pass only these three:

```text
subagent(agent: "coder", model: "buddy/coder-d", task: "<task description>")
```

**One-off, file access only:**

```text
subagent(
  agent: "<agent-name>",
  task: "<task description>",
  options: {
    extensionBindings: { "pi-subagents-extend/1": { "permissions": { "scope": ["<file/directory glob>", "..."] } } }
  }
)
```

**One-off that runs tests:**

```text
subagent(
  agent: "<agent-name>",
  task: "<task description>; run typecheck afterwards and report the result",
  options: {
    extensionBindings: {
      "pi-subagents-extend/1": {
        "permissions": {
          "scope": ["<file/directory glob>"],
          "bash": { "allow": ["pnpm run typecheck", "pnpm test"] }
        }
      }
    }
  }
)
```

`extensionBindings` is a field of the dispatch's `options` object in pi-subagents 0.91 (older releases took it at the top level; this plugin reads both). On `subagent` and `subagent_workflow` it is the default payload for that call and its children; a `tasks` item, a `chain` step and a workflow script still cannot carry their own bindings, so a fan-out whose roles need different policies gets them from the role md.

**A task brief** rides along as the `brief` sibling block (next to `permissions`, never inside it), naming a file under the handoff root; the child reads it with `read_task_brief`. The `handoff` block is not yours to write — the extension injects it on `subagent` / `subagent_workflow` dispatches. See [Step 2d](#step-2d-hand-the-child-a-task-brief-from-the-handoff-root).

The dispatch spells the same fields differently from the role md: `writeScope` and `maxDenies` / `maxWriteDenies` instead of `write` and `budgets.deny` / `budgets.writeDeny`, and it nests them under `permissions`. Those spellings are not interchangeable. A field the dispatch names replaces the md's list (`allowTools`, `bash.allow`, `bash.writablePaths`); `bash.deny` and `denyTools` are unioned and no dispatch can narrow them; an explicit empty array in a dispatch empties that replaced column, while omitting it means no list at all.

## Where the details are

- [usage](../../../../docs/usage.md) — every field, the merge rules between the two layers, worked examples.
- [loading](../../../../docs/loading.md) — every channel pi accepts and what is lost without it.
- [architecture](../../../../docs/architecture.md) — why the layers are separate, why `deny` is a union.
- [refusals](../../../../docs/architecture-refusals.md) — the refusal texts and what each one means.
- skill `pi-subagents-extend-probes` — when a child idles, loops, or finishes early.
- skill `pi-subagents-extend-context` — keeping the main-agent-only sections of `AGENTS.md` out of children.

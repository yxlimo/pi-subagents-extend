/**
 * pi-subagents 0.91 的工具面与派单 bindings 形状。
 *
 * 0.91 把旧的单个 `subagent` 拆成九个声明工具，另有内部的 `subagent_launch`；
 * 上游在 tools / excludeTools / ceilings 里把字面 `subagent` 展开成那九个。
 * 本层配置（allowTools / denyTools）沿用同一语义，只是再带上 `subagent_launch`：
 * 一个按旧写法配了 `subagent` 的父代理，不该在升级后突然派不出子代理。
 *
 * 0.91 的派单 bindings 也不在顶层了：`subagent` 与 `subagent_workflow` 把它放在
 * `input.options.extensionBindings`，顶层 `extensionBindings` 是旧形状。
 */

/** pi-subagents 0.91 声明的九个派单/管理工具（与上游 SUBAGENT_TOOL_NAMES 同名同集）。 */
export const SUBAGENT_DECLARED_TOOLS = [
	"subagent",
	"subagent_agents",
	"subagent_status",
	"subagent_steer",
	"subagent_resume",
	"subagent_stop",
	"subagent_wait",
	"subagent_reply",
	"subagent_workflow",
] as const;

/** 内部的启动工具：只有 pi-subagents 自己调，模型直调会被上游拒绝。 */
export const SUBAGENT_LAUNCH_TOOL = "subagent_launch";

/** 字面 `subagent` 展开成的全集：九个声明工具加上内部的 `subagent_launch`。 */
export const SUBAGENT_FAMILY_TOOLS: ReadonlySet<string> = new Set([...SUBAGENT_DECLARED_TOOLS, SUBAGENT_LAUNCH_TOOL]);

/** 能携带 extensionBindings 的派单工具（版本告警要看的面）。 */
export const EXTENSION_BINDING_TOOLS: ReadonlySet<string> = new Set(["subagent", "subagent_workflow", SUBAGENT_LAUNCH_TOOL]);

export function isSubagentFamilyTool(toolName: string): boolean {
	return SUBAGENT_FAMILY_TOOLS.has(toolName);
}

/**
 * 配置列表是否覆盖这个工具。显式名字照常命中；列表里写了字面 `subagent` 时，
 * 展开成全家（九个声明工具加 `subagent_launch`）一并命中。
 */
export function toolListCovers(tools: readonly string[], toolName: string): boolean {
	return tools.includes(toolName) || (tools.includes("subagent") && isSubagentFamilyTool(toolName));
}

const isPlainObject = (value: unknown): value is Record<string, unknown> => {
	if (!value || typeof value !== "object" || Array.isArray(value)) return false;
	const proto: unknown = Object.getPrototypeOf(value);
	return proto === Object.prototype || proto === null;
};

/**
 * 一次派单的 extensionBindings：优先读 0.91 的嵌套形状
 * `input.options.extensionBindings`（它是普通对象时），否则回退顶层旧形状。
 * 两处都不是普通对象时返回 undefined（fail open，由上游自己报错）。
 */
export function dispatchExtensionBindings(input: unknown): Record<string, unknown> | undefined {
	if (!isPlainObject(input)) return undefined;
	const options = input.options;
	if (isPlainObject(options) && isPlainObject(options.extensionBindings)) return options.extensionBindings;
	return isPlainObject(input.extensionBindings) ? input.extensionBindings : undefined;
}

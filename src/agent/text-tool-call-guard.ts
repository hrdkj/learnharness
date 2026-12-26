import type { AssistantMessage, ToolCall } from "@earendil-works/pi-ai";
import { toolNameFromMcp } from "./claude-code/tool-bridge.ts";

/**
 * A tool call written as reply text, in the shape the Claude Code replay
 * uses for history (`[tool call quiz] {...}`, see claude-code/transcript.ts).
 * A model reading its own replayed history can copy that shape instead of
 * calling the tool. The learner then sees raw JSON, with its LaTeX
 * backslashes rendered away, where a question card should be.
 */
const TEXT_TOOL_CALL = /^\[tool call [A-Za-z0-9_.:-]+\][ \t]*\{/m;
const TEXT_TOOL_CALL_ALL = /^\[tool call ([A-Za-z0-9_.:-]+)\][ \t]*(?=\{)/gm;

export const TEXT_TOOL_CALL_ERROR =
	"The tutor wrote its next question as text instead of sending it, so it could not be shown. Press Retry, or send a message such as “please resend that question”.";

/** True when a text block contains a tool call written out as text. */
export function hasTextToolCall(message: AssistantMessage): boolean {
	return message.content.some((block) => block.type === "text" && TEXT_TOOL_CALL.test(block.text));
}

/** End index (exclusive) of the JSON object opening at `start`, or -1 when it never closes. */
function objectEnd(text: string, start: number): number {
	let depth = 0;
	let inString = false;
	for (let i = start; i < text.length; i++) {
		const ch = text[i];
		if (inString) {
			if (ch === "\\") i++;
			else if (ch === "\"") inString = false;
		} else if (ch === "\"") inString = true;
		else if (ch === "{") depth++;
		else if (ch === "}" && --depth === 0) return i + 1;
	}
	return -1;
}

function parseObject(json: string): ToolCall["arguments"] | undefined {
	try {
		const value: unknown = JSON.parse(json);
		return value && typeof value === "object" && !Array.isArray(value) ? value as ToolCall["arguments"] : undefined;
	} catch {
		return undefined;
	}
}

type Block = AssistantMessage["content"][number];

/**
 * Splits one text block at each written-out tool call. A call naming a tool
 * offered on this turn, with a JSON object payload, becomes a real tool call
 * in its place; any other written-out call is removed (to the end of the
 * block when its object never closes). Text around the calls is kept.
 */
function salvageBlock(block: Extract<Block, { type: "text" }>, toolNames: ReadonlySet<string>): { blocks: Block[]; salvaged: number } {
	const blocks: Block[] = [];
	let salvaged = 0;
	let cursor = 0;
	const pushText = (text: string) => { if (text.trim()) blocks.push({ ...block, text: text.trim() }); };

	for (const match of block.text.matchAll(TEXT_TOOL_CALL_ALL)) {
		if (match.index < cursor) continue;
		// The replay labels harness calls with their MCP names
		// (`[tool call mcp__learnharness__quiz]`), so a copied call can carry one.
		const name = toolNameFromMcp(match[1]!);
		const start = match.index + match[0].length;
		const end = objectEnd(block.text, start);
		pushText(block.text.slice(cursor, match.index));
		cursor = end === -1 ? block.text.length : end;
		const args = end === -1 ? undefined : parseObject(block.text.slice(start, end));
		if (args && toolNames.has(name)) {
			const call: ToolCall = { type: "toolCall", id: `toolu_salvaged_${crypto.randomUUID()}`, name, arguments: args };
			blocks.push(call);
			salvaged++;
			console.warn(`[text-tool-call] salvaged a ${name} call written as text`);
		} else {
			console.warn(`[text-tool-call] dropped a ${name} call written as text (${args ? "tool not offered" : "unparsable payload"})`);
		}
		if (end === -1) break;
	}
	pushText(block.text.slice(cursor));
	return { blocks, salvaged };
}

/**
 * Repairs tool calls written as reply text so the learner never sees the raw
 * JSON. Each one naming a tool offered on this turn (`toolNames`) becomes a
 * real tool call and runs as usual; the rest are removed. When the response
 * then holds no tool call at all, the turn becomes a retryable error: the
 * question it meant to ask was never posed, and ending the turn quietly would
 * leave the lesson stuck on a question the learner cannot answer. Errored and
 * aborted responses pass through unchanged.
 */
export function normalizeTextToolCallResponse(message: AssistantMessage, toolNames: ReadonlySet<string> = new Set()): AssistantMessage {
	if (message.stopReason === "error" || message.stopReason === "aborted") return message;
	if (!hasTextToolCall(message)) return message;

	let salvaged = 0;
	const content = message.content.flatMap((block): Block[] => {
		if (block.type !== "text" || !TEXT_TOOL_CALL.test(block.text)) return [block];
		const result = salvageBlock(block, toolNames);
		salvaged += result.salvaged;
		return result.blocks;
	});

	if (salvaged > 0) return { ...message, content, stopReason: "toolUse" };
	if (content.some((block) => block.type === "toolCall")) return { ...message, content };
	return { ...message, content, stopReason: "error", errorMessage: TEXT_TOOL_CALL_ERROR };
}

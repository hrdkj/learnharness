/**
 * A tool call written as reply text (`[tool call quiz] {...}`), copied from
 * the Claude Code replay format, must never reach the learner as raw JSON.
 * With no real tool call, the turn surfaces as a retryable error.
 */

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, describe, it } from "node:test";
import { createFauxCore, fauxAssistantMessage, fauxText, fauxToolCall, type AssistantMessage } from "@earendil-works/pi-ai";
import type { PiEngine } from "../src/agent/models.ts";

assert.equal(process.env.NODE_ENV, "test", "Run with NODE_ENV=test; these tests must not invoke real providers.");
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "lh-text-tool-call-"));
process.env.LH_DATA_DIR = path.join(scratch, "data");
process.env.LH_AUTH_FILE = path.join(scratch, "auth.json");
process.env.OPENROUTER_API_KEY = "test-key-presence-gate";
fs.writeFileSync(process.env.LH_AUTH_FILE, "{}");

const { createTeacherAgent } = await import("../src/agent/teacher-agent.ts");
const { handleChatRequest } = await import("../src/server/chat-handler.ts");
const { runningTurn } = await import("../src/server/turn-runs.ts");
const { chatStore } = await import("../src/store/chats.ts");
const { endsInFailedTurn } = await import("../src/core/input-events.ts");
const { TEXT_TOOL_CALL_ERROR, hasTextToolCall, normalizeTextToolCallResponse } = await import("../src/agent/text-tool-call-guard.ts");

after(() => {
	fs.rmSync(scratch, { recursive: true, force: true });
});

const PROSE = "Multiply by $y$ to finish.";
const WRITTEN_CALL = '[tool call quiz] {"type":"check","question":"What is $\\\\dfrac{dy}{dx}$?","correctAnswer":"a"}';

function message(content: AssistantMessage["content"], stopReason: AssistantMessage["stopReason"] = "stop"): AssistantMessage {
	return { ...fauxAssistantMessage([]), content, stopReason };
}

describe("normalizeTextToolCallResponse", () => {
	it("strips a written-out tool call and makes a call-less response a retryable error", () => {
		const out = normalizeTextToolCallResponse(message([{ type: "text", text: `${PROSE}\n\n${WRITTEN_CALL}` }]));
		assert.equal(out.stopReason, "error");
		assert.equal(out.errorMessage, TEXT_TOOL_CALL_ERROR);
		assert.deepEqual(out.content, [{ type: "text", text: PROSE }]);
	});

	it("drops a text block that held only the written-out call", () => {
		const out = normalizeTextToolCallResponse(message([{ type: "text", text: WRITTEN_CALL }]));
		assert.deepEqual(out.content, []);
		assert.equal(out.stopReason, "error");
	});

	it("keeps a response that also made a real tool call, minus the written-out copy", () => {
		const call = fauxToolCall("quiz", { question: "2+2?" });
		const out = normalizeTextToolCallResponse(message([{ type: "text", text: `${PROSE}\n${WRITTEN_CALL}` }, call], "toolUse"));
		assert.equal(out.stopReason, "toolUse");
		assert.deepEqual(out.content, [{ type: "text", text: PROSE }, call]);
	});

	it("leaves ordinary prose, mid-line mentions, errors and aborts untouched", () => {
		const prose = message([{ type: "text", text: "The log shows [tool call quiz] lines, which are history." }]);
		assert.equal(hasTextToolCall(prose), false);
		assert.equal(normalizeTextToolCallResponse(prose), prose);
		for (const stopReason of ["error", "aborted"] as const) {
			const failed = message([{ type: "text", text: WRITTEN_CALL }], stopReason);
			assert.equal(normalizeTextToolCallResponse(failed), failed);
		}
	});
});

// Reply 165 of a real "Week 9 DL" chat: the whole check quiz, typed as text.
const WEEK9_ARGS = {
	type: "check",
	nodeId: "matrix-form",
	question: "An attention layer has $Q\\in\\mathbb{R}^{3\\times16}$, $K\\in\\mathbb{R}^{6\\times16}$ and $V\\in\\mathbb{R}^{6\\times20}$. What is the shape of $\\operatorname{softmax}\\!\\big(QK^{\\top}/\\sqrt{16}\\big)\\,V$?",
	options: [
		{ label: "$3\\times20$", value: "a" },
		{ label: "$6\\times20$", value: "b" },
		{ label: "$3\\times6$", value: "c" },
		{ label: "$3\\times16$", value: "d" },
	],
	explanation: "$QK^{\\top}$ is $(3\\times16)(16\\times6)=3\\times6$. Then $(3\\times6)(6\\times20)=3\\times20$.\n\nThe output has one row per query.",
	correctAnswer: "a",
};
const WEEK9_PROSE = "The output has **one row per query**. It has $n$ rows, not $m$.";
const WEEK9_REPLY = `${WEEK9_PROSE}\n\n[tool call quiz] ${JSON.stringify(WEEK9_ARGS)}`;
const OFFERED = new Set(["quiz", "send_to_user", "demo"]);

function calls(out: AssistantMessage) {
	return out.content.flatMap((block) => (block.type === "toolCall" ? [block] : []));
}

describe("salvaging a written-out tool call", () => {
	it("turns a typed quiz into a real call with its LaTeX intact, keeping the prose", () => {
		const out = normalizeTextToolCallResponse(message([{ type: "text", text: WEEK9_REPLY }]), OFFERED);
		assert.equal(out.stopReason, "toolUse");
		assert.equal(out.content.length, 2);
		assert.deepEqual(out.content[0], { type: "text", text: WEEK9_PROSE });
		const [call] = calls(out);
		assert.equal(call?.name, "quiz");
		assert.match(call!.id, /^toolu_salvaged_/);
		assert.deepEqual(call?.arguments, WEEK9_ARGS);
		assert.ok((call?.arguments.question as string).includes("\\mathbb{R}"));
	});

	it("salvages a call copied with the replay's MCP name as the bare tool", () => {
		const reply = `${WEEK9_PROSE}\n\n[tool call mcp__learnharness__quiz] ${JSON.stringify(WEEK9_ARGS)}`;
		const out = normalizeTextToolCallResponse(message([{ type: "text", text: reply }]), OFFERED);
		assert.equal(out.stopReason, "toolUse");
		assert.deepEqual(out.content[0], { type: "text", text: WEEK9_PROSE });
		const [call] = calls(out);
		assert.equal(call?.name, "quiz");
		assert.deepEqual(call?.arguments, WEEK9_ARGS);
	});

	it("drops an MCP-named call whose bare tool is not offered", () => {
		const reply = `${WEEK9_PROSE}\n\n[tool call mcp__learnharness__probe] {"question":"?"}`;
		const out = normalizeTextToolCallResponse(message([{ type: "text", text: reply }]), OFFERED);
		assert.equal(out.stopReason, "error");
		assert.equal(calls(out).length, 0);
	});

	it("salvages several calls in order and keeps text between and after them", () => {
		const text = `Intro.\n[tool call send_to_user] {"message":"Note {with braces} and \\"quotes\\""}\nMiddle.\n[tool call quiz] {"question":"2+2?"}\nAfter.`;
		const out = normalizeTextToolCallResponse(message([{ type: "text", text }]), OFFERED);
		assert.equal(out.stopReason, "toolUse");
		assert.deepEqual(out.content.map((b) => (b.type === "toolCall" ? `call:${b.name}` : b.type === "text" ? b.text : b.type)), [
			"Intro.", "call:send_to_user", "Middle.", "call:quiz", "After.",
		]);
		assert.deepEqual(calls(out)[0]?.arguments, { message: 'Note {with braces} and "quotes"' });
		assert.notEqual(calls(out)[0]?.id, calls(out)[1]?.id);
	});

	it("keeps the good call and drops a broken or unoffered one", () => {
		const text = `[tool call quiz] {"question":"ok?"}\n[tool call demo] {"broken": }\n[tool call nope] {"a":1}`;
		const out = normalizeTextToolCallResponse(message([{ type: "text", text }]), OFFERED);
		assert.equal(out.stopReason, "toolUse");
		assert.deepEqual(calls(out).map((c) => c.name), ["quiz"]);
		assert.doesNotMatch(JSON.stringify(out.content), /\[tool call/);
	});

	it("drops an unterminated call to the end of its block", () => {
		const out = normalizeTextToolCallResponse(message([{ type: "text", text: `${PROSE}\n[tool call quiz] {"question":"cut off` }]), OFFERED);
		assert.equal(out.stopReason, "error");
		assert.deepEqual(out.content, [{ type: "text", text: PROSE }]);
	});

	it("gives the retry error when nothing can be salvaged", () => {
		for (const text of ['[tool call nope] {"a":1}', "[tool call quiz] {not json}", "[tool call quiz] {}x"]) {
			const out = normalizeTextToolCallResponse(message([{ type: "text", text }]), new Set(["send_to_user"]));
			assert.equal(out.stopReason, "error", text);
			assert.equal(out.errorMessage, TEXT_TOOL_CALL_ERROR);
		}
	});

	it("salvages alongside a real tool call", () => {
		const real = fauxToolCall("send_to_user", { message: "hi" });
		const out = normalizeTextToolCallResponse(message([{ type: "text", text: WEEK9_REPLY }, real], "toolUse"), OFFERED);
		assert.deepEqual(calls(out).map((c) => c.name), ["quiz", "send_to_user"]);
	});
});

describe("teacher turn that writes its question as text", () => {
	it("surfaces a retryable error without raw JSON when the call cannot be salvaged, and Retry recovers", async () => {
		const faux = createFauxCore({});
		faux.setResponses([
			() => fauxAssistantMessage([fauxText(`${PROSE}\n\n${WRITTEN_CALL.replace("[tool call quiz]", "[tool call not_offered]")}`)]),
			() => fauxAssistantMessage([fauxText("Here is the question again.")]),
		]);
		const engine: PiEngine = { model: faux.getModel(), streamFn: faux.streamSimple };
		const chat = chatStore.createChat("Test: written-out tool call");
		chatStore.saveSettings(chat.id, { model: { provider: "openrouter", id: "z-ai/glm-5.3-flash" } });

		const turn = async (input: unknown) => {
			const ack = await handleChatRequest(
				new Request("http://test/api/chat", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ chatId: chat.id, input }) }),
				(opts) => createTeacherAgent(undefined, { ...opts, engine }),
			);
			assert.equal(ack.status, 200);
			const handle = runningTurn(chat.id);
			if (handle) await new Response(handle.subscribe()).text();
		};

		await turn({ type: "text", text: "quiz me" });
		const afterFirst = chatStore.getChat(chat.id)!.messages;
		const failed = afterFirst.at(-1);
		assert.equal(failed?.role, "assistant");
		assert.equal(failed.stopReason, "error");
		assert.equal(failed.errorMessage, TEXT_TOOL_CALL_ERROR);
		assert.doesNotMatch(JSON.stringify(failed.content), /\[tool call/);
		assert.match(JSON.stringify(failed.content), /Multiply by/);
		assert.equal(endsInFailedTurn(afterFirst), true);

		await turn({ type: "retry" });
		const afterRetry = chatStore.getChat(chat.id)!.messages;
		assert.equal(endsInFailedTurn(afterRetry), false);
		assert.match(JSON.stringify(afterRetry.at(-1)), /Here is the question again/);
	});

	it("salvages a typed quiz into a real question card", async () => {
		const faux = createFauxCore({});
		let asked = 0;
		faux.setResponses([
			() => { asked++; return fauxAssistantMessage([fauxText(WEEK9_REPLY)]); },
			() => { asked++; return fauxAssistantMessage([fauxText("This response should not be needed.")]); },
		]);
		const engine: PiEngine = { model: faux.getModel(), streamFn: faux.streamSimple };
		const chat = chatStore.createChat("Test: salvaged quiz");
		chatStore.saveSettings(chat.id, { model: { provider: "openrouter", id: "z-ai/glm-5.3-flash" } });
		const ack = await handleChatRequest(
			new Request("http://test/api/chat", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ chatId: chat.id, input: { type: "text", text: "continue" } }) }),
			(opts) => createTeacherAgent(undefined, { ...opts, engine }),
		);
		assert.equal(ack.status, 200);
		const handle = runningTurn(chat.id);
		if (handle) await new Response(handle.subscribe()).text();

		const messages = chatStore.getChat(chat.id)!.messages;
		const last = messages.at(-1);
		assert.equal(asked, 1, "the salvaged quiz waits for the learner instead of calling the model again");
		assert.equal(last?.role, "assistant");
		assert.equal(last.stopReason, "toolUse");
		assert.equal(endsInFailedTurn(messages), false);
		assert.doesNotMatch(JSON.stringify(last.content), /\[tool call/);
		const quiz = last.content.find((block) => block.type === "toolCall");
		assert.equal(quiz?.type === "toolCall" && quiz.name, "quiz");
		assert.deepEqual(quiz?.type === "toolCall" && quiz.arguments, WEEK9_ARGS);
	});
});

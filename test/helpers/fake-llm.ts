import type Anthropic from "@anthropic-ai/sdk";
import type { LlmClient } from "../../src/llm/call-model.js";

type Params = Anthropic.Beta.Messages.MessageCreateParamsNonStreaming;
type Message = Anthropic.Beta.Messages.BetaMessage;
type Block = Message["content"][number];

// A scripted stand-in for the Anthropic client. Each call to create() gets the
// next reply from the script (a function, so it can read the request), and
// every request is recorded so tests can inspect exactly what would have been sent.
export class FakeLlm implements LlmClient {
  readonly requests: Params[] = [];
  private turn = 0;

  constructor(private readonly script: ((req: Params) => { content: Block[]; stop_reason: Message["stop_reason"] })[]) {}

  beta = {
    messages: {
      create: async (params: Params): Promise<Message> => {
        // Deep copy: the caller keeps mutating its messages array.
        this.requests.push(JSON.parse(JSON.stringify(params)) as Params);
        const step = this.script[this.turn++];
        if (!step) throw new Error("FakeLlm: no more scripted replies");
        const { content, stop_reason } = step(params);
        return {
          id: `msg_${this.turn}`,
          type: "message",
          role: "assistant",
          model: params.model,
          content,
          stop_reason,
          stop_sequence: null,
          usage: { input_tokens: 10, output_tokens: 10 },
        } as unknown as Message;
      },
    },
  };
}

export const text = (t: string): Block => ({ type: "text", text: t, citations: null }) as unknown as Block;
export const toolUse = (id: string, name: string, input: Record<string, unknown>): Block =>
  ({ type: "tool_use", id, name, input }) as unknown as Block;

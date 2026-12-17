import type Anthropic from "@anthropic-ai/sdk";
import { findKnownPii } from "./pseudonymize.js";

type CreateParams = Anthropic.Beta.Messages.MessageCreateParamsNonStreaming;
type Message = Anthropic.Beta.Messages.BetaMessage;

// The one method we use. The real SDK client satisfies it; tests pass a fake.
export interface LlmClient {
  beta: { messages: { create(params: CreateParams): Promise<Message> } };
}

export class PiiLeakError extends Error {
  constructor() {
    // Never put the leaked value in the message: error messages end up in logs.
    super("Refusing to call the model: the request contains personal data");
    this.name = "PiiLeakError";
  }
}

// The ONLY function in the codebase that sends anything to the model.
// Everything we put into the request (system prompt, tool definitions, the
// finding, tool results) is serialized and checked against every known name,
// email and login before it leaves the process. Pseudonymization should
// already have removed them; this is the safety net if some code path forgot.
//
// The model's own earlier replies (assistant turns) are not checked: they
// can only contain what the model already received, and they are free prose,
// where a person named "Will" or "Mark" would match ordinary English words
// and block every request.
export async function callModel(client: LlmClient, params: CreateParams, knownPii: string[]): Promise<Message> {
  const weSend = {
    ...params,
    messages: params.messages.filter((m) => m.role !== "assistant"),
  };
  if (findKnownPii(JSON.stringify(weSend), knownPii) !== null) {
    throw new PiiLeakError();
  }
  return client.beta.messages.create(params);
}

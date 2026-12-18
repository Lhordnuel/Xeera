import type { XeeraConfig } from "../config";
import { generateModelValue, type ModelAcceptResult } from "./endpoints";

export interface ConversationTurn {
  role: "user" | "assistant";
  content: string;
}

export interface ConversationReplyResult {
  text: string;
  provider: string;
  model: string | null;
}

/**
 * Natural conversational reply for the workspace chat (Nexus first, DeepSeek
 * fallback). Used for questions and free-form messages that are not a concrete
 * workflow action, so Xeera answers what was actually asked instead of
 * returning a canned line. Throws ModelUnavailableError if every configured
 * model fails — callers surface a retryable error, never a scripted answer.
 */
export async function generateConversationReply(args: {
  config: XeeraConfig;
  system: string;
  turns: ConversationTurn[];
  fetchImpl?: typeof fetch;
}): Promise<ConversationReplyResult> {
  const { value, endpoint } = await generateModelValue<string>({
    model: args.config.model,
    fetchImpl: args.fetchImpl,
    buildBody: () => ({
      temperature: 0.7,
      max_tokens: 600,
      messages: [
        { role: "system", content: args.system },
        ...args.turns
          .slice(-14)
          .filter((turn) => turn.content.trim().length > 0)
          .map((turn) => ({ role: turn.role, content: turn.content })),
      ],
    }),
    accept: (content): ModelAcceptResult<string> => {
      const text = content.replace(/\r\n/g, "\n").trim();
      if (!text) return { ok: false, reason: "empty_response" };
      return { ok: true, value: text.slice(0, 4000) };
    },
  });
  return { text: value, provider: endpoint.provider, model: endpoint.name };
}

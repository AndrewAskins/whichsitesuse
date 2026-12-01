import { z } from "zod";
import { SUPPORT_LIMITS, SUPPORT_TOPICS, SupportError, sendSupportRequest, supportLinks } from "../support/requests.js";
import { OperationError, type Operation } from "./types.js";

const input = z.object({
  message: z
    .string()
    .min(SUPPORT_LIMITS.minChars)
    .max(SUPPORT_LIMITS.maxChars)
    .describe(
      "What the person needs help with, in their words. Include what they tried, the tool and inputs involved, " +
        "and any error code. Their account email, plan, credits and recent errors are attached for you.",
    ),
  topic: z
    .enum(SUPPORT_TOPICS)
    .optional()
    .describe('"billing", "account", "data" (a missing or wrong result), "bug" or "other".'),
});

export interface SupportResultData {
  sent: true;
  request_id: string;
  /** Replies go to the account's email address. */
  reply_to: string;
  next_step: string;
  help: ReturnType<typeof supportLinks>;
}

export const contactSupport: Operation<typeof input.shape, SupportResultData> = {
  name: "contact_support",
  title: "Contact support",
  description:
    "Sends a message to WhichSitesUse support on behalf of the person you're working for, with their account " +
    "details attached, and returns where else to get help (docs, the help page, email). Use it when they ask " +
    "to contact support or agree to it, for billing, account, data or bug questions you can't solve from the " +
    "docs. Don't send on your own initiative or repeat a message: requests are limited to " +
    `${SUPPORT_LIMITS.perHour} an hour and ${SUPPORT_LIMITS.perDay} a day per account. Support replies by ` +
    "email to the account's address. Free.",
  rest: { method: "post", path: "/support" },
  pricing: "account",
  input,
  async run({ message, topic }, ctx) {
    const { caller, services, config } = ctx;
    if (!caller || !services) throw new OperationError("unauthorized", "contact_support needs an API key.");
    try {
      const result = await sendSupportRequest(services, {
        account: caller.account,
        message,
        topic,
        source: ctx.channel === "rest" ? "api" : "mcp",
        client: caller.key.oauth_client_id ? caller.key.name : `API key "${caller.key.name}"`,
      });
      return {
        data: {
          sent: true,
          request_id: result.id,
          reply_to: caller.account.email,
          next_step: result.duplicate
            ? `This message was already sent. Tell the person support will reply by email to ${caller.account.email}.`
            : `Tell the person their message is with support, and the reply will come by email to ${caller.account.email}.`,
          help: supportLinks(config),
        },
        credits_used: 0,
      };
    } catch (err) {
      if (!(err instanceof SupportError)) throw err;
      const help = supportLinks(config);
      if (err.code === "rate_limited") {
        throw new OperationError("rate_limited", err.message, { retry_after_seconds: err.retryAfterSeconds, help });
      }
      if (err.code === "invalid_input") throw new OperationError("invalid_input", err.message, { help });
      throw new OperationError("internal", err.message, { help });
    }
  },
};

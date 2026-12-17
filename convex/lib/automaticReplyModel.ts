import { createOpenAI } from "@ai-sdk/openai";
import { Agent } from "@convex-dev/agent";
import { z } from "zod";
import { components } from "../_generated/api";
import type { ActionCtx } from "../_generated/server";
import { AUTO_REPLY_MODEL, plannerInstructions } from "./automaticReplyPolicy";
import { deadlinePrompt } from "./deadlinePolicy";
import { incidentPrompt } from "./incidentModel";

export async function planAutomaticReply(
  ctx: ActionCtx,
  key: string,
  prompt: string,
  receiptId: string,
  incident = false,
) {
  const agent = new Agent(components.agent, {
    name: "Automatic SAV reply planner",
    instructions: incident ? incidentPrompt : plannerInstructions,
    languageModel: createOpenAI({ apiKey: key }).responses(AUTO_REPLY_MODEL),
  });
  const result = await agent.generateObject(
    ctx,
    { userId: receiptId },
    {
      prompt,
      schema: z.object({
        intent: z.string().max(80),
        originQuestion: z.enum(["none", "shipping", "quality"]),
        mentionPolicy: z.boolean(),
        suppliedEmail: z.boolean(),
        requiresAction: z.boolean(),
        confidence: z.number().min(0).max(1),
        customerLocale: z.string().max(64).nullable(),
      }),
      maxOutputTokens: 1024,
      maxRetries: 0,
      abortSignal: AbortSignal.timeout(30_000),
      providerOptions: {
        openai: {
          forceReasoning: true,
          reasoningEffort: "low",
          store: false,
          serviceTier: "default",
        },
      },
    },
    {
      storageOptions: { saveMessages: "none" },
      contextOptions: {
        recentMessages: 0,
        searchOptions: { limit: 0, textSearch: false, vectorSearch: false },
      },
    },
  );
  return result.object;
}

import { changePrompt } from "./changePolicy";
export async function planChange(ctx: ActionCtx, key: string, prompt: string, receiptId: string) {
  const agent = new Agent(components.agent, {
    name: "SAV 04",
    instructions: changePrompt,
    languageModel: createOpenAI({ apiKey: key }).responses(AUTO_REPLY_MODEL),
  });
  const { object } = await agent.generateObject(
    ctx,
    { userId: receiptId },
    {
      prompt,
      schema: z.object({
        intent: z.enum([
          "cancel",
          "address",
          "addressDetails",
          "variant",
          "reduce",
          "clarify",
          "handoff",
        ]),
        customerLocale: z.string().nullable(),
        requiresAction: z.boolean(),
        confidence: z.number().min(0).max(1),
        target: z.object({
          variant: z.string(),
          street: z.string(),
          extra: z.string(),
          city: z.string(),
          zip: z.string(),
          country: z.string(),
        }),
      }),
      maxOutputTokens: 1400,
      maxRetries: 0,
      abortSignal: AbortSignal.timeout(30000),
      providerOptions: {
        openai: {
          forceReasoning: true,
          reasoningEffort: "low",
          store: false,
          serviceTier: "default",
        },
      },
    },
    {
      storageOptions: { saveMessages: "none" },
      contextOptions: {
        recentMessages: 0,
        searchOptions: { limit: 0, textSearch: false, vectorSearch: false },
      },
    },
  );
  return object;
}

export async function planDeadline(ctx: ActionCtx, key: string, prompt: string, receiptId: string) {
  const agent = new Agent(components.agent, {
    name: "SAV 05",
    instructions: deadlinePrompt,
    languageModel: createOpenAI({ apiKey: key }).responses(AUTO_REPLY_MODEL),
  });
  const result = await agent.generateObject(
    ctx,
    { userId: receiptId },
    {
      prompt,
      schema: z.object({
        intent: z.enum(["before_order", "deadline", "conditional_cancel", "handoff"]),
        datePhrase: z.string().max(80),
        exclusive: z.boolean(),

        requiresAction: z.boolean(),
        confidence: z.number().min(0).max(1),
        customerLocale: z.string().max(64).nullable(),
      }),
      maxOutputTokens: 1024,
      maxRetries: 0,
      abortSignal: AbortSignal.timeout(30_000),
      providerOptions: {
        openai: {
          forceReasoning: true,
          reasoningEffort: "low",
          store: false,
          serviceTier: "default",
        },
      },
    },
    {
      storageOptions: { saveMessages: "none" },
      contextOptions: {
        recentMessages: 0,
        searchOptions: { limit: 0, textSearch: false, vectorSearch: false },
      },
    },
  );
  return result.object;
}

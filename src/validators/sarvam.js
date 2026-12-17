import { z } from 'zod';
import { id } from './records.js';

export const providerId = z.string().trim().min(1).max(200);
export const token = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const terminal = z.enum(['connected', 'no_answer', 'busy', 'failed']);
export const webhookQuery = z.strictObject({ id, key: token });

export const webhookPayload = z.object({
  attempt_id: providerId,
  status: terminal,
  app_id: providerId,
  app_version: z.number().int().positive(),
  duration: z.number().nonnegative().nullish(),
  interaction_id: providerId.nullish(),
  failure_reason: z.string().max(4000).nullish(),
  channel_info: z.object({
    channel_type: z.enum(['v2v', 'whatsapp']),
    channel_provider: z.string().min(1),
    agent_phone_number: z.string().min(1).max(30),
  }),
  final_agent_variables: z.record(z.string(), z.unknown()).nullish(),
  webhook_config: z.object({ url: z.url(), metadata: z.record(z.string(), z.unknown()).nullish() }).nullish(),
});

export const assignmentInput = z.strictObject({
  // Configure these as bound API tool inputs, rather than free-form LLM arguments.
  call_id: id,
  route_token: token,
  interaction_id: z.string().regex(/^\d{8}\/[a-zA-Z0-9_-]{1,180}$/),
});

import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { Agent, Call, Lead } from '../models/index.js';
import { interactionPattern } from '../providers/sarvam/result.js';
import { HttpError, validate } from '../utils/http.js';
import { estimateCallCost, payAsYouGo } from '../utils/billing.js';

const e164 = z.string().regex(/^\+[1-9]\d{7,14}$/);
const timestamp = z.iso.datetime({ offset: true }).nullish();
const inboundPayload = z.object({
  app_id: z.string().trim().min(1).max(160),
  app_version: z.number().int().positive(),
  deployment_id: z.string().trim().min(1).max(200),
  interaction_id: z.string().regex(interactionPattern),
  user_phone_number: e164,
  agent_phone_number: e164,
  duration: z.number().nonnegative().default(0),
  start_datetime: timestamp,
  end_datetime: timestamp,
});

function inboundCharges(seconds) {
  return { pricing: payAsYouGo, costPaise: estimateCallCost(seconds).totalPaise, costComplete: true };
}

export async function priceExistingInboundCalls() {
  const unpriced = {
    mode: 'live', direction: 'inbound', status: 'completed',
    'pricing.agentPaise': { $exists: false }, costComplete: { $ne: true },
    aiSeconds: { $gte: 0 },
  };
  const cursor = Call.find(unpriced).select('aiSeconds').lean().cursor();
  await cursor.eachAsync(rows => Call.bulkWrite(rows.map(row => ({
    updateOne: {
      filter: { _id: row._id, ...unpriced },
      update: { $set: inboundCharges(row.aiSeconds) },
      timestamps: false,
    },
  }))), { batchSize: 250 });
}

export function makeInboundWebhook(env, notify) {
  return async (req, res) => {
    const secret = env.SARVAM_INBOUND_WEBHOOK_SECRET;
    if (!secret) throw new HttpError(404, 'INBOUND_DISABLED', 'Inbound webhook is not configured.');

    const sentAt = req.get('Sarvam-Timestamp') ?? '';
    const signature = /^sha256=([0-9a-f]{64})$/i.exec(req.get('Sarvam-Signature') ?? '');
    if (!Buffer.isBuffer(req.body) || !/^\d{10}$/.test(sentAt) ||
      Math.abs(Date.now() - Number(sentAt) * 1000) > 300_000 || !signature) {
      throw new HttpError(401, 'INVALID_SIGNATURE', 'Invalid Sarvam webhook signature or timestamp.');
    }
    const expected = createHmac('sha256', secret).update(sentAt + '.').update(req.body).digest();
    if (!timingSafeEqual(expected, Buffer.from(signature[1], 'hex'))) {
      throw new HttpError(401, 'INVALID_SIGNATURE', 'Invalid Sarvam webhook signature or timestamp.');
    }

    let body;
    try { body = JSON.parse(req.body.toString('utf8')); }
    catch { throw new HttpError(400, 'INVALID_JSON', 'Invalid webhook JSON.'); }
    const event = validate(inboundPayload, body);
    const filter = { direction: 'inbound', appId: event.app_id, interactionId: event.interaction_id };
    if (await Call.exists(filter)) return res.sendStatus(204);
    const [agent, lead] = await Promise.all([
      Agent.findOne({ appId: event.app_id, appVersion: event.app_version }).select('name').lean(),
      Lead.findOne({ phone: event.user_phone_number, archived: false }).select('name').lean(),
    ]);
    const receivedAt = new Date();
    const finishedAt = event.end_datetime ? new Date(event.end_datetime) : receivedAt;
    const createdAt = event.start_datetime ? new Date(event.start_datetime) : finishedAt;
    try {
      const result = await Call.updateOne(filter, { $setOnInsert: {
        ...filter, requestId: randomUUID(), mode: 'live', status: 'completed',
        deploymentId: event.deployment_id, appVersion: event.app_version,
        agentId: agent?._id, agentName: agent?.name ?? event.app_id.slice(0, 100),
        phone: event.user_phone_number, customerName: lead?.name ?? 'Incoming caller', leadId: lead?._id,
        callerPhone: event.agent_phone_number, purpose: 'Inbound call', transferMode: 'none',
        aiSeconds: event.duration, ...inboundCharges(event.duration),
        recordingConsent: env.SARVAM_INBOUND_RECORDING_PLAYBACK,
        createdAt, finishedAt, updatedAt: receivedAt,
      } }, { upsert: true, timestamps: false });
      if (result.upsertedCount) notify();
    } catch (error) {
      if (error.code !== 11000 || !await Call.exists(filter)) throw error;
    }
    return res.sendStatus(204);
  };
}

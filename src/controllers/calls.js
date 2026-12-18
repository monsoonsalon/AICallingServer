import { pipeline } from 'node:stream/promises';
import { z } from 'zod';
import { Call } from '../models/index.js';
import { callInput, id } from '../validators/records.js';
import { assignmentInput, providerId, webhookPayload, webhookQuery } from '../validators/sarvam.js';
import { viewCall } from '../services/workspace.js';
import { HttpError, send, validate } from '../utils/http.js';

const historyQuery = z.strictObject({
  status: z.enum(['', 'submitting', 'submitted', 'unresolved', 'connected', 'no_answer', 'busy', 'failed', 'completed']).default(''),
  direction: z.enum(['', 'inbound', 'outbound']).default(''),
  employee: z.union([z.literal(''), id]).default(''),
  page: z.coerce.number().int().min(1).max(10_000).default(1),
});

export function makeCallsController(env, { calls, humans, sarvam }) {
  async function lookup(req) {
    const item = await Call.findOne({ _id: validate(id, req.params.id), mode: 'live' });
    if (!item) throw new HttpError(404, 'CALL_NOT_FOUND', 'Call not found.');
    return item;
  }

  return {
    async outbound(req, res) {
      return send(res, await calls.submit(validate(callInput, req.body)), 202);
    },
    async history(req, res) {
      const { status, direction, employee, page } = validate(historyQuery, req.query);
      const filter = { mode: 'live' };
      if (status) filter.status = status;
      if (direction) filter.direction = direction === 'outbound' ? { $ne: 'inbound' } : direction;
      if (employee) filter.employeeId = employee;
      const [items, total] = await Promise.all([
        Call.find(filter).sort({ createdAt: -1, _id: -1 }).skip((page - 1) * 25).limit(25).select('-transcript -variables -legs').lean(),
        Call.countDocuments(filter),
      ]);
      return send(res, { items: items.map(call => viewCall(call)), page, total });
    },
    async detail(req, res) {
      return send(res, viewCall(await lookup(req), true));
    },
    async refresh(req, res) {
      return send(res, await calls.refreshResult(validate(id, req.params.id)));
    },
    async releaseNumber(req, res) {
      validate(z.strictObject({ confirmed: z.literal(true) }), req.body);
      return send(res, await calls.releaseNumber(validate(id, req.params.id), req.user.id));
    },
    async attach(req, res) {
      const { attemptId } = validate(z.strictObject({ attemptId: providerId }), req.body);
      return send(res, await calls.attachAttempt(validate(id, req.params.id), attemptId));
    },
    async recording(req, res) {
      const call = await lookup(req);
      const type = validate(z.enum(['ai', 'human']), req.params.part);
      const canPlay = call.direction === 'inbound'
        ? call.status === 'completed' && env.SARVAM_INBOUND_RECORDING_PLAYBACK
        : call.status === 'connected';
      if (!canPlay || !call.recordingConsent || !call.interactionId) {
        throw new HttpError(404, 'RECORDING_UNAVAILABLE', 'Recording unavailable or access is not permitted.');
      }
      let response;
      try {
        const range = req.get('range');
        response = await sarvam.recording(call, type, /^bytes=(?:\d+-\d*|-\d+)$/.test(range ?? '') ? range : undefined);
      } catch (error) {
        if (error.status === 404) throw new HttpError(404, 'RECORDING_UNAVAILABLE', 'Sarvam has no recording for this call leg.');
        if (error.status === 416) return res.sendStatus(416);
        throw new HttpError(502, 'PROVIDER_UNAVAILABLE', 'Sarvam could not supply the recording.');
      }
      const contentType = response.headers['content-type']?.split(';')[0];
      if (!['audio/mpeg', 'audio/wav', 'audio/x-wav'].includes(contentType)) {
        response.data.destroy();
        throw new HttpError(502, 'PROVIDER_UNAVAILABLE', 'Sarvam did not return audio.');
      }
      if (type === 'human' && (!call.humanRecording || call.transferStatus !== 'connected')) {
        // Sarvam serves forwarded audio only for the latest connected transfer.
        try {
          await Call.updateOne({ _id: call._id, interactionId: call.interactionId }, { $set: {
            humanRecording: true, transferRequested: true, transferStatus: 'connected',
            ...(call.direction !== 'inbound' && { nextCheckAt: new Date() }),
          } });
        } catch (error) {
          response.data.destroy();
          throw error;
        }
      }
      res.type(contentType);
      res.status(response.status);
      for (const key of ['content-length', 'content-range', 'accept-ranges']) {
        if (response.headers[key] != null) res.setHeader(key, response.headers[key]);
      }
      await pipeline(response.data, res);
    },
    async callback(req, res) {
      await calls.receiveWebhook(validate(webhookQuery, req.query), validate(webhookPayload, req.body));
      return res.sendStatus(204);
    },
    async assign(req, res) {
      const dryRun = req.get('x-calldesk-dry-run') === 'true';
      const data = dryRun ? undefined : validate(assignmentInput, req.body);
      const result = await humans.assign(env, data, req.get('authorization'), { dryRun });
      return res.json(result);
    },
  };
}

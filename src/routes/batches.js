import { Router } from 'express';
import { z } from 'zod';
import { id, checkoutId } from '../validators/records.js';
import { send, validate } from '../utils/http.js';

const recipients = z.array(z.strictObject({ leadId: id, shopifyCheckoutId: checkoutId.optional() }))
  .min(1).max(500).refine(rows => new Set(rows.map(row => row.leadId)).size === rows.length, 'Select each lead once.');
const input = z.strictObject({ requestId: z.uuid(), agentId: id, consent: z.literal(true), recordingConsent: z.boolean().default(false), recipients });

export function batchRoutes(batches) {
  const router = Router();
  router.get('/', async (_req, res) => send(res, await batches.latest()));
  router.post('/', async (req, res) => send(res, await batches.start(validate(input, req.body)), 202));
  router.post('/:id/:action', async (req, res) => {
    const key = validate(z.uuid(), req.params.id);
    const action = validate(z.enum(['resume', 'stop']), req.params.action);
    return send(res, await batches.control(key, action));
  });
  return router;
}

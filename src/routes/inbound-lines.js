import { Router } from 'express';
import { z } from 'zod';
import { SarvamError } from '../providers/sarvam/service.js';
import { HttpError, send, validate } from '../utils/http.js';

const hasInbound = line => ['inbound', 'inbound_outbound'].includes(line?.channel_direction);
const actionInput = z.strictObject({ action: z.enum(['pause', 'resume']) });
const idInput = z.string().min(1).max(200).regex(/^[a-zA-Z0-9_-]+$/);

function webhookState(config, expectedUrl) {
  if (config === null) return 'none';
  if (config?.url && expectedUrl) return config.url === expectedUrl ? 'matches' : 'different';
  if (config?.webhook_id) return 'saved';
  return 'unknown';
}

export function inboundLinesRoutes(env, sarvam) {
  const router = Router();
  const expectedUrl = env.publicOrigin ? env.publicOrigin + '/api/webhooks/sarvam/inbound' : null;
  router.use((_req, _res, next) => {
    if (![env.SARVAM_ORG_ID, env.SARVAM_WORKSPACE_ID, env.SARVAM_API_KEY].every(Boolean)) {
      throw new HttpError(503, 'SARVAM_UNCONFIGURED', 'Configure the Sarvam organisation ID, workspace ID and API key to manage inbound lines.');
    }
    next();
  });
  router.get('/', async (_req, res) => {
    const deployments = await sarvam.listDeployments();
    return send(res, {
      expectedUrl, signingSecretConfigured: Boolean(env.SARVAM_INBOUND_WEBHOOK_SECRET),
      lines: deployments.filter(hasInbound).map(line => ({
        id: line.deployment_id, name: line.name || line.deployment_id,
        numbers: line.phone_numbers ?? [], status: line.status ?? 'unknown',
        webhook: webhookState(line.webhook_config, expectedUrl),
      })),
    });
  });
  router.put('/:id/status', async (req, res) => {
    const id = validate(idInput, req.params.id);
    const { action } = validate(actionInput, req.body);
    const line = await sarvam.deployment(id);
    if (line?.deployment_id !== id || !hasInbound(line)) throw new HttpError(409, 'NOT_INBOUND', 'Select an inbound line from this workspace.');
    const desired = action === 'pause' ? 'paused' : 'active';
    if (line.status === desired) return send(res, { id, status: desired });
    if (!['active', 'paused'].includes(line.status)) throw new HttpError(409, 'UNKNOWN_STATUS', 'Refresh the line to check its current status in Sarvam.');
    const updated = await sarvam.changeDeploymentStatus(id, action);
    if (updated?.deployment_id !== id || updated.status !== desired) {
      throw new HttpError(502, 'STATUS_UNCONFIRMED', 'Sarvam did not confirm the requested status. Refresh the line before trying again.');
    }
    return send(res, { id, status: desired });
  });
  router.use((error, _req, _res, next) => {
    if (!(error instanceof SarvamError)) return next(error);
    const detail = error.status ? ' (HTTP ' + error.status + ')' : '';
    next(new HttpError(502, 'SARVAM_DEPLOYMENT_ERROR', 'Could not confirm the inbound line status with Sarvam' + detail + '. Check workspace access and refresh.'));
  });
  return router;
}

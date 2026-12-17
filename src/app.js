import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import axios from 'axios';
import express from 'express';
import mongoose from 'mongoose';
import cors from 'cors';
import cookieParser from 'cookie-parser';
import helmet from 'helmet';
import { rateLimit } from 'express-rate-limit';
import { z } from 'zod';
import { makeLogger } from './config/logger.js';
import { makeAuthService } from './services/auth.js';
import { makeHumanService } from './services/humans.js';
import { makeCallService } from './services/calls.js';
import { makeInboundWebhook } from './services/inbound.js';
import { makeBatchService } from './services/batches.js';
import { batchRoutes } from './routes/batches.js';
import { dashboard, usageToday } from './services/workspace.js';
import { importShopifyLeads } from './services/shopify-leads.js';
import { makeSarvam } from './providers/sarvam/service.js';
import { makeShopify } from './providers/shopify/service.js';
import { authRoutes } from './routes/auth.js';
import { agentRoutes, humanRoutes, leadRoutes } from './routes/records.js';
import { callRoutes } from './routes/calls.js';
import { inboundLinesRoutes } from './routes/inbound-lines.js';
import { makeCallsController } from './controllers/calls.js';
import { checkBrowserWrite, cookiePolicy, requireAuth } from './middleware/auth.js';
import { errorHandler } from './middleware/errors.js';
import { HttpError, send, validate } from './utils/http.js';
import { Settings } from './models/index.js';
import { settingsInput } from './validators/records.js';

const shopifySyncInput = z.strictObject({
  days: z.literal([1, 7, 30]).default(7),
  continuation: z.strictObject({
    cursor: z.string().min(1).max(4096),
    until: z.iso.datetime(),
  }).optional(),
});

const localSettingsFields = Object.keys(settingsInput.shape).join(' ');

function limiter(limit, windowMs) {
  return rateLimit({
    limit, windowMs, standardHeaders: 'draft-8', legacyHeaders: false,
    handler: (_req, _res, next) => next(new HttpError(429, 'RATE_LIMITED', 'Too many requests. Try again later.')),
  });
}

export function createApp(env, {
  logger = makeLogger(env), auth = makeAuthService(env),
  sarvam = makeSarvam(env, axios), shopify = makeShopify(env, axios), notify = () => {}, staticDir, now,
} = {}) {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', env.TRUST_PROXY_HOPS);
  app.set('query parser', 'simple');
  app.use(helmet({
    contentSecurityPolicy: {
      directives: { scriptSrc: ["'self'"], connectSrc: ["'self'"], mediaSrc: ["'self'", 'blob:'] },
    },
  }));
  app.use('/api', cors({ origin: env.CLIENT_URL, credentials: true, allowedHeaders: ['Content-Type', 'X-CallDesk-Request'] }));
  app.use('/api', (req, res, next) => {
    req.id = randomUUID();
    res.set('X-Request-Id', req.id);
    res.set('Cache-Control', 'no-store');
    next();
  });
  app.get('/api/health', (_req, res) => {
    const ready = mongoose.connection.readyState === 1;
    return send(res, { status: ready ? 'ready' : 'unavailable', calling: env.ENABLE_LIVE_CALLS ? 'live' : 'disabled' }, ready ? 200 : 503);
  });

  const cookie = cookiePolicy(env);
  const protectedRoute = requireAuth(auth, cookie);
  const humans = makeHumanService({ notify });
  const calls = makeCallService(env, { sarvam, shopify, humans, notify, logger, now });
  const batches = makeBatchService(env, calls, notify);
  const controller = makeCallsController(env, { calls, humans, sarvam });
  const services = { calls, notify };

  app.post('/api/webhooks/sarvam', limiter(240, 60_000), express.json({ limit: '256kb' }), controller.callback);
  app.post('/api/webhooks/sarvam/inbound', limiter(240, 60_000), express.raw({ type: 'application/json', limit: '2mb', inflate: false }),
    makeInboundWebhook(env, notify));
  app.post('/api/human-agents/assign', limiter(120, 60_000), express.json({ limit: '4kb' }), controller.assign);
  app.use('/api', limiter(300, 60_000), checkBrowserWrite(env), express.json({ limit: '120kb' }), cookieParser());
  app.use('/api/auth', authRoutes(auth, cookie, protectedRoute, limiter(12, 15 * 60_000)));
  app.use('/api/leads', protectedRoute, leadRoutes(services));
  app.use('/api/agents', protectedRoute, agentRoutes(services));
  app.use('/api/human-agents', protectedRoute, humanRoutes(services));
  app.use('/api/calls', protectedRoute, callRoutes(controller, limiter(12, 60_000)));
  app.use('/api/call-batches', protectedRoute, batchRoutes(batches));
  app.use('/api/settings/inbound-lines', protectedRoute, inboundLinesRoutes(env, sarvam));

  app.get('/api/dashboard', protectedRoute, async (req, res) => {
    const { days } = validate(z.strictObject({ days: z.enum(['7', '14', '30']).default('7') }), req.query);
    return send(res, await dashboard(Number(days)));
  });
  let syncing = false;
  app.post('/api/shopify/sync', protectedRoute, async (req, res) => {
    const input = validate(shopifySyncInput, req.body ?? {});
    if (syncing) throw new HttpError(409, 'SHOPIFY_SYNC_RUNNING', 'A Shopify sync is already running.');
    syncing = true;
    try {
      return send(res, await importShopifyLeads(shopify, calls.serial, input));
    } finally {
      syncing = false;
      notify();
    }
  });
  app.get('/api/settings', protectedRoute, async (_req, res) => {
    const [settings, usage] = await Promise.all([Settings.findById('workspace').select(localSettingsFields).lean(), usageToday()]);
    return send(res, {
      ...settings, usage,
      connection: {
        live: env.ENABLE_LIVE_CALLS,
        fixedConfigured: Boolean(env.fixedPhone), toolConfigured: Boolean(env.SARVAM_TOOL_TOKEN),
        shopifyConfigured: shopify.configured, shopifyDomain: env.shopifyDomain,
      },
    });
  });
  app.patch('/api/settings', protectedRoute, async (req, res) => {
    const updates = validate(settingsInput, req.body);
    const settings = await calls.serial(() => Settings.findByIdAndUpdate('workspace', { $set: updates }, {
      returnDocument: 'after', runValidators: true, projection: localSettingsFields,
    }));
    notify();
    return send(res, settings);
  });
  app.use('/api', (_req, _res, next) => next(new HttpError(404, 'NOT_FOUND', 'This endpoint does not exist.')));

  if (staticDir && existsSync(resolve(staticDir, 'index.html'))) {
    app.use(express.static(staticDir, { index: false, dotfiles: 'deny' }));
    app.get('/{*path}', (_req, res) => res.sendFile(resolve(staticDir, 'index.html')));
  }
  app.use(errorHandler(logger));
  return { app, calls, batches, auth, cookie };
}

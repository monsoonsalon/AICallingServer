import { createServer } from 'node:http';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import mongoose from 'mongoose';
import { Server } from 'socket.io';
import { createApp } from './app.js';
import { parseConfig } from './config/env.js';
import { makeLogger } from './config/logger.js';
import { initialiseWorkspace } from './services/workspace.js';
import { priceExistingInboundCalls } from './services/inbound.js';

dotenv.config({
  path: ['../.env', '../../.env'].map(path => fileURLToPath(new URL(path, import.meta.url))),
  quiet: true,
});

const staticDir = fileURLToPath(new URL('../public', import.meta.url));

async function start() {
  const env = parseConfig(process.env);
  if (env.NODE_ENV === 'production' && !existsSync(new URL('../public/index.html', import.meta.url))) {
    throw new Error('Production frontend is missing. Build the client and deploy server/public with the API.');
  }
  const logger = makeLogger(env);
  await mongoose.connect(env.MONGODB_URI, { serverSelectionTimeoutMS: 8_000 });
  await Promise.all(Object.values(mongoose.models).map(model => model.init()));

  const callsCollection = mongoose.model('Call').collection;
  const oldIndex = (await callsCollection.indexes()).find(index => index.name === 'shopifyCheckoutId_1' && index.unique);
  if (oldIndex) await callsCollection.dropIndex(oldIndex.name);

  let realtime;
  const { app, calls, batches, auth, cookie } = createApp(env, {
    staticDir,
    logger,
    notify: () => realtime.emit('data:changed'),
  });
  const server = createServer(app);
  realtime = new Server(server, {
    cors: { origin: env.CLIENT_URL, credentials: true },
    allowRequest: (req, accept) => accept(null, !req.headers.origin || req.headers.origin === env.CLIENT_URL),
  });
  realtime.use(async (socket, next) => {
    try {
      const raw = socket.handshake.headers.cookie ?? '';
      const prefix = `${cookie.name}=`;
      const token = raw.split(';').map(part => part.trim()).find(part => part.startsWith(prefix))?.slice(prefix.length);
      socket.data.token = token;
      await auth.authenticate(token);
      next();
    } catch {
      next(new Error('Authentication required'));
    }
  });
  await auth.bootstrap();
  await initialiseWorkspace(env);
  await priceExistingInboundCalls();
  await once(server.listen(env.PORT, env.HOST), 'listening');
  logger.info('AI CallDesk listening', { port: env.PORT, calling: env.ENABLE_LIVE_CALLS ? 'live' : 'disabled' });
  const timer = setInterval(() => {
    void calls.tick().catch(error => logger.warn('Reconciliation pass failed', { name: error.name }));
    void batches.tick().catch(error => logger.warn('Batch processing pass failed', { name: error.name }));
  }, 2500);
  const expiry = setInterval(() => {
    for (const socket of realtime.sockets.sockets.values()) {
      void auth.authenticate(socket.data.token).catch(() => socket.disconnect(true));
    }
  }, 30_000);

  function stop() {
    clearInterval(timer);
    clearInterval(expiry);
    void realtime.close().then(() => mongoose.disconnect());
    setTimeout(() => server.closeAllConnections(), 10_000).unref();
  }
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
}

try {
  await start();
} catch (error) {
  if (error.message.startsWith('Configuration validation failed') || error.message.includes('Choose a new MongoDB database')
    || error.message.includes('ADMIN_EMAIL') || error.message.startsWith('Production frontend is missing')) console.error(error.message);
  else if (error.code === 'EADDRINUSE') {
    console.error(`API port ${error.port} is already in use. Stop the process using that port or change PORT in server/.env.`);
  }
  else if (['querySrv', 'queryTxt'].includes(error.syscall)) {
    const code = typeof error.code === 'string' && /^[A-Z0-9_]+$/.test(error.code) ? ` (${error.code})` : '';
    console.error(`API startup failed during MongoDB DNS lookup${code}. Check the Atlas cluster and network DNS, or copy the standard mongodb:// connection string from Atlas.`);
  }
  else if (error.name === 'MongooseServerSelectionError') {
    console.error('API startup failed because MongoDB is unreachable. Start MongoDB or check MONGODB_URI in .env.');
  }
  else console.error('API startup failed. Check MongoDB reachability, configuration and indexes.', error.name);
  await mongoose.disconnect();
  process.exitCode = 1;
}

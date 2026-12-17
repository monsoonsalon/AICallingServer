import { Router } from 'express';

export function callRoutes(controller, limitResultRefresh) {
  const router = Router();
  router.get('/', controller.history);
  router.post('/outbound', controller.outbound);
  router.get('/:id', controller.detail);
  router.post('/:id/refresh-result', limitResultRefresh, controller.refresh);
  router.post('/:id/release-number', controller.releaseNumber);
  router.post('/:id/attach-attempt', controller.attach);
  router.get('/:id/recordings/:part', controller.recording);
  return router;
}

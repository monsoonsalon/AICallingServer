import { Router } from 'express';
import { makeAuthController } from '../controllers/auth.js';

export function authRoutes(auth, cookie, protectedRoute, authLimiter) {
  const router = Router();
  const controller = makeAuthController(auth, cookie);
  router.post('/login', authLimiter, controller.login);
  router.get('/me', protectedRoute, controller.me);
  router.post('/logout', protectedRoute, controller.logout);
  return router;
}

import { HttpError } from '../utils/http.js';

export function cookiePolicy(env) {
  const secure = env.NODE_ENV === 'production';
  return {
    name: secure ? '__Host-calldesk' : 'calldesk',
    options: { httpOnly: true, secure, sameSite: 'lax', path: '/' },
  };
}

export function requireAuth(auth, cookie) {
  return async (req, _res, next) => {
    req.user = await auth.authenticate(req.cookies[cookie.name]);
    next();
  };
}

export function checkBrowserWrite(env) {
  const safe = new Set(['GET', 'HEAD', 'OPTIONS']);
  return (req, _res, next) => {
    if (!safe.has(req.method) && (req.get('origin') !== env.CLIENT_URL || req.get('x-calldesk-request') !== '1')) {
      throw new HttpError(403, 'CSRF_CHECK_FAILED', 'This request did not come from the configured client.');
    }
    next();
  };
}

import { accessMs } from '../services/auth.js';
import { send, validate } from '../utils/http.js';
import { loginSchema } from '../validators/auth.js';

export function makeAuthController(auth, cookie) {
  return {
    login: async (req, res) => {
      const { token, user } = await auth.login(validate(loginSchema, req.body));
      res.cookie(cookie.name, token, { ...cookie.options, maxAge: accessMs });
      return send(res, user);
    },
    me: (req, res) => send(res, { id: req.user.id, email: req.user.email }),
    logout: async (req, res) => {
      await auth.logout(req.user);
      res.clearCookie(cookie.name, cookie.options);
      return res.sendStatus(204);
    },
  };
}

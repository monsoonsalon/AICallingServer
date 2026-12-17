import bcrypt from 'bcrypt';
import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';
import { User } from '../models/identity.js';
import { HttpError } from '../utils/http.js';
import { randomToken } from '../utils/security.js';

export const accessMs = 12 * 60 * 60 * 1000;
const noSession = () => new HttpError(401, 'UNAUTHENTICATED', 'Sign in to continue.');

export function makeAuthService(env) {
  const jwtOptions = { issuer: 'ai-calldesk', audience: 'admin' };
  const cost = env.NODE_ENV === 'test' ? 4 : 12;
  let dummy;

  async function bootstrap() {
    if (await User.exists({ email: env.ADMIN_EMAIL })) return;
    if (await User.exists({})) throw new Error('ADMIN_EMAIL does not match the existing administrator');
    await User.create({ email: env.ADMIN_EMAIL, passwordHash: await bcrypt.hash(env.ADMIN_PASSWORD, cost) });
  }

  async function login({ email, password }) {
    const user = await User.findOne({ email }).select('+passwordHash');
    if (!user) dummy ||= bcrypt.hash(randomToken(), cost);
    const valid = await bcrypt.compare(password, user?.passwordHash ?? await dummy);
    if (!user || !valid) throw new HttpError(401, 'BAD_CREDENTIALS', 'Email or password is incorrect.');
    const sid = randomToken();
    await User.updateOne({ _id: user.id }, { $set: { sessionId: sid } });
    const token = jwt.sign({ sid }, env.JWT_SECRET, { ...jwtOptions, subject: user.id, algorithm: 'HS256', expiresIn: accessMs / 1000 });
    return { token, user: { id: user.id, email: user.email } };
  }

  async function authenticate(token) {
    let claims;
    try {
      claims = jwt.verify(token, env.JWT_SECRET, { ...jwtOptions, algorithms: ['HS256'] });
    } catch {
      throw noSession();
    }
    if (!mongoose.isObjectIdOrHexString(claims.sub) || typeof claims.sid !== 'string') throw noSession();
    const user = await User.findOne({ _id: claims.sub, sessionId: claims.sid }).select('email');
    if (!user) throw noSession();
    return { id: user.id, email: user.email, sid: claims.sid };
  }

  async function logout(user) {
    await User.updateOne({ _id: user.id, sessionId: user.sid }, { $unset: { sessionId: 1 } });
  }

  return { bootstrap, login, authenticate, logout };
}

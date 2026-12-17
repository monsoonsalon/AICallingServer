import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

export const randomToken = () => randomBytes(32).toString('base64url');
export const digest = value => createHash('sha256').update(value).digest('hex');

export function matchesDigest(value, expected) {
  if (typeof expected !== 'string' || expected.length !== 64) return false;
  const candidate = Buffer.from(digest(value), 'hex');
  const stored = Buffer.from(expected, 'hex');
  return candidate.length === stored.length && timingSafeEqual(candidate, stored);
}

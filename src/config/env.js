import { z } from 'zod';
import { parsePhoneNumberFromString } from 'libphonenumber-js/max';

const optional = z.string().trim().optional().transform(value => value || undefined);
const https = /^https:\/\//;
const integer = (min, max) => z.coerce.number().int().min(min).max(max);
const shopDomain = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)(?:\.myshopify\.com)?$/i;

function envPhone(value) {
  if (!value) return undefined;
  const phone = parsePhoneNumberFromString(value, { defaultCountry: 'IN', extract: false });
  return phone?.isValid() && phone.country === 'IN' ? phone.number : null;
}

function managedCaller(value) {
  if (!value) return undefined;
  const e164 = value.replace(/[\s()-]/g, '');
  return /^\+91\d{8,13}$/.test(e164) ? e164 : envPhone(value);
}

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: integer(1, 65535).default(5000),
  HOST: optional,
  MONGODB_URI: z.string().regex(/^mongodb(?:\+srv)?:\/\//),
  JWT_SECRET: z.string().min(32),
  CLIENT_URL: z.url({ protocol: /^https?$/ }).default('http://localhost:5173').transform(value => new URL(value).origin),
  ADMIN_EMAIL: z.string().trim().toLowerCase().pipe(z.email()),
  ADMIN_PASSWORD: z.string().min(12).refine(value => Buffer.byteLength(value) <= 72, 'Use at most 72 UTF-8 bytes'),
  PUBLIC_BASE_URL: optional,
  SARVAM_API_KEY: optional,
  SARVAM_ORG_ID: optional,
  SARVAM_WORKSPACE_ID: optional,
  SARVAM_APP_ID: optional,
  SARVAM_APP_VERSION: optional.transform(value => value?.replace(/^v(?=\d)/i, '')),
  SARVAM_CONNECTION_ID: optional,
  SARVAM_PHONE_NUMBER: optional,
  HUMAN_TRANSFER_PHONE: optional,
  SARVAM_TOOL_TOKEN: optional,
  SARVAM_INBOUND_WEBHOOK_SECRET: optional,
  SARVAM_INBOUND_RECORDING_PLAYBACK: z.enum(['true', 'false']).default('false').transform(value => value === 'true'),
  ENABLE_LIVE_CALLS: z.enum(['true', 'false']).default('false').transform(value => value === 'true'),
  SHOPIFY_SHOP: optional,
  SHOPIFY_CLIENT_ID: optional,
  SHOPIFY_CLIENT_SECRET: optional,
  SHOPIFY_ADMIN_ACCESS_TOKEN: optional,
  SHOPIFY_STORE_NAME: optional,
  TRUST_PROXY_HOPS: integer(0, 5).default(0),
}).superRefine((env, ctx) => {
  const issue = (field, message) => ctx.addIssue({ code: 'custom', path: [field], message });
  if (env.NODE_ENV === 'production' && !https.test(env.CLIENT_URL)) issue('CLIENT_URL', 'Production requires HTTPS');
  if (env.PUBLIC_BASE_URL) {
    const url = URL.parse(env.PUBLIC_BASE_URL);
    if (!url || url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
      issue('PUBLIC_BASE_URL', 'Supply an HTTPS origin without credentials, path or query');
    }
  }
  if (env.SARVAM_TOOL_TOKEN && env.SARVAM_TOOL_TOKEN.length < 32) issue('SARVAM_TOOL_TOKEN', 'Use at least 32 characters');
  if (env.SARVAM_PHONE_NUMBER && !managedCaller(env.SARVAM_PHONE_NUMBER)) issue('SARVAM_PHONE_NUMBER', 'Use the managed Indian caller number shown by Sarvam');
  if (env.HUMAN_TRANSFER_PHONE && !envPhone(env.HUMAN_TRANSFER_PHONE)) issue('HUMAN_TRANSFER_PHONE', 'Use a valid Indian phone number');
  if (env.SHOPIFY_SHOP && !shopDomain.test(env.SHOPIFY_SHOP)) issue('SHOPIFY_SHOP', 'Use the myshopify.com store domain or its subdomain');
  if (Boolean(env.SHOPIFY_CLIENT_ID) !== Boolean(env.SHOPIFY_CLIENT_SECRET)) issue('SHOPIFY_CLIENT_SECRET', 'Provide both Shopify client credentials');
  if (env.SHOPIFY_STORE_NAME && (env.SHOPIFY_STORE_NAME.length > 100 || /[\r\n\t]/.test(env.SHOPIFY_STORE_NAME))) {
    issue('SHOPIFY_STORE_NAME', 'Provide the business name on one line, up to 100 characters');
  }
  if (env.SARVAM_APP_VERSION && !/^[1-9]\d{0,8}$/.test(env.SARVAM_APP_VERSION)) issue('SARVAM_APP_VERSION', 'Use a positive integer');
  if (Boolean(env.SARVAM_APP_ID) !== Boolean(env.SARVAM_APP_VERSION)) {
    issue('SARVAM_APP_ID', 'Supply the app ID and version together to bootstrap an agent');
  }
  if (env.ENABLE_LIVE_CALLS) {
    for (const name of ['PUBLIC_BASE_URL', 'SARVAM_API_KEY', 'SARVAM_ORG_ID', 'SARVAM_WORKSPACE_ID', 'SARVAM_CONNECTION_ID', 'SARVAM_PHONE_NUMBER']) {
      if (!env[name]?.trim()) issue(name, 'Required to enable live calls');
    }
  }
});

export function parseConfig(environment) {
  const result = schema.safeParse(environment);
  if (!result.success) {
    throw new Error(`Configuration validation failed\n${result.error.issues.map(issue => `${issue.path.join('.')}: ${issue.message}`).join('\n')}`);
  }
  const env = result.data;
  return {
    ...env,
    publicOrigin: env.PUBLIC_BASE_URL && new URL(env.PUBLIC_BASE_URL).origin,
    fixedPhone: envPhone(env.HUMAN_TRANSFER_PHONE),
    callerPhone: managedCaller(env.SARVAM_PHONE_NUMBER),
    shopifyDomain: env.SHOPIFY_SHOP && `${env.SHOPIFY_SHOP.toLowerCase().replace(/\.myshopify\.com$/, '')}.myshopify.com`,
  };
}

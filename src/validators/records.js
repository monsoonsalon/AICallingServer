import { z } from 'zod';
import { parsePhoneNumberFromString } from 'libphonenumber-js/max';

export const id = z.string().regex(/^[a-f0-9]{24}$/i, 'Invalid record ID');
export const checkoutId = z.string().regex(/^gid:\/\/shopify\/AbandonedCheckout\/\d+$/);
export const leadStatus = z.enum(['new', 'interested', 'not_interested', 'callback_requested', 'transferred', 'converted', 'do_not_call']);
export const phone = z.string().trim().min(6).max(35).transform((input, context) => {
  const parsed = parsePhoneNumberFromString(input, { defaultCountry: 'IN', extract: false });
  if (!parsed?.isValid() || parsed.country !== 'IN' || parsed.ext) {
    context.addIssue({ code: 'custom', message: 'Enter a valid Indian phone number.' });
    return z.NEVER;
  }
  return parsed.number;
});
const callerPhone = z.union([z.string().trim().regex(/^\+91\d{8,13}$/), phone]);
const name = z.string().trim().min(2).max(100);
const date = z.iso.datetime({ offset: true });
const short = z.string().trim().min(1).max(160);
const consentFields = {
  consent: z.boolean(),
  consentSource: z.string().trim().max(200),
};
const leadFields = {
  name, email: z.union([z.literal(''), z.email()]).default(''), notes: z.string().trim().max(2000).default(''),
  dnd: z.boolean().default(false), status: leadStatus.default('new'), callbackAt: date.nullish(),
};
const requiresCallback = input => input.status !== 'callback_requested' || Boolean(input.callbackAt);
const callbackError = { path: ['callbackAt'], message: 'Provide a callback date and time.' };
export const newLead = z.strictObject({
  ...leadFields, phone, consent: consentFields.consent.default(false), consentSource: consentFields.consentSource.default(''),
}).refine(requiresCallback, callbackError);
export const editLead = z.strictObject({
  ...leadFields, consent: consentFields.consent.optional(), consentSource: consentFields.consentSource.optional(),
  voiceConsentCheckoutId: checkoutId.optional(),
}).refine(requiresCallback, callbackError);
export const agentInput = z.strictObject({
  name, phone: callerPhone, appId: short, appVersion: z.number().int().min(1).max(1_000_000_000), connectionId: short,
  language: z.enum(['Hindi', 'English', 'Hinglish']),
  description: z.string().trim().max(800).default(''),
  active: z.boolean().default(true), managedApproved: z.boolean().default(false), checkoutFlowApproved: z.boolean().default(false),
  sendLeadVariables: z.boolean().optional(),
  transferMode: z.enum(['none', 'fixed', 'dynamic']).default('none'),
});
export const humanInput = z.strictObject({
  name, phone, availability: z.enum(['available', 'offline', 'busy']), verified: z.boolean().default(false),
});
export const callInput = z.strictObject({
  requestId: z.uuid(), leadId: id.optional(), name, phone, agentId: id, callerPhone,
  shopifyCheckoutId: checkoutId.optional(),
  purpose: z.string().trim().min(3).max(400).optional(), consent: z.literal(true),
  consentSource: z.string().trim().max(200).default(''),
  recordingConsent: z.boolean().default(false),
});
export const settingsInput = z.strictObject({
  dailyBudgetPaise: z.number().int().min(1).max(100_000_000),
  maxConcurrent: z.number().int().min(1).max(4),
  reserveAiSeconds: z.number().int().min(60).max(3600),
  reserveHumanSeconds: z.number().int().min(60).max(14400),
  stopCalls: z.boolean(), approvedCompliance: z.boolean(), shopifyComplianceApproved: z.boolean().default(false),
});

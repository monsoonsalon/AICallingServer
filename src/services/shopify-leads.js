import { setTimeout as delay } from 'node:timers/promises';
import { Lead } from '../models/index.js';
import { shopifyCheckoutId } from '../providers/shopify/service.js';
import { phone as phoneSchema } from '../validators/records.js';
import { HttpError } from '../utils/http.js';

export function normaliseCheckout(row, { includeCompleted = false } = {}) {
  if (!row || !shopifyCheckoutId.test(row.id) || (!includeCompleted && row.completedAt !== null)) return null;
  const createdAt = new Date(row.createdAt);
  const updatedAt = new Date(row.updatedAt);
  if (!row.createdAt || !row.updatedAt || !Number.isFinite(createdAt.getTime()) || !Number.isFinite(updatedAt.getTime())) return null;
  const incoming = [row.billingAddress?.phone, row.customer?.defaultPhoneNumber?.phoneNumber, row.shippingAddress?.phone];
  const phones = new Set(incoming.map(value => phoneSchema.safeParse(value)).filter(result => result.success).map(result => result.data));
  // When Shopify has competing numbers, the operator cannot reliably tie the checkout to one number here.
  if (phones.size !== 1) return null;
  const [phone] = phones;
  const buyer = [row.customer?.firstName, row.customer?.lastName]
    .filter(part => typeof part === 'string').join(' ').trim().slice(0, 100);
  const name = buyer.length >= 2 ? buyer : 'Shopify customer';
  const products = (Array.isArray(row.lineItems?.nodes) ? row.lineItems.nodes : [])
    .slice(0, 5).map(item => typeof item?.title === 'string' ? item.title.trim().slice(0, 120) : '').filter(Boolean);
  return {
    name, phone,
    shopify: {
      checkoutId: row.id,
      checkoutName: typeof row.name === 'string' ? row.name.slice(0, 80) : '',
      createdAt, updatedAt, products,
    },
  };
}

async function readPage(shopify, options) {
  try {
    return await shopify.abandoned(options);
  } catch (error) {
    if (error.code !== 'SHOPIFY_THROTTLED') throw error;
    await delay(4_000);
    return shopify.abandoned(options);
  }
}

export async function importShopifyLeads(shopify, serial, { days = 7, continuation } = {}) {
  const summary = { imported: 0, updated: 0, skipped: 0, next: null };
  const until = continuation?.until ?? new Date().toISOString();
  let cursor = continuation?.cursor;
  const seenCursors = new Set([cursor]);
  for (let page = 0; page < 3; page++) {
    const { nodes, pageInfo } = await readPage(shopify, { cursor, days, until });
    await serial(async () => {
      for (const row of nodes) {
        const input = normaliseCheckout(row);
        if (!input) {
          summary.skipped++;
          continue;
        }
        const existing = await Lead.findOne({ 'shopify.checkoutId': input.shopify.checkoutId });
        if (existing && (existing.phone !== input.phone || existing.archived || existing.dnd || existing.status === 'do_not_call')) {
          summary.skipped++;
          continue;
        }
        const lead = existing ?? await Lead.findOne({ phone: input.phone });
        if (!lead) {
          await Lead.create({ ...input, consent: false });
          summary.imported++;
          continue;
        }
        if (lead.archived || lead.dnd || lead.status === 'do_not_call'
          || (lead.shopify?.checkoutId === input.shopify.checkoutId && lead.shopify.updatedAt >= input.shopify.updatedAt)
          || (lead.shopify?.checkoutId && lead.shopify.checkoutId !== input.shopify.checkoutId
            && lead.shopify.createdAt >= input.shopify.createdAt)) {
          summary.skipped++;
          continue;
        }
        const update = lead.shopify?.checkoutId === input.shopify.checkoutId
          ? { 'shopify.products': input.shopify.products, 'shopify.updatedAt': input.shopify.updatedAt, 'shopify.checkoutName': input.shopify.checkoutName }
          : { shopify: input.shopify };
        await Lead.updateOne({ _id: lead.id }, { $set: update });
        summary.updated++;
      }
    });
    if (!pageInfo.hasNextPage) return summary;
    if (typeof pageInfo.endCursor !== 'string' || !pageInfo.endCursor || seenCursors.has(pageInfo.endCursor)) {
      throw new HttpError(502, 'SHOPIFY_PAGINATION', 'Shopify returned an invalid checkout page. Imported leads are preserved.');
    }
    cursor = pageInfo.endCursor;
    seenCursors.add(cursor);
  }
  return { ...summary, next: { cursor, until } };
}

export async function verifyRecoveryLead(lead, shopify, { confirmedVoiceConsent = false } = {}) {
  const key = lead?.shopify?.checkoutId;
  if (!key) throw new HttpError(422, 'SHOPIFY_LEAD_REQUIRED', 'Select a synced Shopify abandoned checkout.');
  if (!confirmedVoiceConsent && (!lead.consent || lead.voiceConsentCheckoutId !== key)) {
    throw new HttpError(422, 'SHOPIFY_VOICE_CONSENT', 'Confirm voice-call consent for this Shopify checkout.');
  }
  const { checkout, noOrder } = await shopify.recheck(key);
  if (!checkout) {
    if (lead.shopify.recoveredAt || noOrder === false) {
      return { checkoutId: key, checkoutName: lead.shopify.checkoutName, recoveredAt: lead.shopify.recoveredAt ?? new Date() };
    }
    throw new HttpError(409, 'SHOPIFY_CHECKOUT_UNVERIFIED', 'Shopify could not verify the selected checkout.');
  }
  const current = normaliseCheckout(checkout, { includeCompleted: true });
  if (!current || current.shopify.checkoutId !== key || current.phone !== lead.phone) {
    throw new HttpError(409, 'SHOPIFY_PHONE_CHANGED', 'Shopify’s checkout phone could not be matched to the recorded consent.');
  }
  return { ...current.shopify, recoveredAt: lead.shopify.recoveredAt ?? checkout.completedAt ?? (noOrder === false ? new Date() : undefined) };
}

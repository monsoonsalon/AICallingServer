import { Router } from 'express';
import { parse } from 'csv-parse/sync';
import { z } from 'zod';
import { Agent, Call, HumanAgent, Lead } from '../models/index.js';
import { agentInput, editLead, humanInput, id, leadStatus, newLead } from '../validators/records.js';
import { consentRecord, viewCall } from '../services/workspace.js';
import { HttpError, send, validate } from '../utils/http.js';

const searchQuery = z.strictObject({
  q: z.string().trim().max(100).default(''),
  status: z.union([z.literal(''), leadStatus]).default(''),
  source: z.enum(['', 'shopify']).default(''),
  page: z.coerce.number().int().min(1).max(10_000).default(1),
});
const regexEscape = value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const missing = () => new HttpError(404, 'NOT_FOUND', 'Record not found.');
const recordId = req => validate(id, req.params.id);

function duplicate(error) {
  if (error.code === 11000) throw new HttpError(409, 'DUPLICATE_RECORD', 'A record already uses those details.');
  throw error;
}

function leadUpdate(input, existing) {
  const { voiceConsentCheckoutId: checkoutId, consent, consentSource, ...fields } = input;
  const updatesConsent = consent !== undefined || fields.status === 'do_not_call';
  const evidence = updatesConsent ? consentRecord({ status: fields.status, consent, consentSource }, existing) : {};
  if (checkoutId && (!evidence.consent || checkoutId !== existing?.shopify?.checkoutId || !consentSource)) {
    throw new HttpError(409, 'CHECKOUT_CONSENT_MISMATCH', 'Refresh the lead and document voice consent for its current Shopify checkout.');
  }
  return {
    ...fields, ...evidence, ...(checkoutId ? { voiceConsentCheckoutId: checkoutId } : {}),
    callbackAt: fields.status === 'do_not_call' ? null : fields.callbackAt ?? null,
  };
}

export function leadRoutes({ calls, notify }) {
  const router = Router();
  router.get('/', async (req, res) => {
    const { q, status, source, page } = validate(searchQuery, req.query);
    const escaped = regexEscape(q);
    const filter = { archived: false };
    if (status) filter.status = status;
    if (source === 'shopify') filter['shopify.checkoutId'] = { $exists: true };
    if (q) filter.$or = ['name', 'email', 'phone'].map(field => ({ [field]: { $regex: escaped, $options: 'i' } }));
    const offset = (page - 1) * 25;
    const rows = source === 'shopify'
      ? Lead.find(filter).sort({ 'shopify.createdAt': -1, _id: -1 }).skip(offset).limit(25).lean()
      : Lead.aggregate([
        { $match: filter },
        { $set: { leadDate: { $ifNull: ['$shopify.createdAt', '$createdAt'] } } },
        { $sort: { leadDate: -1, _id: -1 } },
        { $skip: offset },
        { $limit: 25 },
      ]);
    const [items, total] = await Promise.all([
      rows,
      Lead.countDocuments(filter),
    ]);
    const keys = items.flatMap(item => item.shopify?.checkoutId ? [item.shopify.checkoutId] : []);
    const attempted = new Set(keys.length ? await Call.distinct('shopifyCheckoutId', { shopifyCheckoutId: { $in: keys } }) : []);
    return send(res, { items: items.map(item => ({ ...item, shopifyAttempted: attempted.has(item.shopify?.checkoutId) })), total, page });
  });
  router.post('/', async (req, res) => {
    const input = validate(newLead, req.body);
    const lead = await calls.serial(() => Lead.create(leadUpdate(input)).catch(duplicate));
    notify();
    return send(res, lead, 201);
  });
  router.post('/import', async (req, res) => {
    const { csv } = validate(z.strictObject({ csv: z.string().min(1).max(100_000) }), req.body);
    let rows;
    try {
      rows = parse(csv, {
        bom: true, skip_empty_lines: true, trim: true, max_record_size: 7000,
        columns: headers => {
          const normal = headers.map(header => header.trim().toLowerCase());
          if (!normal.includes('name') || !normal.includes('phone') || new Set(normal).size !== normal.length) {
            throw new Error('Invalid headers');
          }
          return normal;
        },
      });
    } catch {
      throw new HttpError(422, 'INVALID_CSV', 'Use a CSV with unique name and phone column headers.');
    }
    if (!rows.length || rows.length > 500) throw new HttpError(422, 'CSV_SIZE', 'Import between 1 and 500 leads at a time.');
    const summary = await calls.serial(async () => {
      const errors = [];
      let imported = 0;
      let duplicates = 0;
      for (const [index, row] of rows.entries()) {
        const result = newLead.safeParse({ name: row.name, phone: row.phone, email: row.email, notes: row.notes });
        if (!result.success) {
          errors.push({ row: index + 2, message: result.error.issues[0].message });
          continue;
        }
        try {
          const change = await Lead.updateOne({ phone: result.data.phone }, { $setOnInsert: result.data }, { upsert: true });
          if (change.upsertedCount) imported++;
          else duplicates++;
        } catch (error) {
          if (error.code !== 11000) throw error;
          duplicates++;
        }
      }
      return { imported, duplicates, errors };
    });
    if (summary.imported) notify();
    return send(res, summary);
  });
  router.get('/:id', async (req, res) => {
    const lead = await Lead.findOne({ _id: recordId(req), archived: false });
    if (!lead) throw missing();
    const [history, attempt] = await Promise.all([
      Call.find({ leadId: lead.id, mode: 'live' }).sort({ createdAt: -1 }).limit(25).select('-transcript -variables -legs'),
      lead.shopify?.checkoutId ? Call.exists({ shopifyCheckoutId: lead.shopify.checkoutId }) : null,
    ]);
    return send(res, { lead: { ...lead.toObject(), shopifyAttempted: Boolean(attempt) }, history: history.map(call => viewCall(call)) });
  });
  router.patch('/:id', async (req, res) => {
    const key = recordId(req);
    const input = validate(editLead, req.body);
    const lead = await calls.serial(async () => {
      const prior = await Lead.findOne({ _id: key, archived: false });
      if (!prior) throw missing();
      // Preserve an opt-out against a stale form submission.
      if (prior.status === 'do_not_call' && input.status !== 'do_not_call'
        && !(input.consent && input.consentSource && input.consentSource !== prior.consentSource)) {
        throw new HttpError(409, 'CONSENT_REQUIRED', 'Record a new consent source to remove an opt-out.');
      }
      const update = leadUpdate(input, prior);
      return Lead.findOneAndUpdate({ _id: key, archived: false, status: prior.status }, {
        $set: update,
        ...(update.consent === false ? { $unset: { voiceConsentCheckoutId: 1 } } : {}),
      }, { returnDocument: 'after', runValidators: true });
    });
    if (!lead) throw new HttpError(409, 'STALE_LEAD', 'The lead changed. Refresh it before editing.');
    notify();
    return send(res, lead);
  });
  router.delete('/:id', async (req, res) => {
    const result = await calls.serial(() => Lead.updateOne({ _id: recordId(req), archived: false }, {
      $set: { archived: true, status: 'do_not_call', consent: false, consentAt: null, consentSource: '', callbackAt: null },
      $unset: { voiceConsentCheckoutId: 1 },
    }));
    if (!result.matchedCount) throw missing();
    notify();
    return res.sendStatus(204);
  });
  return router;
}

export function agentRoutes({ calls, notify }) {
  const router = Router();
  router.get('/', async (_req, res) => send(res, await Agent.find({ archived: false }).sort({ name: 1 }).lean()));
  router.post('/', async (req, res) => {
    const input = validate(agentInput, req.body);
    const item = await calls.serial(() => Agent.create(input).catch(duplicate));
    notify();
    return send(res, item, 201);
  });
  router.patch('/:id', async (req, res) => {
    const input = validate(agentInput, req.body);
    const item = await calls.serial(() => Agent.findOneAndUpdate({ _id: recordId(req), archived: false }, {
      $set: input,
    }, { returnDocument: 'after', runValidators: true }).catch(duplicate));
    if (!item) throw missing();
    notify();
    return send(res, item);
  });
  router.delete('/:id', async (req, res) => {
    const item = await calls.serial(() => Agent.updateOne({ _id: recordId(req), archived: false }, {
      $set: { archived: true, active: false },
    }));
    if (!item.matchedCount) throw missing();
    notify();
    return res.sendStatus(204);
  });
  return router;
}

export function humanRoutes({ notify }) {
  const router = Router();
  router.get('/', async (_req, res) => {
    const employees = await HumanAgent.find({ archived: false }).sort({ name: 1 }).lean();
    const summaries = await Call.aggregate([
      { $match: { employeeId: { $exists: true } } },
      { $group: {
        _id: '$employeeId', assigned: { $sum: 1 },
        connected: { $sum: { $cond: [{ $eq: ['$transferStatus', 'connected'] }, 1, 0] } },
      } },
    ]);
    const byEmployee = new Map(summaries.map(summary => [String(summary._id), summary]));
    return send(res, employees.map(employee => ({
      ...employee, status: employee.heldFor ? 'reserved' : employee.availability,
      assigned: byEmployee.get(String(employee._id))?.assigned ?? 0,
      connected: byEmployee.get(String(employee._id))?.connected ?? 0,
    })));
  });
  router.post('/', async (req, res) => {
    const input = validate(humanInput, req.body);
    const item = await HumanAgent.findOneAndUpdate({ phone: input.phone, archived: true }, { $set: { ...input, archived: false } },
      { returnDocument: 'after', runValidators: true }) ?? await HumanAgent.create(input).catch(duplicate);
    notify();
    return send(res, item, 201);
  });
  router.patch('/:id', async (req, res) => {
    const input = validate(humanInput, req.body);
    const item = await HumanAgent.findOneAndUpdate({ _id: recordId(req), archived: false, heldFor: { $exists: false } }, {
      $set: input,
    }, { returnDocument: 'after', runValidators: true }).catch(duplicate);
    if (!item) throw new HttpError(409, 'EMPLOYEE_UNAVAILABLE', 'This employee is currently reserved or was removed.');
    notify();
    return send(res, item);
  });
  router.delete('/:id', async (req, res) => {
    const result = await HumanAgent.updateOne({ _id: recordId(req), archived: false, heldFor: { $exists: false } }, {
      $set: { archived: true, availability: 'offline', verified: false },
    });
    if (!result.matchedCount) throw new HttpError(409, 'EMPLOYEE_UNAVAILABLE', 'This employee is currently reserved or was removed.');
    notify();
    return res.sendStatus(204);
  });
  return router;
}

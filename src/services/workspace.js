import { Agent, Call, Lead, Settings } from '../models/index.js';
import { HttpError } from '../utils/http.js';
import { indiaDayStart } from '../utils/policy.js';
import { gstOnPaise, gstPercent } from '../utils/billing.js';

export async function initialiseWorkspace(env) {
  const settings = await Settings.findOneAndUpdate({ _id: 'workspace' }, { $setOnInsert: { mode: 'live' } }, {
    upsert: true, returnDocument: 'after', setDefaultsOnInsert: true,
  });
  if (settings.mode !== 'live') throw new Error('Choose a new MongoDB database in MONGODB_URI for real calls. The previous demo database was preserved.');
  if (env.SARVAM_APP_ID && env.SARVAM_CONNECTION_ID && env.callerPhone) {
    await Agent.findOneAndUpdate({
      appId: env.SARVAM_APP_ID, appVersion: Number(env.SARVAM_APP_VERSION), connectionId: env.SARVAM_CONNECTION_ID, phone: env.callerPhone,
      archived: false,
    }, { $setOnInsert: { name: 'Checkout recovery', language: 'Hinglish', active: true, transferMode: env.fixedPhone ? 'fixed' : 'none' } },
    { upsert: true, setDefaultsOnInsert: true });
  }
}

export function consentRecord(value, current) {
  if (value.status === 'do_not_call' || !value.consent) return { consent: false, consentSource: '', consentAt: null };
  if (!value.consentSource && !current?.consent) throw new HttpError(422, 'CONSENT_SOURCE_REQUIRED', 'Enter how consent was obtained.');
  const consentSource = value.consentSource || current.consentSource;
  return { consent: true, consentSource, consentAt: current?.consent && consentSource === current.consentSource ? current.consentAt : new Date() };
}

export function viewCall(call, full = false) {
  const record = call.toObject ? call.toObject() : call;
  const {
    webhookHash: _webhookHash, toolHash: _toolHash, pendingWebhook: _webhook, pricing: _pricing,
    activePhone: _active, nextCheckAt: _next, toolInteractionId: _tool, requestId: _request,
    fixedDestination: _fixed, leadSyncAt: _sync, numberReleasedBy: _releasedBy, ...safe
  } = record;
  delete safe.transcript;
  delete safe.transcriptKind;
  if (!full) {
    delete safe.variables;
    delete safe.legs;
  } else {
    safe.numberLocked = Boolean(_active);
    safe.gstPaise = gstOnPaise(safe.costPaise ?? 0);
    safe.costWithGstPaise = (safe.costPaise ?? 0) + safe.gstPaise;
  }
  return safe;
}

function costWithGst(amount) {
  // Round to the nearest paise per call, matching gstOnPaise.
  return { $let: {
    vars: { paise: { $ifNull: [amount, 0] } },
    in: { $add: ['$$paise', { $floor: { $divide: [
      { $add: [{ $multiply: ['$$paise', gstPercent] }, 50] }, 100,
    ] } }] },
  } };
}

export async function usageToday(now = new Date()) {
  const [row] = await Call.aggregate([
    { $match: { mode: 'live', direction: { $ne: 'inbound' }, $or: [{ createdAt: { $gte: indiaDayStart(now) } }, { activePhone: { $exists: true } }] } },
    { $group: {
      _id: null,
      active: { $sum: { $cond: [{ $ne: [{ $type: '$activePhone' }, 'missing'] }, 1, 0] } },
      spent: { $sum: { $cond: [{ $and: ['$costComplete', { $gte: ['$createdAt', indiaDayStart(now)] }] }, costWithGst('$costPaise'), 0] } },
      reserved: { $sum: { $cond: [{ $ne: [{ $ifNull: ['$costComplete', false] }, true] }, costWithGst({ $max: ['$heldPaise', '$costPaise'] }), 0] } },
    } },
  ]);
  return row ?? { active: 0, spent: 0, reserved: 0 };
}

export async function dashboard(days) {
  const end = new Date();
  const today = indiaDayStart(end);
  const since = new Date(today.getTime() - (days - 1) * 86_400_000);
  const callbackFilter = { archived: false, callbackAt: { $gte: end }, status: 'callback_requested' };
  const [calls, recent, scheduled, callbacks, usage, settings] = await Promise.all([
    Call.aggregate([
      { $match: { mode: 'live', createdAt: { $gte: since, $lte: end } } },
      { $group: {
        _id: {
          day: { $dateToString: { format: '%Y-%m-%d', date: '$createdAt', timezone: 'Asia/Kolkata' } },
          direction: { $cond: [{ $eq: ['$direction', 'inbound'] }, 'inbound', 'outbound'] },
          status: '$status',
        },
        count: { $sum: 1 }, transferred: { $sum: { $cond: [{ $eq: ['$transferStatus', 'connected'] }, 1, 0] } },
        requested: { $sum: { $cond: ['$transferRequested', 1, 0] } },
        cost: { $sum: costWithGst('$costPaise') },
        seconds: { $sum: { $add: [{ $ifNull: ['$aiSeconds', 0] }, { $ifNull: ['$humanSeconds', 0] }] } },
      } },
    ]),
    Call.find({ mode: 'live' }).select('-transcript -variables -legs').sort({ createdAt: -1, _id: -1 }).limit(7).lean(),
    Lead.countDocuments(callbackFilter),
    Lead.find(callbackFilter)
      .sort({ callbackAt: 1 }).limit(5).select('name callbackAt phone').lean(),
    usageToday(),
    Settings.findById('workspace').lean(),
  ]);
  const series = Array.from({ length: days }, (_, index) => ({
    day: new Date(since.getTime() + index * 86_400_000 + 330 * 60_000).toISOString().slice(0, 10),
    inbound: 0, outbound: 0,
  }));
  const byDay = new Map(series.map(point => [point.day, point]));
  const outboundOutcomes = { connected: 0, failed: 0, no_answer: 0, busy: 0 };
  const totals = {
    inbound: 0, outbound: 0, connected: 0, failed: 0, no_answer: 0, busy: 0,
    transferred: 0, requested: 0, cost: 0, inboundCost: 0, seconds: 0, scheduled,
  };
  for (const row of calls) {
    const { day, direction, status } = row._id;
    totals[direction] += row.count;
    if (direction === 'inbound') totals.inboundCost += row.cost;
    if (Object.hasOwn(outboundOutcomes, status)) {
      totals[status] += row.count;
      if (direction === 'outbound') outboundOutcomes[status] += row.count;
    } else if (direction === 'inbound' && status === 'completed') {
      totals.connected += row.count;
    }
    for (const field of ['transferred', 'requested', 'cost', 'seconds']) totals[field] += row[field];
    const point = byDay.get(day);
    if (point) point[direction] += row.count;
  }
  totals.total = totals.inbound + totals.outbound;
  return { totals, outboundOutcomes, series, callbacks, recent: recent.map(call => viewCall(call)), usage, dailyBudgetPaise: settings.dailyBudgetPaise };
}

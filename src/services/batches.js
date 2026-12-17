import { randomUUID } from 'node:crypto';
import { Agent, Call, CallBatch, Lead, Settings } from '../models/index.js';
import { HttpError } from '../utils/http.js';
import { makeSerialExecutor } from '../utils/policy.js';

const skipCodes = new Set(['SUPPRESSED', 'LEAD_MISMATCH',
  'SHOPIFY_CHECKOUT_CHANGED', 'SHOPIFY_CHECKOUT_EXPIRED', 'SHOPIFY_RECOVERED', 'SHOPIFY_PHONE_CHANGED',
  'CHECKOUT_ALREADY_ATTEMPTED', 'DUPLICATE_CALL', 'SHOPIFY_CHECKOUT_UNVERIFIED', 'TRANSFER_TO_RECIPIENT']);
const waitingCodes = new Set(['AT_CAPACITY', 'DIAL_RATE_LIMIT']);

function summary(batch) {
  if (!batch) return null;
  const issues = result => batch.items.filter(item => item.result === result).map(({ name, reason, callId }) => ({ name, reason, callId }));
  return { id: batch._id, status: batch.status, message: batch.message, total: batch.items.length,
    remaining: batch.items.length - batch.cursor, requested: batch.items.filter(item => item.result === 'requested').length,
    skipped: issues('skipped'), rejected: issues('rejected'), unconfirmed: issues('unconfirmed') };
}

export function makeBatchService(env, calls, notify) {
  const serial = makeSerialExecutor();
  let checking = false;
  let waitUntil = 0;

  async function start({ requestId, agentId, recipients, recordingConsent = false }) {
    return serial(async () => {
      const prior = await CallBatch.findById(requestId);
      if (prior) {
        const same = String(prior.agentId) === agentId && Boolean(prior.recordingConsent) === recordingConsent && prior.items.length === recipients.length &&
          prior.items.every((item, index) => String(item.leadId) === recipients[index].leadId &&
            item.shopifyCheckoutId === recipients[index].shopifyCheckoutId);
        if (!same) throw new HttpError(409, 'REQUEST_CONFLICT', 'This batch request ID already has a different selection.');
        return summary(prior);
      }
      if (!env.ENABLE_LIVE_CALLS) throw new HttpError(409, 'CALLING_DISABLED', 'Enable live calling before starting a batch.');
      const [agent, settings, leads] = await Promise.all([
        Agent.findOne({ _id: agentId, active: true, archived: false, managedApproved: true }),
        Settings.findById('workspace'), Lead.find({ _id: { $in: recipients.map(row => row.leadId) } }).select('name').lean(),
      ]);
      if (!agent) throw new HttpError(422, 'INACTIVE_AGENT', 'Select an approved active AI agent.');
      if (settings?.stopCalls) throw new HttpError(409, 'CALLS_PAUSED', 'New calls are paused in Settings.');
      const names = new Map(leads.map(lead => [String(lead._id), lead.name]));
      const items = recipients.map(row => ({ ...row, name: names.get(row.leadId) || 'Removed lead', requestId: randomUUID() }));
      try {
        const batch = await CallBatch.create({ _id: requestId, agentId, callerPhone: agent.phone, items, recordingConsent, active: true });
        waitUntil = 0;
        notify();
        return summary(batch);
      } catch (error) {
        if (error.code === 11000) throw new HttpError(409, 'BATCH_ACTIVE', 'Finish or stop the current batch first.');
        throw error;
      }
    });
  }

  async function control(id, action) {
    return serial(async () => {
      const resume = action === 'resume';
      const batch = await CallBatch.findOneAndUpdate({ _id: id, active: true, ...(resume ? { status: 'paused' } : {}) },
        { $set: { active: resume, status: resume ? 'running' : 'stopped', message: '' } }, { returnDocument: 'after' });
      if (!batch) throw new HttpError(409, 'BATCH_CHANGED', 'Refresh the batch to see its current status.');
      waitUntil = 0;
      notify();
      return summary(batch);
    });
  }

  async function advance() {
    const batch = await CallBatch.findOne({ active: true, status: 'running' });
    if (!batch) return;
    const item = batch.items[batch.cursor];
    try {
      // A restart between the call write and the cursor write must never redial.
      let call = await Call.findOne({ requestId: item.requestId }).select('_id attemptId status failureReason').lean();
      if (!call) {
        const lead = await Lead.findById(item.leadId);
        if (!lead || lead.archived) throw new HttpError(409, 'SUPPRESSED', 'Lead was removed.');
        if ((lead.shopify?.checkoutId || undefined) !== item.shopifyCheckoutId) {
          throw new HttpError(409, 'SHOPIFY_CHECKOUT_CHANGED', 'The selected checkout changed.');
        }
        call = await calls.submit({ requestId: item.requestId, leadId: lead.id, name: lead.name, phone: lead.phone,
          shopifyCheckoutId: item.shopifyCheckoutId, agentId: String(batch.agentId), callerPhone: batch.callerPhone,
          consent: true,
          consentSource: 'Administrator confirmed existing voice-call consent for selected leads', recordingConsent: batch.recordingConsent });
      }
      item.callId = call._id;
      item.result = call.attemptId ? 'requested' : call.status === 'failed' ? 'rejected' : 'unconfirmed';
      if (item.result !== 'requested') {
        item.reason = call.failureReason || 'Submission has not been confirmed. Check Call History.';
        batch.status = 'paused';
      }
    } catch (error) {
      if (skipCodes.has(error.code)) {
        item.result = 'skipped';
        item.reason = error.message;
      } else {
        const waiting = waitingCodes.has(error.code);
        const message = error instanceof HttpError ? error.message : 'Processing interrupted. Review Call History before resuming.';
        if (waiting) waitUntil = Date.now() + 10_000;
        if (!waiting) batch.status = 'paused';
        if (batch.message !== message || !waiting) {
          batch.message = message;
          await batch.save();
          notify();
        }
        return;
      }
    }
    batch.cursor++;
    batch.message = batch.status === 'paused' ? 'Review the last submission in Call History before resuming with the remaining leads.' : '';
    if (batch.cursor === batch.items.length) {
      batch.status = 'finished';
      batch.active = false;
      batch.message = '';
    }
    await batch.save();
    notify();
  }

  async function tick() {
    if (checking || Date.now() < waitUntil) return;
    checking = true;
    try { await serial(advance); } finally { checking = false; }
  }
  return { start, control, tick, latest: async () => summary(await CallBatch.findOne().sort({ createdAt: -1 }).lean()) };
}

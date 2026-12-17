import { HttpError } from './http.js';

const indiaOffsetMs = 330 * 60_000;
export function indiaDayStart(date = new Date()) {
  const shifted = new Date(date.getTime() + indiaOffsetMs);
  shifted.setUTCHours(0, 0, 0, 0);
  return new Date(shifted.getTime() - indiaOffsetMs);
}

export function checkDialPolicy({ lead, agent, settings, confirmedVoiceConsent = false, now = new Date() }) {
  if (settings.stopCalls) throw new HttpError(409, 'CALLS_PAUSED', 'New calls are paused in Settings.');
  if (lead.archived || lead.dnd || lead.status === 'do_not_call') throw new HttpError(409, 'SUPPRESSED', 'Calling is blocked for this contact.');
  if (!lead.consent && !confirmedVoiceConsent) throw new HttpError(422, 'NO_CONSENT', 'Confirm customer consent before calling.');
  if (!agent.active || agent.archived) throw new HttpError(422, 'INACTIVE_AGENT', 'Select an active AI agent.');
  const hour = new Date(now.getTime() + indiaOffsetMs).getUTCHours();
  if (!settings.approvedCompliance || !agent.managedApproved) {
    throw new HttpError(403, 'LIVE_RESTRICTED', 'Live calls require an approved caller number and confirmed compliance in Settings.');
  }
  if (hour < 9 || hour >= 20) throw new HttpError(409, 'CALLING_HOURS', 'Outbound calls are available from 09:00 to 20:00 IST.');
}

export function checkCapacity({ active, spent, reserved, estimate, settings }) {
  if (active >= settings.maxConcurrent) throw new HttpError(409, 'AT_CAPACITY', 'The simultaneous-call limit has been reached.');
  if (spent + reserved + estimate > settings.dailyBudgetPaise) {
    throw new HttpError(409, 'BUDGET_LIMIT', 'The estimated call reservation would exceed the daily budget.');
  }
}

export function makeSerialExecutor() {
  let tail = Promise.resolve();
  return task => {
    const result = tail.then(task);
    tail = result.catch(() => {});
    return result;
  };
}

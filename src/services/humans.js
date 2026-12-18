import { Call, HumanAgent } from '../models/index.js';
import { HttpError } from '../utils/http.js';
import { matchesDigest, digest } from '../utils/security.js';

export function makeHumanService({ notify }) {
  async function reserve(call, interactionId) {
    const constraint = { _id: call._id, activePhone: { $exists: true }, finishedAt: { $exists: false } };
    if (interactionId) {
      const bound = await Call.updateOne({
        ...constraint,
        $or: [{ toolInteractionId: { $exists: false } }, { toolInteractionId: interactionId }],
      }, { $set: { toolInteractionId: interactionId, transferRequested: true } });
      if (!bound.matchedCount) throw new HttpError(409, 'CALL_UNAVAILABLE', 'This call is no longer eligible for handoff.');
    } else {
      await Call.updateOne(constraint, { $set: { transferRequested: true } });
    }

    let employee = await HumanAgent.findOne({ heldFor: call._id });
    if (!employee && call.transferMode !== 'none') {
      const filter = { verified: true, archived: false, availability: 'available', heldFor: { $exists: false }, phone: { $nin: [call.phone, call.callerPhone] } };
      if (call.transferMode === 'fixed') filter.phone = call.fixedDestination || '';
      try {
        employee = await HumanAgent.findOneAndUpdate(filter, { $set: { heldFor: call._id } }, {
          returnDocument: 'after', sort: { updatedAt: 1, _id: 1 },
        });
      } catch (error) {
        if (error.code !== 11000) throw error;
        employee = await HumanAgent.findOne({ heldFor: call._id });
      }
    }
    const fields = employee
      ? { employeeId: employee._id, employeeName: employee.name, transferStatus: 'reserved' }
      : { transferStatus: 'unavailable' };
    const updated = await Call.updateOne(
      employee ? constraint : { ...constraint, employeeId: { $exists: false } },
      { $set: fields },
    );
    if (!updated.matchedCount && employee) {
      await release(call._id);
      throw new HttpError(409, 'CALL_ENDED', 'This call has already completed.');
    }
    notify();
    return employee;
  }

  async function assign(env, data, authHeader, { dryRun = false } = {}) {
    if (!env.SARVAM_TOOL_TOKEN
      || !authHeader?.startsWith('Bearer ') || !matchesDigest(authHeader.slice(7), digest(env.SARVAM_TOOL_TOKEN))) {
      throw new HttpError(401, 'TOOL_AUTH_REQUIRED', 'Tool credentials are required.');
    }
    if (dryRun) return { available: false, transfer_phone: '' };
    const call = await Call.findOne({
      _id: data.call_id, mode: 'live', transferMode: 'dynamic', activePhone: { $exists: true }, finishedAt: { $exists: false },
    }).select('+toolHash');
    if (!call || !matchesDigest(data.route_token, call.toolHash)) {
      throw new HttpError(404, 'CALL_UNAVAILABLE', 'The call is unavailable.');
    }
    const employee = await reserve(call, data.interaction_id);
    return employee
      ? { available: true, transfer_phone: employee.phone }
      : { available: false, transfer_phone: '' };
  }

  async function release(callId) {
    await HumanAgent.updateOne({ heldFor: callId }, { $unset: { heldFor: 1 } });
  }
  return { reserve, assign, release };
}

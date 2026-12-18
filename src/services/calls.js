import { Call, Agent, Lead, HumanAgent, Settings } from '../models/index.js';
import { estimateCallCost, gstOnPaise, payAsYouGo } from '../utils/billing.js';
import { checkCapacity, checkDialPolicy, makeSerialExecutor } from '../utils/policy.js';
import { digest, matchesDigest, randomToken } from '../utils/security.js';
import { HttpError } from '../utils/http.js';
import { interactionPattern, matchAttempt, outcomeFromProvider, providerCallEnded } from '../providers/sarvam/result.js';
import { SarvamError } from '../providers/sarvam/service.js';
import { consentRecord, usageToday, viewCall } from './workspace.js';
import { verifyRecoveryLead } from './shopify-leads.js';

const absent = { $exists: false };
const after = milliseconds => new Date(Date.now() + milliseconds);
const pendingCheck = 70_000;
const syncRetry = 10_000;
const recoveryPurpose = 'Shopify checkout feedback and optional sales handoff';

export function makeCallService(env, { sarvam, shopify, humans, notify, logger, now = () => new Date() }) {
  // The MVP runs one API process. Admission and operator-side CRM/limit writes share this gate.
  const serial = makeSerialExecutor();
  const resultChecks = new Map();
  let ticking = false;

  async function submit(input) {
    return serial(async () => {
      const purpose = input.purpose ?? 'Lead follow-up';
      const prior = await Call.findOne({ requestId: input.requestId });
      if (prior) {
        if (prior.phone !== input.phone || String(prior.agentId) !== input.agentId || prior.callerPhone !== input.callerPhone
          || ((input.leadId || input.shopifyCheckoutId) && prior.shopifyCheckoutId !== input.shopifyCheckoutId)
          || (!prior.shopifyCheckoutId && prior.purpose !== purpose) || prior.customerName !== input.name
          || (input.leadId && String(prior.leadId) !== input.leadId)) {
          throw new HttpError(409, 'REQUEST_CONFLICT', 'This request ID was already used with different details.');
        }
        return viewCall(prior, true);
      }
      if (!env.ENABLE_LIVE_CALLS) throw new HttpError(409, 'CALLING_DISABLED', 'Live dialing is disabled in the server configuration.');
      const previous = await Call.exists({ activePhone: input.phone });
      if (previous) {
        await Call.updateOne({ _id: previous._id, costComplete: false, nextCheckAt: absent }, { $set: { nextCheckAt: new Date() } });
        throw new HttpError(409, 'DUPLICATE_CALL', 'A previous call to this number is awaiting confirmation. Open it to check the result.',
          { callId: String(previous._id) });
      }
      const [agent, settings] = await Promise.all([Agent.findById(input.agentId), Settings.findById('workspace')]);
      if (!agent || agent.phone !== input.callerPhone) throw new HttpError(422, 'CALLER_MISMATCH', 'Select the caller number registered for the agent.');
      if (agent.connectionId !== env.SARVAM_CONNECTION_ID || agent.phone !== env.callerPhone) {
        throw new HttpError(403, 'CALLER_UNAPPROVED', 'Use the managed Sarvam connection and number approved in the server configuration.');
      }
      if (await Call.countDocuments({ mode: 'live', direction: { $ne: 'inbound' }, createdAt: { $gte: after(-60_000) } }) >= 20) {
        throw new HttpError(429, 'DIAL_RATE_LIMIT', 'The local dial-rate limit has been reached.');
      }
      if (agent.transferMode === 'fixed' && env.fixedPhone === input.phone) {
        throw new HttpError(422, 'TRANSFER_TO_RECIPIENT', 'The recipient is the configured transfer destination.');
      }
      if (agent.transferMode === 'fixed' && (!env.fixedPhone || env.fixedPhone === agent.phone)) {
        throw new HttpError(422, 'FIXED_ROUTE_INVALID', 'Configure a separate fixed employee phone in the server and Sarvam.');
      }
      if (agent.transferMode === 'dynamic' && !env.SARVAM_TOOL_TOKEN) {
        throw new HttpError(422, 'TOOL_UNCONFIGURED', 'Configure the Sarvam assignment tool before calling.');
      }

      const lead = input.leadId ? await Lead.findById(input.leadId) : await Lead.findOne({ phone: input.phone });
      if (input.leadId && (!lead || lead.phone !== input.phone)) {
        throw new HttpError(422, 'LEAD_MISMATCH', 'The selected lead and phone number do not match.');
      }
      const recovery = Boolean(lead?.shopify?.checkoutId);
      if ((input.leadId || input.shopifyCheckoutId) && lead?.shopify?.checkoutId !== input.shopifyCheckoutId) {
        throw new HttpError(409, 'SHOPIFY_CHECKOUT_CHANGED', 'Reopen the lead and confirm the current Shopify checkout.');
      }
      if (recovery && !settings.shopifyComplianceApproved) {
        throw new HttpError(403, 'SHOPIFY_APPROVAL_REQUIRED', 'Confirm approval for automated Shopify checkout calls in Settings.');
      }
      if (recovery && (!env.SHOPIFY_STORE_NAME || agent.transferMode === 'none' || !agent.checkoutFlowApproved)) {
        throw new HttpError(422, 'RECOVERY_AGENT_REQUIRED', 'Set the store name and select a Sarvam agent approved for the checkout script and handoff.');
      }
      if (recovery && agent.transferMode === 'fixed' && !await HumanAgent.exists({
        phone: env.fixedPhone, archived: false, verified: true, availability: 'available',
      })) {
        throw new HttpError(409, 'HANDOFF_UNAVAILABLE', 'Mark the verified fixed employee available before starting a checkout call.');
      }
      const confirmedVoiceConsent = input.consent === true;
      checkDialPolicy({ lead: lead ?? {}, agent, settings, confirmedVoiceConsent, now: now() });
      const estimate = estimateCallCost(settings.reserveAiSeconds,
        agent.transferMode !== 'none' ? [settings.reserveHumanSeconds] : []).totalPaise;
      checkCapacity({ ...await usageToday(), estimate: estimate + gstOnPaise(estimate), settings });

      let checkout;
      let current = lead;
      if (recovery) {
        checkout = await verifyRecoveryLead(lead, shopify, { confirmedVoiceConsent });
        if (checkout.recoveredAt && !lead.shopify.recoveredAt) {
          await Lead.updateOne({ _id: lead.id, 'shopify.checkoutId': checkout.checkoutId }, { $set: { 'shopify.recoveredAt': checkout.recoveredAt } });
        }
        // An existing call may have recorded an opt-out during the Shopify check.
        current = await Lead.findById(lead.id);
        if (!current || current.shopify?.checkoutId !== checkout.checkoutId) {
          throw new HttpError(409, 'SHOPIFY_CHECKOUT_CHANGED', 'The Shopify checkout changed before the call could be made.');
        }
        checkDialPolicy({ lead: current, agent, settings, confirmedVoiceConsent, now: now() });
      }
      if (!current?.consent || (checkout && current.voiceConsentCheckoutId !== checkout.checkoutId)) {
        const evidence = consentRecord({
          consent: confirmedVoiceConsent,
          consentSource: input.consentSource || 'Administrator confirmed existing voice-call consent at submission',
        });
        if (current) {
          const update = await Lead.updateOne({
            _id: current.id, 'shopify.checkoutId': checkout?.checkoutId ?? absent,
            archived: false, dnd: false, status: { $ne: 'do_not_call' },
          }, { $set: { ...evidence, ...(checkout && { voiceConsentCheckoutId: checkout.checkoutId }) } }, { runValidators: true });
          if (!update.matchedCount) throw new HttpError(409, 'SUPPRESSED', 'The lead changed before the call could be made.');
        } else {
          current = await Lead.create({ name: input.name, phone: input.phone, ...evidence });
        }
      }

      const webhookToken = randomToken();
      const toolToken = randomToken();
      let call;
      try {
        call = await Call.create({
          requestId: input.requestId, activePhone: input.phone, mode: 'live',
          leadId: current._id, agentId: agent._id, customerName: input.name, phone: input.phone, purpose: checkout ? recoveryPurpose : purpose,
          shopifyCheckoutId: checkout?.checkoutId, shopifyCheckoutName: checkout?.checkoutName,
          agentName: agent.name, appId: agent.appId, appVersion: agent.appVersion, callerPhone: agent.phone,
          connectionId: agent.connectionId, pricing: payAsYouGo, heldPaise: estimate, transferMode: agent.transferMode,
          fixedDestination: agent.transferMode === 'fixed' ? env.fixedPhone : undefined,
          status: 'submitting', recordingConsent: input.recordingConsent,
          webhookHash: digest(webhookToken), toolHash: digest(toolToken),
          nextCheckAt: after(pendingCheck),
        });
      } catch (error) {
        if (error.code === 11000) throw new HttpError(409, 'DUPLICATE_CALL', 'A previous call request is still open.');
        throw error;
      }
      notify();

      const url = new URL('/api/webhooks/sarvam', env.publicOrigin);
      url.searchParams.set('id', call.id);
      url.searchParams.set('key', webhookToken);
      let attemptId;
      try {
        attemptId = await sarvam.outbound(call, {
          webhookUrl: url.toString(), toolToken, storeName: env.SHOPIFY_STORE_NAME, sendLeadVariables: agent.sendLeadVariables,
        });
      } catch (error) {
        if (error instanceof SarvamError && error.kind === 'rejected') {
          const hint = error.status === 422
            ? error.hint ?? 'Sarvam returned no readable validation detail. Verify the saved agent and caller in the Sarvam workspace.'
            : '';
          const failureReason = [`Sarvam rejected submission (HTTP ${error.status}).`, hint].filter(Boolean).join(' ');
          return finish(call, { status: 'failed', failureReason,
            aiSeconds: 0, humanSeconds: 0, costComplete: true }, { contacted: false });
        }
        const unresolved = await Call.findOneAndUpdate({ _id: call.id, status: 'submitting' }, {
          $set: { status: 'unresolved', failureReason: 'Submission could not be confirmed. Review Sarvam before trying again.' },
        }, { returnDocument: 'after' });
        notify();
        return viewCall(unresolved ?? await Call.findById(call.id), true);
      }
      try {
        const accepted = await Call.findOneAndUpdate({ _id: call.id, status: 'submitting' }, {
          $set: { status: 'submitted', attemptId },
        }, { returnDocument: 'after' });
        notify();
        return viewCall(accepted ?? await Call.findById(call.id), true);
      } catch (error) {
        logger.error('Provider accepted but the attempt write failed', { callId: call.id, name: error.name });
        throw new HttpError(503, 'CALL_CHECK_REQUIRED', 'Check Call History before another submission.');
      }
    });
  }

  async function syncLead(call, contacted) {
    if (!call.leadId || call.leadSyncAt) return;
    if (call.optedOut) {
      await Lead.updateOne({ _id: call.leadId }, {
        $set: { status: 'do_not_call', consent: false, consentSource: '', consentAt: null, callbackAt: null },
        $unset: { voiceConsentCheckoutId: 1 },
      });
    } else if (contacted) {
      const update = { lastContactedAt: call.createdAt };
      if (call.callbackAt || call.variables?.disposition === 'callback_requested') {
        Object.assign(update, { status: 'callback_requested', callbackAt: call.callbackAt ?? null });
      }
      else if (call.transferStatus === 'connected') update.status = 'transferred';
      else if (call.interest !== 'unknown') update.status = call.interest;
      await Lead.updateOne({
        _id: call.leadId, archived: false, status: { $nin: ['do_not_call', 'converted'] },
        $or: [{ lastContactedAt: { $lt: call.createdAt } }, { lastContactedAt: absent }],
      }, { $set: update });
    }
    await Call.updateOne({ _id: call._id }, { $set: { leadSyncAt: new Date() } });
  }

  async function finish(call, outcome, { contacted = true, releaseLine = outcome.costComplete } = {}) {
    // Analytics can publish media and forwarding in separate snapshots. Keep evidence already verified.
    if (outcome.status === 'connected') {
      if (call.aiRecording) outcome.aiRecording = true;
      if (call.legs?.length && (!outcome.legs?.length || (call.transferStatus === 'connected' && !outcome.legs.some(leg => leg.status === 'connected')))) {
        Object.assign(outcome, { legs: call.legs, transferStatus: call.transferStatus, humanSeconds: call.humanSeconds });
        if (call.costComplete) outcome.costComplete = true;
      }
      if (call.humanRecording) {
        Object.assign(outcome, { humanRecording: true, transferStatus: 'connected', transferRequested: true });
        if (!outcome.legs?.some(leg => leg.status === 'connected')) {
          outcome.costComplete = false;
          outcome.humanSeconds = undefined;
        }
      }
      if (call.handoffChecked) outcome.handoffChecked = true;
      if (call.transferRequested) outcome.transferRequested = true;
      outcome.aiSeconds ??= call.aiSeconds;
      if (call.costComplete && !outcome.costComplete && !outcome.legs?.length && !outcome.transferRequested) outcome.costComplete = true;
      if (call.optedOut) outcome.optedOut = true;
      if (call.interest !== 'unknown' && outcome.interest === 'unknown') delete outcome.interest;
      if (outcome.variables) outcome.variables = { ...(call.variables ?? {}), ...outcome.variables };
    }
    let assignment = {};
    if (!call.employeeId && outcome.legs?.length) {
      const destination = (outcome.legs.find(leg => leg.status === 'connected') ?? outcome.legs.at(-1)).to;
      if (destination?.startsWith('+')) {
        const employee = await HumanAgent.findOne({ phone: destination });
        if (employee) assignment = { employeeId: employee._id, employeeName: employee.name };
      }
    }
    const costPaise = estimateCallCost(outcome.aiSeconds ?? 0,
      (outcome.legs ?? []).filter(leg => leg.status === 'connected' && leg.seconds != null).map(leg => leg.seconds),
      call.pricing).totalPaise;
    const values = {
      ...outcome, ...assignment, costPaise, finishedAt: call.finishedAt ?? new Date(),
      nextCheckAt: after(outcome.costComplete ? syncRetry : pendingCheck),
    };
    const unset = {};
    if (releaseLine) Object.assign(unset, { activePhone: 1, toolHash: 1 });
    if (outcome.costComplete) unset.pendingWebhook = 1;
    if (outcome.status === 'connected') unset.failureReason = 1;
    if (releaseLine && outcome.optedOut && !call.optedOut) {
      await syncLead({ _id: call._id, leadId: call.leadId, optedOut: true }, contacted);
    }
    const updated = await Call.findOneAndUpdate({ _id: call._id, costComplete: call.costComplete,
      ...(!call.humanRecording && { humanRecording: { $ne: true } }) }, {
      $set: values, ...(Object.keys(unset).length ? { $unset: unset } : {}),
    }, { returnDocument: 'after' });
    if (!updated) return viewCall(await Call.findById(call._id), true);
    if (releaseLine) await humans.release(updated._id);
    if (updated.costComplete) {
      if (updated.leadSyncAt && updated.leadId && updated.transferStatus === 'connected') {
        await Lead.updateOne({ _id: updated.leadId, archived: false, lastContactedAt: updated.createdAt,
          status: { $in: ['new', 'interested', 'not_interested'] } }, { $set: { status: 'transferred' } });
      }
      await syncLead(updated, contacted);
      await scheduleDetails(updated);
    } else if (updated.optedOut) {
      await syncLead(updated, contacted);
    }
    notify();
    return viewCall(updated, true);
  }

  async function scheduleDetails(call) {
    const age = Date.now() - call.createdAt.getTime();
    const incomplete = (call.recordingConsent && !call.aiRecording)
      || (call.transferMode !== 'none' && !call.legs?.length)
      || (call.recordingConsent && call.transferStatus === 'connected' && !call.humanRecording);
    const retry = call.status === 'connected' && incomplete && age < 86_400_000;
    await Call.updateOne({ _id: call._id, costComplete: true }, retry
      ? { $set: { nextCheckAt: after(age < 3_600_000 ? 600_000 : 3_600_000) } } : { $unset: { nextCheckAt: 1 } });
  }

  function reconcile(call, overrideId) {
    if (!call.attemptId && !overrideId && !call.pendingWebhook?.attemptId) return reconcileResult(call);
    if (resultChecks.has(call.id)) return resultChecks.get(call.id);
    const pending = reconcileResult(call, overrideId).finally(() => resultChecks.delete(call.id));
    resultChecks.set(call.id, pending);
    return pending;
  }

  async function reconcileResult(call, overrideId) {
    const id = call.attemptId || overrideId || call.pendingWebhook?.attemptId;
    if (!id) {
      await Call.updateOne({ _id: call._id, status: 'submitting' }, {
        $set: { status: 'unresolved', failureReason: 'Submission could not be confirmed. Review Sarvam before trying again.' },
      });
      return null;
    }
    let attempt = await sarvam.attempt(call, id);
    let interaction;
    if (!attempt && call.attemptId === id) {
      interaction = await sarvam.interaction(call, call.interactionId, id);
      if (interaction) {
        // job_id ties this conversation to the accepted attempt.
        attempt = { ...interaction, attempt_id: id, connectivity_status: 'connected',
          interaction_id: interaction?.interaction_id ?? call.interactionId };
      }
    }
    if (!matchAttempt(call, attempt, call.attemptId) || (call.status === 'connected' && attempt.connectivity_status !== 'connected')) return null;
    if (!call.attemptId) {
      const linked = await Call.findOneAndUpdate({
        _id: call._id, attemptId: absent, costComplete: false,
      }, { $set: { attemptId: id, status: 'submitted' } }, { returnDocument: 'after' }).select('+pendingWebhook');
      if (!linked) return null;
      call = linked;
      notify();
    }
    let interactionId = interactionPattern.test(attempt.interaction_id ?? '') ? attempt.interaction_id : call.interactionId;
    if (call.interactionId && call.interactionId !== interactionId) return null;
    let interactionError;
    if (attempt.connectivity_status === 'connected' && !interaction) {
      try {
        interaction = await sarvam.interaction(call, interactionId, id);
        if (!interactionId && interactionPattern.test(interaction?.interaction_id ?? '')) interactionId = interaction.interaction_id;
      } catch (error) {
        interactionError = error;
      }
    }
    attempt = { ...attempt, interaction_id: interactionId };
    let result = outcomeFromProvider(call, attempt, interaction);
    if (result?.status === 'connected' && call.transferMode !== 'none' && !result.legs?.length
      && (!call.finishedAt || Date.now() - call.finishedAt.getTime() < 150_000)) {
      result.costComplete = false;
    }
    const releaseLine = providerCallEnded(call, attempt, interaction, result);
    if (releaseLine && result && attempt.agent_variables?.disposition === 'do_not_call') result.optedOut = true;
    if (releaseLine && call.activePhone && !result) {
      // Older records can already have a connected result while retaining their phone lock.
      if (attempt.agent_variables?.disposition === 'do_not_call') {
        await syncLead({ _id: call._id, leadId: call.leadId, leadSyncAt: call.leadSyncAt, optedOut: true });
      }
      await Call.updateOne({ _id: call._id }, { $unset: { activePhone: 1, toolHash: 1 } });
      await humans.release(call._id);
      notify();
    }
    // A missing conversation cannot change previously settled billing or forwarding.
    if (call.costComplete && !interaction && result) {
      const fields = {};
      if (result.interactionId && !call.interactionId) fields.interactionId = result.interactionId;
      if (result.aiRecording && !call.aiRecording) fields.aiRecording = true;
      if (result.transferRequested && !call.transferRequested) Object.assign(fields, { transferRequested: true, transferStatus: 'requested' });
      if (Object.keys(fields).length) {
        await Call.updateOne({ _id: call.id, transferStatus: call.transferStatus }, { $set: fields });
        notify();
      }
      result = null;
    }
    const updated = result && await finish(call, result, { releaseLine });
    if (interactionError) throw interactionError;
    return updated || viewCall(await Call.findById(call.id), true);
  }

  async function receiveWebhook(params, payload) {
    const call = await Call.findOne({ _id: params.id, mode: 'live' }).select('+webhookHash +pendingWebhook');
    if (!call || !matchesDigest(params.key, call.webhookHash)) throw new HttpError(401, 'INVALID_WEBHOOK', 'Invalid callback credentials.');
    if (payload.app_id !== call.appId || payload.app_version !== call.appVersion || payload.channel_info.channel_type !== 'v2v'
      || payload.channel_info.agent_phone_number !== call.callerPhone
      || (payload.webhook_config?.metadata?.call_id && payload.webhook_config.metadata.call_id !== call.id)
      || (call.attemptId && call.attemptId !== payload.attempt_id)) {
      throw new HttpError(409, 'CALL_MISMATCH', 'Callback does not match the call.');
    }
    if (call.costComplete || call.pendingWebhook?.attemptId === payload.attempt_id) return;
    await Call.updateOne({
      _id: call.id, costComplete: false,
      $or: [{ attemptId: payload.attempt_id }, { attemptId: absent, pendingWebhook: absent }],
    }, { $set: {
      pendingWebhook: {
        attemptId: payload.attempt_id, interactionId: payload.interaction_id,
      },
      nextCheckAt: new Date(),
    } });
  }

  async function tick() {
    if (ticking) return;
    ticking = true;
    try {
      const due = await Call.find({ mode: 'live', nextCheckAt: { $lte: new Date() } })
        .select('+pendingWebhook').sort({ nextCheckAt: 1 }).limit(8);
      for (const call of due) {
        try {
          // Avoid touching a provider submission while its original HTTP request is still running.
          if (call.status === 'submitting' && Date.now() - call.createdAt.getTime() < 15_000) continue;
          await Call.updateOne({ _id: call.id, nextCheckAt: call.nextCheckAt }, { $set: { nextCheckAt: after(pendingCheck) } });
          if (call.costComplete) {
            await humans.release(call.id);
            await syncLead(call, Boolean(call.attemptId));
            await scheduleDetails(call);
            if (call.status === 'connected' && call.attemptId) await reconcile(call);
            notify();
          } else {
            await reconcile(call);
          }
        } catch (error) {
          if (error.retryMs) {
            const retryAt = after(error.retryMs);
            await Call.updateMany({ mode: 'live', nextCheckAt: { $lt: retryAt } }, { $set: { nextCheckAt: retryAt } });
            break;
          }
          logger.warn('Call reconciliation deferred', { callId: call.id, name: error.name, status: error.status });
        }
      }
    } finally {
      ticking = false;
    }
  }

  async function attachAttempt(id, attemptId) {
    return serial(async () => {
      const call = await Call.findOne({ _id: id, mode: 'live', costComplete: false }).select('+pendingWebhook');
      if (!call || call.attemptId || call.status !== 'unresolved') throw new HttpError(409, 'ATTEMPT_NOT_NEEDED', 'This call does not need a manual attempt ID.');
      await reconcile(call, attemptId);
      const current = await Call.findById(id);
      if (current.attemptId !== attemptId) throw new HttpError(422, 'ATTEMPT_UNVERIFIED', 'Sarvam Analytics could not match that attempt to this call.');
      notify();
      return viewCall(current, true);
    });
  }

  async function refreshResult(id) {
    const call = await Call.findOne({ _id: id, mode: 'live' }).select('+pendingWebhook');
    if (!call) throw new HttpError(404, 'CALL_NOT_FOUND', 'Call not found.');
    try {
      if (call.costComplete && call.status !== 'connected') return viewCall(call, true);
      if (!call.attemptId) throw new HttpError(409, 'ATTEMPT_REQUIRED', 'This call needs a Sarvam attempt ID.');
      const refreshed = await reconcile(call);
      if (!refreshed) throw new HttpError(409, 'RESULT_NOT_AVAILABLE', 'Sarvam has not returned a matching completed result for this call yet.');
      return refreshed;
    } catch (error) {
      if (!(error instanceof SarvamError)) throw error;
      if (error.status === 429) throw new HttpError(429, 'SARVAM_RATE_LIMITED', 'Sarvam is limiting result checks. Try again shortly.');
      if (error.status === 401 || error.status === 403) {
        throw new HttpError(502, 'SARVAM_ANALYTICS_ACCESS', 'Sarvam refused the Analytics request. Verify the workspace key and agent access.');
      }
      throw new HttpError(502, 'SARVAM_ANALYTICS_ERROR', error.status
        ? `Sarvam Analytics returned HTTP ${error.status}. Try refreshing the result shortly.`
        : 'Sarvam Analytics is temporarily unreachable. Try refreshing the result shortly.');
    }
  }

  async function releaseNumber(id, userId) {
    return serial(async () => {
      const updated = await Call.findOneAndUpdate({
        _id: id, mode: 'live', activePhone: { $exists: true },
        status: { $in: ['submitted', 'unresolved', 'connected'] },
      }, {
        $set: { numberReleasedAt: new Date(), numberReleasedBy: userId },
        $unset: { activePhone: 1, toolHash: 1 },
      }, { returnDocument: 'after' });
      if (updated) {
        await humans.release(updated._id);
        notify();
        return viewCall(updated, true);
      }
      const current = await Call.findOne({ _id: id, mode: 'live' });
      if (!current) throw new HttpError(404, 'CALL_NOT_FOUND', 'Call not found.');
      if (current.activePhone) throw new HttpError(409, 'CALL_STILL_SUBMITTING', 'Wait for the call submission to finish before releasing the number.');
      if (current.numberReleasedAt) await humans.release(current._id);
      return viewCall(current, true);
    });
  }

  return { serial, submit, tick, receiveWebhook, attachAttempt, refreshResult, releaseNumber };
}

const outcomes = new Set(['connected', 'no_answer', 'busy', 'failed']);
const isoWithOffset = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/;
export const interactionPattern = /^\d{8}\/[a-zA-Z0-9_:-]{1,180}$/;
const validDuration = value => Number.isFinite(value) && value >= 0 && value <= 86_400;
const hasEndTimestamp = value => typeof value === 'string' && Number.isFinite(Date.parse(value));

export function matchAttempt(call, attempt, knownId) {
  if (!attempt || !outcomes.has(attempt.connectivity_status)) return false;
  if ((attempt.channel_direction && attempt.channel_direction !== 'outbound')
    || (attempt.channel_type && attempt.channel_type !== 'v2v')
    || (attempt.user_contact && attempt.user_contact !== call.phone)
    || (attempt.bot_contact_identifier && attempt.bot_contact_identifier !== call.callerPhone)
    || (attempt.app_version != null && attempt.app_version !== call.appVersion)) return false;
  if (knownId) return attempt.attempt_id === knownId;
  const timestamp = attempt.attempted_at;
  const dialTs = typeof timestamp === 'string' && Date.parse(isoWithOffset.test(timestamp) ? timestamp : `${timestamp}Z`);
  return attempt.channel_direction === 'outbound' && attempt.user_contact === call.phone
    && attempt.bot_contact_identifier === call.callerPhone && attempt.app_version === call.appVersion
    && Number.isFinite(dialTs) && Math.abs(dialTs - new Date(call.createdAt).getTime()) <= 5 * 60_000;
}

function crmVariables(raw, now) {
  const data = raw && typeof raw === 'object' ? raw : {};
  const allowed = ['disposition', 'callback_at', 'handoff_requested', 'checkout_blocker', 'customer_requirement', 'summary'];
  const variables = Object.fromEntries(allowed.flatMap(key => {
    const value = data[key];
    return typeof value === 'boolean' || typeof value === 'string' ? [[key, typeof value === 'string' ? value.slice(0, 600) : value]] : [];
  }));
  const disposition = variables.disposition;
  const interest = ['interested', 'not_interested'].includes(disposition) ? disposition : 'unknown';
  const timestamp = typeof variables.callback_at === 'string' && isoWithOffset.test(variables.callback_at)
    ? Date.parse(variables.callback_at) : NaN;
  const callbackAt = disposition === 'callback_requested' && timestamp > now && timestamp < now.getTime() + 365 * 86_400_000
    ? new Date(timestamp) : undefined;
  return {
    variables, interest, callbackAt, optedOut: disposition === 'do_not_call',
    transferRequested: variables.handoff_requested === true || variables.handoff_requested === 'true',
  };
}

export function outcomeFromProvider(call, attempt, interaction, now = new Date()) {
  const status = attempt.connectivity_status;
  const failureReason = status !== 'connected' && typeof attempt.failure_reason === 'string'
    && attempt.failure_reason !== 'NO_FAILURE_REASON' ? attempt.failure_reason.slice(0, 500) : undefined;
  if (status !== 'connected') {
    return { status, failureReason, aiSeconds: 0, humanSeconds: 0, costComplete: true };
  }
  const interactionId = interactionPattern.test(attempt.interaction_id ?? '') ? attempt.interaction_id : undefined;
  const transferReported = [attempt.ended_by, interaction?.ended_by].includes('CALL_TRANSFER');
  if (!interactionId || !interaction || interaction.interaction_id !== interactionId) {
    // Analytics can publish the completed attempt before serving the conversation.
    if (!hasEndTimestamp(attempt.end_datetime) && call.status !== 'connected') return null;
    return {
      status,
      interactionId,
      aiRecording: Boolean(attempt.audio_url),
      aiSeconds: validDuration(attempt.duration_in_seconds) ? attempt.duration_in_seconds : undefined,
      ...(transferReported && { transferRequested: true, transferStatus: 'requested' }),
      ...(attempt.agent_variables?.disposition === 'do_not_call' ? { optedOut: true } : {}),
      costComplete: false,
    };
  }
  const extracted = crmVariables(interaction.agent_variables ?? attempt.agent_variables, now);

  const validLegs = Array.isArray(interaction.forwarded_calls);
  const forwarded = validLegs ? interaction.forwarded_calls : [];
  const legs = forwarded.filter(leg => outcomes.has(leg?.status)).map(leg => ({
    status: leg.status,
    to: typeof leg.forwarded_to?.value === 'string' ? leg.forwarded_to.value.slice(0, 200) : undefined,
    seconds: validDuration(leg.duration_in_seconds) ? leg.duration_in_seconds : undefined,
    hasRecording: leg.has_recording === true,
    transferId: typeof leg.transfer_id === 'string' ? leg.transfer_id.slice(0, 200) : undefined,
  }));

  const joined = legs.filter(leg => leg.status === 'connected');
  const humanSeconds = joined.every(leg => leg.seconds != null)
    ? joined.reduce((total, leg) => total + leg.seconds, 0) : undefined;
  const aiSeconds = [interaction.duration_in_seconds, attempt.duration_in_seconds]
    .find(validDuration);
  const costComplete = aiSeconds != null && humanSeconds != null && (validLegs || call.transferMode === 'none')
    && legs.length === forwarded.length && (!transferReported || legs.length > 0);
  return {
    status, interactionId, aiSeconds, humanSeconds, legs, handoffChecked: validLegs && legs.length === forwarded.length, ...extracted,
    transferRequested: call.transferRequested || extracted.transferRequested || legs.length > 0 || transferReported,
    transferStatus: joined.length ? 'connected' : legs.at(-1)?.status ?? (call.transferStatus === 'unavailable'
      ? 'unavailable' : (call.transferRequested || extracted.transferRequested || transferReported) ? 'requested' : 'none'),
    // When duration is still missing, preserve reservations and fetch Analytics again.
    costComplete,
    aiRecording: Boolean(interaction.audio_url || attempt.audio_url),
    humanRecording: joined.some(leg => leg.hasRecording),
  };
}

export function providerCallEnded(call, attempt, interaction, outcome) {
  if (outcome?.costComplete) return true;
  if (attempt.connectivity_status !== 'connected'
    || ![attempt.end_datetime, interaction?.end_datetime].some(hasEndTimestamp)) return false;
  // The AI leg can end while the forwarded phone call is still active.
  const transfer = call.transferRequested || outcome?.transferRequested || ['reserved', 'requested', 'connected'].includes(call.transferStatus)
    || attempt.ended_by === 'CALL_TRANSFER' || interaction?.ended_by === 'CALL_TRANSFER'
    || attempt.agent_variables?.handoff_requested === true || attempt.agent_variables?.handoff_requested === 'true'
    || interaction?.forwarded_calls?.length > 0;
  if (transfer) return false;
  return call.transferMode === 'none' || Array.isArray(interaction?.forwarded_calls)
    || attempt.ended_by === 'USER_ENDS' || interaction?.ended_by === 'USER_ENDS';
}

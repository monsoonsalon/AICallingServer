export const payAsYouGo = Object.freeze({ agentPaise: 350, telephonyPaise: 20, forwardingPaise: 40 });
export const gstPercent = 18;

export const gstOnPaise = subtotalPaise => Math.round(subtotalPaise * gstPercent / 100);

export function estimateCallCost(aiSeconds, forwardedLegs = [], pricing = payAsYouGo) {
  const pulses = (seconds, interval) => {
    if (!Number.isFinite(seconds) || seconds < 0) throw new RangeError('Call duration must be a non-negative number');
    return Math.ceil(seconds / interval);
  };
  const agentPaise = pulses(aiSeconds, 60) * pricing.agentPaise;
  const telephonyPaise = pulses(aiSeconds, 30) * pricing.telephonyPaise;
  const forwardingPaise = forwardedLegs.reduce((total, seconds) => total + pulses(seconds, 30) * pricing.forwardingPaise, 0);
  return { agentPaise, telephonyPaise, forwardingPaise, totalPaise: agentPaise + telephonyPaise + forwardingPaise };
}

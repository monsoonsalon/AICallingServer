import test from 'node:test';
import assert from 'node:assert/strict';
import { checkCapacity, checkDialPolicy } from '../utils/policy.js';
import { estimateCallCost, gstOnPaise } from '../utils/billing.js';
import { makeSarvam } from '../providers/sarvam/service.js';
import { outcomeFromProvider } from '../providers/sarvam/result.js';

test('outbound request preserves the configured greeting and correlates its callback', async () => {
  const sarvam = makeSarvam({}, { request: async request => {
    assert.equal(request.method, 'POST');
    assert.equal(request.data.app_config.app_version, 2);
    assert.equal(request.data.app_config.agent_variables, undefined);
    assert.equal(request.data.webhook_config.metadata.call_id, 'local-id');
    return { data: { attempt_id:'attempt' } };
  } });
  assert.equal(await sarvam.outbound({ _id:'local-id', appVersion:2 }, {}), 'attempt');
});

test('ambiguous outbound submissions are never replayed by the provider adapter', async () => {
  let submissions = 0;
  const sarvam = makeSarvam({}, { request: async () => { submissions++; throw Error('timeout'); } });
  await assert.rejects(sarvam.outbound({}, {}), { kind:'unresolved' });
  assert.equal(submissions, 1);
});

test('completed analytics distinguish interest and verified human legs', () => {
  const attempt = { connectivity_status:'connected', interaction_id:'20261217/offline' };
  const interaction = { interaction_id:attempt.interaction_id, duration_in_seconds:42, forwarded_calls:[] };
  for (const disposition of ['interested','not_interested']) {
    const result = outcomeFromProvider({}, attempt, { ...interaction, agent_variables:{ disposition, handoff_requested:true } });
    assert.equal(result.interest, disposition);
    assert.equal(result.transferStatus, 'requested');
    assert.equal(result.humanRecording, false);
  }
  const joined = outcomeFromProvider({}, attempt, { ...interaction, forwarded_calls:[{ status:'connected', duration_in_seconds:31, has_recording:true }] });
  assert.equal(joined.transferStatus, 'connected');
  assert.equal(joined.humanRecording, true);
  assert.equal(joined.humanSeconds, 31);
});

test('billing rounds AI, telephony and each forwarding leg before GST', () => {
  const parts = estimateCallCost(61, [1,31]);
  assert.deepEqual(parts, { agentPaise:700, telephonyPaise:60, forwardingPaise:120, totalPaise:880 });
  assert.equal(gstOnPaise(parts.totalPaise),158);
});

test('dial policy checks consent, opt-outs, approved caller, hours and pause', () => {
  const input = { settings:{approvedCompliance:true}, agent:{active:true, managedApproved:true}, lead:{consent:true}, now:new Date('2026-12-17T05:30:00Z') };
  checkDialPolicy(input);
  for (const [override, code] of [
    [{lead:{}}, 'NO_CONSENT'], [{lead:{dnd:true}}, 'SUPPRESSED'], [{settings:{stopCalls:true}}, 'CALLS_PAUSED'],
    [{agent:{active:true}}, 'LIVE_RESTRICTED'], [{now:new Date('2026-12-17T18:30:00Z')}, 'CALLING_HOURS'],
  ]) assert.throws(() => checkDialPolicy({...input, ...override}), {code});
});

test('capacity includes active reservations and permits the exact budget boundary', () => {
  const input = {active:1, spent:500, reserved:250, estimate:250, settings:{maxConcurrent:2, dailyBudgetPaise:1000}};
  checkCapacity(input);
  assert.throws(() => checkCapacity({...input, active:2}), {code:'AT_CAPACITY'});
  assert.throws(() => checkCapacity({...input, estimate:251}), {code:'BUDGET_LIMIT'});
});

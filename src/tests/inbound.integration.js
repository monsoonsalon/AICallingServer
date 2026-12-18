import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { Call, Lead, Agent } from '../models/index.js';
import { makeInboundWebhook } from '../services/inbound.js';
import { makeBatchService } from '../services/batches.js';
import { CallBatch } from '../models/index.js';

test('signed inbound completion saves the recording permission and cost once across repeat delivery', async t => {
  let saved;
  let notified = 0;
  t.mock.method(Call, 'exists', async () => Boolean(saved));
  t.mock.method(Call, 'updateOne', async (_filter, update) => { saved = update.$setOnInsert; return { upsertedCount:1 }; });
  for (const model of [Lead, Agent]) t.mock.method(model, 'findOne', () => ({select:() => ({lean:async () => null})}));
  const secret = 'offline-example';
  const sent = String(Math.floor(Date.now()/1000));
  const body = Buffer.from(JSON.stringify({app_id:'offline',app_version:2,deployment_id:'line',interaction_id:'20261217/test',
    user_phone_number:'+12025550101',agent_phone_number:'+12025550102',duration:45}));
  const signature = createHmac('sha256',secret).update(sent+'.').update(body).digest('hex');
  const req = { body, get:key => key === 'Sarvam-Timestamp' ? sent : 'sha256='+signature };
  const handler = makeInboundWebhook({ SARVAM_INBOUND_WEBHOOK_SECRET:secret,SARVAM_INBOUND_RECORDING_PLAYBACK:true }, () => notified++);
  const res = { sendStatus:status => assert.equal(status,204) };
  await handler(req,res);
  await handler(req,res);
  assert.equal(notified,1);
  assert.equal(saved.costPaise,390);
  assert.equal(saved.direction,'inbound');
  assert.equal(saved.recordingConsent,true);
  await assert.rejects(handler({...req,body:Buffer.from('{}')},res), {code:'INVALID_SIGNATURE'});
});

test('bulk worker resumes from an existing request without submitting a second call', async t => {
  const batch = {items:[{requestId:'existing'}], cursor:0, status:'running', save:async () => {}};
  t.mock.method(CallBatch,'findOne', async () => batch);
  t.mock.method(Call,'findOne', () => ({select:() => ({lean:async () => ({_id:'call',attemptId:'attempt'})})}));
  let submitted = false;
  await makeBatchService({}, {submit:async () => {submitted=true;}}, () => {}).tick();
  assert.equal(submitted,false);
  assert.equal(batch.items[0].result,'requested');
  assert.equal(batch.status,'finished');
});

test('three concurrent handoffs share one available employee until released', async t => {
  const { HumanAgent } = await import('../models/index.js');
  const { makeHumanService } = await import('../services/humans.js');
  const service = makeHumanService({notify() {}});
  const employee = { _id:'employee', phone:'+12025550101' };
  let heldFor;
  t.mock.method(Call, 'updateOne', async () => ({matchedCount:1}));
  t.mock.method(HumanAgent, 'findOne', async filter => heldFor === filter.heldFor ? employee : null);
  t.mock.method(HumanAgent, 'findOneAndUpdate', async (filter, update) => {
    assert.deepEqual(filter.heldFor, {$exists:false});
    assert.equal(filter.availability, 'available');
    if (heldFor) return null;
    heldFor = update.$set.heldFor;
    return employee;
  });
  t.mock.method(HumanAgent, 'updateOne', async filter => { if (heldFor === filter.heldFor) heldFor = undefined; });
  const reserve = id => service.reserve({_id:id, transferMode:'dynamic'}, '20261218/'+id);
  const results = await Promise.all(['one','two','three'].map(reserve));
  assert.equal(results.filter(Boolean).length,1);
  await service.release(heldFor);
  assert.equal(await reserve('four'), employee);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { makeCallsController } from '../controllers/calls.js';
import { makeHumanService } from '../services/humans.js';
import { Call } from '../models/index.js';

test('assignment editor preview requires bearer auth and the exact opt-in header', async t => {
  const token = 'test-assignment-secret';
  const lookup = t.mock.method(Call, 'findOne', () => assert.fail('Unexpected call lookup'));
  const humans = makeHumanService({ notify: () => assert.fail('Unexpected assignment update') });
  const { assign } = makeCallsController({ SARVAM_TOOL_TOKEN: token }, { humans });
  const res = { json: value => value };
  const preview = (header, authorization) => assign({
    body: { interaction_id: null },
    get: key => ({ authorization, 'x-calldesk-dry-run': header })[key],
  }, res);

  assert.deepEqual(await preview('true', 'Bearer ' + token), { available: false, transfer_phone: '' });
  for (const authorization of [undefined, 'Bearer wrong-token']) {
    await assert.rejects(preview('true', authorization), { status: 401 });
  }
  for (const header of [undefined, 'false', 'TRUE']) {
    await assert.rejects(preview(header, 'Bearer ' + token), { code: 'VALIDATION_FAILED' });
  }
  assert.equal(lookup.mock.callCount(), 0);
});

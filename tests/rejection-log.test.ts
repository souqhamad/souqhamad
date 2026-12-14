import assert from 'node:assert/strict';
import test from 'node:test';
import { observeRejection } from '@/lib/api/rejection-log';

test('rejection diagnostics preserve the response and emit only an allowlisted reason', async t => {
  const messages: string[] = [];
  const original = console.info;
  t.after(() => { console.info = original; });
  console.info = message => { messages.push(String(message)); };
  const response = Response.json({
    error: 'evidence_protected', message: 'private email@example.test',
    targetId: 'sensitive-record', phone: '+966500000000',
  }, { status: 409 });
  const returned = await observeRejection('report_delete', response);
  assert.equal(returned, response);
  assert.deepEqual(await returned.json(), {
    error: 'evidence_protected', message: 'private email@example.test',
    targetId: 'sensitive-record', phone: '+966500000000',
  });
  assert.deepEqual(messages, ['[operation_rejected] operation=report_delete status=409 reason=evidence_protected']);
  assert.equal(messages.some(message => /email@example|sensitive-record|\+966/.test(message)), false);
});

test('unknown rejection text, successful responses, and unrelated status codes stay out of logs', async t => {
  const messages: string[] = [];
  const original = console.info;
  t.after(() => { console.info = original; });
  console.info = message => { messages.push(String(message)); };
  await observeRejection('phone_verification', Response.json({
    error: 'private_customer_field', message: 'do not log this',
  }, { status: 409 }));
  await observeRejection('phone_verification', Response.json({}, { status: 200 }));
  await observeRejection('phone_verification', Response.json({}, { status: 400 }));
  assert.deepEqual(messages, ['[operation_rejected] operation=phone_verification status=409 reason=unclassified']);
});

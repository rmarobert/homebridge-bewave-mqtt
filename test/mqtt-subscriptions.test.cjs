const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { test } = require('node:test');
const { subscribeWithSuback, shouldRetrySubscription } = require('../homebridge-ui/mqtt-subscriptions.cjs');

const filters = ['status/one', 'status/two'];

function simulate(codes, error, cmd = 'suback') {
  const client = new EventEmitter();
  client.subscribe = (topics, options, done) => {
    assert.equal(options.qos, 0);
    const packet = codes ? { cmd, messageId: 42, granted: codes } : undefined;
    done(error, topics.map(topic => ({ topic, qos: 0 })), packet);
  };
  let result;
  subscribeWithSuback(client, filters, err => { result = err; });
  assert.equal(client.listenerCount('close'), 0);
  assert.equal(client.listenerCount('packetsend'), 0);
  assert.equal(client.listenerCount('packetreceive'), 0);
  return result;
}

test('successful raw reason codes allow both subscriptions', () => {
  assert.equal(simulate([0, 0], null), null);
});

test('authorization refusal reports only the affected filter and stops retries', () => {
  const error = simulate([0, 0x87], new Error('Subscribe error: Not authorized'));
  assert.match(error.message, /status\/two: 0x87/);
  assert.doesNotMatch(error.message, /status\/one/);
  assert.equal(shouldRetrySubscription(error, 1), false);
});

test('generic refusals are visible and retries are bounded', () => {
  const error = simulate([0x80, 0x80], new Error('Subscribe error: Unspecified error'));
  assert.match(error.message, /status\/one: 0x80/);
  assert.match(error.message, /status\/two: 0x80/);
  assert.equal(shouldRetrySubscription(error, 1), true);
  assert.equal(shouldRetrySubscription(error, 3), false);
});

test('an unrelated or incomplete SUBACK cannot validate an abonnement', () => {
  assert.match(simulate([0, 0], null, 'unsuback').message, /ontbrekende of onvolledige SUBACK/);
  assert.match(simulate([0], null).message, /ontbrekende of onvolledige SUBACK/);
});

test('transport errors remain retryable and are reported unchanged', () => {
  const error = new Error('Connection closed');
  assert.equal(simulate(undefined, error), error);
  assert.equal(shouldRetrySubscription(error, 10), true);
});

test('connection close completes once and cleans up the listener and timer', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const client = new EventEmitter();
  let callbackCount = 0;
  let mqttCallback;
  client.subscribe = (_topics, _options, callback) => { mqttCallback = callback; };
  subscribeWithSuback(client, filters, error => {
    assert.match(error.message, /verbinding gesloten/);
    callbackCount++;
  });
  client.emit('close');
  mqttCallback(null);
  t.mock.timers.tick(5000);
  assert.equal(callbackCount, 1);
  assert.equal(client.listenerCount('close'), 0);
});

test('an absent SUBACK times out once and a late callback is ignored', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const client = new EventEmitter();
  const results = [];
  let mqttCallback;
  client.subscribe = (_topics, _options, callback) => { mqttCallback = callback; };
  subscribeWithSuback(client, filters, error => results.push(error));
  t.mock.timers.tick(3999);
  assert.equal(results.length, 0);
  t.mock.timers.tick(1);
  assert.equal(results[0].subackTimedOut, true);
  assert.equal(client.listenerCount('close'), 0);
  mqttCallback(null, [], { cmd: 'suback', messageId: 42, granted: [0, 0] });
  assert.equal(results.length, 1);
});

test('concurrent identical filters keep their own results with reversed ACK order', () => {
  const client = new EventEmitter();
  const callbacks = [];
  const results = [];
  client.subscribe = (_topics, _options, callback) => callbacks.push(callback);
  subscribeWithSuback(client, filters, error => results.push(['first', error]));
  subscribeWithSuback(client, filters, error => results.push(['second', error]));
  callbacks[1](null, [], { cmd: 'suback', messageId: 2, granted: [0, 0] });
  callbacks[0](new Error('Rejected'), [], { cmd: 'suback', messageId: 1, granted: [0, 0x87] });
  assert.deepEqual(results.map(([label, error]) => [label, error?.permanent ?? false]), [
    ['second', false], ['first', true],
  ]);
  assert.equal(client.listenerCount('close'), 0);
});

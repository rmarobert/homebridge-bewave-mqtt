'use strict';

const reasonLabels = new Map([
  [0x80, 'broker weigert abonnement zonder nadere reden'],
  [0x83, 'implementatiespecifieke fout'],
  [0x87, 'geen leesrecht voor dit topic'],
  [0x8f, 'ongeldig topicfilter'],
  [0x91, 'pakket-ID al in gebruik'],
  [0x97, 'quotum bereikt'],
  [0x9e, 'gedeelde abonnementen niet ondersteund'],
  [0xa1, 'abonnements-ID niet ondersteund'],
  [0xa2, 'wildcard niet ondersteund'],
]);

const permanent = new Set([0x87, 0x8f, 0x9e, 0xa1, 0xa2]);
const maxGenericAttempts = 3;
const subackTimeoutMs = 4000;

function shouldRetrySubscription(error, attempt) {
  return !error.permanent && (!error.brokerRejected || attempt < maxGenericAttempts);
}

function subscribeWithSuback(client, filters, callback) {
  const requested = [...filters];
  let completed = false;

  function complete(transportError, _requestedGrants, packet) {
    if (completed) return;
    completed = true;
    clearTimeout(deadline);
    client.removeListener('close', onClose);

    // MQTT.js correlates this raw third argument with this request's packet ID.
    const codes = packet?.cmd === 'suback' ? packet.granted : undefined;
    if (codes && codes.length === requested.length) {
      const rejected = codes.flatMap((code, index) => {
        if (code === 0 || code === 1 || code === 2) return [];
        const description = reasonLabels.get(code) ?? 'onverwachte SUBACK-code';
        return [`${requested[index]}: 0x${code.toString(16).padStart(2, '0')} (${description})`];
      });
      if (rejected.length) {
        callback(Object.assign(new Error(`MQTT-abonnement geweigerd: ${rejected.join('; ')}`), {
          permanent: codes.some(code => permanent.has(code)),
          brokerRejected: true,
        }));
        return;
      }
    } else if (!transportError || codes) {
      callback(Object.assign(new Error('MQTT-abonnement niet bevestigd: ontbrekende of onvolledige SUBACK'), {
        brokerRejected: true,
      }));
      return;
    }
    callback(transportError ?? null);
  }

  function onClose() {
    complete(new Error('MQTT-verbinding gesloten vóór bevestiging van het abonnement'));
  }

  const deadline = setTimeout(() => {
    complete(Object.assign(new Error('MQTT-abonnement niet bevestigd: geen SUBACK binnen 4 seconden'), {
      subackTimedOut: true,
    }));
  }, subackTimeoutMs);

  client.once('close', onClose);
  try {
    client.subscribe(requested, { qos: 0 }, complete);
  } catch (error) {
    if (completed) throw error;
    complete(error);
  }
}

module.exports = { shouldRetrySubscription, subscribeWithSuback };

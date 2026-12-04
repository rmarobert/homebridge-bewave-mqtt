import {
  API,
  DynamicPlatformPlugin,
  Logger,
  PlatformAccessory,
  PlatformConfig,
} from 'homebridge';

import mqtt, { MqttClient } from 'mqtt';

const { shouldRetrySubscription, subscribeWithSuback } = require('./homebridge-ui/mqtt-subscriptions.cjs') as {
  shouldRetrySubscription(error: Error, attempt: number): boolean;
  subscribeWithSuback(client: MqttClient, filters: string[], callback: (error: (Error & { subackTimedOut?: boolean }) | null) => void): void;
};
import { HubMonitor } from './hub-monitor';
import { publishCommand } from './publish-command';
import { TroubleMonitor } from './trouble-monitor';

// ================================
// Importeer alle devices 
// ================================

import { setupAsw210Accessory } from './accessories/asw210';
import { setupAdc200Accessory } from './accessories/adc200';
import { setupApd200Accessory } from './accessories/apd200';
import { setupApcam200Accessory } from './accessories/apcam200';
import { setupAtph200Accessory } from './accessories/atph200';
import { setupAxd200lAccessory } from './accessories/axd200l';
import { setupAxd200Accessory } from './accessories/axd200';
import { setupSlimPirLunaAccessory } from './accessories/slimpirluna';
import { setupArt210Accessory } from './accessories/art210';
import { setupAcmd200Accessory } from './accessories/acmd200';
import { setupAsw200eAccessory } from './accessories/asw200e';
import { setupAsd200Accessory } from './accessories/asd200';
import { setupVirtualOutputAccessory } from './accessories/virtualoutput';
import { setupVirtualIpAccessory } from './accessories/virtualip';
import { updateDeviceInformation } from './accessories/deviceinfo';
import { setupGenericSensorAccessory } from './accessories/generic-sensor';
import { setupShutterAccessory } from './accessories/shutter';
import { setupLightingAccessory } from './accessories/lighting';

// ================================
// Importeer de scenes
// ================================

import { setupSceneAccessory } from './accessories/scene';

// ================================
// Importeer de beveiligingsmodi
// ================================

import { BeWaveAlarm } from './accessories/alarm';
import type { AlarmConfig } from './accessories/alarm';

interface BeWaveConfig extends PlatformConfig {
  brokerUrl?: string;
  username?: string;
  password?: string;
  statusPrefix?: string;
  commandPrefix?: string;
  devices?: Array<{
    id: number;
    name?: string;
    enabled?: boolean;
  }>;
  alarm?: AlarmConfig;
}

export class BeWaveMqttPlatform implements DynamicPlatformPlugin {
  public readonly accessories: PlatformAccessory[] = [];
  public mqttClient?: MqttClient;
  public readonly discoveredDevices = new Set<string>();
  public readonly deviceAccessories = new Map<string, PlatformAccessory>();
  public readonly boundDevices = new Set<string>();
  // Colour handlers may be bound after the first (possibly partial) state frame.
  public readonly boundColorDevices = new Set<string>();
  public readonly sceneAccessories = new Map<string, PlatformAccessory>();
  public readonly boundScenes = new Set<string>();
  public readonly alarm = new BeWaveAlarm(this);
  public readonly troubleMonitor = new TroubleMonitor(this);
  private mqttSession = 0;
  private subscriptionRetry?: ReturnType<typeof setTimeout>;
  public readonly hubMonitor = new HubMonitor(
    () => this.requestSync(),
    online => {
      if (!online) {
        this.log.warn('BE WAVE centrale niet bereikbaar; alarmstatus ongeldig');
        this.alarm.invalidateStatus();
        this.troubleMonitor.reset();
      } else {
        this.log.info('BE WAVE centrale bereikbaar');
        this.alarm.refreshStatus();
        this.troubleMonitor.refreshFaults();
      }
    },
  );

  constructor(
    public readonly log: Logger,
    public readonly config: BeWaveConfig,
    public readonly api: API,
  ) {
    this.api.on('didFinishLaunching', () => {
      this.log.info('BE WAVE MQTT platform gestart');
      this.restoreCachedAccessories();
      this.connectMqtt();
    });
    this.api.on('shutdown', () => {
      this.mqttSession++;
      this.clearSubscriptionRetry();
      this.hubMonitor.stop();
      this.mqttClient?.end(true);
    });
  }

  public async sendCommand(
    topic: string,
    payload: Record<string, unknown>,
  ): Promise<void> {
    if (!this.hubMonitor.online) {
      throw new this.api.hap.HapStatusError(-70402);
    }
    try {
      await publishCommand(this.mqttClient, topic, payload);
    } catch (error) {
      this.log.error(`MQTT commando mislukt: ${String(error)}`);
      throw new this.api.hap.HapStatusError(-70402);
    }
  }

  private requestSync(): void {
    const topic = `${this.config.commandPrefix || 'bewave/command'}/system/rx`;
    void publishCommand(this.mqttClient, topic, { action: 'SYNC' })
      .catch(error => {
        this.log.error(`SYNC mislukt: ${String(error)}`);
      });
  }

configureAccessory(accessory: PlatformAccessory): void {
  this.log.info(`Cached accessoire gevonden: ${accessory.displayName}`);
  this.accessories.push(accessory);

if (accessory.context.bewaveAlarm) {
  if (this.config.alarm?.enabled) {
    this.alarm.restore(accessory);
  }
  return;
}

  const index = accessory.context.deviceIndex;

  if (index !== undefined) {
    this.deviceAccessories.set(String(index), accessory);
  }
}

private restoreCachedAccessories(): void {
  for (const accessory of this.accessories) {
    const index = String(accessory.context.deviceIndex ?? '');
    const type = String(accessory.context.deviceType ?? '');

    if (!index) {
      continue;
    }

    // Gebruik de ingestelde HomeKit-naam uit de configuratie.

    const configuredDevice = this.config.devices?.find(
      device => String(device.id) === index,
    );

    const configuredName = configuredDevice?.name?.trim();

    if (configuredName && configuredName !== accessory.displayName) {
      this.log.info(
        `Accessoire hernoemen: ${accessory.displayName} → ${configuredName}`,
      );

      accessory.displayName = configuredName;

      const informationService = accessory.getService(
        this.api.hap.Service.AccessoryInformation,
      );

      informationService?.updateCharacteristic(
        this.api.hap.Characteristic.Name,
        configuredName,
      );

      this.api.updatePlatformAccessories([accessory]);
    }

    // Restore fallback services for models without a dedicated adapter.
    const dedicatedTypes = new Set([
      'ADC_200', 'ASW_210', 'APD_200', 'APCAM_200', 'ATPH_200',
      'AXD_200L', 'AXD_200', 'SLIM_PIR_LUNA_PET_BUS', 'ART_210',
      'ACMD_200', 'ASW_200_E', 'ASD_200', 'VIRTUAL_OUTPUT_DEVICE',
      'VIRTUAL_IP_DEVICE',
    ]);
    if (!dedicatedTypes.has(type)) {
      // Use existing service types to restore their writable handlers.
      if (accessory.getService(this.api.hap.Service.WindowCovering)) {
        setupShutterAccessory(this, index, accessory.displayName, {}, type);
      } else if (accessory.getService(this.api.hap.Service.Lightbulb)) {
        setupLightingAccessory(this, index, accessory.displayName, {}, type);
      } else {
        setupGenericSensorAccessory(this, index, accessory.displayName, {}, type);
      }
    }

    if (type === 'ADC_200') {
      this.log.info(
        `Cached dimmer herstellen: ${accessory.displayName} (device ${index})`,
      );

      setupAdc200Accessory(
	this,
        index,
        accessory.displayName,
        {},
      );
    }

    if (type === 'ASW_210') {
      this.log.info(
        `Cached schakelaar herstellen: ${accessory.displayName} (device ${index})`,
      );

      setupAsw210Accessory(
	this,
        index,
        accessory.displayName,
        {},
      );
    }

    if (type === 'APD_200') {
      this.log.info(
       `Cached bewegingssensor herstellen: ${accessory.displayName} (device ${index})`,
     );

	setupApd200Accessory(
    this,
    index,
    accessory.displayName,
    {},
     );
}
if (type === 'ATPH_200') {
  this.log.info(
    `Cached klimaatsensor herstellen: ${accessory.displayName} (device ${index})`,
  );

  setupAtph200Accessory(
    this,
    index,
    accessory.displayName,
    {},
  );
}
if (type === 'AXD_200L') {
  this.log.info(
    `Cached contactsensor herstellen: ${accessory.displayName} (device ${index})`,
  );

  setupAxd200lAccessory(
    this,
    index,
    accessory.displayName,
    {},
  );
}
if (type === 'AXD_200') {
  this.log.info(
    `Cached contactsensor herstellen: ${accessory.displayName} (device ${index})`,
  );

  setupAxd200Accessory(
    this,
    index,
    accessory.displayName,
    {},
  );
}
if (type === 'SLIM_PIR_LUNA_PET_BUS') {
  this.log.info(
    `Cached BUS PIR herstellen: ${accessory.displayName} (device ${index})`,
  );

  setupSlimPirLunaAccessory(
    this,
    index,
    accessory.displayName,
    {},
  );
}
if (type === 'ART_210') {
  this.log.info(
    `Cached thermostaat herstellen: ${accessory.displayName} (device ${index})`,
  );

  setupArt210Accessory(
    this,
    index,
    accessory.displayName,
    {},
  );
} 
if (type === 'ACMD_200') {
  this.log.info(
    `Cached CO-melder herstellen: ${accessory.displayName} (device ${index})`,
  );

  setupAcmd200Accessory(
    this,
    index,
    accessory.displayName,
    {},
  );
}
if (type === 'ASW_200_E') {
  this.log.info(
    `Cached schakelaar herstellen: ${accessory.displayName} (device ${index})`,
  );

  setupAsw200eAccessory(
    this,
    index,
    accessory.displayName,
    {},
  );
}  
if (type === 'ASD_200') {
  this.log.info(
    `Cached rookmelder herstellen: ${accessory.displayName} (device ${index})`,
  );

  setupAsd200Accessory(
    this,
    index,
    accessory.displayName,
    {},
  );
}   
if (type === 'VIRTUAL_OUTPUT_DEVICE') {
  this.log.info(
    `Cached virtuele uitgang herstellen: ${accessory.displayName} (device ${index})`,
  );

  setupVirtualOutputAccessory(
    this,
    index,
    accessory.displayName,
    {},
  );
}
if (type === 'VIRTUAL_IP_DEVICE') {
  this.log.info(
    `Cached virtueel IP-device herstellen: ${accessory.displayName} (device ${index})`,
  );

  setupVirtualIpAccessory(
    this,
    index,
    accessory.displayName,
    {},
  );
}

  }
}

  private connectMqtt(): void {
    const brokerUrl = this.config.brokerUrl;

    if (!brokerUrl) {
      this.log.error('Geen MQTT brokerUrl geconfigureerd');
      return;
    }

    const statusPrefix = this.config.statusPrefix || 'bewave/status';

    this.log.info(`Verbinden met MQTT broker: ${brokerUrl}`);

    this.mqttClient = mqtt.connect(brokerUrl, {
      username: this.config.username,
      password: this.config.password,
      queueQoSZero: false,
      // Subscriptions are managed explicitly for each new MQTT connection.
      resubscribe: false,
    });

    const topics = [
      `${statusPrefix}/system/tx`,
      `${statusPrefix}/devices/+/tx`,
      `${statusPrefix}/alarms/+/tx`,
      `${statusPrefix}/scenes/+/tx`,
      `${statusPrefix}/system/faults/tx`,
      `${statusPrefix}/devices/+/faults/tx`,
    ];

    const subscribeForSession = (session: number, attempt: number): void => {
      const client = this.mqttClient;
      if (session !== this.mqttSession || !client?.connected) return;

      subscribeWithSuback(client, topics, (error) => {
        if (session !== this.mqttSession || !client.connected) return;

        if (error) {
          this.clearSubscriptionRetry();
          if (error.subackTimedOut) {
            this.log.warn(`MQTT subscriptions poging ${attempt} mislukt: ${error.message} — verbinding wordt opnieuw opgebouwd`);
            // MQTT.js clears unanswered subscriptions when the transport closes.
            client.stream.destroy();
            return;
          }
          const retry = shouldRetrySubscription(error, attempt);
          this.log.warn(
            `MQTT subscriptions poging ${attempt} mislukt: ${error.message}` +
            (retry ? '' : ' — geen nieuwe poging binnen deze verbinding'),
          );
          if (retry) {
            this.subscriptionRetry = setTimeout(() => {
              this.subscriptionRetry = undefined;
              subscribeForSession(session, attempt + 1);
            }, 3000);
          }
          return;
        }

        this.clearSubscriptionRetry();
        this.log.info('MQTT status topics geactiveerd');
        this.hubMonitor.start();
      });
    };

    this.mqttClient.on('connect', () => {
      const session = ++this.mqttSession;
      this.clearSubscriptionRetry();
      this.hubMonitor.stop();
      // Oude alarmstatussen pas vertrouwen na nieuwe MQTT-berichten.
      this.alarm.invalidateStatus();
      this.troubleMonitor.reset();
      this.log.info('MQTT verbonden');
      subscribeForSession(session, 1);
    });

this.mqttClient.on('message', (topic, payload, packet) => {
  const message = payload.toString();

  this.log.debug(`MQTT RX ${topic}: ${message}`);

  try {
    const data = JSON.parse(message);
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      return;
    }

    if (topic === `${statusPrefix}/system/tx`) {
      this.hubMonitor.receive(data, packet.retain);
      this.troubleMonitor.processHub(data, packet.retain);
      return;
    }

    if (topic.endsWith('/faults/tx')) {
      if (!packet.retain) this.troubleMonitor.processFaultText(topic, data);
      return;
    }

    if (topic.includes('/scenes/')) {
      const sceneMatch = topic.match(
        /\/scenes\/([^/]+)\/tx$/,
      );

      if (sceneMatch) {
        const sceneId = sceneMatch[1];

        const sceneName =
          data.name !== undefined
            ? String(data.name)
            : sceneId;

        setupSceneAccessory(
          this,
          sceneId,
          sceneName,
        );
      }

      return;
    }

    if (topic.includes('/alarms/')) {
    if (packet.retain) return;
    this.alarm.process(topic, data);
    return;
    }

    if (topic.includes('/devices/')) {
      const deviceMatch = topic.match(/\/devices\/(\d+)\/tx$/);
      if (deviceMatch) this.troubleMonitor.processDevice(deviceMatch[1], data, packet.retain);
      this.handleDeviceMessage(topic, data);
    }
  } catch {
    this.log.warn(`Ongeldige JSON ontvangen op ${topic}`);
  }
});

    this.mqttClient.on('offline', () => {
      this.mqttSession++;
      this.clearSubscriptionRetry();
      this.hubMonitor.stop();
      this.log.warn('MQTT verbinding verloren');
      this.alarm.invalidateStatus();
      this.troubleMonitor.reset();
    });

    this.mqttClient.on('reconnect', () => {
      this.log.info('MQTT probeert opnieuw te verbinden');
    });

    this.mqttClient.on('close', () => {
      this.mqttSession++;
      this.clearSubscriptionRetry();
      this.hubMonitor.stop();
      this.log.warn('MQTT verbinding gesloten');
      this.alarm.invalidateStatus();
    });

    this.mqttClient.on('error', error => {
      this.log.error(`MQTT fout: ${error.message}`);
    });
}  

private clearSubscriptionRetry(): void {
  if (this.subscriptionRetry) {
    clearTimeout(this.subscriptionRetry);
    this.subscriptionRetry = undefined;
  }
}

private handleDeviceMessage(
  topic: string,
  data: Record<string, unknown>,
): void {
  const match = topic.match(/\/devices\/(\d+)\/tx$/);

  if (!match) {
    return;
  }

  const index = match[1];
  const type = String(data.type ?? 'unknown');

  // Alleen geldige device-configuraties meenemen
  const configuredDevices = (this.config.devices ?? []).filter(
    device => device.id !== undefined && device.id !== null,
  );

  // Kijk of dit specifieke device in de Homebridge-config staat
  const configuredDevice = configuredDevices.find(
    device => String(device.id) === index,
  );

  // Controleer of dit apparaat al geregistreerd is.
  const alreadyRegistered = this.deviceAccessories.has(index);

  // Bestaande accessoires behouden en blijven bijwerken.
  // Nieuwe apparaten uitsluitend toevoegen na expliciete selectie.
  if (!alreadyRegistered && configuredDevice?.enabled !== true) {
    this.log.debug(
      `Nieuw BE WAVE apparaat ${index} niet geselecteerd voor HomeKit`,
    );
    return;
  }

  // Naam uit Homebridge-config heeft voorrang op de naam uit Be Wave
  const name =
    configuredDevice?.name?.trim() ||
    String(data.name ?? `Be Wave ${index}`);

  if (!this.discoveredDevices.has(index)) {
    this.discoveredDevices.add(index);

    const capabilities: string[] = [];

    if ('on_off' in data) capabilities.push('switch');
    if ('motion' in data) capabilities.push('motion');
    if ('magnetic' in data) capabilities.push('contact');
    if ('temperature' in data) capabilities.push('temperature');
    if ('humidity' in data) capabilities.push('humidity');
    if ('pressure' in data) capabilities.push('pressure');
    if ('smoke' in data) capabilities.push('smoke');
    if ('gas' in data) capabilities.push('gas');
    if ('flood' in data) capabilities.push('flood');
    if ('glass_break' in data) capabilities.push('glass-break');
    if ('shutter_value' in data) capabilities.push('shutter');
    if ('heater_working_mode' in data) capabilities.push('thermostat');
    if ('valve_opening' in data) capabilities.push('valve');

    this.log.info(
      `Device ${index}: ${name} | type=${type} | ${
        capabilities.join(', ') || 'geen HomeKit capability'
      }`,
    );
  }

  if (type === 'ASW_210') {
   setupAsw210Accessory(this, index, name, data);
  } else if (type === 'ADC_200') {
    setupAdc200Accessory(this,index, name, data);
  } else if (type === 'APD_200') {
  setupApd200Accessory(this, index, name, data);
  } else if (type === 'APCAM_200') {
  setupApcam200Accessory(this, index, name, data);
  } else if (type === 'ATPH_200') {
  setupAtph200Accessory(this, index, name, data);
  } else if (type === 'AXD_200L') {
  setupAxd200lAccessory(this, index, name, data);
  } else if (type === 'AXD_200') {
  setupAxd200Accessory(this, index, name, data);
  } else if (type === 'SLIM_PIR_LUNA_PET_BUS') {
  setupSlimPirLunaAccessory(this, index, name, data);
  } else if (type === 'ART_210') {
  setupArt210Accessory(this, index, name, data);
  } else if (type === 'ACMD_200') {
  setupAcmd200Accessory(this, index, name, data);
  } else if (type === 'ASW_200_E') {
  setupAsw200eAccessory(this, index, name, data);
  } else if (type === 'ASD_200') {
  setupAsd200Accessory(this, index, name, data);
  } else if (type === 'VIRTUAL_OUTPUT_DEVICE') {
  setupVirtualOutputAccessory(this, index, name, data);
  } else if (type === 'VIRTUAL_IP_DEVICE') {
  setupVirtualIpAccessory(this, index, name, data);
  } else {
    // Use published capabilities instead of inventing a device model mapping.
    const role = String(data.mode_of_work ?? '');
    if ('shutter_value' in data) {
      setupShutterAccessory(this, index, name, data, type);
    } else if (role.startsWith('COLOR_') && ('on_off' in data || 'color_control' in data)) {
      setupLightingAccessory(this, index, name, data, type);
    } else {
      setupGenericSensorAccessory(this, index, name, data, type);
    }
  }

const accessory = this.deviceAccessories.get(index);

if (accessory) {
  this.troubleMonitor.refreshFaults();
  updateDeviceInformation(
    this,
    accessory,
    type,
    data,
  );
}
 }
}


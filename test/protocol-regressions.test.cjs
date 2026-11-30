'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { setupLightingAccessory } = require('../dist/accessories/lighting');
const { setupShutterAccessory } = require('../dist/accessories/shutter');
const { TroubleMonitor } = require('../dist/trouble-monitor');

class MockCharacteristic {
  constructor(name) { this.name = name; this.value = undefined; this.handler = undefined; this.binds = 0; }
  onSet(fn) { this.handler = fn; this.binds++; return this; }
  updateValue(value) { this.value = value; return this; }
}
class MockService {
  constructor(type) { this.type = type; this.characteristics = new Map(); this.isPrimaryService = false; }
  getCharacteristic(type) {
    if (!this.characteristics.has(type)) this.characteristics.set(type, new MockCharacteristic(type));
    return this.characteristics.get(type);
  }
  updateCharacteristic(type, value) { this.getCharacteristic(type).updateValue(value); return this; }
  setPrimaryService() { this.isPrimaryService = true; }
  testCharacteristic(type) { return this.characteristics.has(type); }
}
class MockAccessory {
  constructor(name, UUID) { this.displayName = name; this.UUID = UUID; this.context = {}; this.services = []; }
  getService(type) { return this.services.find(s => s.type === type); }
  getServiceById(type) { return this.getService(type); }
  addService(type) { const s = new MockService(type); this.services.push(s); return s; }
}
const Characteristic = {
  On:'On', Brightness:'Brightness', Hue:'Hue', Saturation:'Saturation',
  CurrentPosition:'CurrentPosition', TargetPosition:'TargetPosition',
  PositionState:{ STOPPED:2 }, CurrentHorizontalTiltAngle:'CurrentHorizontalTiltAngle',
  TargetHorizontalTiltAngle:'TargetHorizontalTiltAngle',
  StatusFault:{ GENERAL_FAULT:1, NO_FAULT:0 }
};
const Service = { Lightbulb:'Lightbulb', WindowCovering:'WindowCovering' };
function platform() {
  const commands = [];
  const p = {
    api: { hap: { Service, Characteristic, uuid:{ generate:v=>v } },
      platformAccessory:MockAccessory, registerPlatformAccessories(){} },
    config:{ commandPrefix:'bewave/command' },
    accessories:[], deviceAccessories:new Map(), boundDevices:new Set(),
    boundColorDevices:new Set(), hubMonitor:{online:true},
    log:{info(){},debug(){},warn(){}},
    sendCommand:async (topic,payload)=>{ commands.push({topic,payload}); }
  };
  return {p,commands};
}

test('lighting binds RGB controls when role arrives after the first frame', async () => {
  const {p,commands} = platform();
  setupLightingAccessory(p,'55','Lamp', {on_off:1}, 'GENERIC');
  let s = p.deviceAccessories.get('55').getService(Service.Lightbulb);
  assert.equal(s.getCharacteristic(Characteristic.Hue).handler, undefined);
  setupLightingAccessory(p,'55','Lamp', {mode_of_work:'COLOR_RGB',color_display:0xFF0000}, 'GENERIC');
  s = p.deviceAccessories.get('55').getService(Service.Lightbulb);
  const hue = s.getCharacteristic(Characteristic.Hue);
  assert.equal(typeof hue.handler, 'function');
  assert.equal(hue.binds, 1);
  await hue.handler(120);
  assert.equal(commands.at(-1).topic,'bewave/command/devices/55/rx');
  assert.ok(Number.isInteger(commands.at(-1).payload.color_control));
  setupLightingAccessory(p,'55','Lamp',{mode_of_work:'COLOR_RGB'},'GENERIC');
  assert.equal(hue.binds, 1, 'subsequent updates must not add another setter');
});

test('shutter exposes target position and sends BE WAVE shutter command',async()=>{
  const {p,commands}=platform();
  setupShutterAccessory(p,'41','Rolluik',{shutter_value:35,mode_of_work:'BLIND'},'GENERIC');
  const service=p.deviceAccessories.get('41').getService(Service.WindowCovering);
  assert.equal(service.getCharacteristic(Characteristic.CurrentPosition).value,35);
  await service.getCharacteristic(Characteristic.TargetPosition).handler(65);
  assert.deepEqual(commands.at(-1),{topic:'bewave/command/devices/41/rx',payload:{shutter_value:65}});
});

test('generic routing does not exclude BLIND role from shutter capability',()=>{
  const source=fs.readFileSync(path.join(__dirname,'../dist/platform.js'),'utf8');
  assert.match(source,/['"]shutter_value['"] in data/);
  assert.doesNotMatch(source,/role\s*!==\s*['"]BLIND['"]/);
});

test('reset invalidates stale trouble counts until a fresh live hub count arrives',()=>{
  const {p}=platform();
  const a=new MockAccessory('Sensor','sensor-1');
  const service=a.addService('Sensor');
  service.getCharacteristic(Characteristic.StatusFault);
  p.deviceAccessories.set('1',a);
  const monitor=new TroubleMonitor(p);
  monitor.hubCount=3;
  monitor.deviceCounts.set('1',2);
  p.hubMonitor.online=false;
  monitor.reset();
  assert.equal(monitor.hubCount,undefined);
  assert.equal(monitor.deviceCounts.size,0);
  assert.equal(service.getCharacteristic(Characteristic.StatusFault).value,1);
  p.hubMonitor.online=true;
  monitor.refreshFaults();
  assert.equal(service.getCharacteristic(Characteristic.StatusFault).value,1,
    'unknown post-reconnect fault state must not be reported healthy');
  monitor.processHub({errors_count:0},false);
  assert.equal(service.getCharacteristic(Characteristic.StatusFault).value,0);
});

test('retained hub fault counts cannot establish a trusted fresh state',()=>{
  const {p}=platform();
  const a=new MockAccessory('Sensor','sensor-2');
  const service=a.addService('Sensor');
  service.getCharacteristic(Characteristic.StatusFault);
  p.deviceAccessories.set('2',a);
  const monitor=new TroubleMonitor(p);
  monitor.reset();
  monitor.processHub({errors_count:0},true);
  monitor.refreshFaults();
  assert.equal(service.getCharacteristic(Characteristic.StatusFault).value,1);
  assert.equal(monitor.hubCount,undefined);
});

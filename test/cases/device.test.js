'use strict';

const test = require('node:test');
const assert = require('node:assert');
require('../helpers');
const RPiApp = require('../../app');
const RPiDevice = require('../../drivers/rpi/device');

const quiet = () => {};
const input = (level) => ({ level, func: 'INPUT' });
const output = (level) => ({ level, func: 'OUTPUT' });

const createDevice = (rpi = {}) => {
  const values = {};
  const triggers = [];
  const trigger = (name) => (device, tokens, state) => triggers.push([name, state?.io ?? tokens.user]);
  const device = Object.assign(new RPiDevice(), {
    rpi,
    values,
    triggers,
    log: quiet,
    error: quiet,
    getName: () => 'test',
    settings: { model: 'Raspberry Pi 4 Model B', pollingInterval: 5, pollingIntervalSlow: 10 },
    store: {},
    getStoreValue: (key) => device.store[key],
    setStoreValue: async (key, value) => {
      device.store[key] = value;
    },
    setAvailable: async () => {},
    restarts: 0,
    restartDevice: async () => {
      device.restarts += 1;
    },
    hasCapability: () => true,
    setCapabilityValue: async (capability, value) => {
      values[capability] = value;
    },
    homey: {
      app: {
        triggerGpioHigh: trigger('high'), triggerGpioLow: trigger('low'), triggerUserLogin: trigger('login'), triggerUserLogout: trigger('logout'),
      },
    },
  });
  return device;
};

test('GPIO flows start at a change, not at the first poll, and tiles exist for GPIO 0-15', async () => {
  const device = createDevice();
  await device.updateGpioState({ 5: input(false), 6: output(true), 20: input(false) });
  assert.deepStrictEqual(device.triggers, []);
  await device.updateGpioState({ 5: input(true), 6: output(false), 20: input(true) });
  assert.deepStrictEqual(device.triggers, [['high', 5], ['low', 6], ['high', 20]]);
  await device.updateGpioState({ 5: input(true), 6: output(false), 20: input(true) });
  assert.strictEqual(device.triggers.length, 3);
  assert.deepStrictEqual(device.values, {
    'onoff.gpio5': true, 'button.gpio5': false, 'onoff.gpio6': false, 'button.gpio6': true,
  });
  assert.strictEqual(await device.gpioIsHigh({ io: 20 }), true);
  await assert.rejects(device.gpioIsHigh({ io: 21 }));
});

test('only a GPIO that is an output can be set', async () => {
  const sent = [];
  const device = createDevice({
    getGPIOStates: async () => ({ states: { 5: input(true), 6: output(true) } }),
    setGPIOState: async (set) => {
      sent.push(set);
      return { states: { [set.io]: output(set.high) } };
    },
  });
  await assert.rejects(device.setGpioOutput({ io: 5, high: true }, 'test'), /GPIO5/);
  assert.strictEqual(await device.setGpioOutput({ io: 6, high: false }, 'test'), true);
  assert.deepStrictEqual(sent, [{ io: 6, high: false }]);
  assert.strictEqual(device.values['onoff.gpio6'], false);
  assert.deepStrictEqual(device.triggers, [['low', 6]]);
});

test('the poll reads GPIO only on an RPi that has it, and waits for the interval after a failure', async ({ mock }) => {
  mock.timers.enable({ apis: ['Date'], now: 1e12 });
  const polls = [];
  let fail = false;
  const device = createDevice({
    getSysInfo: async () => ({}),
    poll: async (what) => {
      polls.push(what);
      if (fail) throw Error('failed');
      return { gpio: what.gpio && { states: {}, method: 'pinctrl' } };
    },
  });
  Object.assign(device, {
    watchDogCounter: 5, lastPollFastTm: 0, lastPollSlowTm: 0, lastHourlyPollTm: 1e12, getSettings: () => ({}),
  });
  device.store.has_gpio = true;
  await device.doPoll();
  assert.deepStrictEqual(polls, [{ stats: true, gpio: true }]);
  fail = true;
  for (let i = 0; i < 10; i += 1) {
    mock.timers.tick(1000);
    await device.doPoll();
  }
  assert.deepStrictEqual([polls.length, device.watchDogCounter], [3, 3]);
  device.store.has_gpio = false;
  mock.timers.tick(10000);
  await device.doPoll();
  assert.deepStrictEqual(polls.at(-1), { stats: true, gpio: false });
});

test('an RPi whose GPIO was not recognised before gets its tiles; another system is not asked', async () => {
  let asked = 0;
  const device = createDevice({
    getGPIOStates: async () => {
      asked += 1;
      return { states: {}, method: 'pinctrl' };
    },
  });
  device.store.has_gpio = false;
  await device.detectGpio();
  await device.detectGpio();
  assert.deepStrictEqual([asked, device.store.has_gpio, device.restarts], [1, true, 1]);
  device.store.has_gpio = false;
  device.settings.model = 'Orange Pi Zero';
  await device.detectGpio();
  assert.strictEqual(asked, 1);
});

test('a tile disappears only when its value is missing for five minutes', async ({ mock }) => {
  mock.timers.enable({ apis: ['Date'], now: 1e12 });
  const device = createDevice();
  device.missingSince = {};
  Object.assign(device.store, { has_fan: false, has_fan_pct: false, has_gpu_temp: true });
  const stats = { gpuTemp: null, cpuFanSpeed: null, cpuFanPwm: null };
  await device.updateDeviceState(stats);
  mock.timers.tick(299000);
  await device.updateDeviceState(stats);
  assert.deepStrictEqual([device.store.has_gpu_temp, device.restarts], [true, 0]);
  mock.timers.tick(1000);
  await device.updateDeviceState(stats);
  assert.deepStrictEqual([device.store.has_gpu_temp, device.restarts], [false, 1]);
  await device.updateDeviceState({ ...stats, gpuTemp: 50 });
  assert.deepStrictEqual([device.store.has_gpu_temp, device.restarts], [true, 2]);
});

test('network speeds in Mbit/s, never negative after a reboot', () => {
  const stats = (seconds, bytes) => ({
    timestamp: new Date(seconds * 1000), ETH0Traffic: { rxBytes: bytes, txBytes: 0 }, WLAN0Traffic: { rxBytes: 0, txBytes: bytes },
  });
  const device = createDevice();
  assert.deepStrictEqual(device.calculateSpeed(stats(10, 0), undefined), {});
  assert.deepStrictEqual(device.calculateSpeed(stats(20, 1250000), stats(10, 0)), {
    dseth: 1, useth: 0, dswlan: 0, uswlan: 1,
  });
  assert.strictEqual(device.calculateSpeed(stats(20, 10), stats(10, 1000000)).dseth, 0);
  assert.deepStrictEqual(device.calculateSpeed(stats(10, 5), stats(10, 0)), {});
});

test('user flows follow the changes in the log', async () => {
  const device = createDevice({ findLogsDelta: () => ({ newUsers: [{ user: 'ann' }], goneUsers: [{ user: 'bob' }] }) });
  await device.updateLogTrigger([]);
  assert.deepStrictEqual(device.triggers, [['login', 'ann'], ['logout', 'bob']]);
});

test('container cards accept a chosen container and a typed name', async () => {
  const calls = [];
  const device = createDevice({ stopContainer: async (id) => calls.push(id) });
  await device.stopContainer({ id: { name: 'portainer', description: '41a67e39a573' } }, 'test');
  await device.stopContainer({ id: 'qbittorrent' }, 'test');
  assert.deepStrictEqual(calls, ['portainer', 'qbittorrent']);
});

test('every flow card of the manifest that needs code has a listener', async () => {
  const listeners = {};
  const getCard = (id) => {
    const card = {
      registerRunListener: (listener) => {
        listeners[id] = { run: listener };
        return card;
      },
      registerArgumentAutocompleteListener: (name, listener) => {
        listeners[id].autocomplete = listener;
        return card;
      },
    };
    return card;
  };
  const app = Object.assign(new RPiApp(), {
    log: quiet, error: quiet, homey: { flow: { getDeviceTriggerCard: getCard, getConditionCard: getCard, getActionCard: getCard } },
  });
  await app.onInit();
  const { flow } = require('../../app.json'); // eslint-disable-line global-require
  const expected = [...flow.actions, ...flow.conditions, ...flow.triggers.filter(({ id }) => !id.endsWith('_changed'))].map(({ id }) => id);
  assert.deepStrictEqual(Object.keys(listeners).sort(), expected.sort());

  assert.strictEqual(listeners.gpio_high.run({ io: 5 }, { io: 5 }), true);
  assert.strictEqual(listeners.gpio_high.run({ io: 5 }, { io: 6 }), false);
  const device = { getContainers: async () => [{ 'CONTAINER ID': 'b1a0', NAMES: 'qbittorrent' }, { 'CONTAINER ID': '41a6', NAMES: 'portainer' }] };
  const search = async (query) => (await listeners.stop_container.autocomplete(query, { device })).map(({ name }) => name);
  assert.deepStrictEqual([await search('PORT'), await search('b1'), await search('')], [['portainer'], ['qbittorrent'], ['qbittorrent', 'portainer']]);
});

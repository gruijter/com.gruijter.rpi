'use strict';

const test = require('node:test');
const assert = require('node:assert');
require('../helpers');
const en = require('../../locales/en.json');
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
    watched: { containers: [], services: [] },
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
    getCapabilityValue: (capability) => values[capability],
    setCapabilityValue: async (capability, value) => {
      values[capability] = value;
    },
    homey: {
      __: (key, tags = {}) => (en.errors[key.replace('errors.', '')] || key).replace(/__(\w+)__/g, (match, tag) => tags[tag]),
      app: {
        triggerGpioHigh: trigger('high'),
        triggerGpioLow: trigger('low'),
        triggerUserLogin: trigger('login'),
        triggerUserLogout: trigger('logout'),
        triggerOffline: () => triggers.push('offline'),
        triggerOnline: () => triggers.push('online'),
        triggerStopped: (target, type, name) => triggers.push([type, name]),
        getWatched: async () => device.watched,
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
  await assert.rejects(device.setGpioOutput({ io: 5, high: true }, 'test'), /GPIO 5 is not/);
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
  assert.deepStrictEqual(polls, [{
    stats: true, gpio: true, containers: false, services: [],
  }]);
  fail = true;
  for (let i = 0; i < 10; i += 1) {
    mock.timers.tick(1000);
    await device.doPoll();
  }
  assert.deepStrictEqual([polls.length, device.watchDogCounter], [3, 3]);
  device.store.has_gpio = false;
  mock.timers.tick(10000);
  await device.doPoll();
  assert.deepStrictEqual([polls.at(-1).stats, polls.at(-1).gpio], [true, false]);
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
  Object.assign(device.store, {
    has_fan: false, has_fan_pct: false, has_gpu_temp: true, has_throttled: false, has_apt: false,
  });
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

test('containers and services in a flow are watched once a minute', async ({ mock }) => {
  mock.timers.enable({ apis: ['Date'], now: 1e12 });
  const polls = [];
  let answer = { containers: [{ id: '41a67e39a573', names: ['portainer'] }], services: { ssh: true } };
  const device = createDevice({
    poll: async (what) => {
      polls.push(what);
      return what.containers ? answer : {};
    },
  });
  device.watched = { containers: ['portainer', 'db'], services: ['ssh'] };
  device.store.has_gpio = false;
  Object.assign(device, {
    watchDogCounter: 5, lastPollFastTm: 0, lastPollSlowTm: 0, lastHourlyPollTm: 1e12,
  });
  const pollAfter = async (seconds) => {
    mock.timers.tick(seconds * 1000);
    await device.doPoll();
  };
  await device.doPoll();
  await pollAfter(10);
  assert.deepStrictEqual(polls.map(({ containers, services }) => [containers, services]), [[true, ['ssh']], [false, []]]);
  answer = { containers: null, services: { ssh: null } };
  await pollAfter(50);
  assert.deepStrictEqual(device.triggers, []);
  answer = { containers: [], services: { ssh: false } };
  await pollAfter(60);
  await pollAfter(60);
  assert.deepStrictEqual(device.triggers, [['container', 'portainer'], ['service', 'ssh']]);
  assert.strictEqual(device.isRunning([{ id: '41a67e39a573', names: ['portainer'] }], '41a67e39a573'), true);
});

test('offline and online flows run once, and not for a first failure after a start of the app', async () => {
  const device = createDevice();
  await device.reportOnline();
  await device.reportFailedStart();
  await device.reportFailedStart();
  assert.strictEqual(device.isOnline(), false);
  await device.reportOnline();
  await device.reportOnline();
  assert.deepStrictEqual(device.triggers, ['offline', 'online']);
  const started = createDevice();
  await started.reportFailedStart();
  assert.deepStrictEqual(started.triggers, []);
  await started.reportFailedStart();
  assert.deepStrictEqual(started.triggers, ['offline']);
});

test('updates are counted once a day, with a retry after an hour', async ({ mock }) => {
  mock.timers.enable({ apis: ['Date'], now: 1e12 });
  let checks = 0;
  let fail = true;
  const device = createDevice({
    getUpdates: async () => {
      checks += 1;
      if (fail) throw Error('failed');
      return 7;
    },
  });
  await assert.rejects(device.checkUpdates());
  await device.checkUpdates();
  assert.strictEqual(checks, 1);
  fail = false;
  mock.timers.tick(3600 * 1000);
  await device.checkUpdates();
  mock.timers.tick(23 * 3600 * 1000);
  await device.checkUpdates();
  assert.deepStrictEqual([checks, device.values.meter_updates], [2, 7]);
  mock.timers.tick(3600 * 1000);
  await device.checkUpdates();
  assert.strictEqual(checks, 3);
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
    listeners[id] = {};
    const card = {
      registerRunListener: (listener) => {
        listeners[id].run = listener;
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
  const expected = [...flow.actions, ...flow.conditions, ...flow.triggers.filter(({ id }) => !/_(changed|true|false)$/.test(id))].map(({ id }) => id);
  assert.deepStrictEqual(Object.keys(listeners).sort(), expected.sort());

  const pairs = [...flow.conditions, ...flow.actions].filter(({ id }) => !listeners[id].run);
  assert.deepStrictEqual(pairs, []);
  assert.strictEqual(listeners.container_stopped.run({ id: { name: 'db' } }, { name: 'db' }), true);
  assert.strictEqual(listeners.service_stopped.run({ id: { name: 'ssh' } }, { name: 'cron' }), false);
  assert.strictEqual(listeners.gpio_high.run({ io: 5 }, { io: 5 }), true);
  assert.strictEqual(listeners.gpio_high.run({ io: 5 }, { io: 6 }), false);
  const device = { getContainers: async () => [{ 'CONTAINER ID': 'b1a0', NAMES: 'qbittorrent' }, { 'CONTAINER ID': '41a6', NAMES: 'portainer' }] };
  const search = async (query) => (await listeners.stop_container.autocomplete(query, { device })).map(({ name }) => name);
  assert.deepStrictEqual([await search('PORT'), await search('b1'), await search('')], [['portainer'], ['qbittorrent'], ['qbittorrent', 'portainer']]);
});

test('a poll that was busy while a GPIO was set does not bring back the old state', async () => {
  let finishPoll;
  const device = createDevice({
    getSysInfo: async () => ({}),
    poll: () => new Promise((resolve) => {
      finishPoll = resolve;
    }),
    setGPIOState: async ({ io, high }) => ({ states: { [io]: output(high) } }),
  });
  Object.assign(device, {
    watchDogCounter: 5, lastPollFastTm: 0, lastPollSlowTm: Date.now(), lastHourlyPollTm: Date.now(), lastGpio: { 5: output(false), 6: input(false) },
  });
  const poll = async (states, during = async () => {}) => {
    device.lastPollFastTm = 0;
    const polling = device.doPoll();
    await new Promise(setImmediate);
    await during();
    finishPoll({ gpio: { states, method: 'pinctrl' } });
    await polling;
  };
  await poll({ 5: output(false), 6: input(true) }, () => device.setGpioOutput({ io: 5, high: true }, 'test'));
  assert.deepStrictEqual(device.triggers, [['high', 5], ['high', 6]]);
  assert.strictEqual(device.values['onoff.gpio5'], true);
  await poll({ 5: output(false), 6: input(true) });
  assert.deepStrictEqual(device.triggers.at(-1), ['low', 5]);
});

test('errors are shown in the language of the user, output of a command stays as it is', async () => {
  const fail = (error) => async () => {
    throw error;
  };
  const device = createDevice({
    reboot: fail(Object.assign(Error('sudo: ...'), { code: 'noSudo' })),
    execute: fail(Error('ls: no such file')),
    poweroff: fail(Object.assign(Error('raw'), { code: 'unknownCode' })),
    poll: async () => ({ containers: null, services: null }),
  });
  await assert.rejects(device.reboot({}, 'test'), { message: en.errors.noSudo });
  await assert.rejects(device.executeCommand({ command: 'ls x' }, 'test'), { message: 'ls: no such file' });
  await assert.rejects(device.poweroff({}, 'test'), { message: 'raw' });
  await assert.rejects(device.containerIsRunning('db'), { message: en.errors.noDocker });
  await assert.rejects(device.serviceIsRunning('ssh'), { message: en.errors.serviceUnknown });
  device.rpi = null;
  await assert.rejects(device.getServices(), { message: en.errors.notReady });
});

test('the response of a command is plain text', async () => {
  const device = createDevice({ execute: async () => 'one "1"\ntwo' });
  assert.deepStrictEqual(await device.executeCommand({ command: 'x' }, 'test'), { response: 'one "1"\ntwo' });
});

test('flow tokens of a login hold no internal key', async () => {
  const device = createDevice({ findLogsDelta: () => ({ newUsers: [{ key: '1', user: 'ann' }], goneUsers: [] }) });
  let tokens;
  device.homey.app.triggerUserLogin = (target, values) => {
    tokens = values;
  };
  await device.updateLogTrigger([]);
  assert.deepStrictEqual(tokens, { user: 'ann' });
});

test('the update button shows an error at the start, does not wait for the end, and never updates twice at once', async ({ mock }) => {
  mock.timers.enable({ apis: ['setTimeout'] });
  let updates = 0;
  let finish;
  const device = createDevice({
    update: () => new Promise((resolve, reject) => {
      updates += 1;
      finish = { resolve, reject };
    }),
    getUpdates: async () => 0,
  });
  const listeners = {};
  device.registerCapabilityListener = (capability, listener) => {
    listeners[capability] = listener;
  };
  await device.registerListeners();
  const press = listeners['button.update_os'];
  const refused = assert.rejects(press(), { message: en.errors.noSudo });
  await new Promise(setImmediate);
  finish.reject(Object.assign(Error('sudo: ...'), { code: 'noSudo' }));
  await refused;
  const pressed = Promise.all([press(), press()]);
  await new Promise(setImmediate);
  mock.timers.tick(5000);
  await pressed;
  assert.strictEqual(updates, 2);
  finish.resolve();
  await new Promise(setImmediate);
  assert.deepStrictEqual([device.updating, device.values.meter_updates], [null, 0]);
});

test('the alarm for low voltage stays on until ten minutes without a dip, also over a restart of the app', async ({ mock }) => {
  mock.timers.enable({ apis: ['Date'], now: 1e12 });
  const poll = async (device, minutes, undervoltage, overheated = false) => {
    mock.timers.tick(minutes * 60000);
    device.missingSince = {};
    await device.updateDeviceState({ undervoltage, overheated });
    return [device.values.alarm_undervoltage, device.values.alarm_heat];
  };
  const device = createDevice();
  assert.deepStrictEqual(await poll(device, 0, false), [false, false]);
  assert.deepStrictEqual(await poll(device, 1, true, true), [true, true]);
  assert.deepStrictEqual(await poll(device, 0.5, false), [true, true]);
  assert.deepStrictEqual(await poll(device, 0.5, false), [true, false]);
  assert.deepStrictEqual(await poll(device, 8, true), [true, false]);
  assert.deepStrictEqual(await poll(device, 9.9, false), [true, false]);
  assert.deepStrictEqual(await poll(device, 0, null, null), [true, false]);
  assert.deepStrictEqual(await poll(device, 0.1, false), [false, false]);

  const restarted = createDevice();
  restarted.values.alarm_undervoltage = true;
  assert.deepStrictEqual(await poll(restarted, 0, false), [true, false]);
  assert.deepStrictEqual(await poll(restarted, 10, false), [false, false]);
});

test('service flows are still read on a device without Docker, whose container card does not exist', async () => {
  const getCard = (id) => {
    const card = {
      registerRunListener: () => card,
      registerArgumentAutocompleteListener: () => card,
      getArgumentValues: async ({ hasDocker }) => {
        if (id === 'container_stopped' && !hasDocker) throw Error('Not Found');
        return [{ id: { name: id } }];
      },
    };
    return card;
  };
  const app = Object.assign(new RPiApp(), {
    log: quiet, error: quiet, homey: { flow: { getDeviceTriggerCard: getCard, getConditionCard: getCard, getActionCard: getCard } },
  });
  await app.onInit();
  const getWatched = (hasDocker) => app.getWatched({ hasDocker, hasCapability: () => hasDocker });
  assert.deepStrictEqual(await getWatched(false), { containers: [], services: ['service_stopped'] });
  assert.deepStrictEqual(await getWatched(true), { containers: ['container_stopped'], services: ['service_stopped'] });
});

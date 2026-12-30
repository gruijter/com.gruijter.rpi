/* eslint-disable homey-app/global-timers */

'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { execFile } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Server, utils } = require('ssh2');
const { RPI } = require('../helpers');
const RPiDriver = require('../../drivers/rpi/driver');
const RPiDevice = require('../../drivers/rpi/device');

const generate = (options) => utils.generateKeyPairSync('rsa', { bits: 2048, ...options });
const [hostKey, otherHostKey, userKey] = [generate(), generate(), generate()];
const encryptedKey = generate({ cipher: 'aes256-ctr', rounds: 4, passphrase: 'phrase' });
const quiet = () => {};

const withServer = async (action, { acceptKeys = true, key = hostKey, sudo = true } = {}) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'rpi-'));
  const keysFile = path.join(home, '.ssh/authorized_keys');
  const sudoLog = path.join(home, 'sudo.log');
  // Never runs the command: the tests would restart this computer
  fs.mkdirSync(path.join(home, 'bin'));
  fs.writeFileSync(path.join(home, 'bin/sudo'), `#!/bin/sh\necho "$*" >> ${sudoLog}\n${sudo ? '' : 'echo "sudo: a password is required" >&2; exit 1'}\n`, { mode: 0o755 });
  const passwords = [];
  const readKeys = () => (fs.existsSync(keysFile) ? fs.readFileSync(keysFile, 'utf8').split('\n').filter(Boolean) : []);
  const isAllowed = (data) => acceptKeys && readKeys().some((line) => utils.parseKey(line).getPublicSSH().equals(data));
  const server = new Server({ hostKeys: [key.private] }, (client) => {
    client.on('error', quiet);
    client.on('session', (acceptSession) => acceptSession().on('exec', (acceptExec, reject, { command }) => {
      const stream = acceptExec();
      execFile('sh', ['-c', command], { env: { PATH: `${path.join(home, 'bin')}:${process.env.PATH}`, HOME: home } }, (error, stdout, stderr) => {
        stream.write(stdout);
        stream.stderr.write(stderr);
        stream.exit(error ? 1 : 0);
        stream.end();
      });
    }));
    client.on('authentication', (ctx) => {
      if (ctx.method === 'password') passwords.push(ctx.password);
      if ((ctx.method === 'password' && ctx.password === 'secret') || (ctx.method === 'publickey' && isAllowed(ctx.key.data))) ctx.accept();
      else ctx.reject(['password', 'publickey']);
    });
  });
  await new Promise((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });
  const writeKeys = (...lines) => {
    fs.mkdirSync(path.dirname(keysFile), { recursive: true, mode: 0o700 });
    fs.writeFileSync(keysFile, lines.join('\n'));
  };
  const tags = () => readKeys().map((line) => line.split(' ').slice(2).join(' '));
  try {
    await action({
      address: { host: '127.0.0.1', port: server.address().port, username: 'pi' }, keysFile, passwords, writeKeys, tags, sudoLog,
    });
  } finally {
    server.close();
    fs.rmSync(home, { recursive: true });
  }
};

const createDriver = (homeyId = 'aaaaaaaaaaaaaaaa', devices = []) => Object.assign(new RPiDriver(), {
  homey: { cloud: { getHomeyId: async () => homeyId }, __: (key) => key }, getDevices: () => devices, log: quiet, error: quiet,
});
const createDevice = (settings, id = 'x') => ({ getSettings: () => settings, getData: () => ({ id }) });
const login = async (driver, data, device) => {
  const { rpi, settings, warning } = await driver.connect(data, device);
  await rpi.disconnect();
  return { ...settings, warning };
};
const connect = async (options) => {
  const rpi = new RPI(options, quiet);
  try {
    await rpi.connect();
    return rpi.hostKey;
  } finally {
    await rpi.disconnect();
  }
};

test('a password is used once, and keys of the user and of other Homeys stay', () => withServer(async ({ address, writeKeys, tags }) => {
  writeKeys(`${userKey.public.trim()} me@laptop`);
  const first = await login(createDriver(), { ...address, password: 'secret' });
  assert.ok(!JSON.stringify(first).includes('secret'));
  await login(createDriver('bbbbbbbbbbbbbbbb'), { ...address, password: 'secret' });
  const paired = createDevice(first);
  const second = await login(createDriver('aaaaaaaaaaaaaaaa', [paired]), { ...address, password: 'secret' });
  assert.strictEqual(tags().length, 4);
  await login(createDriver('aaaaaaaaaaaaaaaa', [paired]), { ...address, password: 'secret' });
  assert.strictEqual(tags().length, 4);
  assert.ok(tags().includes('me@laptop') && tags().includes(RPI.getKeyTag(first.privateKey)));
  assert.ok(!tags().includes(RPI.getKeyTag(second.privateKey)));
}));

test('an own key is kept, one with a passphrase is replaced and the passphrase is never sent', () => withServer(async ({
  address, writeKeys, tags, passwords,
}) => {
  writeKeys(userKey.public.trim(), encryptedKey.public.trim());
  const pasted = userKey.private.replace(/\s*\n/g, ' ');
  assert.strictEqual((await login(createDriver(), { ...address, privateKey: pasted })).privateKey, pasted);
  assert.strictEqual(tags().length, 2);
  const { privateKey } = await login(createDriver(), { ...address, privateKey: encryptedKey.private, password: 'phrase' });
  assert.ok(RPI.getKeyTag(privateKey));
  await assert.rejects(login(createDriver(), { ...address, privateKey: encryptedKey.private, password: 'wrong' }), { code: 'invalidKey' });
  assert.deepStrictEqual(passwords, []);
}));

test('a system that refuses keys keeps the password, with a warning', () => withServer(async ({ address, tags }) => {
  const settings = await login(createDriver(), { ...address, password: 'secret' });
  assert.deepStrictEqual([settings.password, settings.privateKey, settings.warning], ['secret', '', 'errors.passwordStored']);
  assert.deepStrictEqual(tags(), []);
}, { acceptKeys: false }));

test('wrong login, and another system on the same address', async () => {
  let identity;
  await withServer(async ({ address }) => {
    identity = await connect({ ...address, password: 'secret' });
    await connect({ ...address, password: 'secret', hostKey: identity });
    await assert.rejects(connect({ ...address, password: 'wrong' }), { code: 'authFailed' });
    await assert.rejects(connect({ ...address, privateKey: 'nonsense' }), { code: 'invalidKey' });
    await assert.rejects(connect({ ...address, privateKey: userKey.public }), { code: 'invalidKey' });
    await assert.rejects(connect({ ...address }), { code: 'authFailed' });
  });
  await withServer(async ({ address, passwords }) => {
    await assert.rejects(connect({ ...address, password: 'secret', hostKey: identity }), { code: 'hostKeyChanged' });
    assert.deepStrictEqual(passwords, []);
  }, { key: otherHostKey });
});

test('removing a key: also one of an old app version, never one of the user, and a linked file stays a link', () => withServer(async ({
  address, keysFile, writeKeys, tags,
}) => {
  const target = `${keysFile}.real`;
  writeKeys();
  fs.renameSync(keysFile, target);
  fs.symlinkSync(target, keysFile);
  fs.writeFileSync(target, `${userKey.public.trim()} me@laptop\n${encryptedKey.public.trim()} com.gruijter.rpi\n`);
  const rpi = new RPI({ ...address, password: 'secret' }, quiet);
  await rpi.removeKey(userKey.private);
  assert.strictEqual(tags().length, 2);
  const legacy = generate();
  fs.appendFileSync(target, `${legacy.public.trim()} com.gruijter.rpi\n`);
  await rpi.removeKey(legacy.private);
  assert.deepStrictEqual(tags(), ['me@laptop', 'com.gruijter.rpi']);
  assert.ok(fs.lstatSync(keysFile).isSymbolicLink());
  await rpi.disconnect();
}));

test('a disconnect while connecting does not block the next login', () => withServer(async ({ address }) => {
  const rpi = new RPI({ ...address, password: 'wrong' }, quiet);
  const pending = assert.rejects(rpi.connect());
  await rpi.disconnect();
  await pending;
  rpi.setOptions({ ...address, password: 'secret' });
  assert.strictEqual(await rpi.execute('echo ok'), 'ok');
  await rpi.disconnect();
}));

test('a repair refuses the address of another RPi before a key is installed', () => withServer(async ({ address, tags }) => {
  const { serial } = await login(createDriver(), { ...address, password: 'secret' });
  const before = tags();
  const [device, other] = [createDevice({}, 'a'), createDevice({ serial }, 'b')];
  await assert.rejects(login(createDriver('aaaaaaaaaaaaaaaa', [device, other]), { ...address, password: 'secret' }, device), { code: 'inUse' });
  assert.deepStrictEqual(tags(), before);
}));

const waitFor = async (check) => {
  for (let i = 0; i < 100 && !check(); i++) {
    await new Promise((resolve) => {
      setTimeout(resolve, 50);
    });
  }
};

const createRealDevice = (driver, settings, store, capabilities) => {
  const changes = [];
  const device = Object.assign(new RPiDevice(), {
    driver,
    changes,
    log: quiet,
    error: quiet,
    homey: {
      __: (key) => key, setInterval: () => 1, clearInterval: quiet, app: { getWatched: async () => ({ containers: [], services: [] }) },
    },
    getName: () => 'test',
    getData: () => ({ id: 'x' }),
    getSettings: () => settings,
    setSettings: async (values) => Object.assign(settings, values),
    getStoreValue: (key) => store[key],
    setStoreValue: async (key, value) => Object.assign(store, { [key]: value }),
    getCapabilities: () => [...capabilities],
    hasCapability: (cap) => capabilities.includes(cap),
    addCapability: async (cap) => changes.push(cap),
    removeCapability: async (cap) => changes.push(cap),
    setCapabilityValue: async () => {},
    registerCapabilityListener: quiet,
    setAvailable: async () => {
      device.available = true;
    },
    setUnavailable: async (text) => {
      device.available = text;
    },
  });
  return device;
};

test('a new device does not migrate, a repair works at once and removes the old key, deleting removes the last key', () => withServer(async ({ address, tags }) => {
  const driver = createDriver();
  await driver.onInit();
  const handlers = {};
  const session = { setHandler: (name, handler) => Object.assign(handlers, { [name]: handler }) };
  await driver.onPair(session);
  assert.deepStrictEqual(await handlers.manual_login({ ...address, password: 'secret' }), { warning: null });
  const [{ settings, store, capabilities }] = await handlers.list_devices();
  assert.ok(!capabilities.includes('onoff.gpio0'));

  const device = createRealDevice(driver, { ...settings, pollingInterval: 0, pollingIntervalSlow: 10 }, { ...store, updateCheckTm: Date.now() }, capabilities);
  await device.onInit();
  await waitFor(() => device.available);
  assert.deepStrictEqual([device.changes, device.available], [[], true]);
  const [oldTag] = tags();

  driver.getDevices = () => [device];
  await driver.onRepair(session, device);
  assert.strictEqual((await handlers.getSettings()).host, address.host);
  driver.homey.cloud.getHomeyId = async () => 'cccccccccccccccc';
  assert.deepStrictEqual(await handlers.manual_login({ ...address, password: 'secret' }), { done: true, warning: null });
  await waitFor(() => tags().length === 1 && device.rpi.privateKey === device.getSettings().privateKey);
  assert.strictEqual(tags().length, 1);
  assert.notStrictEqual(tags()[0], oldTag);
  assert.strictEqual(await device.rpi.execute('echo ok'), 'ok');

  await device.onDeleted();
  assert.deepStrictEqual(tags(), []);
}));

test('a refused login asks for a repair and is not retried every second', () => withServer(async ({ address }) => {
  const driver = createDriver();
  await driver.onInit();
  const settings = { ...address, privateKey: userKey.private, pollingIntervalSlow: 10 };
  const device = createRealDevice(driver, settings, {}, driver.getCapabilityList({}));
  const delays = [];
  device.restartDevice = async (delay) => delays.push(delay);
  await device.onInit();
  assert.deepStrictEqual([device.available, delays], ['errors.repair', [60000]]);
}));

test('logins and logouts, in the output of util-linux and of wtmpdb', () => {
  const active = [
    'pi       pts/0        10.0.0.18        2024-08-06T10:52:20+02:00   still logged in   ',
    'john.doe pts/1        fe80::1234:5678  2024-08-06T10:53:20-05:00   still logged in   ',
    'pi       tty1                          2024-08-06T10:54:20+02:00   still logged in   ',
    'pi                                     2024-08-06T10:55:20+02:00   still logged in   ',
    'pi       pts/2        10.0.0.18        2024-08-06T10:56:20+0200 - still logged in           ',
    'pi       pts/3        laptop.lan       2024-08-06T10:57:20+02:00   still logged in   ',
  ];
  const others = [
    'reboot   system boot  6.6.31+rpt-rpi-v 2024-08-06T10:50:14+02:00   still running',
    '',
    'wtmp begins 2024-08-01T10:50:14+02:00',
  ];
  const closed = [
    active[0].replace('  still logged in', '- 2024-08-06T11:06:24+02:00  (00:14)'),
    active[1].replace('  still logged in', '- 2024-08-08T11:06:24-05:00 (2+00:13)'),
    active[2].replace('  still logged in', '- down                       (03:49)'),
    active[3].replace('  still logged in', 'gone - no logout'),
    active[4].replace('still logged in', 'crash                    (03:49)'),
    active[5],
  ];
  const rpi = new RPI({}, quiet);
  const parse = (lines) => rpi.parseLastLogin([...lines, ...others].join('\n'));
  assert.deepStrictEqual(parse(active).map(({ user, tty, host }) => [user, tty, host]), [
    ['pi', 'pts/0', '10.0.0.18'], ['john.doe', 'pts/1', 'fe80::1234:5678'], ['pi', 'tty1', ''],
    ['pi', '', ''], ['pi', 'pts/2', '10.0.0.18'], ['pi', 'pts/3', 'laptop.lan'],
  ]);
  assert.deepStrictEqual(parse(closed).slice(0, 2).map(({ duration }) => duration), ['00:14', '2+00:13']);
  assert.deepStrictEqual(rpi.findLogsDelta([]), { newUsers: [], goneUsers: [] });
  assert.strictEqual(rpi.findLogsDelta(parse(active)).newUsers.length, 6);
  const { newUsers, goneUsers } = rpi.findLogsDelta(parse(closed));
  assert.deepStrictEqual([newUsers.length, goneUsers.map(({ tty }) => tty)], [0, ['pts/0', 'pts/1', 'tty1', '', 'pts/2']]);
  assert.strictEqual(rpi.findLogsDelta(parse(closed)).goneUsers.length, 0);
});

test('a connection that drops around a command is an error, not an empty answer', async () => {
  for (const isAccepted of [false, true]) {
    const server = new Server({ hostKeys: [hostKey.private] }, (client) => {
      client.on('error', quiet);
      client.on('authentication', (ctx) => ctx.accept());
      client.on('session', (accept) => accept().on('exec', (acceptExec) => {
        if (isAccepted) acceptExec();
        setTimeout(() => client.end(), 50);
      }));
    });
    await new Promise((resolve) => {
      server.listen(0, '127.0.0.1', resolve);
    });
    const rpi = new RPI({
      host: '127.0.0.1', port: server.address().port, username: 'pi', password: 'secret',
    }, quiet);
    try {
      await assert.rejects(rpi.silentExec('hostname'), { code: 'connectionError' });
    } finally {
      await rpi.disconnect();
      server.close();
    }
  }
});

test('fan capabilities do not depend on each other', () => {
  const has = (info) => createDriver().getCapabilityList(info).filter((cap) => cap.startsWith('meter_fan'));
  assert.deepStrictEqual(has({ hasFan: false }), []);
  assert.deepStrictEqual(has({ hasFan: false, hasFanPct: true }), ['meter_fan_speed_pct']);
  assert.deepStrictEqual(has({ hasFan: true, hasFanPct: false }), ['meter_fan_speed']);
});

test('pair and repair use the same view, and all languages have the same texts', () => {
  const root = path.join(__dirname, '../..');
  const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');
  assert.strictEqual(read('drivers/rpi/pair/local_login.html'), read('drivers/rpi/repair/repair_local_login.html'));
  const list = (object, prefix = '') => Object.entries(object).flatMap(([key, value]) => (typeof value === 'object' ? list(value, `${prefix}${key}.`) : `${prefix}${key}`)).sort();
  const en = JSON.parse(read('locales/en.json'));
  const expected = list(en);
  const source = ['drivers/rpi/device.js', 'drivers/rpi/driver.js', 'lib/rpi_ssh.js'].map(read).join('\n');
  const codes = [...source.matchAll(/(?:sshError|getError)\('(\w+)'/g)].map(([, code]) => code);
  assert.deepStrictEqual(codes.filter((code) => !en.errors[code]), []);
  for (const file of fs.readdirSync(path.join(root, 'locales'))) assert.deepStrictEqual(list(JSON.parse(read(`locales/${file}`))), expected, file);
});

test('a user without sudo rights gets a warning at pairing and a clear error later', () => withServer(async ({ address }) => {
  const { warning } = await login(createDriver(), { ...address, password: 'secret' });
  assert.strictEqual(warning, 'errors.noSudo');
  const rpi = new RPI({ ...address, password: 'secret' }, quiet);
  try {
    await assert.rejects(rpi.reboot(), { code: 'noSudo' });
    await assert.rejects(rpi.update(), { code: 'noSudo' });
    await assert.rejects(rpi.restartService('ssh'), { code: 'noSudo' });
  } finally {
    await rpi.disconnect();
  }
}, { sudo: false }));

test('a reboot does not stop a command that is still running', () => withServer(async ({ address, sudoLog }) => {
  const rpi = new RPI({ ...address, password: 'secret' }, quiet);
  await rpi.connect();
  const running = rpi.execute('sleep 1; echo done');
  assert.strictEqual(await rpi.reboot(), true);
  assert.match(fs.readFileSync(sudoLog, 'utf8'), /^systemctl reboot$/m);
  assert.strictEqual(await running, 'done');
  await rpi.disconnect();
}));

test('a repair onto other hardware clears the old model and checks GPIO again', () => withServer(async ({ address }) => {
  const driver = createDriver();
  await driver.onInit();
  driver.connect = async () => ({
    rpi: {
      hostKey: 'new',
      getStats: async () => ({
        cpuFanSpeed: 1, cpuFanPwm: null, gpuTemp: null, undervoltage: null, rebootRequired: true,
      }),
      getGPIOStates: async () => ({ method: null }),
      disconnect: quiet,
    },
    sysInfo: { model: 'Raspberry Pi 5' },
    settings: { serial: 'new' },
    warning: null,
  });
  const store = { has_gpio: true };
  const device = createRealDevice(driver, { ...address, serial: 'old' }, store, []);
  Object.assign(device, { lastGpio: { 5: {} }, running: { service: { ssh: true } }, restartDevice: async () => {} });
  const handlers = {};
  await driver.onRepair({ setHandler: (name, handler) => Object.assign(handlers, { [name]: handler }) }, device);
  await handlers.manual_login({});
  assert.deepStrictEqual(store, {
    has_gpio: false, hostKey: 'new', has_fan: true, has_fan_pct: false, has_gpu_temp: false, has_throttled: false, has_apt: true,
  });
  assert.deepStrictEqual([device.lastGpio, device.running], [undefined, undefined]);
}));

test('system info that a system does not give is stored as empty, so a repair clears the old value', () => withServer(async ({ address }) => {
  const { getSysInfo } = RPI.prototype;
  RPI.prototype.getSysInfo = async () => ({
    hostName: 'pc', serial: 'abc', model: null, processors: 4,
  });
  try {
    const { model, processors } = await login(createDriver(), { ...address, password: 'secret' });
    assert.deepStrictEqual([model, processors], ['', '4']);
  } finally {
    RPI.prototype.getSysInfo = getSysInfo;
  }
}));

test('a login that is still busy when the address changes does not store the old host key', () => withServer(async ({ address }) => {
  const driver = createDriver();
  await driver.onInit();
  const store = {};
  const device = createRealDevice(driver, { ...address, password: 'secret', pollingIntervalSlow: 10 }, store, driver.getCapabilityList({}));
  device.unsetStoreValue = async (key) => delete store[key];
  const delays = [];
  device.restartDevice = async (delay) => delays.push(delay);
  device.rpi = new RPI({}, quiet);
  device.rpi.connect = async () => {
    await RPI.prototype.connect.call(device.rpi);
    await device.onSettings({ changedKeys: ['host'] });
  };
  try {
    await device.onInit();
    assert.ok(device.rpi.hostKey);
    assert.deepStrictEqual([store.hostKey, delays], [undefined, [3000]]);
  } finally {
    await device.rpi.disconnect();
  }
}));

test('two sessions that start in the same second are told apart', () => {
  const rpi = new RPI({}, quiet);
  const line = (tty, isActive) => `pi       ${tty}        10.0.0.18        2024-08-06T10:52:20+02:00 ${isActive ? '  still logged in' : '- 2024-08-06T11:06:24+02:00  (00:14)'}`;
  const poll = (...lines) => {
    const { newUsers, goneUsers } = rpi.findLogsDelta(rpi.parseLastLogin(lines.join('\n')));
    return [newUsers.map(({ tty }) => tty), goneUsers.map(({ tty }) => tty)];
  };
  poll(line('pts/0', true));
  assert.deepStrictEqual(poll(line('pts/1', true), line('pts/0', true)), [['pts/1'], []]);
  assert.deepStrictEqual(poll(line('pts/1', true), line('pts/0', false)), [[], ['pts/0']]);
});

test('long user and host names are read in full', () => {
  const [log] = new RPI({}, quiet).parseLastLogin('homeassistant pts/0        a-very-long-host-name.example.lan 2024-08-06T10:52:20+02:00   still logged in');
  assert.deepStrictEqual([log.user, log.tty, log.host], ['homeassistant', 'pts/0', 'a-very-long-host-name.example.lan']);
});

test('the update button exists only on a system with apt, and the manifest has the same capabilities', async () => {
  const driver = createDriver();
  assert.ok(driver.getCapabilityList({ hasApt: true }).includes('button.update_os'));
  assert.ok(!driver.getCapabilityList({ hasApt: false }).includes('button.update_os'));
  await driver.onInit();
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(path.join(__dirname, '../../drivers/rpi/driver.compose.json'), 'utf8')).capabilities, driver.ds.capabilities);
});

const ADMIN = ['meter_updates', 'button.update_os', 'sudo_access'];

test('functions that need sudo are not paired when sudo asks for a password', async () => {
  const pair = ({ address }) => (async () => {
    const driver = createDriver();
    await driver.onInit();
    driver.detect = async () => ({ has_apt: true });
    const handlers = {};
    await driver.onPair({ setHandler: (name, handler) => Object.assign(handlers, { [name]: handler }) });
    await handlers.manual_login({ ...address, password: 'secret' });
    const [{ capabilities, store, settings }] = await handlers.list_devices();
    return [ADMIN.filter((cap) => capabilities.includes(cap)), store.has_sudo, settings.sudo_access];
  })();
  await withServer(async (server) => assert.deepStrictEqual(await pair(server), [ADMIN, true, 'access.on']));
  await withServer(async (server) => assert.deepStrictEqual(await pair(server), [[], false, 'access.off']), { sudo: false });
});

test('functions disappear and come back when the access changes, and an unclear answer changes nothing', async () => {
  const driver = createDriver();
  const settings = {};
  const store = { has_apt: true };
  const device = createRealDevice(driver, settings, store, []);
  let restarts = 0;
  device.restartDevice = async () => {
    restarts += 1;
  };
  const check = async (access) => {
    device.rpi = { getAccess: async () => access };
    await device.detectAccess();
    const capabilities = driver.getCapabilityList({ hasApt: store.has_apt, hasSudo: store.has_sudo, hasDocker: store.has_docker });
    return [ADMIN.every((cap) => capabilities.includes(cap)), capabilities.includes('docker_access'), settings.sudo_access, settings.docker_access, restarts];
  };
  assert.deepStrictEqual(await check(null), [true, true, undefined, undefined, 0]);
  assert.deepStrictEqual(await check({ sudo: false, docker: null }), [false, false, 'access.off', 'access.notInstalled', 1]);
  assert.deepStrictEqual(await check({ sudo: false, docker: false }), [false, false, 'access.off', 'access.off', 1]);
  assert.deepStrictEqual(await check(null), [false, false, 'access.off', 'access.off', 1]);
  assert.deepStrictEqual(await check({ sudo: true, docker: true }), [true, true, 'access.on', 'access.on', 2]);
  assert.deepStrictEqual(await check({ sudo: true, docker: true }), [true, true, 'access.on', 'access.on', 2]);
  assert.ok(driver.getCapabilityList({ hasApt: true, hasSudo: false }).includes('alarm_reboot'));
});

test('flow cards that need sudo or Docker are only for devices that have it', () => {
  const { flow } = JSON.parse(fs.readFileSync(path.join(__dirname, '../../app.json'), 'utf8'));
  const filters = Object.fromEntries(Object.values(flow).flat().map(({ id, args }) => [id, args.find(({ type }) => type === 'device').filter.split('capabilities=')[1]])
    .filter(([, capability]) => capability));
  assert.deepStrictEqual(filters, {
    container_stopped: 'docker_access',
    meter_updates_changed: 'meter_updates',
    container_is_running: 'docker_access',
    list_containers: 'docker_access',
    poweroff: 'sudo_access',
    reboot: 'sudo_access',
    restart_container: 'docker_access',
    restart_service: 'sudo_access',
    start_container: 'docker_access',
    stop_container: 'docker_access',
    update: 'button.update_os',
  });
});

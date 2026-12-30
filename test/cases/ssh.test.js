/* eslint-disable max-classes-per-file, homey-app/global-timers */

'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { execFile } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');
const { Server, utils } = require('ssh2');

const load = Module._load;
Module._load = function loadWithoutHomey(name, ...args) {
  if (name === 'homey') return { Driver: class {}, Device: class {} };
  return load.call(this, name, ...args);
};

const RPI = require('../../lib/rpi_ssh');
const RPiDriver = require('../../drivers/rpi/driver');
const RPiDevice = require('../../drivers/rpi/device');

const generate = (options) => utils.generateKeyPairSync('rsa', { bits: 2048, ...options });
const [hostKey, otherHostKey, userKey] = [generate(), generate(), generate()];
const encryptedKey = generate({ cipher: 'aes256-ctr', rounds: 4, passphrase: 'phrase' });
const quiet = () => {};

const withServer = async (action, { acceptKeys = true, key = hostKey } = {}) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'rpi-'));
  const keysFile = path.join(home, '.ssh/authorized_keys');
  const passwords = [];
  const readKeys = () => (fs.existsSync(keysFile) ? fs.readFileSync(keysFile, 'utf8').split('\n').filter(Boolean) : []);
  const isAllowed = (data) => acceptKeys && readKeys().some((line) => utils.parseKey(line).getPublicSSH().equals(data));
  const server = new Server({ hostKeys: [key.private] }, (client) => {
    client.on('error', quiet);
    client.on('session', (acceptSession) => acceptSession().on('exec', (acceptExec, reject, { command }) => {
      const stream = acceptExec();
      execFile('sh', ['-c', command], { env: { PATH: process.env.PATH, HOME: home } }, (error, stdout) => {
        stream.write(stdout);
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
      address: { host: '127.0.0.1', port: server.address().port, username: 'pi' }, keysFile, passwords, writeKeys, tags,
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
    homey: { __: (key) => key, setInterval: () => 1, clearInterval: quiet },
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

  const device = createRealDevice(driver, { ...settings, pollingInterval: 0, pollingIntervalSlow: 10 }, { ...store }, capabilities);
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
  const expected = list(JSON.parse(read('locales/en.json')));
  for (const file of fs.readdirSync(path.join(root, 'locales'))) assert.deepStrictEqual(list(JSON.parse(read(`locales/${file}`))), expected, file);
});

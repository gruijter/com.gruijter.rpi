'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { FakeRPi } = require('../helpers');

const netDev = (wlan, eth) => `Inter-|   Receive                                                |  Transmit
 face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed
    lo: 9999999 1 0 0 0 0 0 0 9999999 1 0 0 0 0 0 0
  eth0: ${eth[0]} 1 0 0 0 0 0 0 ${eth[1]} 1 0 0 0 0 0 0
 wlan0: ${wlan[0]} 1 0 0 0 0 0 0 ${wlan[1]} 1 0 0 0 0 0 0
 wlan1: 5 1 0 0 0 0 0 0 5 1 0 0 0 0 0 0`;

const rpi4 = {
  names: 'rpi4\naarch64',
  cpuInfo: 'processor\t: 0\nprocessor\t: 1\nprocessor\t: 2\nprocessor\t: 3\nRevision\t: b03111\nSerial\t\t: 1000000003a833d2\nModel\t\t: Raspberry Pi 4 Model B Rev 1.1\n',
  osInfo: 'PRETTY_NAME="Debian GNU/Linux 12 (bookworm)"\nNAME="Debian GNU/Linux"\nVERSION_ID="12"\nVERSION="12 (bookworm)"\n',
  cpuMaxFreq: '1500000',
  model: 'Raspberry Pi 4 Model B Rev 1.1\0',
  serial: '1000000003a833d2\0',
  proc: [
    '89880.12 300000.00',
    '0.21 0.14 0.15 1/78 12345',
    'MemTotal:        4000000 kB\nMemFree:          100000 kB\nMemAvailable:    3240000 kB\nBuffers: 1 kB\nCached: 1 kB',
    'cpu  100 0 100 700 100 0 0 0 0 0\ncpu0 1 1 1 1\nprocs_running 2\nprocs_blocked 1',
  ].join('\n'),
  net: netDev([51140057, 112483994], [100, 200]),
  cpuTemp: '44388',
  cpuFreq: '600000',
  logins: 'pi       pts/0        10.0.0.18        2024-08-06T10:52:20+02:00   still logged in\n\nwtmp begins 2024-08-01T10:50:14+02:00',
  gpuTemp: "temp=50.1'C",
  throttled: 'throttled=0x0',
  apt: '/usr/bin/apt-get',
  kernels: '6.6.31+rpt-rpi-v8\n/lib/modules/6.6.31+rpt-rpi-v8/modules.dep',
  storage: 'Filesystem     1K-blocks    Used Available Use% Mounted on\n/dev/mmcblk0p2  30000000 2400000  27600000   8% /',
  users: ' 14:03:55 up 1 day, 58 min,  2 users,  load average: 0.17, 0.14, 0.15',
};

test('system info of an RPi', async () => {
  assert.deepStrictEqual(await new FakeRPi(rpi4).getSysInfo(), {
    hostName: 'rpi4',
    model: 'Raspberry Pi 4 Model B Rev 1.1',
    revision: 'b03111',
    serial: '1000000003a833d2',
    processors: 4,
    cpuMaxFreq: '1500000',
    osArch: 'aarch64',
    osName: 'Debian GNU/Linux',
    osVersion: '12 (bookworm)',
  });
});

test('a system without a usable serial number uses another identity', async () => {
  const getSerial = async (outputs) => (await new FakeRPi(outputs).getSysInfo()).serial;
  const other = { cpuInfo: 'processor\t: 0\nSerial\t\t: 0000000000000000\n', names: 'other\narmv7l' };
  assert.strictEqual(await getSerial({ ...other, serial: '02c00042\0', uuid: 'abc-123' }), '02c00042');
  assert.strictEqual(await getSerial({ ...other, uuid: 'abc-123', machineId: 'f00d' }), 'abc-123');
  assert.strictEqual(await getSerial({ ...other, machineId: 'f00d' }), 'f00d');
  assert.strictEqual(await getSerial(other), 'other');
  assert.strictEqual(await getSerial({}), null);
});

test('an RPi with a kernel that hides the model in cpuinfo', async () => {
  const { model, serial } = await new FakeRPi({ ...rpi4, cpuInfo: 'processor\t: 0\n' }).getSysInfo();
  assert.deepStrictEqual([model, serial], ['Raspberry Pi 4 Model B Rev 1.1', '1000000003a833d2']);
});

test('half an answer is an error, not a set of empty values', async () => {
  const rpi = new FakeRPi(rpi4);
  rpi.execute = async () => 'Welcome!\n___RPISSH___names\nrpi4\n';
  await assert.rejects(rpi.getSysInfo(), { code: 'commandFailed' });
  rpi.execute = async () => 'unknown command';
  await assert.rejects(rpi.poll({ gpio: true }), { code: 'commandFailed' });
});

test('statistics of an RPi, read with one command', async () => {
  const rpi = new FakeRPi(rpi4);
  await rpi.getSysInfo();
  rpi.commands = [];
  const stats = await rpi.getStats();
  assert.strictEqual(rpi.commands.length, 1);
  const {
    timestamp, lastLogins, ...values
  } = stats;
  assert.ok(timestamp instanceof Date);
  assert.strictEqual(lastLogins.length, 1);
  assert.deepStrictEqual(values, {
    uptime: '1 days, 0:58',
    users: 2,
    loadAvg: 0.21,
    gpuTemp: 50.1,
    cpuTemp: 44.388,
    cpuUsage: undefined,
    cpuScaling: 40,
    memUsage: 19,
    storageUsage: 8,
    totalProcesses: 78,
    activeProcesses: 3,
    runningProcesses: 1,
    ETH0Traffic: { rxBytes: 100, txBytes: 200 },
    WLAN0Traffic: { rxBytes: 51140057, txBytes: 112483994 },
    cpuFanSpeed: null,
    cpuFanPwm: null,
    undervoltage: false,
    overheated: false,
    rebootRequired: false,
  });
});

test('CPU usage is measured between two polls, and waiting for the disk is not usage', async () => {
  const rpi = new FakeRPi({ ...rpi4 });
  await rpi.getStats();
  rpi.outputs.proc = 'cpu  120 0 110 740 130 0 0 0 0 0';
  assert.strictEqual((await rpi.getStats()).cpuUsage, 30);
});

test('fan, old kernel and BusyBox', async () => {
  const rpi = new FakeRPi({
    ...rpi4,
    fan: '2950|75',
    proc: 'MemTotal: 1000 kB\nMemFree: 300 kB\nBuffers: 100 kB\nCached: 200 kB',
    storage: 'Filesystem           1K-blocks      Used Available Use% Mounted on\n/dev/root\n                      30000000 2400000  27600000  12% /',
  });
  const stats = await rpi.getStats();
  assert.deepStrictEqual([stats.cpuFanSpeed, stats.cpuFanPwm, stats.memUsage, stats.storageUsage], [2950, 75, 40, 12]);
});

test('a system where nearly every command fails still gives statistics', async () => {
  const stats = await new FakeRPi({ proc: '60.00 1.00' }).getStats();
  assert.deepStrictEqual([stats.uptime, stats.gpuTemp, stats.cpuTemp, stats.users, stats.lastLogins], ['0:01', null, null, 0, []]);
});

test('GPIO states of pinctrl and of raspi-gpio', async () => {
  const pinctrl = await new FakeRPi({
    gpio: [
      ' 0: ip    pu | hi // ID_SDA/GPIO0 = input',
      ' 4: op dl pd | lo // GPIO4 = output',
      ' 5: op -- pn | hi // GPIO5 = output',
      '28: a5    pu | hi // RGMII_MDIO/GPIO28 = RGMII_MDIO',
    ].join('\n'),
  }).getGPIOStates();
  assert.deepStrictEqual(pinctrl, {
    method: 'pinctrl',
    states: {
      0: {
        level: true, func: 'INPUT', alt: null, pull: 'UP',
      },
      4: {
        level: false, func: 'OUTPUT', alt: null, pull: 'DOWN',
      },
      5: {
        level: true, func: 'OUTPUT', alt: null, pull: 'NONE',
      },
      28: {
        level: true, func: 'ALT', alt: 5, pull: 'UP',
      },
    },
  });
  const old = await new FakeRPi({ gpio: 'BANK0 (GPIO 0 to 27):\nGPIO 0: level=1 func=INPUT pull=UP\nGPIO 42: level=0 func=OUTPUT pull=UP' }).getGPIOStates();
  assert.strictEqual(old.method, 'raspi-gpio');
  assert.deepStrictEqual(Object.values(old.states).map(({ level, func }) => [level, func]), [[true, 'INPUT'], [false, 'OUTPUT']]);
  assert.deepStrictEqual(await new FakeRPi({}).getGPIOStates(), { states: {}, method: null });
  assert.deepStrictEqual(await new FakeRPi({ gpio: 'No GPIO chips found' }).getGPIOStates(), { states: {}, method: null });
});

test('GPIO states of an RPi 0 to 3, which cannot show the pull, and of an RPi 5', async () => {
  const getStates = async (gpio) => Object.values((await new FakeRPi({ gpio }).getGPIOStates()).states)
    .map(({
      level, func, alt, pull,
    }) => [level, func, alt, pull]);
  assert.deepStrictEqual(await getStates(' 0: ip    -- | hi // ID_SDA/GPIO0 = input\n14: a0    -- | hi // TXD0/GPIO14 = TXD0\n17: op dh -- | hi // GPIO17 = output'), [
    [true, 'INPUT', null, null], [true, 'ALT', 0, null], [true, 'OUTPUT', null, null],
  ]);
  assert.deepStrictEqual(await getStates(' 2: no    pu | -- // GPIO2 = none\n 3: no    pu | hi // GPIO3 = none'), [[true, null, null, 'UP']]);
  assert.deepStrictEqual(await getStates('GPIO 2: level=1 alt=0 func=SDA1 pull=UP\nGPIO 3: level=0 fsel=1 func=OUTPUT'), [
    [true, 'SDA1', 0, 'UP'], [false, 'OUTPUT', null, null],
  ]);
});

test('a GPIO is set and read back with one command', async () => {
  const rpi = new FakeRPi({ '{ pinctrl set 5 dh': ' 5: op dh -- | hi // GPIO5 = output' });
  const { states } = await rpi.setGPIOState({ io: 5, high: true });
  assert.deepStrictEqual([states[5].level, states[5].func], [true, 'OUTPUT']);
  assert.deepStrictEqual(rpi.commands, ["sh -c '{ pinctrl set 5 dh && pinctrl get 5; } || { raspi-gpio set 5 dh && raspi-gpio get 5; }'"]);
  await assert.rejects(new FakeRPi({}).setGPIOFunction({ io: 5, output: true }));
  for (const io of ['5; reboot', 54, -1, undefined]) await assert.rejects(rpi.setGPIOState({ io, high: true }), /Invalid GPIO/);
  assert.strictEqual(rpi.commands.length, 1);
});

test('storage, users and GPU temperature are read once a minute', async ({ mock }) => {
  mock.timers.enable({ apis: ['Date'], now: 1e12 });
  const rpi = new FakeRPi(rpi4);
  await rpi.getStats();
  mock.timers.tick(59000);
  const stats = await rpi.getStats();
  assert.ok(!rpi.commands.at(-1).includes('df /'));
  assert.deepStrictEqual([stats.storageUsage, stats.users, stats.gpuTemp], [8, 2, 50.1]);
  mock.timers.tick(1000);
  await rpi.getStats();
  assert.ok(rpi.commands.at(-1).includes('df /'));
});

test('logins and logouts on a system without last', async () => {
  const session = (id, values) => Object.entries(values).map(([key, value]) => `/run/systemd/sessions/${id}:${key}=${value}`).join('\n');
  const homey = session(1, {
    USER: 'pi', CLASS: 'user', STATE: 'active', REMOTE_HOST: '10.0.0.2', REALTIME: '1700000000000000',
  });
  const manager = session(2, { USER: 'pi', CLASS: 'manager', REALTIME: '1700000001000000' });
  const ssh = session(3, {
    USER: 'ann', CLASS: 'user', STATE: 'active', REMOTE_HOST: 'fe80::1', REALTIME: '1700000002000000',
  });
  const screen = session('c4', {
    USER: 'bob', CLASS: 'user', STATE: 'online', TTY: 'tty1', REALTIME: '1700000003000000',
  });
  const rpi = new FakeRPi({ client: '10.0.0.2 5000 10.0.0.3 22' });
  const poll = async (...sessions) => {
    rpi.outputs.logins = ['SESSIONS', homey, manager, ...sessions].join('\n');
    const { newUsers, goneUsers } = rpi.findLogsDelta(await rpi.getLastLogin());
    return [newUsers.map(({ user }) => user), goneUsers.map(({ user }) => user)];
  };
  assert.deepStrictEqual(await poll(), [[], []]);
  assert.deepStrictEqual(await poll(ssh, screen), [['ann', 'bob'], []]);
  assert.deepStrictEqual(await poll(screen), [[], ['ann']]);
  assert.deepStrictEqual(await poll(screen.replace('online', 'closing')), [[], ['bob']]);
  assert.deepStrictEqual(await poll(), [[], []]);
});

test('Docker containers, also one that is stopped and has no ports', async () => {
  const rows = [
    ['CONTAINER ID', 'IMAGE', 'COMMAND', 'CREATED', 'STATUS', 'PORTS', 'NAMES'],
    ['b1a043344f3d', 'lscr.io/linuxserver/qbittorrent:latest', '"/init"', '3 weeks ago', 'Up 3 hours', '0.0.0.0:6881->6881/tcp, 8080/tcp', 'qbittorrent'],
    ['41a67e39a573', 'portainer/portainer-ce', '"/portainer"', '3 weeks ago', 'Exited (0) 2 hours ago', '', 'portainer'],
  ];
  const widths = rows[0].map((_, i) => Math.max(...rows.map((row) => row[i].length)) + 3);
  const output = rows.map((row) => row.map((cell, i) => cell.padEnd(widths[i])).join('').trimEnd()).join('\n');
  const [first, second] = await new FakeRPi({ 'if [ -w /var/run/docker.sock ]; then docker ps -a; else $(command -v sudo) docker ps -a; fi': output }).getContainers();
  assert.deepStrictEqual(Object.keys(first), rows[0]);
  assert.deepStrictEqual(Object.values(first), rows[1]);
  assert.deepStrictEqual(Object.values(second), rows[2]);
  assert.deepStrictEqual(await new FakeRPi({}).getContainers(), []);
});

test('active users, also one without a terminal', async () => {
  assert.deepStrictEqual(await new FakeRPi({ w: 'no header here' }).getUsers(), []);
  const users = await new FakeRPi({
    w: ` 21:44:10 up 1 day,  2 users,  load average: 0.10, 0.10, 0.10
USER     TTY      FROM             LOGIN@   IDLE   JCPU   PCPU WHAT
pi                -                16:24    8:39m  6:07   2.11s /usr/bin/wayfire
pi       pts/0    10.0.0.18        21:44   22:34   0.16s  0.16s -bash`,
  }).getUsers();
  assert.deepStrictEqual(users.map(({ USER, TTY, FROM }) => [USER, TTY, FROM]), [['pi', '-', '-'], ['pi', 'pts/0', '10.0.0.18']]);
});

test('low voltage and heat, also when they passed between two polls', () => {
  const rpi = new FakeRPi({});
  const parse = (value) => Object.values(rpi.parseThrottled(`throttled=${value}`));
  assert.deepStrictEqual(parse('0x50000'), [false, false]);
  assert.deepStrictEqual(parse('0x50005'), [true, false]);
  assert.deepStrictEqual(parse('0xd0000'), [false, true]);
  assert.deepStrictEqual(parse('0xd0000'), [false, false]);
  assert.deepStrictEqual(parse('0x0'), [false, false]);
  assert.deepStrictEqual(parse('0x10000'), [true, false]);
  assert.deepStrictEqual(parse('0x70006'), [false, true]);
  assert.deepStrictEqual(Object.values(rpi.parseThrottled('')), [null, null]);
});

test('a restart is needed for a newer kernel of the same kind', () => {
  const parse = (current, installed, apt = 'apt-get') => new FakeRPi({}).parseReboot({
    apt, kernels: `${current}\n${installed.map((kernel) => `/lib/modules/${kernel}/modules.dep`).join(' ')}`,
  });
  assert.strictEqual(parse('6.6.31+rpt-rpi-v8', ['6.6.31+rpt-rpi-v8', '6.12.25+rpt-rpi-2712']), false);
  assert.strictEqual(parse('6.6.31+rpt-rpi-v8', ['6.6.31+rpt-rpi-v8', '6.12.25+rpt-rpi-v8']), true);
  assert.strictEqual(parse('6.12.25+rpt-rpi-v8', ['6.6.31+rpt-rpi-v8', '6.12.25+rpt-rpi-v8']), false);
  assert.strictEqual(parse('6.1.21-v8+', ['6.1.63-v8+', '6.1.63+']), true);
  assert.strictEqual(parse('6.8.0-1004-raspi', ['6.8.0-1010-raspi']), true);
  assert.strictEqual(parse('6.1.0-9-arm64', ['6.1.0-21-arm64']), true);
  assert.strictEqual(parse('6.6.1', ['*']), false);
  assert.strictEqual(parse('6.6.31', ['7.0.0'], ''), null);
  assert.strictEqual(new FakeRPi({}).parseReboot({ apt: 'apt-get', kernels: '6.6.1\n/lib/modules/*/modules.dep\nREQUIRED' }), true);
});

test('running containers and services', async () => {
  const rpi = new FakeRPi({ containers: '41a67e39a573|portainer\nb1a043344f3d|db,web/db\nOK', services: 'active\nactivating\nfailed' });
  assert.deepStrictEqual(await rpi.poll({ containers: true, services: ['ssh', 'slow', 'bad', 'x"; reboot'] }), {
    gpio: undefined,
    stats: undefined,
    containers: [{ id: '41a67e39a573', names: ['portainer'] }, { id: 'b1a043344f3d', names: ['db', 'web/db'] }],
    services: { ssh: true, slow: null, bad: false },
  });
  assert.ok(!rpi.commands[0].includes('reboot'));
  const other = await new FakeRPi({}).poll({ containers: true, services: ['ssh', 'cron'] });
  assert.deepStrictEqual([other.containers, other.services], [null, null]);
  await assert.rejects(rpi.restartService('x; reboot'), /Invalid service/);
});

test('the number of updates is unknown when the package lists are old', async () => {
  const rpi = new FakeRPi({ 'LC_ALL=C; export LC_ALL;': 'OLD_LISTS\nInst bash [1] (2)' });
  assert.strictEqual(await rpi.getUpdates({ refresh: true }), null);
});

test('list of services and number of updates', async () => {
  const rpi = new FakeRPi({
    'LC_ALL=C systemctl list-units': 'ssh.service   loaded    active   running OpenBSD Secure Shell server\ngone.service  not-found inactive dead    gone.service',
    'LC_ALL=C; export LC_ALL;': 'Inst bash [5.2.15-2+b2] (5.2.15-2+b13 Debian:12)\nConf bash (5.2.15-2+b13 Debian:12)\nInst linux-image-6.12.25 (1:6.12.25-1 Debian:12)\nInst base-files [1] (2)',
  });
  assert.deepStrictEqual(await rpi.getServices(), [{ name: 'ssh', description: 'OpenBSD Secure Shell server' }]);
  assert.strictEqual(await rpi.getUpdates({ refresh: true }), 2);
  await rpi.getUpdates({ refresh: false });
  assert.deepStrictEqual(rpi.commands.slice(1).map((command) => command.includes('apt-get -qq update')), [true, false]);
});

test('no answer about one service is unknown, not stopped', async () => {
  const { services } = await new FakeRPi({}).poll({ services: ['ssh'] });
  assert.strictEqual(services, null);
});

test('an error of vcgencmd is not a temperature', async () => {
  for (const gpuTemp of ["Can't open device file: /dev/vcio\nTry creating a device file with: sudo mknod /dev/vcio c 100 0", 'error=1 error_msg="Command not registered"', '']) {
    assert.strictEqual((await new FakeRPi({ ...rpi4, gpuTemp }).getStats()).gpuTemp, null);
  }
});

test('an update includes new kernels and never asks about a changed config file', async () => {
  const rpi = new FakeRPi({ 'LC_ALL=C': '' });
  await rpi.update();
  await rpi.getUpdates({ refresh: false });
  assert.match(rpi.commands[0], /apt-get upgrade -y --with-new-pkgs -o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold/);
  assert.match(rpi.commands[1], /-s upgrade --with-new-pkgs/);
});

test('container actions use the Docker socket when allowed, and refuse a name with a command in it', async () => {
  const rpi = new FakeRPi({ 'LC_ALL=C': '' });
  await rpi.stopContainer(' my_app.1-db ');
  assert.ok(rpi.commands[0].includes('if [ -w /var/run/docker.sock ]; then docker stop my_app.1-db; else $(command -v sudo) docker stop my_app.1-db; fi'));
  for (const action of ['stopContainer', 'startContainer', 'restartContainer']) {
    for (const id of ['x; reboot', '$(reboot)', '-f', '', 'x\nreboot']) await assert.rejects(rpi[action](id), { code: 'invalidName' });
  }
  assert.strictEqual(rpi.commands.length, 1);
});

test('only a refusal by sudo is reported as missing rights', async () => {
  const rpi = new FakeRPi({});
  const run = (message) => {
    rpi.execute = async () => {
      throw Error(message);
    };
    return rpi.executeAsRoot('true');
  };
  for (const text of [
    'sudo: a password is required', 'sudo: a terminal is required to read the password; either use the -S option',
    'sudo: interactive authentication is required', 'pi is not in the sudoers file.',
  ]) {
    await assert.rejects(run(text), { code: 'noSudo' });
  }
  await assert.rejects(run('E: Could not get lock'), (error) => error.code === undefined && /lock/.test(error.message));
});

test('voltage and heat are read at every poll, not once a minute', async () => {
  const rpi = new FakeRPi({ ...rpi4, throttled: 'throttled=0x50000' });
  assert.strictEqual((await rpi.getStats()).undervoltage, false);
  rpi.outputs.throttled = 'throttled=0x50005';
  assert.strictEqual((await rpi.getStats()).undervoltage, true);
  rpi.outputs.throttled = '';
  assert.strictEqual((await rpi.getStats()).undervoltage, null);
});

test('access to sudo and Docker, with a new login when the user was just added to the docker group', async () => {
  const getAccess = async (answer) => {
    const rpi = new FakeRPi(answer === null ? {} : { '{ [ "$(id -u)" = 0 ]': answer });
    let logins = 0;
    rpi.connect = async () => {
      logins += 1;
    };
    return [await rpi.getAccess(), logins];
  };
  assert.deepStrictEqual(await getAccess(''), [{ sudo: false, docker: null }, 0]);
  assert.deepStrictEqual(await getAccess('ROOT'), [{ sudo: true, docker: null }, 0]);
  assert.deepStrictEqual(await getAccess('ROOT\nDOCKER'), [{ sudo: true, docker: true }, 0]);
  assert.deepStrictEqual(await getAccess('DOCKER'), [{ sudo: false, docker: false }, 0]);
  assert.deepStrictEqual(await getAccess('DOCKER\nDOCKER_ACCESS'), [{ sudo: false, docker: true }, 0]);
  assert.deepStrictEqual(await getAccess('DOCKER\nDOCKER_ACCESS\nNEW_GROUP'), [{ sudo: false, docker: true }, 1]);
  assert.deepStrictEqual(await getAccess(null), [null, 0]);
});

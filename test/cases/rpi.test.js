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
  'cat /proc/cpuinfo': 'processor\t: 0\nprocessor\t: 1\nprocessor\t: 2\nprocessor\t: 3\nRevision\t: b03111\nSerial\t\t: 1000000003a833d2\nModel\t\t: Raspberry Pi 4 Model B Rev 1.1\n',
  'cat /etc/os-release': 'PRETTY_NAME="Debian GNU/Linux 12 (bookworm)"\nNAME="Debian GNU/Linux"\nVERSION_ID="12"\nVERSION="12 (bookworm)"\n',
  'uname -m': 'aarch64',
  'uname -n': 'rpi4',
  'cat /sys/devices/system/cpu/cpu0/cpufreq/scaling_max_freq': '1500000',
  'cat /sys/devices/system/cpu/cpu0/cpufreq/scaling_cur_freq': '600000',
  'uptime -s': '2024-08-05 12:07:42',
  uptime: ' 14:03:55 up 1 day, 58 min,  2 users,  load average: 0.17, 0.14, 0.15',
  'vcgencmd measure_temp': "temp=50.1'C",
  '(for f in /sys/class/thermal': '44388',
  'df /': 'Filesystem     1K-blocks    Used Available Use% Mounted on\n/dev/mmcblk0p2  30000000 2400000  27600000   8% /',
  'cat /proc/net/dev': netDev([51140057, 112483994], [100, 200]),
  'cat /proc/meminfo': 'MemTotal:        4000000 kB\nMemFree:          100000 kB\nMemAvailable:    3240000 kB\nBuffers: 1 kB\nCached: 1 kB',
  'cat /proc/uptime': '89880.12 300000.00',
  'cat /proc/loadavg': '0.21 0.14 0.15 1/78 12345',
  'cat /proc/stat': 'cpu  100 0 100 700 100 0 0 0 0 0\ncpu0 1 1 1 1\nprocs_running 2\nprocs_blocked 1',
  'last -50': 'pi       pts/0        10.0.0.18        2024-08-06T10:52:20+02:00   still logged in\n\nwtmp begins 2024-08-01T10:50:14+02:00',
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

test('a system without a serial number uses the product UUID or the host name', async () => {
  const getSerial = async (outputs) => (await new FakeRPi(outputs).getSysInfo()).serial;
  const pc = { 'cat /proc/cpuinfo': 'processor\t: 0\n', 'uname -n': 'pc' };
  assert.strictEqual(await getSerial({ ...pc, 'cat /sys/class/dmi/id/product_uuid': 'abc-123\n' }), 'abc-123');
  assert.strictEqual(await getSerial(pc), 'pc');
});

test('statistics of an RPi, read with one command', async () => {
  const rpi = new FakeRPi(rpi4);
  await rpi.getSysInfo();
  rpi.commands = [];
  const stats = await rpi.getStats();
  assert.strictEqual(rpi.commands.length, 1);
  const {
    bootDate, timestamp, lastLogins, ...values
  } = stats;
  assert.ok(bootDate instanceof Date && timestamp instanceof Date);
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
  });
});

test('CPU usage is measured between two polls, and waiting for the disk is not usage', async () => {
  const rpi = new FakeRPi({ ...rpi4 });
  await rpi.getStats();
  rpi.outputs['cat /proc/stat'] = 'cpu  120 0 110 740 130 0 0 0 0 0';
  assert.strictEqual((await rpi.getStats()).cpuUsage, 30);
});

test('fan, old kernel and BusyBox', async () => {
  const rpi = new FakeRPi({
    ...rpi4,
    'cat /sys/devices/platform/cooling_fan/hwmon/*/fan1_input': '2950',
    'cat /sys/devices/platform/cooling_fan/hwmon/*/pwm1': '75',
    'cat /proc/meminfo': 'MemTotal: 1000 kB\nMemFree: 300 kB\nBuffers: 100 kB\nCached: 200 kB',
    'df /': 'Filesystem           1K-blocks      Used Available Use% Mounted on\n/dev/root\n                      30000000 2400000  27600000  12% /',
  });
  const stats = await rpi.getStats();
  assert.deepStrictEqual([stats.cpuFanSpeed, stats.cpuFanPwm, stats.memUsage, stats.storageUsage], [2950, 75, 40, 12]);
});

test('a system where nearly every command fails still gives statistics', async () => {
  const stats = await new FakeRPi({ 'cat /proc/uptime': '60.00 1.00' }).getStats();
  assert.deepStrictEqual([stats.uptime, stats.gpuTemp, stats.cpuTemp, stats.users, stats.lastLogins], ['0:01', null, null, 0, []]);
});

test('GPIO states of pinctrl and of raspi-gpio', async () => {
  const pinctrl = await new FakeRPi({
    'pinctrl get': [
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
  const old = await new FakeRPi({ 'raspi-gpio get': 'BANK0 (GPIO 0 to 27):\nGPIO 0: level=1 func=INPUT pull=UP\nGPIO 42: level=0 func=OUTPUT pull=UP' }).getGPIOStates();
  assert.strictEqual(old.method, 'raspi-gpio');
  assert.deepStrictEqual(Object.values(old.states).map(({ level, func }) => [level, func]), [[true, 'INPUT'], [false, 'OUTPUT']]);
  assert.deepStrictEqual(await new FakeRPi({}).getGPIOStates(), { states: {}, method: null });
});

test('setting a GPIO falls back to raspi-gpio', async () => {
  const modern = new FakeRPi({ 'pinctrl set': '' });
  await modern.setGPIOState({ io: 5, high: true });
  await modern.setGPIOFunction({ io: 5, output: false });
  assert.deepStrictEqual(modern.commands, ['pinctrl set 5 dh', 'pinctrl set 5 ip']);
  const old = new FakeRPi({ 'raspi-gpio set': '' });
  await old.setGPIOState({ io: 6, high: false });
  await old.setGPIOFunction({ io: 6, output: true });
  assert.deepStrictEqual(old.commands, ['pinctrl set 6 dl', 'raspi-gpio set 6 dl', 'pinctrl set 6 op', 'raspi-gpio set 6 op']);
  await assert.rejects(new FakeRPi({}).setGPIOState({ io: 5, high: true }));
});

test('Docker containers, also one that is stopped and has no ports', async () => {
  const rows = [
    ['CONTAINER ID', 'IMAGE', 'COMMAND', 'CREATED', 'STATUS', 'PORTS', 'NAMES'],
    ['b1a043344f3d', 'lscr.io/linuxserver/qbittorrent:latest', '"/init"', '3 weeks ago', 'Up 3 hours', '0.0.0.0:6881->6881/tcp, 8080/tcp', 'qbittorrent'],
    ['41a67e39a573', 'portainer/portainer-ce', '"/portainer"', '3 weeks ago', 'Exited (0) 2 hours ago', '', 'portainer'],
  ];
  const widths = rows[0].map((_, i) => Math.max(...rows.map((row) => row[i].length)) + 3);
  const output = rows.map((row) => row.map((cell, i) => cell.padEnd(widths[i])).join('').trimEnd()).join('\n');
  const [first, second] = await new FakeRPi({ 'sudo docker ps -a': output }).getContainers();
  assert.deepStrictEqual(Object.keys(first), rows[0]);
  assert.deepStrictEqual(Object.values(first), rows[1]);
  assert.deepStrictEqual(Object.values(second), rows[2]);
  assert.deepStrictEqual(await new FakeRPi({}).getContainers(), []);
});

test('active users, also one without a terminal', async () => {
  const users = await new FakeRPi({
    w: ` 21:44:10 up 1 day,  2 users,  load average: 0.10, 0.10, 0.10
USER     TTY      FROM             LOGIN@   IDLE   JCPU   PCPU WHAT
pi                -                16:24    8:39m  6:07   2.11s /usr/bin/wayfire
pi       pts/0    10.0.0.18        21:44   22:34   0.16s  0.16s -bash`,
  }).getUsers();
  assert.deepStrictEqual(users.map(({ USER, TTY, FROM }) => [USER, TTY, FROM]), [['pi', '-', '-'], ['pi', 'pts/0', '10.0.0.18']]);
});

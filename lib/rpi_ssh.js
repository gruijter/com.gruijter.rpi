/*
Copyright 2024 -2026, Robin de Gruijter (gruijter@hotmail.com)

This file is part of com.gruijter.rpi.

com.gruijter.rpi is free software: you can redistribute it and/or modify
it under the terms of the GNU General Public License as published by
the Free Software Foundation, either version 3 of the License, or
(at your option) any later version.

com.gruijter.rpi is distributed in the hope that it will be useful,
but WITHOUT ANY WARRANTY; without even the implied warranty of
MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
GNU General Public License for more details.

You should have received a copy of the GNU General Public License
along with com.gruijter.rpi. If not, see <http://www.gnu.org/licenses/>.
*/

'use strict';

const crypto = require('crypto');
const net = require('net');
const { NodeSSH } = require('node-ssh');
const { utils } = require('ssh2');

const defaultPort = 22;
const defaultTimeout = 10000;

const HOST_KEY_ALGOS = [
  'ssh-ed25519', 'ecdsa-sha2-nistp256', 'ecdsa-sha2-nistp384', 'ecdsa-sha2-nistp521', 'rsa-sha2-512', 'rsa-sha2-256', 'ssh-rsa',
];
const KEY_TYPES = [['ed25519', {}], ['rsa', { bits: 2048 }]];
const KEY_DIRS = ['~/.ssh', '/etc/dropbear'];
const KEY_TAG = 'homey-rpi-';
const LEGACY_KEY_TAG = 'com.gruijter.rpi';

const sshError = (code, message) => Object.assign(new Error(message), { code });

const normalizePrivateKey = (text) => {
  const match = text.match(/-----BEGIN ([A-Z ]+)-----([\s\S]+?)-----END \1-----/);
  if (!match || match[2].includes(':')) return text;
  const body = match[2].replace(/\s+/g, '').match(/.{1,64}/g) || [];
  return [`-----BEGIN ${match[1]}-----`, ...body, `-----END ${match[1]}-----`, ''].join('\n');
};

const parsePrivateKey = (privateKey) => {
  const key = privateKey ? utils.parseKey(normalizePrivateKey(privateKey)) : null;
  return Array.isArray(key) ? key[0] : key;
};

const generateKeyPair = (type, options) => new Promise((resolve, reject) => {
  utils.generateKeyPair(type, options, (error, keys) => (error ? reject(error) : resolve(keys)));
});

const hostKeyId = (key) => `${key.toString('latin1', 4, 4 + key.readUInt32BE(0))} ${crypto.createHash('sha256').update(key).digest('base64')}`;

const asShell = (script) => `sh -c '${script.replace(/'/g, "'\\''")}'`;

const getCPUInfo = 'cat /proc/cpuinfo';
const getOSInfo = 'cat /etc/os-release';
const getOSArch = 'uname -m';
const getHostName = 'uname -n';

const getUptime = 'uptime';
const getBootDate = 'uptime -s';
const getNetDevInfo = 'cat /proc/net/dev';
const getGPUTemp = 'vcgencmd measure_temp';
const getCPUTemp = '(for f in /sys/class/thermal/thermal_zone*; do '
  + 'type=$(cat "$f/type" 2>/dev/null); '
  + 'if [ "$type" = "cpu-thermal" ] || [ "$type" = "x86_pkg_temp" ]; then cat "$f/temp"; exit; fi; '
  + 'done; cat /sys/class/thermal/thermal_zone0/temp 2>/dev/null || echo 0)';
const getCPUCurFreq = 'cat /sys/devices/system/cpu/cpu0/cpufreq/scaling_cur_freq';
const getCPUMaxFreq = 'cat /sys/devices/system/cpu/cpu0/cpufreq/scaling_max_freq';
const getMemoryStats = 'cat /proc/meminfo';
const getRootStorageInfo = 'df /';
const getProcUptime = 'cat /proc/uptime';
const getProcLoadAvg = 'cat /proc/loadavg';
const getProcStat = 'cat /proc/stat';

const getUsers = 'w';
const getLastLogin = 'last -50 --time-format iso';

const getCpuFanSpeed = 'cat /sys/devices/platform/cooling_fan/hwmon/*/fan1_input';
const getCpuFanPwm = 'cat /sys/devices/platform/cooling_fan/hwmon/*/pwm1';

const reboot = 'sudo systemctl reboot';
const poweroff = 'sudo systemctl poweroff';
const update = 'sudo apt-get update && sudo apt-get upgrade -y';

const getGPIOStates = 'raspi-gpio get';
const setGPIOState = 'raspi-gpio set';
const getGPIOStatesNew = 'pinctrl get';
const setGPIOStateNew = 'pinctrl set';

const getContainers = 'sudo docker ps -a';
const stopContainer = 'sudo docker stop ';
const startContainer = 'sudo docker start ';
const restartContainer = 'sudo docker restart ';

class RPi {

  constructor(opts, logger) {
    // eslint-disable-next-line no-console
    this.log = logger || console.log;
    this.setOptions(opts || {});
    this.sshClient = null;
    this.connected = false;
    this.lastResponse = undefined;
    this.connectPromise = null;
  }

  setOptions(options) {
    const port = Number(options.port) || defaultPort;
    if (this.host !== options.host || this.port !== port) {
      this.sysInfo = undefined;
      this.oldLogs = undefined;
      this.lastCpuStat = undefined;
    }
    this.host = options.host;
    this.port = port;
    this.username = options.username;
    this.password = options.password;
    this.privateKey = options.privateKey;
    this.passphrase = options.passphrase;
    this.hostKey = options.hostKey || '';
    this.timeout = options.timeout || defaultTimeout;
  }

  getAuth() {
    if (this.password) return { password: this.password };
    if (!this.privateKey) throw sshError('authFailed', 'No password or SSH key');
    const privateKey = normalizePrivateKey(this.privateKey);
    const key = utils.parseKey(privateKey, this.passphrase);
    if (key instanceof Error) throw sshError('invalidKey', key.message);
    return { privateKey, passphrase: this.passphrase || undefined, authHandler: ['publickey'] };
  }

  connect() {
    if (!this.connectPromise) {
      this.connectPromise = this.openConnection().finally(() => {
        this.connectPromise = null;
      });
    }
    return this.connectPromise;
  }

  async openConnection() {
    const { host, hostKey } = this;
    let offeredKey = '';
    const isTrusted = () => !hostKey || hostKey === offeredKey;
    const knownType = hostKey.split(' ')[0].replace('ssh-rsa', 'rsa');
    const isKnownType = (algo) => !!knownType && algo.replace('ssh-rsa', 'rsa').startsWith(knownType);
    try {
      const auth = this.getAuth();
      this.closeClient();
      this.log(`[rpi-ssh] Connecting to ${host} using ${auth.password ? 'username/password' : 'SSH key'}.`);
      const client = new NodeSSH();
      this.sshClient = client;
      await client.connect({
        host,
        port: this.port,
        username: this.username,
        ...auth,
        readyTimeout: this.timeout,
        timeout: this.timeout,
        keepaliveInterval: 10000,
        keepaliveCountMax: 3,
        algorithms: { serverHostKey: [...HOST_KEY_ALGOS].sort((x, y) => isKnownType(y) - isKnownType(x)) },
        hostVerifier: (key) => {
          offeredKey = hostKeyId(key);
          return isTrusted();
        },
      });
      if (client.connection) {
        client.connection.on('error', (err) => {
          if (this.sshClient === client) this.connected = false;
          this.log(`[rpi-ssh] Caught background socket error for ${host}: ${err.message}. Crash prevented.`);
        });
      }
      this.hostKey = offeredKey;
      this.connected = true;
      return true;
    } catch (error) {
      this.connected = false;
      if (offeredKey && !isTrusted()) throw sshError('hostKeyChanged', `${host} has another host key`);
      if (['authFailed', 'invalidKey'].includes(error.code)) throw error;
      throw sshError(error.level === 'client-authentication' ? 'authFailed' : 'connectionError', `SSH connection failed: ${error.message}`);
    }
  }

  static getKeyTag(privateKey) {
    const comment = parsePrivateKey(privateKey)?.comment;
    return comment?.startsWith(KEY_TAG) ? comment : null;
  }

  static hasPassphrase(privateKey) {
    const key = parsePrivateKey(privateKey);
    return key instanceof Error && /encrypted/i.test(key.message);
  }

  static getKeyTagPrefix(homeyId) {
    return `${KEY_TAG}${homeyId.replace(/\W/g, '').slice(0, 12)}-`;
  }

  async installKey(tagPrefix) {
    const tag = `${tagPrefix}${crypto.randomBytes(4).toString('hex')}`;
    for (const [type, options] of KEY_TYPES) {
      const keys = await generateKeyPair(type, { ...options, comment: tag });
      for (const dir of KEY_DIRS) {
        if (await this.addKey(dir, keys.public.trim(), tag)) {
          if (await this.canLogin(keys.private)) return keys.private;
          await this.removeKeys(tag);
        }
      }
    }
    throw sshError('keyInstallFailed', 'The system does not accept a key');
  }

  async addKey(dir, publicKey, tag) {
    const output = await this.silentExec(asShell([
      'umask 077',
      dir === '~/.ssh' ? `mkdir -p ${dir} && chmod 700 ${dir}` : `[ "$(id -u)" = 0 ] && [ -d ${dir} ]`,
      `{ f=$(readlink -f ${dir}/authorized_keys); [ -n "$f" ] || f=${dir}/authorized_keys; }`,
      `{ [ ! -f "$f" ] || awk 1 "$f"; echo '${publicKey}'; } > "$f.homey"`,
      `grep -q '${tag}$' "$f.homey"`,
      'mv "$f.homey" "$f"',
      'echo KEY_SAVED',
    ].join(' && ')));
    return !!output && output.includes('KEY_SAVED');
  }

  async canLogin(privateKey) {
    const rpi = new this.constructor({
      host: this.host, port: this.port, username: this.username, timeout: this.timeout, hostKey: this.hostKey, privateKey,
    }, this.log);
    try {
      await rpi.connect();
      return true;
    } catch (error) {
      if (['authFailed', 'invalidKey'].includes(error.code)) return false;
      throw error;
    } finally {
      await rpi.disconnect();
    }
  }

  async filterKeys(condition) {
    await this.execute(asShell(`umask 077; for d in ${KEY_DIRS.join(' ')}; do f=$(readlink -f $d/authorized_keys); [ -f "$f" ] `
      + `&& awk '${condition} { found = 1 } END { exit !found }' "$f" `
      + `&& awk '!(${condition})' "$f" > "$f.homey" && mv "$f.homey" "$f"; done; true`));
  }

  async removeKeys(tag, keep = []) {
    if (![tag, ...keep].every((text) => /^homey-rpi-[\w-]+$/.test(text))) throw new Error('Invalid key tag');
    await this.filterKeys([`index($0, " ${tag}")`, ...keep.map((text) => `!index($0, " ${text}")`)].join(' && '));
  }

  async removeKey(privateKey) {
    const key = parsePrivateKey(privateKey);
    if (!key || key instanceof Error) return;
    const publicKey = key.getPublicSSH().toString('base64');
    await this.filterKeys(`index($0, "${publicKey}") && (index($0, " ${KEY_TAG}") || index($0, " ${LEGACY_KEY_TAG}"))`);
  }

  closeClient() {
    if (this.sshClient) {
      this.sshClient.dispose();
      this.sshClient = null;
    }
    this.connected = false;
  }

  async disconnect() {
    this.closeClient();
    if (this.connectPromise) await this.connectPromise.catch(() => null);
    this.closeClient();
  }

  async execute(command) {
    if (!this.connected || !this.sshClient || !this.sshClient.isConnected()) {
      await this.connect();
    }
    const result = await this.sshClient.execCommand(command).catch((error) => {
      throw sshError('connectionError', `SSH command failed: ${error.message}`);
    });
    this.lastResponse = result;
    if (result.code === null && !result.signal) throw sshError('connectionError', 'SSH connection lost');
    if (result.code !== 0) throw Error(result.stderr + result.stdout);
    return result.stdout;
  }

  async silentExec(command) {
    try {
      const result = await this.execute(command);
      return result;
    } catch (error) {
      if (error.code) throw error;
      return null;
    }
  }

  async getSysInfo() {
    const [
      hostName,
      osArch,
      cpuInfo,
      cpuMaxFreq,
      osInfo,
    ] = await Promise.all([
      this.silentExec(getHostName),
      this.silentExec(getOSArch),
      this.silentExec(getCPUInfo),
      this.silentExec(getCPUMaxFreq),
      this.silentExec(getOSInfo),
    ]);

    let processors;
    let revision;
    let serial;
    let model;
    if (cpuInfo) {
      processors = (cpuInfo.match(/processor\s+:/g) || []).length;
      const revisionMatch = cpuInfo.match(/Revision\s+:\s+([^\n]+)/);
      revision = revisionMatch ? revisionMatch[1].trim() : null;
      const serialMatch = cpuInfo.match(/Serial\s+:\s+([^\n]+)/);
      serial = serialMatch ? serialMatch[1].trim() : null;
      const modelMatch = cpuInfo.match(/Model\s+:\s+([^\n]+)/);
      model = modelMatch ? modelMatch[1].trim() : null;
    }

    let osName;
    let osVersion;
    if (osInfo) {
      const nameMatch = osInfo.match(/^NAME="([^"]+)"/m);
      osName = nameMatch ? nameMatch[1].trim() : null;
      const versionMatch = osInfo.match(/VERSION="([^"]+)"/);
      osVersion = versionMatch ? versionMatch[1].trim() : null;
    }
    if (!serial) {
      const fallbackUuid = await this.silentExec(
        'cat /sys/class/dmi/id/product_uuid 2>/dev/null || cat /sys/devices/virtual/dmi/id/product_uuid 2>/dev/null || hostname',
      ).catch(() => null);
      serial = fallbackUuid ? fallbackUuid.trim() : (hostName || 'unknown-device');
    }

    const sysInfo = {
      hostName,
      model,
      revision,
      serial,
      processors,
      cpuMaxFreq,
      osArch,
      osName,
      osVersion,
    };
    this.sysInfo = sysInfo;
    return sysInfo;
  }

  findLogsDelta(newLogs, oldLogsXXX) {
    if (!newLogs) throw Error('newLogs missing');
    const { oldLogs } = this;
    let newUsers = [];
    let goneUsers = [];
    if (!oldLogs) {
      this.oldLogs = [...newLogs];
      return { newUsers, goneUsers };
    }
    const isActive = (log) => !log.logoutTime && log.info.includes('still logged in');
    const newLoggedInNow = newLogs.filter(isActive);
    const oldLoggedInNow = oldLogs.filter(isActive);

    newUsers = newLoggedInNow.filter((newLog) => {
      const match = oldLoggedInNow.find((oldLog) => oldLog.loginTime === newLog.loginTime);
      return !match;
    });

    goneUsers = oldLoggedInNow
      .filter((oldLog) => {
        const match = newLogs.find((newLog) => oldLog.loginTime === newLog.loginTime);
        if (!match) {
          return false;
        }
        return !isActive(match);
      })
      .map((oldLog) => {
        let goneLog = newLogs.find((newLog) => oldLog.loginTime === newLog.loginTime);
        if (!goneLog) goneLog = oldLog;
        return goneLog;
      });

    this.oldLogs = [...newLogs];
    return { newUsers, goneUsers };
  }

  parseLastLogin(lastLoginRaw) {
    if (!lastLoginRaw) return [];
    const time = '\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}[+-]\\d{2}:?\\d{2}';
    const regex = new RegExp(`^(\\S+)\\s+(.*?)\\s*(${time})(?:\\s+-\\s+(${time})\\s+\\(([^)]*)\\))?(.*)$`);
    const parseLine = (line) => {
      const match = line.match(regex);
      if (!match) return null;
      const [, user, origin, loginTime, logoutTime = '', duration = '', rest] = match;
      const info = rest.trim().replace(/^-\s+still/, 'still');
      const isSession = !origin.startsWith('system ') && (logoutTime || info);
      if (!isSession) return null;
      const columns = origin.split(/\s+/);
      if (net.isIP(columns[0])) columns.unshift('');
      const [tty, host = ''] = columns;
      return {
        user, tty, host, loginTime, logoutTime, duration, info,
      };
    };
    return lastLoginRaw.split('\n').map(parseLine).filter(Boolean);
  }

  async getLastLogin() {
    const lastLoginRaw = await this.silentExec(getLastLogin);
    return this.parseLastLogin(lastLoginRaw);
  }

  async getUsers() {
    let userArray = [];
    const userInfo = await this.silentExec(getUsers);
    if (userInfo) {
      const lines = userInfo.trim().split('\n');
      const headerLineIndex = lines.findIndex((line) => line.startsWith('USER'));
      const headerLineItems = lines[headerLineIndex].trim().replace('@', '').split(/\s+/);
      const userLines = lines.slice(headerLineIndex + 1);
      userArray = userLines.map((line) => {
        const parts = line.trim().split(/\s+/);
        if (parts.length < headerLineItems.length) parts.splice(1, 0, '-');
        const user = {};
        headerLineItems.forEach((header, idx) => {
          user[header] = parts[idx];
        });
        return user;
      });
    }
    return userArray;
  }

  async getStats() {
    if (!this.sysInfo) await this.getSysInfo();

    const parallelCommandMap = {
      bootDateRaw: getBootDate,
      lastLoginRaw: getLastLogin,
      cpuTempRaw: getCPUTemp,
      gpuTempRaw: getGPUTemp,
      cpuCurFreq: getCPUCurFreq,
      rootStorageInfo: getRootStorageInfo,
      netDevInfo: getNetDevInfo,
      memstat: getMemoryStats,
      uptimeRaw: getProcUptime,
      loadAvgRaw: getProcLoadAvg,
      statRaw: getProcStat,
      usersRaw: getUptime,
      cpuFanSpeedRaw: getCpuFanSpeed,
      cpuFanPwmRaw: getCpuFanPwm,
    };

    const parallelCommandKeys = Object.keys(parallelCommandMap);
    const delimiter = '___RPISSH_DELIM___';

    const combinedCommand = `${parallelCommandKeys
      .map((key) => parallelCommandMap[key])
      .join(`\necho "${delimiter}"\n`)}\ntrue`;

    const stdout = await this.execute(combinedCommand);
    const parts = stdout.split(delimiter);
    const rawResults = {};
    parallelCommandKeys.forEach((key, index) => {
      rawResults[key] = parts[index] ? parts[index].trim() : null;
    });

    const {
      bootDateRaw,
      lastLoginRaw,
      cpuTempRaw,
      gpuTempRaw,
      cpuCurFreq,
      rootStorageInfo,
      netDevInfo,
      memstat,
      uptimeRaw,
      loadAvgRaw,
      statRaw,
      usersRaw,
      cpuFanSpeedRaw,
      cpuFanPwmRaw,
    } = rawResults;

    const bootDate = bootDateRaw ? new Date(bootDateRaw) : null;

    let uptime;
    if (uptimeRaw) {
      const upSecs = parseFloat(uptimeRaw.split(/\s+/)[0]);
      if (!Number.isNaN(upSecs)) {
        const days = Math.floor(upSecs / 86400);
        const hours = Math.floor((upSecs % 86400) / 3600);
        const minutes = Math.floor((upSecs % 3600) / 60);
        uptime = `${days > 0 ? `${days} days, ` : ''}${hours}:${minutes.toString().padStart(2, '0')}`;
      }
    }

    let users = 0;
    if (usersRaw) {
      const userMatch = usersRaw.match(/(\d+)\s+users?/);
      if (userMatch) users = parseInt(userMatch[1], 10);
    }

    let loadAvg;
    let runningProcesses;
    let totalProcesses;
    if (loadAvgRaw) {
      const parts = loadAvgRaw.trim().split(/\s+/);
      if (parts.length >= 4) {
        loadAvg = parseFloat(parts[0]);
        const procs = parts[3].split('/');
        if (procs.length === 2) {
          runningProcesses = parseInt(procs[0], 10);
          totalProcesses = parseInt(procs[1], 10);
        }
      }
    }

    let activeProcesses = runningProcesses || 0;
    let cpuUsage;
    if (statRaw) {
      const procsRunningMatch = statRaw.match(/procs_running\s+(\d+)/);
      const procsBlockedMatch = statRaw.match(/procs_blocked\s+(\d+)/);
      if (procsRunningMatch && procsBlockedMatch) {
        activeProcesses = parseInt(procsRunningMatch[1], 10) + parseInt(procsBlockedMatch[1], 10);
      }

      const cpuMatch = statRaw.match(/^cpu\s+(.*)/m);
      if (cpuMatch) {
        const times = cpuMatch[1].trim().split(/\s+/).map(Number);
        const idleTime = times[3] + (times[4] || 0);
        const totalTime = times.reduce((a, b) => a + b, 0);

        if (this.lastCpuStat) {
          const deltaIdle = idleTime - this.lastCpuStat.idle;
          const deltaTotal = totalTime - this.lastCpuStat.total;
          if (deltaTotal > 0) cpuUsage = Math.round(100 * (1 - (deltaIdle / deltaTotal)));
        }
        this.lastCpuStat = { idle: idleTime, total: totalTime };
      }
    }

    let lastLogins = [];
    if (lastLoginRaw) lastLogins = this.parseLastLogin(lastLoginRaw);

    const cpuTempRawParsed = parseFloat(cpuTempRaw);
    const cpuTemp = !Number.isNaN(cpuTempRawParsed) ? cpuTempRawParsed / 1000 : null;

    let gpuTemp = null;
    if (gpuTempRaw) {
      const match = gpuTempRaw.match(/[-+]?\d*\.?\d+/);
      if (match) {
        const parsedGpu = Number(match[0]);
        if (!Number.isNaN(parsedGpu)) gpuTemp = parsedGpu;
      }
    }

    const { cpuMaxFreq } = this.sysInfo;
    let cpuScaling;
    if (cpuCurFreq && cpuMaxFreq) {
      const cur = parseFloat(cpuCurFreq);
      const max = parseFloat(cpuMaxFreq);
      if (!Number.isNaN(cur) && !Number.isNaN(max) && max > 0) {
        cpuScaling = Math.round(100 * (cur / max));
      }
    }

    let memUsage;
    if (memstat) {
      const totalMatch = memstat.match(/MemTotal:\s+(\d+)/);
      const availMatch = memstat.match(/MemAvailable:\s+(\d+)/);
      if (totalMatch) {
        const totalMemory = parseInt(totalMatch[1], 10);
        if (availMatch) {
          const availableMemory = parseInt(availMatch[1], 10);
          if (totalMemory > 0) {
            const usage = Math.round(100 - (availableMemory / totalMemory) * 100);
            memUsage = Math.max(0, Math.min(100, usage));
          }
        } else {
          const freeMatch = memstat.match(/MemFree:\s+(\d+)/);
          const buffersMatch = memstat.match(/Buffers:\s+(\d+)/);
          const cachedMatch = memstat.match(/Cached:\s+(\d+)/);
          if (freeMatch && buffersMatch && cachedMatch) {
            const availableMemory = parseInt(freeMatch[1], 10) + parseInt(buffersMatch[1], 10) + parseInt(cachedMatch[1], 10);
            if (totalMemory > 0) {
              const usage = Math.round(100 - (availableMemory / totalMemory) * 100);
              memUsage = Math.max(0, Math.min(100, usage));
            }
          }
        }
      }
    }

    let storageUsage;
    if (rootStorageInfo) {
      const lines = rootStorageInfo.trim().split('\n');
      const rootLine = lines.find((line) => line.trim().endsWith(' /'));
      if (rootLine) {
        const dataLine = rootLine.trim().split(/\s+/);
        const pctStr = dataLine.find((val) => val.includes('%'));
        if (pctStr) {
          const val = parseInt(pctStr.replace('%', ''), 10);
          if (!Number.isNaN(val)) {
            storageUsage = Math.max(0, Math.min(100, val));
          }
        }
      }
    }

    const WLAN0Traffic = { rxBytes: 0, txBytes: 0 };
    const ETH0Traffic = { rxBytes: 0, txBytes: 0 };
    if (netDevInfo) {
      let bestWlan = null;
      let bestEth = null;

      const lines = netDevInfo.split('\n');
      lines.forEach((line) => {
        if (!line.includes(':')) return;
        const parts = line.split(':');
        const interfaceName = parts[0].trim();
        const data = parts[1].trim().split(/\s+/);

        const rx = parseInt(data[0], 10) || 0;
        const tx = parseInt(data[8], 10) || 0;
        const total = rx + tx;

        if (interfaceName.startsWith('wl') || interfaceName.startsWith('wlan')) {
          if (!bestWlan || total > bestWlan.total) {
            bestWlan = { rx, tx, total };
          }
        } else if (interfaceName.startsWith('eth') || interfaceName.startsWith('en')) {
          if (!bestEth || total > bestEth.total) {
            bestEth = { rx, tx, total };
          }
        }
      });

      if (bestWlan) {
        WLAN0Traffic.rxBytes = bestWlan.rx;
        WLAN0Traffic.txBytes = bestWlan.tx;
      }
      if (bestEth) {
        ETH0Traffic.rxBytes = bestEth.rx;
        ETH0Traffic.txBytes = bestEth.tx;
      }
    }

    let cpuFanSpeed = null;
    if (cpuFanSpeedRaw) {
      const speed = parseInt(cpuFanSpeedRaw.trim(), 10);
      if (!Number.isNaN(speed)) cpuFanSpeed = speed;
    }

    let cpuFanPwm = null;
    if (cpuFanPwmRaw) {
      const pwm = parseInt(cpuFanPwmRaw.trim(), 10);
      if (!Number.isNaN(pwm)) cpuFanPwm = pwm;
    }

    const timestamp = new Date();

    const stats = {
      bootDate,
      uptime,
      users,
      lastLogins,
      loadAvg,
      gpuTemp,
      cpuTemp,
      cpuUsage,
      cpuScaling,
      memUsage,
      storageUsage,
      totalProcesses,
      activeProcesses,
      runningProcesses,
      ETH0Traffic,
      WLAN0Traffic,
      cpuFanSpeed,
      cpuFanPwm,
      timestamp,
    };
    return stats;
  }

  async getGPIOStates() {
    const gpioStates = {};
    let method;
    let raw = await this.silentExec(getGPIOStatesNew).catch(() => null);
    if (raw) {
      method = 'pinctrl';
      const regex = /(\d+): (\w+)(?:\s+--)?(?:\s+d[hl])?\s+p([und])\s+\|\s+(hi|lo)/g;
      Array.from(raw.matchAll(regex)).forEach((match) => {
        const [, num, mode, pullStr, levelStr] = match;
        const gpio = parseInt(num, 10);
        let func;
        if (mode === 'ip') func = 'INPUT';
        else if (mode === 'op') func = 'OUTPUT';
        else if (mode.startsWith('a')) func = 'ALT';
        let alt = null;
        if (func === 'ALT') alt = parseInt(mode.substring(1), 10);
        const pull = { u: 'UP', d: 'DOWN', n: 'NONE' }[pullStr];
        gpioStates[gpio] = {
          level: levelStr === 'hi',
          func,
          alt,
          pull,
        };
      });
    } else {
      raw = await this.silentExec(getGPIOStates);
      if (!raw) return { states: gpioStates, method: null };
      const regex = /GPIO\s*(\d+):\s*level=(\d)(?:\s*func=(\w+))?(?:\s*alt=(\d+))?(?:\s*pull=(\w+))?/g;
      method = 'raspi-gpio';
      Array.from(raw.matchAll(regex)).forEach((match) => {
        const [, num, level, func, alt, pull] = match;
        gpioStates[parseInt(num, 10)] = {
          level: level === '1',
          func: func || null,
          alt: alt ? parseInt(alt, 10) : null,
          pull: pull || null,
        };
      });
    }
    return { states: gpioStates, method };
  }

  async update() {
    await this.execute(update);
    return true;
  }

  async poweroff() {
    await this.execute(poweroff);
    return true;
  }

  async reboot() {
    await this.execute(reboot);
    return true;
  }

  async setGPIOState(set) {
    const drive = set.high ? 'dh' : 'dl';
    const executed = await this.execute(`${setGPIOStateNew} ${set.io} ${drive}`)
      .then(() => true)
      .catch(() => null);
    if (!executed) await this.execute(`${setGPIOState} ${set.io} ${drive}`);
    return true;
  }

  async setGPIOFunction(set) {
    const func = set.output ? 'op' : 'ip';
    const executed = await this.execute(`${setGPIOStateNew} ${set.io} ${func}`)
      .then(() => true)
      .catch(() => null);
    if (!executed) await this.execute(`${setGPIOState} ${set.io} ${func}`);
    return true;
  }

  async getContainers() {
    let containerInfo = [];
    const infoRaw = await this.silentExec(getContainers);
    if (infoRaw) {
      const lines = infoRaw.trim().split('\n');
      const headerLine = lines[0];

      const headers = [];
      const headerRegex = /[A-Z ]+(?=\s{2,}|$)/g;
      for (const match of headerLine.matchAll(headerRegex)) {
        headers.push({ name: match[0].trim(), start: match.index });
      }
      if (headers.length === 0) return [];

      containerInfo = lines.slice(1).map((line) => {
        return headers.reduce((obj, header, index) => {
          const end = headers[index + 1] ? headers[index + 1].start : line.length;
          obj[header.name] = line.substring(header.start, end).trim();
          return obj;
        }, {});
      });
    }
    return containerInfo;
  }

  async stopContainer(id) {
    await this.execute(stopContainer + id);
    return true;
  }

  async startContainer(id) {
    await this.execute(startContainer + id);
    return true;
  }

  async restartContainer(id) {
    await this.execute(restartContainer + id);
    return true;
  }

}

module.exports = RPi;

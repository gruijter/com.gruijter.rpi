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
const { NodeSSH } = require('node-ssh');
const { utils } = require('ssh2');

const defaultPort = 22;
const defaultTimeout = 10000;

const HOST_KEY_ALGOS = [
  'ssh-ed25519', 'ecdsa-sha2-nistp256', 'ecdsa-sha2-nistp384', 'ecdsa-sha2-nistp521', 'rsa-sha2-512', 'rsa-sha2-256', 'ssh-rsa',
];
const KEY_TYPES = [['ed25519', {}], ['rsa', { bits: 2048 }]];
// OpenSSH, and Dropbear for root on OpenWrt
const KEY_DIRS = ['~/.ssh', '/etc/dropbear'];
const KEY_TAG = 'homey-rpi-';
const LEGACY_KEY_TAG = 'com.gruijter.rpi'; // Comment of the keys made by app versions up to 2.2.0

/** Error with a code that the Homey driver translates for the user. */
const sshError = (code, message) => Object.assign(new Error(message), { code });

// Input fields can drop the line breaks of a pasted key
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

// The login shell of the user can be another one than sh
const asShell = (script) => `sh -c '${script.replace(/'/g, "'\\''")}'`;

// used for system info
const getCPUInfo = 'cat /proc/cpuinfo'; // Raspberry Pi 4 Model B Rev 1.1
const getOSInfo = 'cat /etc/os-release'; // Debian GNU/Linux 12 (bookworm)
const getOSArch = 'uname -m'; // 'aarch64'
const getHostName = 'uname -n'; // 'rpi4'

// used for stats
const getUptime = 'uptime'; // '14:03:55 up 58 min,  2 users,  load average: 0.17, 0.14, 0.15'
const getBootDate = 'uptime -s'; // '2024-08-03 13:05:26'
const getNetDevInfo = 'cat /proc/net/dev';
const getGPUTemp = 'vcgencmd measure_temp'; // "temp=50.1'C"
const getCPUTemp = '(for f in /sys/class/thermal/thermal_zone*; do '
  + 'type=$(cat "$f/type" 2>/dev/null); '
  + 'if [ "$type" = "cpu-thermal" ] || [ "$type" = "x86_pkg_temp" ]; then cat "$f/temp"; exit; fi; '
  + 'done; cat /sys/class/thermal/thermal_zone0/temp 2>/dev/null || echo 0)';
const getCPUCurFreq = 'cat /sys/devices/system/cpu/cpu0/cpufreq/scaling_cur_freq'; // 600000
const getCPUMaxFreq = 'cat /sys/devices/system/cpu/cpu0/cpufreq/scaling_max_freq'; // 1500000
const getMemoryStats = 'cat /proc/meminfo';
const getRootStorageInfo = 'df /';
const getProcUptime = 'cat /proc/uptime';
const getProcLoadAvg = 'cat /proc/loadavg';
const getProcStat = 'cat /proc/stat';

// used for user sessions
const getUsers = 'w';
const getLastLogin = 'last -10 --time-format iso'; // get last logged in/out users

// used for fan monitoring
const getCpuFanSpeed = 'cat /sys/devices/platform/cooling_fan/hwmon/*/fan1_input';
const getCpuFanPwm = 'cat /sys/devices/platform/cooling_fan/hwmon/*/pwm1';

// used for OS commands
const reboot = 'sudo systemctl reboot';
const poweroff = 'sudo systemctl poweroff';
const update = 'sudo apt-get update && sudo apt-get upgrade -y';

// used for GPIO
const getGPIOStates = 'raspi-gpio get';
const setGPIOState = 'raspi-gpio set';
const getGPIOStatesNew = 'pinctrl get';
const setGPIOStateNew = 'pinctrl set';

// used for docker
const getContainers = 'sudo docker ps -a';
const stopContainer = 'sudo docker stop '; // add container name or id
const startContainer = 'sudo docker start '; // add container name or id
const restartContainer = 'sudo docker restart '; // add container name or id

// Represents a SSH session to a remote server.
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

  /**
   * Used at the next connect.
   * @param {object} options - host, port, username, password or privateKey (with passphrase), timeout, and the known hostKey.
   */
  setOptions(options) {
    const port = Number(options.port) || defaultPort;
    if (this.host !== options.host || this.port !== port) {
      // Another system: do not compare it with the previous one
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

  /** Connects once, also when several commands need the connection at the same time. */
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
        // The known type first: a system that gets an extra key type keeps its identity
        algorithms: { serverHostKey: [...HOST_KEY_ALGOS].sort((x, y) => isKnownType(y) - isKnownType(x)) },
        hostVerifier: (key) => {
          offeredKey = hostKeyId(key);
          return isTrusted();
        },
      });
      // Suppress background socket errors so they don't crash the Homey app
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

  /** @returns {string|null} The comment of a key that this app made, null for a key of the user. */
  static getKeyTag(privateKey) {
    const comment = parsePrivateKey(privateKey)?.comment;
    return comment?.startsWith(KEY_TAG) ? comment : null;
  }

  static hasPassphrase(privateKey) {
    const key = parsePrivateKey(privateKey);
    return key instanceof Error && /encrypted/i.test(key.message);
  }

  /** @returns {string} Start of the comment of all keys that a Homey makes. */
  static getKeyTagPrefix(homeyId) {
    return `${KEY_TAG}${homeyId.replace(/\W/g, '').slice(0, 12)}-`;
  }

  /**
   * Makes a key and lets the system accept it.
   * @returns {Promise<string>} The private key, after a successful login with it.
   */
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
    // Through a new file: with full storage the existing keys stay intact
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

  /** Removes the lines for which the awk condition is true from the authorized keys. */
  async filterKeys(condition) {
    await this.execute(asShell(`umask 077; for d in ${KEY_DIRS.join(' ')}; do f=$(readlink -f $d/authorized_keys); [ -f "$f" ] `
      + `&& awk '${condition} { found = 1 } END { exit !found }' "$f" `
      + `&& awk '!(${condition})' "$f" > "$f.homey" && mv "$f.homey" "$f"; done; true`));
  }

  /**
   * @param {string} tag - Removes the keys whose comment starts with this.
   * @param {string[]} [keep] - Tags of keys that stay.
   */
  async removeKeys(tag, keep = []) {
    if (![tag, ...keep].every((text) => /^homey-rpi-[\w-]+$/.test(text))) throw new Error('Invalid key tag');
    await this.filterKeys([`index($0, " ${tag}")`, ...keep.map((text) => `!index($0, " ${text}")`)].join(' && '));
  }

  /** Removes the public key that belongs to a private key, only if this app put it there. */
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
    // A pending connect would else be shared with the next one, which can have another login
    if (this.connectPromise) await this.connectPromise.catch(() => null);
    this.closeClient();
  }

  // Execute a command on the remote server
  async execute(command) {
    if (!this.connected || !this.sshClient || !this.sshClient.isConnected()) {
      await this.connect();
    }
    const result = await this.sshClient.execCommand(command);
    this.lastResponse = result;
    if (result.code !== 0) throw Error(result.stderr + result.stdout);
    return result.stdout;
  }

  // Execute a command on the remote server without error return, except connection errors
  async silentExec(command) {
    try {
      const result = await this.execute(command);
      return result;
    } catch (error) {
      if (!this.connected) throw error;
      return null;
    }
  }

  // get host system info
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

  // helper to find lastLogin delta
  findLogsDelta(newLogs, oldLogsXXX) {
    if (!newLogs) throw Error('newLogs missing');
    const { oldLogs } = this;
    let newUsers = [];
    let goneUsers = [];
    if (!oldLogs) {
      this.oldLogs = [...newLogs];
      return { newUsers, goneUsers };
    }
    // find new logins
    const newLoggedInNow = newLogs.filter((logNew) => !logNew.logoutTime && !logNew.info.includes('gone')); // still logged in
    const oldLoggedInNow = oldLogs.filter((logOld) => !logOld.logoutTime && !logOld.info.includes('gone')); // still logged in

    newUsers = newLoggedInNow.filter((newLog) => {
      const match = oldLoggedInNow.find((oldLog) => oldLog.loginTime === newLog.loginTime);
      return !match;
    });

    goneUsers = oldLoggedInNow
      .filter((oldLog) => {
        const match = newLogs.find((newLog) => oldLog.loginTime === newLog.loginTime);
        if (!match) {
          // The session is no longer in the last -10 history (pushed off),
          // so we cannot verify if they logged out. Do not trigger logout.
          return false;
        }
        // If it is in the history, check if it has logged out
        const isStillLoggedIn = !match.logoutTime && !match.info.includes('gone');
        return !isStillLoggedIn;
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
    const parseLine = (line) => {
      // eslint-disable-next-line max-len
      const regex = /(\w+)\s+(pts\/\d+|\s{3,})\s+(\d+\.\d+\.\d+\.\d+|\s{3,})\s+(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\+\d{2}:\d{2})(?:\s+-\s+(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\+\d{2}:\d{2})\s+\((\d{2}:\d{2})\))?(.*)/;
      const match = line.match(regex);
      if (!match) return null;
      return {
        user: match[1].trim(),
        tty: match[2].trim() || '',
        host: match[3].trim() || '',
        loginTime: match[4],
        logoutTime: match[5] || '',
        duration: match[6] || '',
        info: match[7].trim(),
      };
    };
    const lines = lastLoginRaw.split('\n');
    return lines.map(parseLine).filter(Boolean);
  }

  // get last Login/Out
  async getLastLogin() {
    const lastLoginRaw = await this.silentExec(getLastLogin);
    return this.parseLastLogin(lastLoginRaw);
  }

  // get active user sessions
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

  // get various realtime statistics
  async getStats() {
    if (!this.sysInfo) await this.getSysInfo();

    // Fetch data in parallel batches to maintain speed without overwhelming the RPi.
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
      usersRaw: getUptime, // Fallback to extract connected users
      cpuFanSpeedRaw: getCpuFanSpeed,
      cpuFanPwmRaw: getCpuFanPwm,
    };

    const parallelCommandKeys = Object.keys(parallelCommandMap);
    const delimiter = '___RPISSH_DELIM___';

    // Combine all commands with delimiter echoes and end with true to guarantee exit code 0.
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
        const idleTime = times[3] + (times[4] || 0); // idle + iowait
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
          // Fallback for older Linux kernels missing MemAvailable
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
      // Find the percentage robustly, as formatting differs across distributions (BusyBox vs Coreutils)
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
    let raw = await this.silentExec(getGPIOStatesNew).catch(() => null); // pinctrl
    if (raw) {
      method = 'pinctrl';
      // Parse new format: "0: ip    pu | hi // ID_SDA/GPIO0 = input" or "0: op -- pu | lo // GPIO0 = output"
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
      // Parse old format: "GPIO XX: level=X [func=XXX] [alt=X] [pull=XXX]"
      raw = await this.silentExec(getGPIOStates); // raspi-gpio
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

  // set a GPIO output { io: number , high: boolean}
  async setGPIOState(set) {
    const drive = set.high ? 'dh' : 'dl';
    const executed = await this.execute(`${setGPIOStateNew} ${set.io} ${drive}`)
      .then(() => true)
      .catch(() => null);
    if (!executed) await this.execute(`${setGPIOState} ${set.io} ${drive}`);
    return true;
  }

  // set a GPIO output { io: number , output: boolean}
  async setGPIOFunction(set) {
    const func = set.output ? 'op' : 'ip';
    const executed = await this.execute(`${setGPIOStateNew} ${set.io} ${func}`)
      .then(() => true)
      .catch(() => null);
    if (!executed) await this.execute(`${setGPIOState} ${set.io} ${func}`);
    return true;
  }

  // docker get containerInfo
  async getContainers() {
    let containerInfo = [];
    const infoRaw = await this.silentExec(getContainers);
    if (infoRaw) {
      const lines = infoRaw.trim().split('\n');
      const headerLine = lines[0];

      // Identify the starting index of each column header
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

  // docker stop container
  async stopContainer(id) {
    await this.execute(stopContainer + id);
    return true;
  }

  // docker start container
  async startContainer(id) {
    await this.execute(startContainer + id);
    return true;
  }

  // docker restart container
  async restartContainer(id) {
    await this.execute(restartContainer + id);
    return true;
  }

}

module.exports = RPi;

/*
sysInfo:
{
  hostName: 'rpi4',
  model: 'Raspberry Pi 4 Model B Rev 1.1',
  revision: 'b03111',
  serial: '1000000003a833d2',
  processors: 4,
  cpuMaxFreq: '1500000',
  osArch: 'aarch64',
  osName: 'Debian GNU/Linux',
  osVersion: '12 (bookworm)'
}

getStats:
{
  bootDate: 2024-08-05T10:07:42.000Z,
  uptime: '1 day, 17 min',
  users: 1,
  loadAvg: 0.21,
  gpuTemp: 44.4,
  cpuTemp: 44.388,
  cpuUsage: 21,
  cpuScaling: 100,
  memUsage: 19,
  storageUsage: 8,
  totalProcesses: 78,
  activeProcesses: 48,
  runningProcesses: 1,
  ETH0Traffic: { rxBytes: 0, txBytes: 0 },
  WLAN0Traffic: { rxBytes: 51140057, txBytes: 112483994 },
  timestamp: 2024-08-06T11:25:06.926Z
}

getLastLogin:
[
  {
    user: 'pi',
    tty: null,
    host: null,
    loginTime: '2024-08-06T11:52:42+02:00',
    logoutTime: null,
    duration: null,
    info: 'still logged in'                    >> = 'LOGIN' VIA VNC (tty = null)
  },
  {
    user: 'pi',
    tty: null,
    host: null,
    loginTime: '2024-08-06T11:10:36+02:00',
    logoutTime: null,
    duration: null,
    info: 'gone - no logout'                    >> = 'LOGOUT' VIA VNC (tty = null)
  },
  {
    user: 'pi',
    tty: 'pts/1',
    host: '10.0.0.36',
    loginTime: '2024-08-06T10:58:14+02:00',
    logoutTime: '2024-08-06T11:06:24+02:00',    >> = LOGOUT VIA SSH (tty = 'pts/..')
    duration: '00:08',
    info: ''
  },
  {
    user: 'pi',
    tty: 'pts/0',
    host: '10.0.0.18',
    loginTime: '2024-08-06T10:52:20+02:00',
    logoutTime: null,
    duration: null,
    info: 'still logged in'                     >> = LOGIN VIA SSH (tty = 'pts/..')
  },
  {
    user: 'pi',
    tty: 'pts/0',
    host: '10.0.0.36',
    loginTime: '2024-08-05T22:13:46+02:00',
    logoutTime: '2024-08-05T22:14:00+02:00',
    duration: '00:00',
    info: ''
  },
  {
  user: 'pi',
  tty: null,
  host: null,
  loginTime: '2024-08-08T10:56:20+02:00',
  logoutTime: null,
  duration: null,
  info: '- down                       (03:49)'      >> = LOGOUT after reboot????
  },
]

getUsers:
[
  {
    USER: 'pi',
    TTY: '-',
    FROM: '-',
    LOGIN: '16:24',
    IDLE: '8:39m',
    JCPU: '6:07',
    PCPU: '2.11s',
    WHAT: '/usr/bin/wayfire'
  },
  {
    USER: 'pi',
    TTY: 'tty1',
    FROM: '-',
    LOGIN: 'Fri23',
    IDLE: '24:32m',
    JCPU: '0.09s',
    PCPU: '0.06s',
    WHAT: '-bash'
  },
  {
    USER: 'pi',
    TTY: 'pts/0',
    FROM: '10.0.0.18',
    LOGIN: '21:44',
    IDLE: '22:34',
    JCPU: '0.16s',
    PCPU: '0.16s',
    WHAT: '-bash'
  }
]

GPIO States:
{
  '0': { level: true, func: 'INPUT', alt: null, fsel: NaN, pull: 'UP' },
  '1': { level: true, func: 'INPUT', alt: null, fsel: NaN, pull: 'UP' },
  '2': { level: true, func: 'INPUT', alt: null, fsel: NaN, pull: 'UP' },
  '3': { level: true, func: 'INPUT', alt: null, fsel: NaN, pull: 'UP' },
  '4': { level: true, func: 'INPUT', alt: null, fsel: NaN, pull: 'UP' },
  '5': { level: true, func: 'INPUT', alt: null, fsel: NaN, pull: 'UP' },
  '6': { level: true, func: 'INPUT', alt: null, fsel: NaN, pull: 'UP' },
  '7': { level: true, func: 'INPUT', alt: null, fsel: NaN, pull: 'UP' },
  '8': { level: true, func: 'INPUT', alt: null, fsel: NaN, pull: 'UP' },
  '9': { level: false, func: 'INPUT', alt: null, fsel: NaN, pull: 'DOWN' },
  '10': { level: false, func: 'INPUT', alt: null, fsel: NaN, pull: 'DOWN' },
  '11': { level: false, func: 'INPUT', alt: null, fsel: NaN, pull: 'DOWN' },
  '12': { level: false, func: 'INPUT', alt: null, fsel: NaN, pull: 'DOWN' },
  '13': { level: false, func: 'INPUT', alt: null, fsel: NaN, pull: 'DOWN' },
  '14': { level: true, func: 'INPUT', alt: null, fsel: NaN, pull: 'NONE' },
  '15': { level: true, func: 'INPUT', alt: null, fsel: NaN, pull: 'UP' },
  '16': { level: false, func: 'INPUT', alt: null, fsel: NaN, pull: 'DOWN' },
  '17': { level: false, func: 'INPUT', alt: null, fsel: NaN, pull: 'DOWN' },
  '18': { level: false, func: 'INPUT', alt: null, fsel: NaN, pull: 'DOWN' },
  '19': { level: false, func: 'INPUT', alt: null, fsel: NaN, pull: 'DOWN' },
  '20': { level: false, func: 'INPUT', alt: null, fsel: NaN, pull: 'DOWN' },
  '21': { level: false, func: 'INPUT', alt: null, fsel: NaN, pull: 'DOWN' },
  '22': { level: false, func: 'INPUT', alt: null, fsel: NaN, pull: 'DOWN' },
  '23': { level: false, func: 'INPUT', alt: null, fsel: NaN, pull: 'DOWN' },
  '24': { level: false, func: 'INPUT', alt: null, fsel: NaN, pull: 'DOWN' },
  '25': { level: false, func: 'INPUT', alt: null, fsel: NaN, pull: 'DOWN' },
  '26': { level: false, func: 'INPUT', alt: null, fsel: NaN, pull: 'DOWN' },
  '27': { level: false, func: 'INPUT', alt: null, fsel: NaN, pull: 'DOWN' },
  '28': { level: true, func: 'RGMII_MDIO', alt: 5, fsel: NaN, pull: 'UP' },
  '29': { level: false, func: 'RGMII_MDC', alt: 5, fsel: NaN, pull: 'DOWN' },
  '30': { level: false, func: 'CTS0', alt: 3, fsel: NaN, pull: 'UP' },
  '31': { level: false, func: 'RTS0', alt: 3, fsel: NaN, pull: 'NONE' },
  '32': { level: true, func: 'TXD0', alt: 3, fsel: NaN, pull: 'NONE' },
  '33': { level: true, func: 'RXD0', alt: 3, fsel: NaN, pull: 'UP' },
  '34': { level: true, func: 'SD1_CLK', alt: 3, fsel: NaN, pull: 'NONE' },
  '35': { level: true, func: 'SD1_CMD', alt: 3, fsel: NaN, pull: 'UP' },
  '36': { level: true, func: 'SD1_DAT0', alt: 3, fsel: NaN, pull: 'UP' },
  '37': { level: true, func: 'SD1_DAT1', alt: 3, fsel: NaN, pull: 'UP' },
  '38': { level: true, func: 'SD1_DAT2', alt: 3, fsel: NaN, pull: 'UP' },
  '39': { level: true, func: 'SD1_DAT3', alt: 3, fsel: NaN, pull: 'UP' },
  '40': { level: false, func: 'PWM1_0', alt: 0, fsel: NaN, pull: 'NONE' },
  '41': { level: false, func: 'PWM1_1', alt: 0, fsel: NaN, pull: 'NONE' },
  '42': { level: false, func: 'OUTPUT', alt: null, fsel: NaN, pull: 'UP' },
  '43': { level: true, func: 'INPUT', alt: null, fsel: NaN, pull: 'UP' },
  '44': { level: true, func: 'INPUT', alt: null, fsel: NaN, pull: 'UP' },
  '45': { level: true, func: 'INPUT', alt: null, fsel: NaN, pull: 'UP' },
  '46': { level: false, func: 'INPUT', alt: null, fsel: NaN, pull: 'UP' },
  '47': { level: false, func: 'INPUT', alt: null, fsel: NaN, pull: 'UP' },
  '48': { level: false, func: 'INPUT', alt: null, fsel: NaN, pull: 'DOWN' },
  '49': { level: false, func: 'INPUT', alt: null, fsel: NaN, pull: 'DOWN' },
  '50': { level: false, func: 'INPUT', alt: null, fsel: NaN, pull: 'DOWN' },
  '51': { level: false, func: 'INPUT', alt: null, fsel: NaN, pull: 'DOWN' },
  '52': { level: false, func: 'INPUT', alt: null, fsel: NaN, pull: 'DOWN' },
  '53': { level: false, func: 'INPUT', alt: null, fsel: NaN, pull: 'DOWN' }
}

getContainers:
[
  {
    'CONTAINER ID': 'b1a043344f3d',
    IMAGE: 'lscr.io/linuxserver/qbittorrent:latest',
    COMMAND: '"/init"',
    CREATED: '3 weeks ago',
    STATUS: 'Up 3 hours',
    PORTS: '0.0.0.0:6881->6881/tcp, :::6881->6881/tcp, 0.0.0.0:8888->8888/tcp, 0.0.0.0:6881->6881/udp, :::8888->8888/tcp, :::6881->6881/udp, 8080/tcp',
    NAMES: 'qbittorrent'
  },
  {
    'CONTAINER ID': '41a67e39a573',
    IMAGE: 'portainer/portainer-ce',
    COMMAND: '"/portainer"',
    CREATED: '3 weeks ago',
    STATUS: 'Up 3 hours',
    PORTS: '8000/tcp, 9443/tcp, 0.0.0.0:9000->9000/tcp, :::9000->9000/tcp',
    NAMES: 'portainer'
  }
]

*/

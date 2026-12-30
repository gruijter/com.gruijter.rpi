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

const SEPARATOR = '___RPISSH___';
const SLOW_INTERVAL = 60 * 1000;

const sysInfoCommands = {
  names: 'uname -n; uname -m',
  cpuInfo: 'cat /proc/cpuinfo',
  osInfo: 'cat /etc/os-release',
  cpuMaxFreq: 'cat /sys/devices/system/cpu/cpu0/cpufreq/scaling_max_freq',
  model: 'cat /proc/device-tree/model',
  serial: 'cat /proc/device-tree/serial-number',
  uuid: 'cat /sys/class/dmi/id/product_uuid',
  machineId: 'cat /etc/machine-id',
};

const statsCommands = {
  proc: 'cat /proc/uptime /proc/loadavg /proc/meminfo /proc/stat',
  net: 'cat /proc/net/dev',
  cpuTemp: 'z=/sys/class/thermal/thermal_zone0; for d in /sys/class/thermal/thermal_zone*; do n=; read -r n < "$d/type"; '
    + 'case "$n" in *cpu*|x86_pkg_temp|soc*) z=$d; break;; esac; done; v=; read -r v < "$z/temp"; echo "$v"',
  cpuFreq: 'v=; read -r v < /sys/devices/system/cpu/cpu0/cpufreq/scaling_cur_freq; echo "$v"',
  fan: 'for d in /sys/devices/platform/cooling_fan/hwmon/* /sys/class/hwmon/*; do n=; read -r n < "$d/name"; '
    + 'case "$d:$n" in *cooling_fan*:?*|*:pwmfan) f=; p=; read -r f < "$d/fan1_input"; read -r p < "$d/pwm1"; echo "$f|$p"; break;; esac; done',
  client: 'echo "$SSH_CONNECTION"',
  throttled: 'vcgencmd get_throttled',
  logins: 'if command -v last > /dev/null; then last -50 -w --time-format iso; '
    + "else echo SESSIONS; grep -HsE '^(USER|TTY|DISPLAY|REMOTE_HOST|CLASS|STATE|REALTIME)=' /run/systemd/sessions/*[0-9]; fi",
};

const slowStatsCommands = {
  gpuTemp: 'vcgencmd measure_temp',
  storage: 'df /',
  users: 'uptime',
  apt: 'command -v apt-get',
  kernels: 'v=; read -r v < /proc/sys/kernel/osrelease; echo "$v"; echo /lib/modules/*/modules.dep; if [ -e /run/reboot-required ]; then echo REQUIRED; fi',
};

const GPIO_TOOLS = ['pinctrl', 'raspi-gpio'];
const withGPIOTool = (getCommand) => GPIO_TOOLS.map((tool) => `{ ${getCommand(tool)}; }`).join(' || ');
const getGPIO = withGPIOTool((tool) => `${tool} get 0-53`);

const getUsers = 'w';

const ROOT = '$(command -v sudo)';
const reboot = `${ROOT} systemctl reboot || ${ROOT} reboot`;
const poweroff = `${ROOT} systemctl poweroff || ${ROOT} poweroff`;
// stdin is closed, so dpkg may not ask what to do with a changed config file: keep it
const update = `${ROOT} apt-get update && ${ROOT} apt-get upgrade -y --with-new-pkgs -o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold`;
// sudo -l also succeeds for a user who may run only some commands without a password
const checkAccess = [
  '{ [ "$(id -u)" = 0 ] || sudo -n true || sudo -n -l; } > /dev/null 2>&1 && echo ROOT',
  's=/var/run/docker.sock; if [ -e $s ] || command -v docker > /dev/null; then echo DOCKER; if [ -w $s ]; then echo DOCKER_ACCESS; '
    + 'elif id -nG "$(id -un)" | grep -qw docker; then echo DOCKER_ACCESS; if [ -e $s ]; then echo NEW_GROUP; fi; fi; fi',
].join('; ');
const isRootRefused = (text) => /^sudo(-rs)?: .* required|is not in the sudoers file/m.test(text);
const docker = (args) => `if [ -w /var/run/docker.sock ]; then docker ${args}; else ${ROOT} docker ${args}; fi`;
const getRunning = `${docker("ps --filter status=running --format '{{.ID}}|{{.Names}}'")} && echo OK`;
const getServices = 'systemctl list-units --type=service --all --plain --no-legend --no-pager';
const countUpdates = 'nice -n 19 apt-get -qq -s upgrade --with-new-pkgs';
const refreshUpdates = `${ROOT} nice -n 19 apt-get -qq update > /dev/null 2>&1 || [ -n "$(find /var/lib/apt/lists -maxdepth 0 -mtime -2)" ] || echo OLD_LISTS`;

const isServiceName = (name) => /^\w[\w.@:\\-]*$/.test(name);
const isContainerName = (name) => /^\w[\w.-]*$/.test(name);
const getLogKey = ({ key, loginTime, tty }) => key || `${loginTime} ${tty}`;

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
      this.slowStats = undefined;
      this.sessions = undefined;
      this.lastThrottled = undefined;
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
    if (![].concat(key)[0].getPrivatePEM()) throw sshError('invalidKey', 'This is a public key');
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
        keepaliveInterval: 30000,
        keepaliveCountMax: 2,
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

  createConnection(auth) {
    return new this.constructor({
      host: this.host, port: this.port, username: this.username, timeout: this.timeout, hostKey: this.hostKey, ...auth,
    }, this.log);
  }

  async canLogin(privateKey) {
    const rpi = this.createConnection({ privateKey });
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

  async executeAsRoot(command) {
    try {
      return await this.execute(asShell(`LC_ALL=C; export LC_ALL; ${command}`));
    } catch (error) {
      if (!error.code && isRootRefused(error.message)) throw sshError('noSudo', error.message);
      throw error;
    }
  }

  // docker is null when it is not installed
  async getAccess() {
    const output = await this.silentExec(asShell(checkAccess));
    if (output === null) return null;
    const lines = output.split('\n').map((line) => line.trim());
    const sudo = lines.includes('ROOT');
    // A new group works only after a new login
    if (!sudo && lines.includes('NEW_GROUP')) await this.connect();
    return { sudo, docker: lines.includes('DOCKER') ? sudo || lines.includes('DOCKER_ACCESS') : null };
  }

  async runSections(commands) {
    const script = Object.entries(commands).map(([name, command]) => `echo "${SEPARATOR}${name}"; ${command}`).join('; ');
    const output = await this.execute(asShell(`LC_ALL=C; export LC_ALL; { ${script}; } 2> /dev/null; echo "${SEPARATOR}END"`));
    const sections = {};
    for (const part of output.split(SEPARATOR).slice(1)) {
      const [name] = part.split('\n', 1);
      sections[name.trim()] = part.slice(name.length).replace(/\0/g, '').trim();
    }
    if (sections.END === undefined) throw sshError('commandFailed', 'Incomplete answer');
    return sections;
  }

  async getSysInfo() {
    const sections = await this.runSections(sysInfoCommands);
    const [hostName = null, osArch = null] = sections.names.split('\n').map((name) => name.trim() || null);
    const getValue = (text, regex) => {
      const match = text.match(regex);
      return match ? match[1].trim() : null;
    };
    const { cpuInfo, osInfo } = sections;
    const isSerial = (text) => /[1-9a-z]/i.test(text || '');
    const serials = [getValue(cpuInfo, /^Serial\s*:\s*(\S+)/m), sections.serial, sections.uuid, sections.machineId];
    const sysInfo = {
      hostName,
      model: getValue(cpuInfo, /^Model\s*:\s*(.+)/m) || sections.model || null,
      revision: getValue(cpuInfo, /^Revision\s*:\s*(\S+)/m),
      serial: serials.find(isSerial) || hostName,
      processors: (cpuInfo.match(/^processor\s*:/gm) || []).length || null,
      cpuMaxFreq: sections.cpuMaxFreq || null,
      osArch,
      osName: getValue(osInfo, /^NAME="?([^"\n]+)/m),
      osVersion: getValue(osInfo, /^VERSION="?([^"\n]+)/m) || getValue(osInfo, /^VERSION_ID="?([^"\n]+)/m),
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
      const match = oldLoggedInNow.find((oldLog) => getLogKey(oldLog) === getLogKey(newLog));
      return !match;
    });

    goneUsers = oldLoggedInNow
      .filter((oldLog) => {
        const match = newLogs.find((newLog) => getLogKey(oldLog) === getLogKey(newLog));
        if (!match) {
          return false;
        }
        return !isActive(match);
      })
      .map((oldLog) => {
        let goneLog = newLogs.find((newLog) => getLogKey(oldLog) === getLogKey(newLog));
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

  parseLogins(raw, client) {
    return raw.startsWith('SESSIONS') ? this.parseSessions(raw, client) : this.parseLastLogin(raw);
  }

  parseSessions(raw, client = '') {
    const [ownHost] = client.split(' ');
    const files = {};
    for (const line of raw.split('\n')) {
      const match = line.match(/^(.+?):([A-Z_]+)=(.*)$/);
      if (match) files[match[1]] = { ...files[match[1]], [match[2]]: match[3] };
    }
    const sessions = {};
    for (const session of Object.values(files)) {
      const {
        USER, TTY, DISPLAY, REMOTE_HOST, CLASS, STATE, REALTIME,
      } = session;
      const isTerminal = !!(TTY || DISPLAY);
      const isOther = !!REMOTE_HOST && REMOTE_HOST !== ownHost;
      const start = Number(REALTIME) / 1000;
      if (USER && CLASS === 'user' && STATE !== 'closing' && start > 0 && (isTerminal || isOther)) {
        const loginTime = new Date(start).toISOString();
        sessions[REALTIME] = {
          key: REALTIME, user: USER, tty: TTY || '', host: REMOTE_HOST || '', loginTime, logoutTime: '', duration: '', info: 'still logged in',
        };
      }
    }
    const logoutTime = new Date().toISOString();
    const closed = Object.values(this.sessions || {})
      .filter(({ key }) => !sessions[key])
      .map((session) => ({ ...session, logoutTime, info: '' }));
    this.sessions = sessions;
    return [...Object.values(sessions), ...closed];
  }

  async getLastLogin() {
    const { logins, client } = await this.runSections({ logins: statsCommands.logins, client: statsCommands.client });
    return this.parseLogins(logins, client);
  }

  async getUsers() {
    let userArray = [];
    const userInfo = await this.silentExec(getUsers);
    if (userInfo) {
      const lines = userInfo.trim().split('\n');
      const headerLineIndex = lines.findIndex((line) => line.startsWith('USER'));
      if (headerLineIndex < 0) return [];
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
    return (await this.poll({ stats: true })).stats;
  }

  async getGPIOStates() {
    return (await this.poll({ gpio: true })).gpio;
  }

  async poll({
    stats, gpio, containers, services = [],
  }) {
    if (stats && !this.sysInfo) await this.getSysInfo();
    const units = [...new Set(services)].filter(isServiceName);
    const now = Date.now();
    const isSlowDue = !this.slowStats || Math.abs(now - this.slowStats.time) >= SLOW_INTERVAL;
    const sections = await this.runSections({
      ...(gpio && { gpio: getGPIO }),
      ...(stats && statsCommands),
      ...(stats && isSlowDue && slowStatsCommands),
      ...(containers && { containers: getRunning }),
      ...(units.length && { services: `systemctl is-active ${units.map((name) => `"${name}"`).join(' ')}` }),
    });
    if (stats && isSlowDue) {
      this.slowStats = {
        time: now, gpuTemp: sections.gpuTemp, storage: sections.storage, users: sections.users, rebootRequired: this.parseReboot(sections),
      };
    }
    return {
      gpio: gpio && this.parseGPIO(sections.gpio),
      stats: stats && this.parseStats({ ...sections, ...this.parseThrottled(sections.throttled), ...this.slowStats }),
      containers: containers ? this.parseRunning(sections.containers) : null,
      services: units.length ? this.parseServices(units, sections.services) : null,
    };
  }

  parseThrottled(raw) {
    const match = raw.match(/throttled=(0x[0-9a-f]+)/i);
    if (!match) return { undervoltage: null, overheated: null };
    const value = Number(match[1]);
    const since = value >> 16;
    const flags = (value & 15) | (this.lastThrottled === undefined ? 0 : since & ~this.lastThrottled);
    this.lastThrottled = since;
    const undervoltage = !!(flags & 1);
    return { undervoltage, overheated: !!(flags & 8) || (!!(flags & 4) && !undervoltage) };
  }

  parseReboot({ apt, kernels }) {
    if (!apt) return null;
    if (/^REQUIRED$/m.test(kernels)) return true;
    const getFlavour = (kernel) => kernel.replace(/^\d+(\.\d+)*(\+\w+(?=-))?(-\d+)*-?/, '');
    const [current] = kernels.split('\n');
    return [...kernels.matchAll(/\/lib\/modules\/([^/\s*]+)\/modules\.dep/g)].some(([, kernel]) => getFlavour(kernel) === getFlavour(current)
      && kernel.localeCompare(current, 'en', { numeric: true }) > 0);
  }

  parseRunning(raw) {
    const lines = raw.split('\n');
    if (lines.pop() !== 'OK') return null;
    return lines.map((line) => line.split('|')).map(([id, names = '']) => ({ id, names: names.split(',') }));
  }

  parseServices(units, raw) {
    if (!raw) return null;
    const states = raw.split('\n').map((state) => state.trim());
    if (states.length !== units.length) return null;
    const getRunningState = (state) => {
      if (['active', 'reloading', 'refreshing'].includes(state)) return true;
      return state === 'activating' ? null : false;
    };
    return Object.fromEntries(units.map((name, index) => [name, getRunningState(states[index])]));
  }

  async getServices() {
    const output = await this.execute(asShell(`LC_ALL=C ${getServices}`));
    return output.split('\n').map((line) => line.trim().split(/\s+/))
      .filter(([, load]) => load === 'loaded')
      .map(([unit, , , , ...description]) => ({ name: unit.replace(/\.service$/, ''), description: description.join(' ') }));
  }

  async restartService(name) {
    if (!isServiceName(name)) throw sshError('invalidName', `Invalid service ${name}`);
    await this.executeAsRoot(`${ROOT} systemctl restart "${name}"`);
    return true;
  }

  async getUpdates({ refresh }) {
    const output = await this.execute(asShell(`LC_ALL=C; export LC_ALL; ${refresh ? `${refreshUpdates}; ` : ''}${countUpdates}`));
    if (output.includes('OLD_LISTS')) return null;
    return (output.match(/^Inst \S+ \[/gm) || []).length;
  }

  parseStats({
    proc, net: netDevInfo, cpuTemp: cpuTempRaw, cpuFreq: cpuCurFreq, fan, logins, client, gpuTemp: gpuTempRaw, storage: rootStorageInfo, users: usersRaw,
    undervoltage, overheated, rebootRequired,
  }) {
    const memstat = proc;
    const statRaw = proc;
    const [uptimeRaw] = proc.match(/^\d+\.\d+ \d+\.\d+$/m) || [];
    const [loadAvgRaw] = proc.match(/^[\d.]+ [\d.]+ [\d.]+ \d+\/\d+ \d+$/m) || [];
    const [cpuFanSpeedRaw, cpuFanPwmRaw] = fan.split('|');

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

    const lastLogins = this.parseLogins(logins, client);

    const cpuTempRawParsed = parseFloat(cpuTempRaw);
    const cpuTemp = !Number.isNaN(cpuTempRawParsed) ? cpuTempRawParsed / 1000 : null;

    let gpuTemp = null;
    if (gpuTempRaw) {
      const match = gpuTempRaw.match(/temp=(-?\d+(\.\d+)?)/);
      if (match) {
        const parsedGpu = Number(match[1]);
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
      undervoltage,
      overheated,
      rebootRequired,
      timestamp,
    };
    return stats;
  }

  parseGPIO(raw) {
    const states = {};
    let method = null;
    const pinctrl = /^\s*(\d+):\s+(\w\w)\s+(?:d[hl]|--)?\s*(p[und]|--)\s+\|\s+(hi|lo)\b/gm;
    for (const [, io, mode, pull, level] of raw.matchAll(pinctrl)) {
      method = 'pinctrl';
      const isAlt = /^a\d$/.test(mode);
      states[Number(io)] = {
        level: level === 'hi',
        func: { ip: 'INPUT', op: 'OUTPUT' }[mode] || (isAlt ? 'ALT' : null),
        alt: isAlt ? Number(mode[1]) : null,
        pull: { pu: 'UP', pd: 'DOWN', pn: 'NONE' }[pull] || null,
      };
    }
    if (method) return { states, method };
    for (const [, io, text] of raw.matchAll(/^GPIO\s*(\d+):\s*(.*)$/gm)) {
      const values = Object.fromEntries([...text.matchAll(/(\w+)=(\S+)/g)].map(([, key, value]) => [key, value]));
      if (values.level === '0' || values.level === '1') {
        method = 'raspi-gpio';
        states[Number(io)] = {
          level: values.level === '1', func: values.func || null, alt: values.alt ? Number(values.alt) : null, pull: values.pull || null,
        };
      }
    }
    return { states, method };
  }

  async update() {
    await this.executeAsRoot(update);
    return true;
  }

  async executeShutdown(command) {
    // A connection of its own: a dead one would look like a shutdown, and a new login on this one would stop running commands
    const rpi = this.createConnection({ password: this.password, privateKey: this.privateKey, passphrase: this.passphrase });
    try {
      await rpi.connect();
      await rpi.executeAsRoot(command).catch((error) => {
        if (error.code !== 'connectionError') throw error;
      });
      return true;
    } finally {
      await rpi.disconnect();
    }
  }

  async poweroff() {
    return this.executeShutdown(poweroff);
  }

  async reboot() {
    return this.executeShutdown(reboot);
  }

  async setGPIO(io, option) {
    const pin = Number(io);
    if (!Number.isInteger(pin) || pin < 0 || pin > 53) throw Error(`Invalid GPIO ${io}`);
    return this.parseGPIO(await this.execute(asShell(withGPIOTool((tool) => `${tool} set ${pin} ${option} && ${tool} get ${pin}`))));
  }

  async setGPIOState({ io, high }) {
    return this.setGPIO(io, high ? 'dh' : 'dl');
  }

  async setGPIOFunction({ io, output }) {
    return this.setGPIO(io, output ? 'op' : 'ip');
  }

  async getContainers() {
    let containerInfo = [];
    const infoRaw = await this.silentExec(asShell(docker('ps -a')));
    if (infoRaw) {
      const lines = infoRaw.trim().split('\n');
      const headerLine = lines[0];

      const headers = [];
      const headerRegex = /\S+(?: \S+)*/g;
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

  async runContainer(action, id) {
    const name = String(id).trim();
    if (!isContainerName(name)) throw sshError('invalidName', `Invalid container ${name}`);
    await this.executeAsRoot(docker(`${action} ${name}`));
    return true;
  }

  async stopContainer(id) {
    return this.runContainer('stop', id);
  }

  async startContainer(id) {
    return this.runContainer('start', id);
  }

  async restartContainer(id) {
    return this.runContainer('restart', id);
  }

}

module.exports = RPi;

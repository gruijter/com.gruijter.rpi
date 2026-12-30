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

const { Device } = require('homey');

const util = require('util');
const RPI = require('../../lib/rpi_ssh');

const setTimeoutPromise = util.promisify(setTimeout);

const MAX_FAILED_POLLS = 5;
const MAX_POLL_TIME = 60 * 1000;
const MAX_MISSING_TIME = 5 * 60 * 1000;
const OPTIONAL_CAPABILITIES = [
  { key: 'has_fan', stat: 'cpuFanSpeed' },
  { key: 'has_fan_pct', stat: 'cpuFanPwm' },
  { key: 'has_gpu_temp', stat: 'gpuTemp' },
  { key: 'has_throttled', stat: 'undervoltage' },
  { key: 'has_apt', stat: 'rebootRequired' },
];
const WATCH_INTERVAL = 55 * 1000;
const UPDATE_CHECK_INTERVAL = 24 * 60 * 60 * 1000;
const UPDATE_CHECK_RETRY = 60 * 60 * 1000;
const UPDATE_START_TIME = 5 * 1000;
// A weak power supply gives short dips again and again: keep that one alarm, not a new one for each dip
const UNDERVOLTAGE_HOLD_TIME = 10 * 60 * 1000;
const HEAT_HOLD_TIME = 60 * 1000;
const LOGIN_ERRORS = ['authFailed', 'invalidKey', 'hostKeyChanged'];

class RPiDevice extends Device {

  gpioSetCount = 0;
  gpioSets = {};
  alarmTimes = {};

  async onInit() {
    this.initRun = (this.initRun || 0) + 1;
    const run = this.initRun;
    try {
      await this.destroyListeners();
      this.unloaded = false;
      this.busy = false;
      this.watchDogCounter = MAX_FAILED_POLLS;
      this.missingSince = {};
      this.lastPollFastTm = 0;
      this.lastPollSlowTm = 0;
      this.lastHourlyPollTm = 0;
      this.gpioMethodLogged = false;
      this.settings = { ...this.getSettings() };
      await this.migrate().catch((err) => this.error(err));
      if (run !== this.initRun) return;
      await this.registerListeners();
      const options = { ...this.settings, hostKey: this.getStoreValue('hostKey') };
      if (!this.rpi) this.rpi = new RPI(options, this.log.bind(this));
      this.rpi.setOptions(options);
      await this.rpi.connect();
      if (run !== this.initRun) return;
      if (this.rpi.hostKey !== this.getStoreValue('hostKey')) await this.setStoreValue('hostKey', this.rpi.hostKey);
      this.removeOldKey().catch((err) => this.error(err));
      const pollingInterval = this.settings.pollingInterval ? this.settings.pollingInterval : this.settings.pollingIntervalSlow;
      this.startPolling(pollingInterval).catch((err) => this.error(err));
      this.log(`${this.getName()} has been initialized`);
    } catch (error) {
      this.error(error);
      if (run !== this.initRun) return;
      this.retryLater(error);
    }
  }

  retryLater(error) {
    let key = 'device.connectionError';
    if (error.code === 'hostKeyChanged') key = 'errors.hostKeyChanged';
    else if (LOGIN_ERRORS.includes(error.code)) key = 'errors.repair';
    this.setUnavailable(this.homey.__(key)).catch(() => null);
    if (error.code === 'connectionError') this.reportFailedStart().catch((err) => this.error(err));
    this.restartDevice(60 * 1000).catch((err) => this.error(err));
  }

  async reportFailedStart() {
    this.failedStarts = (this.failedStarts || 0) + 1;
    if (this.getStoreValue('offline') === true || (!this.wasOnline && this.failedStarts < 2)) return;
    await this.setStoreValue('offline', true);
    this.homey.app.triggerOffline(this);
  }

  async reportOnline() {
    this.failedStarts = 0;
    this.wasOnline = true;
    if (this.getStoreValue('offline') !== true) return;
    await this.setStoreValue('offline', false);
    this.homey.app.triggerOnline(this);
  }

  isOnline() {
    return this.getStoreValue('offline') !== true;
  }

  async migrate() {
    try {
      this.log(`checking device migration for ${this.getName()}. Store `
        + `has_fan: ${this.getStoreValue('has_fan')}, `
        + `has_gpio: ${this.getStoreValue('has_gpio')}, `
        + `has_gpu_temp: ${this.getStoreValue('has_gpu_temp')}`);
      const sym = Object.getOwnPropertySymbols(this).find((s) => String(s) === 'Symbol(state)');
      const state = (sym && this[sym]) || {};
      let capsChanged = false;
      const correctCaps = this.driver.getCapabilityList({
        model: this.settings.model,
        hasFan: this.getStoreValue('has_fan'),
        hasFanPct: this.getStoreValue('has_fan_pct'),
        hasGpio: this.getStoreValue('has_gpio'),
        hasGpuTemp: this.getStoreValue('has_gpu_temp'),
        hasThrottled: this.getStoreValue('has_throttled'),
        hasApt: this.getStoreValue('has_apt'),
        hasSudo: this.getStoreValue('has_sudo'),
        hasDocker: this.getStoreValue('has_docker'),
      });
      const caps = this.getCapabilities();
      const maxIndex = Math.max(correctCaps.length, caps.length);
      for (let index = 0; index < maxIndex; index += 1) {
        const currentCaps = this.getCapabilities();
        const newCap = correctCaps[index];
        if (currentCaps[index] !== newCap) {
          this.setUnavailable(this.homey.__('device.migrating')).catch((err) => this.error(err));
          capsChanged = true;
          for (let i = index; i < currentCaps.length; i += 1) {
            this.log(`removing capability ${currentCaps[i]} for ${this.getName()}`);
            await this.removeCapability(currentCaps[i])
              .catch((error) => this.log(error));
            await setTimeoutPromise(2 * 1000);
          }
          if (newCap) {
            this.log(`adding capability ${newCap} for ${this.getName()}`);
            await this.addCapability(newCap);
            if (state[newCap]) this.log(`${this.getName()} restoring value ${newCap} to ${state[newCap]}`);
            if (state[newCap] !== undefined) this.setCapability(newCap, state[newCap]).catch((err) => this.error(err));
            await setTimeoutPromise(2 * 1000);
          }
        }
      }
      if (capsChanged) this.restartDevice(1 * 1000).catch((err) => this.error(err));
    } catch (error) {
      this.error(error);
    }
  }

  async onUninit() {
    this.log('Device unInit', this.getName());
    this.unloaded = true;
    await this.stopPolling();
    await this.destroyListeners();
  }

  async onAdded() {
    this.log(`${this.getName()} has been added`);
  }

  async onSettings({ changedKeys }) {
    this.log(`${this.getName()} settings where changed`, changedKeys);
    this.initRun = (this.initRun || 0) + 1; // a login that is still busy may not store its host key
    if (changedKeys.includes('host') || changedKeys.includes('port')) await this.unsetStoreValue('hostKey');
    this.restartDevice(3 * 1000).catch((err) => this.error(err));
  }

  async setLogin(settings, hostKey, detected = {}) {
    const {
      host, port, username, privateKey, serial,
    } = this.getSettings();
    if (privateKey && !this.oldLogin) {
      this.oldLogin = {
        host, port, username, privateKey, hostKey: this.getStoreValue('hostKey'),
      };
    }
    await this.setSettings(settings);
    await this.setStoreValue('hostKey', hostKey);
    for (const [key, value] of Object.entries(detected)) await this.setStoreValue(key, value);
    if (settings.serial !== serial) {
      this.lastGpio = undefined;
      this.running = undefined;
    }
    this.initRun += 1;
    if (this.skipWait) this.skipWait();
    else this.restartDevice(1000).catch((err) => this.error(err));
  }

  async removeOldKey() {
    const { oldLogin } = this;
    if (!oldLogin) return;
    this.oldLogin = null;
    if (oldLogin.privateKey === this.getSettings().privateKey) return;
    await this.removeKey(oldLogin);
  }

  async removeKey(login) {
    const rpi = new RPI(login, this.log.bind(this));
    try {
      await rpi.connect();
      await rpi.removeKey(login.privateKey);
    } catch (error) {
      this.log(`The SSH key was not removed from ${login.host}: ${error.message}`);
    } finally {
      await rpi.disconnect();
    }
  }

  async onDeleted() {
    this.unloaded = true;
    await this.stopPolling();
    const settings = this.getSettings();
    if (settings.privateKey) await this.removeKey({ ...settings, hostKey: this.getStoreValue('hostKey') });
    await this.destroyListeners();
    this.log('Device deleted', this.getName());
  }

  async startPolling(interval) {
    this.homey.clearInterval(this.intervalIdPoll);
    this.log(`start polling ${this.getName()} @${interval} seconds interval`);
    await this.doPoll().catch((err) => this.error(err));
    if (this.unloaded || this.restarting) return;
    this.homey.clearInterval(this.intervalIdPoll);
    this.intervalIdPoll = this.homey.setInterval(() => {
      this.doPoll().catch((err) => this.error(err));
    }, 1000);
  }

  async stopPolling() {
    this.log(`Stop polling ${this.getName()}`);
    this.homey.clearInterval(this.intervalIdPoll);
  }

  async restartDevice(delay) {
    try {
      if (this.restarting) return;
      this.restarting = true;
      const skipped = new Promise((resolve) => {
        this.skipWait = resolve;
      });
      await this.stopPolling();
      const dly = delay || 2000;
      this.log(`Device will restart in ${dly / 1000} seconds`);
      await Promise.race([setTimeoutPromise(dly), skipped]);
      this.skipWait = null;
      if (this.unloaded) {
        this.log('Device was uninitialized during restart delay. Aborting restart.');
        return;
      }
      this.restarting = false;
      this.onInit().catch((err) => this.error(err));
    } catch (error) {
      this.error(error);
    }
  }

  async doPoll() {
    try {
      if (this.watchDogCounter <= 0) {
        this.log('watchdog triggered, restarting Homey device now');
        this.rpi.disconnect().catch((err) => this.error(err));
        this.setUnavailable(this.homey.__('device.connectionError')).catch(() => null);
        this.restartDevice(60 * 1000).catch((err) => this.error(err));
        return;
      }
      const now = Date.now();
      if (this.busy) {
        if (now - this.pollStartTm > MAX_POLL_TIME) this.watchDogCounter = 0;
        return;
      }
      const doFastPoll = this.isGpioPolled() && ((now - this.lastPollFastTm) >= (this.settings.pollingInterval * 1000));
      const doSlowPoll = (now - this.lastPollSlowTm) >= (this.settings.pollingIntervalSlow * 1000);
      const doHourlyPoll = (now - this.lastHourlyPollTm) > 1000 * 60 * 60;
      if (!doFastPoll && !doSlowPoll) return;
      this.busy = true;
      this.pollStartTm = now;
      if (doSlowPoll) this.lastPollSlowTm = now;
      if (doFastPoll) this.lastPollFastTm = now;
      if (doHourlyPoll) {
        const sysInfo = await this.rpi.getSysInfo();
        await this.updateSysInfo(sysInfo);
        await this.detectGpio();
        await this.detectAccess();
        this.lastHourlyPollTm = now;
        if (this.restarting) {
          this.busy = false;
          return;
        }
      }
      const watch = doSlowPoll && (now - (this.lastWatchTm || 0)) >= WATCH_INTERVAL ? await this.getWatched() : null;
      if (watch) this.lastWatchTm = now;
      const { gpioSetCount } = this;
      const {
        stats, gpio, containers, services,
      } = await this.rpi.poll({
        stats: doSlowPoll, gpio: doFastPoll, containers: !!watch && watch.containers.length > 0, services: watch ? watch.services : [],
      });
      await this.reportOnline();
      if (gpio) {
        if (!this.gpioMethodLogged && gpio.method) {
          this.log(`Active GPIO polling method: '${gpio.method}'.`);
          this.gpioMethodLogged = true;
        }
        await this.updateGpioState(gpio.states, gpioSetCount);
      }
      if (stats) {
        await this.updateDeviceState(stats);
        await this.updateLogTrigger(stats.lastLogins);
        this.checkUpdates().catch((err) => this.error('Update check error', err.message));
      }
      if (containers) this.updateRunning('container', Object.fromEntries(watch.containers.map((name) => [name, this.isRunning(containers, name)])));
      if (services) this.updateRunning('service', services);
      this.setAvailable().catch(() => null);
      this.watchDogCounter = MAX_FAILED_POLLS;
      this.busy = false;
    } catch (error) {
      this.watchDogCounter -= 1;
      this.busy = false;
      this.error('Poll error', error.message);
      if (LOGIN_ERRORS.includes(error.code) && !this.restarting) this.retryLater(error);
    }
  }

  async getWatched() {
    try {
      return await this.homey.app.getWatched(this);
    } catch (error) {
      this.error('Flows not readable:', error.message);
      return null;
    }
  }

  isRunning(containers, target) {
    return containers.some(({ id, names }) => names.includes(target) || (/^[0-9a-f]{12,64}$/.test(target) && target.startsWith(id)));
  }

  updateRunning(type, states) {
    this.running = this.running || { container: {}, service: {} };
    const old = this.running[type];
    const known = Object.entries(states).filter(([, isRunning]) => isRunning !== null);
    const stopped = known.filter(([name, isRunning]) => !isRunning && old[name]).map(([name]) => name);
    this.running[type] = { ...old, ...Object.fromEntries(known) };
    stopped.forEach((name) => {
      this.log(`${type} stopped:`, name);
      this.homey.app.triggerStopped(this, type, name);
    });
  }

  async checkUpdates({ force = false } = {}) {
    const now = Date.now();
    const isDue = now - (this.getStoreValue('updateCheckTm') || 0) >= UPDATE_CHECK_INTERVAL && now >= (this.nextUpdateCheckTm || 0);
    if (this.checkingUpdates || !this.hasCapability('meter_updates') || !(isDue || force)) return;
    this.nextUpdateCheckTm = now + UPDATE_CHECK_RETRY;
    this.checkingUpdates = true;
    this.updateCheck = this.rpi.getUpdates({ refresh: !force });
    try {
      const updates = await this.updateCheck;
      await this.setCapability('meter_updates', updates);
      if (updates === null) this.log(`${this.getName()} could not refresh the list of updates`);
      else if (!force) await this.setStoreValue('updateCheckTm', now);
    } finally {
      this.checkingUpdates = false;
    }
  }

  isRaspberryPi() {
    return !!this.settings.model && this.settings.model.toLowerCase().includes('raspberry pi');
  }

  isGpioPolled() {
    return this.settings.pollingInterval > 0 && this.isRaspberryPi() && this.getStoreValue('has_gpio') !== false;
  }

  async detectGpio() {
    if (!this.isRaspberryPi() || this.getStoreValue('has_gpio') === true) return;
    const { method } = await this.rpi.getGPIOStates();
    if (this.getStoreValue('has_gpio') === !!method) return;
    this.log(`GPIO of ${this.getName()}: ${method || 'not available'}`);
    await this.setStoreValue('has_gpio', !!method);
    this.restartDevice(1000).catch((err) => this.error(err));
  }

  async detectAccess() {
    const { store, settings } = this.driver.describeAccess(await this.rpi.getAccess());
    const current = this.getSettings();
    if (Object.entries(settings).some(([key, value]) => current[key] !== value)) await this.setSettings(settings);
    const changed = Object.entries(store).filter(([key, value]) => this.getStoreValue(key) !== value);
    if (!changed.length) return;
    this.log(`Access of ${this.getName()}:`, store);
    for (const [key, value] of changed) await this.setStoreValue(key, value);
    this.restartDevice(1000).catch((err) => this.error(err));
  }

  async setCapability(capability, value) {
    if (this.hasCapability(capability) && value !== undefined) {
      await this.setCapabilityValue(capability, value)
        .catch((error) => {
          this.log(error, capability, value);
        });
    }
  }

  calculateSpeed(newstats, oldstats) {
    try {
      if (!oldstats) return {};
      const deltaTime = (newstats.timestamp - oldstats.timestamp);
      if (deltaTime <= 0) return {};
      let dseth = Math.round((8 * (newstats.ETH0Traffic.rxBytes - oldstats.ETH0Traffic.rxBytes)) / deltaTime) / 1000;
      let useth = Math.round((8 * (newstats.ETH0Traffic.txBytes - oldstats.ETH0Traffic.txBytes)) / deltaTime) / 1000;
      let dswlan = Math.round((8 * (newstats.WLAN0Traffic.rxBytes - oldstats.WLAN0Traffic.rxBytes)) / deltaTime) / 1000;
      let uswlan = Math.round((8 * (newstats.WLAN0Traffic.txBytes - oldstats.WLAN0Traffic.txBytes)) / deltaTime) / 1000;
      dseth = dseth < 0 ? 0 : dseth;
      useth = useth < 0 ? 0 : useth;
      dswlan = dswlan < 0 ? 0 : dswlan;
      uswlan = uswlan < 0 ? 0 : uswlan;
      return {
        dseth, useth, dswlan, uswlan,
      };
    } catch (error) {
      this.error(error);
      return {};
    }
  }

  async updateSysInfo(sysInfo) {
    const currentSettings = { ...this.getSettings() };
    const newSysInfo = Object.fromEntries(
      Object.entries(sysInfo)
        .filter(([, value]) => value !== null && value !== undefined)
        .map(([key, value]) => [key, String(value)]),
    );
    let sysInfoChanged = false;
    Object.entries(newSysInfo).forEach((entry) => {
      if (currentSettings[entry[0]] !== entry[1]) {
        this.log(`${this.getName()} updating sysInfo`, entry[0], entry[1]);
        sysInfoChanged = true;
      }
    });
    if (!sysInfoChanged) return;
    await this.setSettings(newSysInfo).catch((err) => this.error(err));
    this.settings = { ...this.settings, ...newSysInfo };
  }

  // setCount: value of gpioSetCount before the states were read; a GPIO that was set since then is skipped
  async updateGpioState(states, setCount = 0) {
    try {
      const gpio = Object.fromEntries(Object.entries(states).filter(([io]) => !(this.gpioSets?.[io] > setCount)));
      const capabilityStates = {};
      for (const [key, value] of Object.entries(gpio)) {
        if (Number(key) < 16) {
          capabilityStates[`onoff.gpio${key}`] = value.level;
          capabilityStates[`button.gpio${key}`] = value.func === 'OUTPUT';
        }
      }
      Object.entries(capabilityStates).forEach((entry) => {
        this.setCapability(entry[0], entry[1]).catch((err) => this.error(err));
      });
      if (this.lastGpio) {
        for (const [key, value] of Object.entries(gpio)) {
          if (value && this.lastGpio[key] && (value.level !== this.lastGpio[key].level)) {
            const drive = value.level ? 'dh' : 'dl';
            const state = { io: Number(key) };
            if (drive === 'dh') {
              this.homey.app.triggerGpioHigh(this, {}, state);
            } else {
              this.homey.app.triggerGpioLow(this, {}, state);
            }
          }
        }
      }
      this.lastGpio = { ...this.lastGpio, ...gpio };
    } catch (error) {
      this.error(error);
    }
  }

  holdAlarm(capability, isOn, holdTime) {
    if (isOn === null || isOn === undefined || !this.hasCapability(capability)) return undefined;
    const now = Date.now();
    const wasOnBeforeStart = !(capability in this.alarmTimes) && this.getCapabilityValue(capability) === true;
    if (isOn || wasOnBeforeStart) this.alarmTimes[capability] = now;
    else this.alarmTimes[capability] ??= -Infinity;
    return now - this.alarmTimes[capability] < holdTime;
  }

  async updateDeviceState(stats) {
    try {
      const speeds = this.calculateSpeed(stats, this.lastStats);

      let changed = false;
      for (const { key, stat } of OPTIONAL_CAPABILITIES) {
        const isPresent = stats[stat] !== null && stats[stat] !== undefined;
        this.missingSince[key] = isPresent ? null : this.missingSince[key] || Date.now();
        const isGone = !isPresent && Date.now() - this.missingSince[key] >= MAX_MISSING_TIME;
        const stored = this.getStoreValue(key);
        const isKnown = stored === true || stored === false;
        if (stored !== isPresent && (isPresent || !isKnown || isGone)) {
          await this.setStoreValue(key, isPresent);
          changed = true;
        }
      }
      if (changed) this.restartDevice(1000).catch((err) => this.error(err));

      const capabilityStates = {
        'measure_temperature.cpu': stats.cpuTemp,
        meter_cpu_utilization: stats.cpuUsage,
        meter_cpu_scaling: stats.cpuScaling,
        meter_mem_utilization: stats.memUsage,
        meter_storage_utilization: stats.storageUsage,
        'meter_processes.active': stats.totalProcesses,
        'meter_processes.running': stats.runningProcesses,
        uptime: stats.uptime,
        alarm_undervoltage: this.holdAlarm('alarm_undervoltage', stats.undervoltage, UNDERVOLTAGE_HOLD_TIME),
        alarm_heat: this.holdAlarm('alarm_heat', stats.overheated, HEAT_HOLD_TIME),
        alarm_reboot: stats.rebootRequired ?? undefined,
        meter_users: stats.users,
        'meter_download_speed.eth0': speeds.dseth,
        'meter_upload_speed.eth0': speeds.useth,
        'meter_download_speed.wlan0': speeds.dswlan,
        'meter_upload_speed.wlan0': speeds.uswlan,
      };

      if (stats.gpuTemp !== null && stats.gpuTemp !== undefined) {
        capabilityStates['measure_temperature.gpu'] = stats.gpuTemp;
      }

      if (stats.cpuFanSpeed !== null && stats.cpuFanSpeed !== undefined) {
        capabilityStates.meter_fan_speed = stats.cpuFanSpeed;
      }
      if (stats.cpuFanPwm !== null && stats.cpuFanPwm !== undefined) {
        capabilityStates.meter_fan_speed_pct = Math.round((stats.cpuFanPwm / 255) * 100);
      }

      Object.entries(capabilityStates).forEach((entry) => {
        this.setCapability(entry[0], entry[1]).catch((err) => this.error(err));
      });
      this.lastStats = { ...stats };
    } catch (error) {
      this.error(error);
    }
  }

  async updateLogTrigger(newLogs) {
    try {
      const { newUsers, goneUsers } = await this.rpi.findLogsDelta(newLogs);
      const getTokens = ({ key, ...tokens }) => tokens;
      newUsers.map(getTokens).forEach((user) => {
        this.log('user login:', user);
        this.homey.app.triggerUserLogin(this, user);
      });
      goneUsers.map(getTokens).forEach((user) => {
        this.log('user logout:', user);
        this.homey.app.triggerUserLogout(this, user);
      });
    } catch (error) {
      this.error(error);
    }
  }

  getError(key, tags) {
    return Error(this.homey.__(`errors.${key}`, tags));
  }

  translateError(error) {
    const key = `errors.${error.code}`;
    const text = error.code && this.homey.__(key);
    return text && text !== key ? Error(text) : error;
  }

  async attempt(action) {
    try {
      if (!this.rpi) throw this.getError('notReady');
      return await action();
    } catch (error) {
      this.error(this.getName(), error.message);
      throw this.translateError(error);
    }
  }

  async refreshGpio() {
    if (this.lastGpio && this.isGpioPolled()) return;
    const { gpioSetCount } = this;
    const { states } = await this.rpi.getGPIOStates();
    await this.updateGpioState(states, gpioSetCount);
  }

  async applyGpioSet(io, states) {
    this.gpioSetCount += 1;
    this.gpioSets[io] = this.gpioSetCount;
    await this.updateGpioState(states, this.gpioSetCount);
  }

  async gpioIsHigh({ io }) {
    return this.attempt(async () => {
      await this.refreshGpio();
      if (!this.lastGpio?.[io]) throw this.getError('gpioUnknown', { io });
      return this.lastGpio[io].level;
    });
  }

  async executeCommand(args, source) {
    return this.attempt(async () => {
      this.log(`${this.getName()} Executing ${args.command} by ${source}`);
      return { response: await this.rpi.execute(args.command) };
    });
  }

  async setGpioOutput(args, source) {
    return this.attempt(async () => {
      const { io } = args;
      await this.refreshGpio();
      if (this.lastGpio?.[io]?.func !== 'OUTPUT') throw this.getError('gpioNoOutput', { io });
      this.log(`${this.getName()} Setting GPIO${io} to ${args.high} by ${source}`);
      const { states } = await this.rpi.setGPIOState(args);
      await this.applyGpioSet(io, states);
      return true;
    });
  }

  async setGpioFunction(args, source) {
    return this.attempt(async () => {
      this.log(`${this.getName()} Setting GPIO${args.io} to OUTPUT ${args.output} by ${source}`);
      const { states } = await this.rpi.setGPIOFunction(args);
      await this.applyGpioSet(args.io, states);
      return true;
    });
  }

  async update(args, source) {
    return this.attempt(async () => {
      this.log(`${this.getName()} update command sent by ${source}`);
      if (!this.updating) {
        this.updating = this.runUpdate().finally(() => {
          this.updating = null;
        });
      }
      return this.updating;
    });
  }

  async runUpdate() {
    await Promise.resolve(this.updateCheck).catch(() => null);
    await this.rpi.update();
    this.checkUpdates({ force: true }).catch((err) => this.error(err));
    return true;
  }

  // An update takes longer than Homey waits for a button: only an error at the start is shown
  async startUpdate(source) {
    const update = this.update({}, source);
    update.catch(() => null);
    await Promise.race([update, setTimeoutPromise(UPDATE_START_TIME)]);
  }

  async reboot(args, source) {
    return this.attempt(async () => {
      this.log(`${this.getName()} reboot command sent by ${source}`);
      return this.rpi.reboot();
    });
  }

  async poweroff(args, source) {
    return this.attempt(async () => {
      this.log(`${this.getName()} poweroff command sent by ${source}`);
      return this.rpi.poweroff();
    });
  }

  async containerIsRunning(name) {
    return this.attempt(async () => {
      const { containers } = await this.rpi.poll({ containers: true });
      if (!containers) throw this.getError('noDocker');
      return this.isRunning(containers, name);
    });
  }

  async serviceIsRunning(name) {
    return this.attempt(async () => {
      const { services } = await this.rpi.poll({ services: [name] });
      if (!services) throw this.getError('serviceUnknown');
      return services[name] === true;
    });
  }

  async getServices() {
    return this.attempt(() => this.rpi.getServices());
  }

  async restartService(name, source) {
    return this.attempt(async () => {
      this.log(`${this.getName()} restart service ${name} from ${source}`);
      return this.rpi.restartService(name);
    });
  }

  async getContainers(args, source) {
    return this.attempt(async () => {
      if (source === 'flow') this.log(`${this.getName()} listing Docker containers by ${source}`);
      return this.rpi.getContainers();
    });
  }

  async runContainerAction(action, { id }, source) {
    return this.attempt(async () => {
      const targetId = typeof id === 'object' ? (id.name || id.description) : id;
      this.log(`${this.getName()} ${action} ${targetId} from ${source}`);
      await this.rpi[action](targetId);
      return true;
    });
  }

  async stopContainer(args, source) {
    return this.runContainerAction('stopContainer', args, source);
  }

  async startContainer(args, source) {
    return this.runContainerAction('startContainer', args, source);
  }

  async restartContainer(args, source) {
    return this.runContainerAction('restartContainer', args, source);
  }

  async registerListeners() {
    if (this.listenersSet) return;
    for (let idx = 0; idx < 16; idx++) {
      this.registerCapabilityListener(`onoff.gpio${idx}`, async (value) => {
        await this.setGpioOutput({ io: idx, high: value }, 'user app');
      });
      this.registerCapabilityListener(`button.gpio${idx}`, async (value) => {
        await this.setGpioFunction({ io: idx, output: value }, 'user app');
      });
    }
    this.registerCapabilityListener('button.update_os', () => this.startUpdate('user app'));
    this.listenersSet = true;
    this.log(`${this.getName()} ready setting up listeners`);
  }

  async destroyListeners() {
    try {
      this.log('removing listeners', this.getName());
      if (this.rpi) await this.rpi.disconnect();
    } catch (error) {
      this.error(error);
    }
  }

}

module.exports = RPiDevice;

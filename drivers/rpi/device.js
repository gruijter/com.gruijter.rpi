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

const LOGIN_ERRORS = ['authFailed', 'invalidKey', 'hostKeyChanged'];

class RPiDevice extends Device {

  async onInit() {
    this.initRun = (this.initRun || 0) + 1;
    const run = this.initRun;
    try {
      await this.destroyListeners();
      this.unloaded = false;
      this.busy = false;
      this.skipCounter = 0;
      this.watchDogCounter = 15;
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
    this.restartDevice(60 * 1000).catch((err) => this.error(err));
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
      });
      const caps = this.getCapabilities();
      const maxIndex = Math.max(correctCaps.length, caps.length);
      for (let index = 0; index < maxIndex; index += 1) {
        const currentCaps = this.getCapabilities();
        const newCap = correctCaps[index];
        if (currentCaps[index] !== newCap) {
          this.setUnavailable('Device is migrating. Please wait!').catch((err) => this.error(err));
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
    if (changedKeys.includes('host') || changedKeys.includes('port')) await this.unsetStoreValue('hostKey');
    this.restartDevice(3 * 1000).catch((err) => this.error(err));
  }

  async setLogin(settings, hostKey) {
    const {
      host, port, username, privateKey,
    } = this.getSettings();
    if (privateKey && !this.oldLogin) {
      this.oldLogin = {
        host, port, username, privateKey, hostKey: this.getStoreValue('hostKey'),
      };
    }
    await this.setSettings(settings);
    await this.setStoreValue('hostKey', hostKey);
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
        this.setUnavailable(this.homey.__('device.connectionError')).catch(() => null);
        this.restartDevice(60 * 1000).catch((err) => this.error(err));
        return;
      }
      const now = Date.now();
      const doFastPoll = this.settings.pollingInterval > 0 && ((now - this.lastPollFastTm) >= (this.settings.pollingInterval * 1000));
      const doSlowPoll = (now - this.lastPollSlowTm) >= (this.settings.pollingIntervalSlow * 1000);
      const doHourlyPoll = (now - this.lastHourlyPollTm) > 1000 * 60 * 60;
      if (!doFastPoll && !doSlowPoll) return;
      if (this.busy) {
        this.watchDogCounter -= 1;
        this.skipCounter += 1;
        if (this.skipCounter > 1) this.log(`${this.getName()} skipping multiple polls`, this.skipCounter, this.watchDogCounter);
        return;
      }
      this.busy = true;
      this.skipCounter = 0;
      if (doSlowPoll) {
        const stats = await this.rpi.getStats();
        await this.updateDeviceState(stats);
        if (stats && stats.lastLogins) {
          await this.updateLogTrigger(stats.lastLogins);
        }
        this.lastPollSlowTm = now;
      }
      if (doFastPoll) {
        const { states: gpio, method } = await this.rpi.getGPIOStates();

        if (!this.gpioMethodLogged && method) {
          this.log(`Active GPIO polling method: '${method}'.`);
          this.gpioMethodLogged = true;
        }

        await this.updateGpioState(gpio);
        this.lastPollFastTm = now;
      }
      if (doHourlyPoll) {
        const sysInfo = await this.rpi.getSysInfo();
        await this.updateSysInfo(sysInfo);
        this.lastHourlyPollTm = now;
      }
      this.setAvailable().catch(() => null);
      this.watchDogCounter = 15;
      this.busy = false;
    } catch (error) {
      this.watchDogCounter -= 1;
      this.busy = false;
      this.error('Poll error', error.message);
      if (LOGIN_ERRORS.includes(error.code) && !this.restarting) this.retryLater(error);
    }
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
      if (currentSettings[entry[0]] && (currentSettings[entry[0]] !== entry[1])) {
        this.log(`${this.getName()} updating sysInfo`, entry[0], entry[1]);
        sysInfoChanged = true;
      }
    });
    if (sysInfoChanged) this.setSettings(newSysInfo).catch((err) => this.error(err));
  }

  async updateGpioState(gpio) {
    try {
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
      this.lastGpio = { ...gpio };
    } catch (error) {
      this.error(error);
    }
  }

  async updateDeviceState(stats) {
    try {
      const speeds = this.calculateSpeed(stats, this.lastStats);

      let added = false;

      const isRaspberryPi = this.settings.model && this.settings.model.toLowerCase().includes('raspberry pi');
      if (isRaspberryPi && (this.getStoreValue('has_gpio') === null || this.getStoreValue('has_gpio') === undefined)) {
        const { method } = await this.rpi.getGPIOStates().catch(() => ({ method: null }));
        const hasGpio = method !== null;
        this.log(`Dynamic GPIO check result for ${this.getName()}: hasGpio = ${hasGpio} (method: ${method})`);
        await this.setStoreValue('has_gpio', hasGpio).catch((err) => this.error(err));
        if (!hasGpio) {
          added = true;
        }
      }

      if (stats.cpuFanSpeed !== null && stats.cpuFanSpeed !== undefined) {
        if (this.getStoreValue('has_fan') !== true) {
          await this.setStoreValue('has_fan', true).catch((err) => this.error(err));
        }
        if (!this.hasCapability('meter_fan_speed')) {
          this.log(`Adding meter_fan_speed capability dynamically for ${this.getName()}`);
          await this.addCapability('meter_fan_speed').catch((err) => this.error(err));
          added = true;
        }
      } else {
        if (this.getStoreValue('has_fan') !== false) {
          await this.setStoreValue('has_fan', false).catch((err) => this.error(err));
        }
        if (this.hasCapability('meter_fan_speed')) {
          this.log(`Removing meter_fan_speed capability dynamically for ${this.getName()}`);
          await this.removeCapability('meter_fan_speed').catch((err) => this.error(err));
        }
      }

      const hasFanPct = stats.cpuFanPwm !== null && stats.cpuFanPwm !== undefined;
      if (this.getStoreValue('has_fan_pct') !== hasFanPct) {
        await this.setStoreValue('has_fan_pct', hasFanPct).catch((err) => this.error(err));
      }
      if (hasFanPct) {
        if (!this.hasCapability('meter_fan_speed_pct')) {
          this.log(`Adding meter_fan_speed_pct capability dynamically for ${this.getName()}`);
          await this.addCapability('meter_fan_speed_pct').catch((err) => this.error(err));
          added = true;
        }
      } else if (this.hasCapability('meter_fan_speed_pct')) {
        this.log(`Removing meter_fan_speed_pct capability dynamically for ${this.getName()}`);
        await this.removeCapability('meter_fan_speed_pct').catch((err) => this.error(err));
      }

      if (stats.gpuTemp !== null && stats.gpuTemp !== undefined) {
        if (this.getStoreValue('has_gpu_temp') !== true) {
          await this.setStoreValue('has_gpu_temp', true).catch((err) => this.error(err));
        }
        if (!this.hasCapability('measure_temperature.gpu')) {
          this.log(`Adding measure_temperature.gpu capability dynamically for ${this.getName()}`);
          await this.addCapability('measure_temperature.gpu').catch((err) => this.error(err));
          added = true;
        }
      } else {
        if (this.getStoreValue('has_gpu_temp') !== false) {
          await this.setStoreValue('has_gpu_temp', false).catch((err) => this.error(err));
        }
        if (this.hasCapability('measure_temperature.gpu')) {
          this.log(`Removing measure_temperature.gpu capability dynamically for ${this.getName()}`);
          await this.removeCapability('measure_temperature.gpu').catch((err) => this.error(err));
        }
      }

      if (added) {
        this.log('Re-ordering capabilities to put fan and GPU capabilities in the correct position...');
        await this.migrate().catch((err) => this.error(err));
      }

      const capabilityStates = {
        'measure_temperature.cpu': stats.cpuTemp,
        meter_cpu_utilization: stats.cpuUsage,
        meter_cpu_scaling: stats.cpuScaling,
        meter_mem_utilization: stats.memUsage,
        meter_storage_utilization: stats.storageUsage,
        'meter_processes.active': stats.totalProcesses,
        'meter_processes.running': stats.runningProcesses,
        uptime: stats.uptime,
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
      newUsers.forEach((user) => {
        this.log('user login:', user);
        this.homey.app.triggerUserLogin(this, user);
      });
      goneUsers.forEach((user) => {
        this.log('user logout:', user);
        this.homey.app.triggerUserLogout(this, user);
      });
    } catch (error) {
      this.error(error);
    }
  }

  async gpioIsHigh(args) {
    if (!this.lastGpio || !this.lastGpio[args.io]) throw Error('GPIO state unkown');
    return this.lastGpio[args.io].level;
  }

  async executeCommand(args, source) {
    try {
      if (!this.rpi) throw Error('Rpi not ready');
      this.log(`${this.getName()} Executing ${args.command} by ${source}`);
      const resp = await this.rpi.execute(args.command);
      const tokens = { response: JSON.stringify(resp) };
      return tokens;
    } catch (error) {
      this.error(`${this.getName()}`, error && error.message);
      return Promise.reject(error);
    }
  }

  async setGpioOutput(args, source) {
    try {
      if (!this.rpi) throw Error('Rpi not ready');
      if (!this.lastGpio) {
        const { states: gpio } = await this.rpi.getGPIOStates();
        await this.updateGpioState(gpio);
      }
      if (this?.lastGpio[args.io]?.func !== 'OUTPUT') throw Error(`GPIO${args.io} is not set as OUTPUT`);
      this.log(`${this.getName()} Setting GPIO${args.io} to ${args.high} by ${source}`);
      await this.rpi.setGPIOState(args);
      return true;
    } catch (error) {
      this.error(`${this.getName()}`, error && error.message);
      return Promise.reject(error);
    }
  }

  async setGpioFunction(args, source) {
    try {
      if (!this.rpi) throw Error('Rpi not ready');
      this.log(`${this.getName()} Setting GPIO${args.io} to OUTPUT ${args.output} by ${source}`);
      await this.rpi.setGPIOFunction(args);
      return true;
    } catch (error) {
      this.error(`${this.getName()}`, error && error.message);
      return Promise.reject(error);
    }
  }

  async update(args, source) {
    try {
      if (!this.rpi) throw Error('Rpi not ready');
      this.log(`${this.getName()} update command sent by ${source}`);
      await this.rpi.update();
      return true;
    } catch (error) {
      this.error(`${this.getName()}`, error && error.message);
      return Promise.reject(error);
    }
  }

  async reboot(args, source) {
    try {
      if (!this.rpi) throw Error('Rpi not ready');
      this.log(`${this.getName()} reboot command sent by ${source}`);
      await this.rpi.reboot();
      return true;
    } catch (error) {
      this.error(`${this.getName()}`, error && error.message);
      return Promise.reject(error);
    }
  }

  async poweroff(args, source) {
    try {
      if (!this.rpi) throw Error('Rpi not ready');
      this.log(`${this.getName()} poweroff command sent by ${source}`);
      await this.rpi.poweroff();
      return true;
    } catch (error) {
      this.error(`${this.getName()}`, error && error.message);
      return Promise.reject(error);
    }
  }

  async getContainers(args, source) {
    try {
      if (!this.rpi) throw Error('Rpi not ready');
      if (source === 'flow') this.log(`${this.getName()} listing Docker containers by ${source}`);
      const containers = await this.rpi.getContainers();
      return Promise.resolve(containers);
    } catch (error) {
      this.error(`${this.getName()}`, error && error.message);
      return Promise.reject(error);
    }
  }

  async stopContainer(args, source) {
    try {
      if (!this.rpi) throw Error('Rpi not ready');
      const targetId = typeof args.id === 'object' ? (args.id.name || args.id.description) : args.id;
      this.log(`${this.getName()} stop Docker container ${targetId} from ${source}`);
      await this.rpi.stopContainer(targetId);
      return Promise.resolve(true);
    } catch (error) {
      this.error(`${this.getName()}`, error && error.message);
      return Promise.reject(error);
    }
  }

  async startContainer(args, source) {
    try {
      if (!this.rpi) throw Error('Rpi not ready');
      const targetId = typeof args.id === 'object' ? (args.id.name || args.id.description) : args.id;
      this.log(`${this.getName()} start Docker container ${targetId} from ${source}`);
      await this.rpi.startContainer(targetId);
      return Promise.resolve(true);
    } catch (error) {
      this.error(`${this.getName()}`, error && error.message);
      return Promise.reject(error);
    }
  }

  async restartContainer(args, source) {
    try {
      if (!this.rpi) throw Error('Rpi not ready');
      const targetId = typeof args.id === 'object' ? (args.id.name || args.id.description) : args.id;
      this.log(`${this.getName()} restart Docker container ${targetId} from ${source}`);
      await this.rpi.restartContainer(targetId);
      return Promise.resolve(true);
    } catch (error) {
      this.error(`${this.getName()}`, error && error.message);
      return Promise.reject(error);
    }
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

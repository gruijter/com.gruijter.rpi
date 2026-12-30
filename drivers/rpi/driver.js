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

const { Driver } = require('homey');
const RPI = require('../../lib/rpi_ssh');

const capabilities = [
  'measure_temperature.gpu',
  'measure_temperature.cpu',
  'meter_cpu_utilization',
  'meter_cpu_scaling',
  'meter_fan_speed',
  'meter_fan_speed_pct',
  'meter_mem_utilization',
  'meter_storage_utilization',
  'meter_processes.active',
  'meter_processes.running',
  'uptime',
  'meter_users',
  'meter_download_speed.eth0',
  'meter_upload_speed.eth0',
  'meter_download_speed.wlan0',
  'meter_upload_speed.wlan0',
  'onoff.gpio0',
  'button.gpio0',
  'onoff.gpio1',
  'button.gpio1',
  'onoff.gpio2',
  'button.gpio2',
  'onoff.gpio3',
  'button.gpio3',
  'onoff.gpio4',
  'button.gpio4',
  'onoff.gpio5',
  'button.gpio5',
  'onoff.gpio6',
  'button.gpio6',
  'onoff.gpio7',
  'button.gpio7',
  'onoff.gpio8',
  'button.gpio8',
  'onoff.gpio9',
  'button.gpio9',
  'onoff.gpio10',
  'button.gpio10',
  'onoff.gpio11',
  'button.gpio11',
  'onoff.gpio12',
  'button.gpio12',
  'onoff.gpio13',
  'button.gpio13',
  'onoff.gpio14',
  'button.gpio14',
  'onoff.gpio15',
  'button.gpio15',
];

class RPiDriver extends Driver {

  async onInit() {
    this.ds = { capabilities };
    this.log('RPi driver has been initialized');
  }

  // // MAC discovery related stuff
  // async discover() {
  //   const discoveryStrategy = this.getDiscoveryStrategy();
  //   const discoveryResults = await discoveryStrategy.getDiscoveryResults();
  //   console.dir(discoveryResults, { depth: null });
  // }

  /**
   * @param {object} info - Model and what was detected; an unknown (null) part keeps its capabilities.
   * @returns {string[]} The capabilities for this system, in tile order.
   */
  getCapabilityList({
    model, hasFan, hasFanPct, hasGpio, hasGpuTemp,
  }) {
    const isRaspberryPi = !!model && model.toLowerCase().includes('raspberry pi');
    return capabilities.filter((cap) => {
      if (cap === 'meter_fan_speed') return hasFan !== false;
      if (cap === 'meter_fan_speed_pct') return (hasFanPct ?? hasFan) !== false;
      if (cap === 'measure_temperature.gpu') return hasGpuTemp !== false;
      if (/^(onoff|button)\.gpio/.test(cap)) return isRaspberryPi && hasGpio !== false;
      return true;
    });
  }

  /** Detects at pairing what the first poll would, so a new device does not migrate. */
  async detect(rpi, { model }) {
    const stats = await rpi.getStats();
    const detected = {
      has_fan: stats.cpuFanSpeed !== null,
      has_fan_pct: stats.cpuFanPwm !== null,
      has_gpu_temp: stats.gpuTemp !== null,
    };
    if (model && model.toLowerCase().includes('raspberry pi')) {
      const { method } = await rpi.getGPIOStates();
      detected.has_gpio = !!method;
    }
    return detected;
  }

  /**
   * Logs in with what the user entered. A password or passphrase is used once: the system gets a key.
   * Only if the system refuses keys the password is kept.
   * @param {object} data - host, port, username, password and privateKey.
   * @param {Device} [device] - The device to repair.
   * @returns {Promise<{rpi: RPI, sysInfo: object, settings: object, warning: string|null}>} A connected system, and the settings for the next logins.
   */
  async connect(data, device) {
    const { host, username, password } = data;
    const port = Number(data.port) || 22;
    let { privateKey } = data;
    const login = privateKey ? { privateKey, passphrase: password } : { password };
    const rpi = new RPI({
      host, port, username, ...login,
    }, this.log.bind(this));
    let warning = null;
    try {
      await rpi.connect();
      const sysInfo = await rpi.getSysInfo();
      const isOther = (d) => d !== device && (d.getSettings().serial || d.getData().id) === sysInfo.serial;
      if (device && this.getDevices().some(isOther)) throw Object.assign(new Error('Another device has this system'), { code: 'inUse' });
      if (!privateKey || RPI.hasPassphrase(privateKey)) {
        const tagPrefix = RPI.getKeyTagPrefix(await this.homey.cloud.getHomeyId());
        try {
          privateKey = await rpi.installKey(tagPrefix);
          // Left by the previous login of this device or by a pairing that was not completed
          const inUse = this.getDevices().filter((d) => d !== device).map((d) => RPI.getKeyTag(d.getSettings().privateKey)).filter(Boolean);
          await rpi.removeKeys(tagPrefix, [...inUse, RPI.getKeyTag(privateKey)]).catch(this.error);
        } catch (error) {
          if (error.code !== 'keyInstallFailed' || data.privateKey) throw error;
          this.error(error);
          privateKey = '';
          warning = this.homey.__('errors.passwordStored');
        }
      }
      const info = Object.fromEntries(Object.entries(sysInfo).filter(([, value]) => value).map(([key, value]) => [key, String(value)]));
      return {
        rpi,
        sysInfo,
        settings: {
          ...info, host, port, username, privateKey, password: privateKey ? '' : password,
        },
        warning,
      };
    } catch (error) {
      await rpi.disconnect();
      throw error;
    }
  }

  async onPair(session) {
    let discovered = [];

    session.setHandler('getSettings', async () => null);

    session.setHandler('manual_login', async (data) => {
      let rpi;
      try {
        const login = await this.connect(data);
        rpi = login.rpi;
        const { sysInfo, settings, warning } = login;
        const detected = await this.detect(rpi, sysInfo).catch((error) => {
          this.error(error);
          return {};
        });
        discovered = [{
          name: `${sysInfo.hostName}`,
          data: {
            id: sysInfo.serial,
          },
          capabilities: this.getCapabilityList({
            model: sysInfo.model,
            hasFan: detected.has_fan,
            hasFanPct: detected.has_fan_pct,
            hasGpio: detected.has_gpio,
            hasGpuTemp: detected.has_gpu_temp,
          }),
          store: { ...detected, hostKey: rpi.hostKey },
          settings,
        }];
        return { warning };
      } catch (error) {
        this.error(error);
        throw Error(this.translateError(error));
      } finally {
        if (rpi) await rpi.disconnect();
      }
    });

    session.setHandler('list_devices', async () => discovered);
  }

  async onRepair(session, device) {
    session.setHandler('getSettings', async () => {
      const { host, port, username } = device.getSettings();
      return { host, port, username };
    });

    session.setHandler('manual_login', async (data) => {
      try {
        const { rpi, settings, warning } = await this.connect(data, device);
        await rpi.disconnect();
        await device.setLogin(settings, rpi.hostKey);
        return { done: true, warning };
      } catch (error) {
        this.error(error);
        throw Error(this.translateError(error));
      }
    });
  }

  /**
   * @param {Error} error
   * @returns {string} Message in the language of the user.
   */
  translateError(error) {
    const key = `errors.${error.code || 'commandFailed'}`;
    const text = this.homey.__(key);
    return text && text !== key ? text : this.homey.__('errors.commandFailed');
  }

}

module.exports = RPiDriver;

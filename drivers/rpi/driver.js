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
  'alarm_undervoltage',
  'alarm_heat',
  'alarm_reboot',
  'meter_updates',
  'button.update_os',
];

class RPiDriver extends Driver {

  async onInit() {
    this.ds = { capabilities };
    this.log('RPi driver has been initialized');
  }

  getCapabilityList({
    model, hasFan, hasFanPct, hasGpio, hasGpuTemp, hasThrottled, hasApt,
  }) {
    const isRaspberryPi = !!model && model.toLowerCase().includes('raspberry pi');
    return capabilities.filter((cap) => {
      if (cap === 'meter_fan_speed') return hasFan !== false;
      if (cap === 'meter_fan_speed_pct') return (hasFanPct ?? hasFan) !== false;
      if (cap === 'measure_temperature.gpu') return hasGpuTemp !== false;
      if (/^(onoff|button)\.gpio/.test(cap)) return isRaspberryPi && hasGpio !== false;
      if (['alarm_undervoltage', 'alarm_heat'].includes(cap)) return hasThrottled === true;
      if (['alarm_reboot', 'meter_updates', 'button.update_os'].includes(cap)) return hasApt === true;
      return true;
    });
  }

  async detect(rpi, { model }) {
    const stats = await rpi.getStats();
    const detected = {
      has_fan: stats.cpuFanSpeed !== null,
      has_fan_pct: stats.cpuFanPwm !== null,
      has_gpu_temp: stats.gpuTemp !== null,
      has_throttled: stats.undervoltage !== null,
      has_apt: stats.rebootRequired !== null,
    };
    if (model && model.toLowerCase().includes('raspberry pi')) {
      const { method } = await rpi.getGPIOStates();
      detected.has_gpio = !!method;
    }
    return detected;
  }

  async tryDetect(rpi, sysInfo) {
    return this.detect(rpi, sysInfo).catch((error) => {
      this.error(error);
      return {};
    });
  }

  async connect(data, device) {
    const { host, username, password } = data;
    const port = Number(data.port) || 22;
    let { privateKey } = data;
    const login = privateKey ? { privateKey, passphrase: password } : { password };
    const rpi = new RPI({
      host, port, username, ...login,
    }, this.log.bind(this));
    const warnings = [];
    try {
      await rpi.connect();
      const sysInfo = await rpi.getSysInfo();
      if (!sysInfo.serial) throw Object.assign(new Error('This system gives no name or serial number'), { code: 'commandFailed' });
      const isOther = (d) => d !== device && (d.getSettings().serial || d.getData().id) === sysInfo.serial;
      if (device && this.getDevices().some(isOther)) throw Object.assign(new Error('Another device has this system'), { code: 'inUse' });
      if (!privateKey || RPI.hasPassphrase(privateKey)) {
        const tagPrefix = RPI.getKeyTagPrefix(await this.homey.cloud.getHomeyId());
        try {
          privateKey = await rpi.installKey(tagPrefix);
          const inUse = this.getDevices().filter((d) => d !== device).map((d) => RPI.getKeyTag(d.getSettings().privateKey)).filter(Boolean);
          await rpi.removeKeys(tagPrefix, [...inUse, RPI.getKeyTag(privateKey)]).catch(this.error);
        } catch (error) {
          if (error.code !== 'keyInstallFailed' || data.privateKey) throw error;
          this.error(error);
          privateKey = '';
          warnings.push(this.homey.__('errors.passwordStored'));
        }
      }
      if (!await rpi.hasRootAccess()) warnings.push(this.homey.__('errors.noSudo'));
      // '' clears what a replaced system had
      const info = Object.fromEntries(Object.entries(sysInfo).map(([key, value]) => [key, value ? String(value) : '']));
      return {
        rpi,
        sysInfo,
        settings: {
          ...info, host, port, username, privateKey, password: privateKey ? '' : password,
        },
        warning: warnings.join(' ') || null,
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
        const detected = await this.tryDetect(rpi, sysInfo);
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
            hasThrottled: detected.has_throttled,
            hasApt: detected.has_apt,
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
        const {
          rpi, sysInfo, settings, warning,
        } = await this.connect(data, device);
        const detected = await this.tryDetect(rpi, sysInfo);
        await rpi.disconnect();
        await device.setLogin(settings, rpi.hostKey, detected);
        return { done: true, warning };
      } catch (error) {
        this.error(error);
        throw Error(this.translateError(error));
      }
    });
  }

  translateError(error) {
    const key = `errors.${error.code || 'commandFailed'}`;
    const text = this.homey.__(key);
    return text && text !== key ? text : this.homey.__('errors.commandFailed');
  }

}

module.exports = RPiDriver;

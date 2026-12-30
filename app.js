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

const Homey = require('homey');

class MyApp extends Homey.App {

  async onInit() {
    this.registerFlowListeners();
    this.log('Rpi app has been initialized');
  }

  registerFlowListeners() {
    const autoComplete = async (query, args) => {
      try {
        const containerList = await args.device.getContainers(args, 'autocomplete');
        const results = containerList
          .map((container) => ({ description: container['CONTAINER ID'], name: container.NAMES }))
          .filter((result) => {
            const nameFound = result.name.toLowerCase().indexOf(query.toLowerCase()) > -1;
            const idFound = result.description.indexOf(query.toLowerCase()) > -1;
            return idFound || nameFound;
          });
        return results;
      } catch (error) {
        this.error('Autocomplete error:', error.message);
        return [];
      }
    };

    this._userLogin = this.homey.flow.getDeviceTriggerCard('user_login');
    this._userLogin.registerRunListener((args, state) => true);
    this.triggerUserLogin = (device, tokens, state) => {
      this._userLogin
        .trigger(device, tokens, state)
        .catch((err) => this.error(err));
    };
    this._userLogout = this.homey.flow.getDeviceTriggerCard('user_logout');
    this._userLogout.registerRunListener((args, state) => true);
    this.triggerUserLogout = (device, tokens, state) => {
      this._userLogout
        .trigger(device, tokens, state)
        .catch((err) => this.error(err));
    };

    this._gpioHigh = this.homey.flow.getDeviceTriggerCard('gpio_high');
    this._gpioHigh.registerRunListener((args, state) => args.io === state.io);
    this.triggerGpioHigh = (device, tokens, state) => {
      this._gpioHigh
        .trigger(device, tokens, state)
        .catch((err) => this.error(err));
    };
    this._gpioLow = this.homey.flow.getDeviceTriggerCard('gpio_low');
    this._gpioLow.registerRunListener((args, state) => args.io === state.io);
    this.triggerGpioLow = (device, tokens, state) => {
      this._gpioLow
        .trigger(device, tokens, state)
        .catch((err) => this.error(err));
    };

    const getTarget = ({ id }) => (typeof id === 'object' ? (id.name || id.description) : id);
    const serviceAutoComplete = async (query, args) => {
      try {
        const text = query.toLowerCase();
        return (await args.device.getServices()).filter(({ name, description }) => `${name} ${description}`.toLowerCase().includes(text));
      } catch (error) {
        this.error('Autocomplete error:', error.message);
        return [];
      }
    };

    this._offline = this.homey.flow.getDeviceTriggerCard('rpi_offline');
    this.triggerOffline = (device) => this._offline.trigger(device).catch((err) => this.error(err));
    this._online = this.homey.flow.getDeviceTriggerCard('rpi_online');
    this.triggerOnline = (device) => this._online.trigger(device).catch((err) => this.error(err));

    this._stopped = {
      container: this.homey.flow.getDeviceTriggerCard('container_stopped'),
      service: this.homey.flow.getDeviceTriggerCard('service_stopped'),
    };
    this._stopped.container
      .registerRunListener((args, state) => getTarget(args) === state.name)
      .registerArgumentAutocompleteListener('id', autoComplete);
    this._stopped.service
      .registerRunListener((args, state) => getTarget(args) === state.name)
      .registerArgumentAutocompleteListener('id', serviceAutoComplete);
    this.triggerStopped = (device, type, name) => this._stopped[type].trigger(device, {}, { name }).catch((err) => this.error(err));
    this.getWatched = async (device) => {
      const getTargets = async (card) => [...new Set((await card.getArgumentValues(device)).filter(({ id }) => id).map(getTarget))];
      // Homey throws for a card that the filter hides for this device
      const hasDocker = device.hasCapability('docker_access');
      return { containers: hasDocker ? await getTargets(this._stopped.container) : [], services: await getTargets(this._stopped.service) };
    };

    this.homey.flow.getConditionCard('rpi_is_online').registerRunListener(({ device }) => device.isOnline());
    this.homey.flow.getConditionCard('alarm_undervoltage_is').registerRunListener(({ device }) => device.getCapabilityValue('alarm_undervoltage') === true);
    this.homey.flow.getConditionCard('alarm_reboot_is').registerRunListener(({ device }) => device.getCapabilityValue('alarm_reboot') === true);
    this.homey.flow.getConditionCard('container_is_running')
      .registerRunListener((args) => args.device.containerIsRunning(getTarget(args)))
      .registerArgumentAutocompleteListener('id', autoComplete);
    this.homey.flow.getConditionCard('service_is_running')
      .registerRunListener((args) => args.device.serviceIsRunning(getTarget(args)))
      .registerArgumentAutocompleteListener('id', serviceAutoComplete);
    this.homey.flow.getActionCard('restart_service')
      .registerRunListener((args) => args.device.restartService(getTarget(args), 'flow'))
      .registerArgumentAutocompleteListener('id', serviceAutoComplete);

    const gpioIsHigh = this.homey.flow.getConditionCard('gpio_is_high');
    gpioIsHigh.registerRunListener((args) => args.device.gpioIsHigh(args));

    const poweroff = this.homey.flow.getActionCard('poweroff');
    poweroff
      .registerRunListener((args) => args.device.poweroff(args, 'flow'));

    const reboot = this.homey.flow.getActionCard('reboot');
    reboot
      .registerRunListener((args) => args.device.reboot(args, 'flow'));

    const update = this.homey.flow.getActionCard('update');
    update
      .registerRunListener((args) => args.device.update(args, 'flow'));

    const setGpioOutput = this.homey.flow.getActionCard('set_gpio_output');
    setGpioOutput
      .registerRunListener((args) => args.device.setGpioOutput(args, 'flow'));

    const executeCommand = this.homey.flow.getActionCard('execute_command');
    executeCommand
      .registerRunListener((args) => args.device.executeCommand(args, 'flow'));

    const listContainers = this.homey.flow.getActionCard('list_containers');
    listContainers
      .registerRunListener(async (args) => ({ containers: JSON.stringify(await args.device.getContainers(args, 'flow')) }));

    const stopContainer = this.homey.flow.getActionCard('stop_container');
    stopContainer
      .registerRunListener((args) => args.device.stopContainer(args, 'flow'))
      .registerArgumentAutocompleteListener('id', autoComplete);

    const startContainer = this.homey.flow.getActionCard('start_container');
    startContainer
      .registerRunListener((args) => args.device.startContainer(args, 'flow'))
      .registerArgumentAutocompleteListener('id', autoComplete);

    const restartContainer = this.homey.flow.getActionCard('restart_container');
    restartContainer
      .registerRunListener((args) => args.device.restartContainer(args, 'flow'))
      .registerArgumentAutocompleteListener('id', autoComplete);

    this.log('Ready setting up flow listeners');
  }

}

module.exports = MyApp;

/* eslint-disable max-classes-per-file */

'use strict';

const Module = require('module');

const load = Module._load;
Module._load = function loadWithoutHomey(name, ...args) {
  if (name === 'homey') return { App: class {}, Driver: class {}, Device: class {} };
  return load.call(this, name, ...args);
};

const RPI = require('../../lib/rpi_ssh');

const SEPARATOR = '___RPISSH___';

class FakeRPi extends RPI {

  constructor(outputs) {
    super({ host: 'test' }, () => {});
    this.outputs = outputs;
    this.commands = [];
  }

  async execute(command) {
    this.commands.push(command);
    const answer = (text) => {
      const line = text.trim();
      const key = Object.keys(this.outputs).find((start) => line.startsWith(start));
      return key === undefined ? null : this.outputs[key];
    };
    if (command.includes(SEPARATOR)) {
      return command.split(`echo "${SEPARATOR}`).slice(1).map((part) => {
        const [name] = part.split('"');
        return `${SEPARATOR}${name}\n${this.outputs[name] ?? ''}\n`;
      }).join('');
    }
    const output = answer(command.replace(/^sh -c '/, ''));
    if (output === null) throw Error('command not found');
    return output;
  }

}

module.exports = { RPI, FakeRPi };

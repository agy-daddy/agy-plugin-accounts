'use strict';

const { createMacosKeychainAdapter } = require('./macos');
const { createUnsupportedKeychainAdapter } = require('./unsupported');

function createKeychainAdapter(options = {}) {
  const platform = options.platform || process.platform;
  if (platform === 'darwin') {
    return createMacosKeychainAdapter(options);
  }
  return createUnsupportedKeychainAdapter(platform);
}

module.exports = {
  createKeychainAdapter
};

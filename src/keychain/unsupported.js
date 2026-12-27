'use strict';

const FAIL_METHODS = [
  'probeOfficialIdentity', 'backupOfficialToVault', 'writeVaultSlot',
  'restoreVaultToOfficial', 'deleteOfficialSlot', 'deleteVaultSlot',
  'writeGuiVaultSlot', 'readGuiVaultSlot', 'deleteGuiVaultSlot', 'unlockKeychain'
];

function createUnsupportedKeychainAdapter(platform) {
  const providerName = platform === 'win32'
    ? 'Windows Credential Manager'
    : platform === 'linux' ? 'Linux Secret Service (libsecret)' : `Platform (${platform})`;
  const fail = async () => ({
    ok: false,
    code: 'KEYCHAIN_UNSUPPORTED_PLATFORM',
    platform,
    error: `${providerName} is not supported yet; refusing to fall back to plaintext storage.`
  });
  const probeMiss = async () => ({ exists: false, supported: false, platform });

  /** @type {any} */
  const adapter = {
    platform,
    supported: false,
    providerName,
    probeOfficialSlot: probeMiss,
    probeVaultSlot: probeMiss,
    probeGuiVaultSlot: probeMiss,
    async probeUnlockCapabilities() {
      return {
        platform,
        touchIdConfigured: false,
        touchIdPromptSupported: false,
        guiPasswordPromptSupported: false,
        defaultKeychainPath: null,
        interactiveAvailable: false,
        biometricDirectKeychainUnlock: false
      };
    }
  };
  for (const m of FAIL_METHODS) adapter[m] = fail;
  return adapter;
}

module.exports = { createUnsupportedKeychainAdapter };

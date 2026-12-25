'use strict';

function createUnsupportedKeychainAdapter(platform) {
  const providerName =
    platform === 'win32'
      ? 'Windows Credential Manager'
      : platform === 'linux'
        ? 'Linux Secret Service (libsecret)'
        : `Platform (${platform})`;

  const fail = () => ({
    ok: false,
    code: 'KEYCHAIN_UNSUPPORTED_PLATFORM',
    platform,
    error: `${providerName} is not supported yet; refusing to fall back to plaintext storage.`
  });

  return {
    platform,
    supported: false,
    providerName,
    async probeOfficialSlot() {
      return { exists: false, supported: false, platform };
    },
    async probeVaultSlot() {
      return { exists: false, supported: false, platform };
    },
    async probeOfficialIdentity() {
      return fail();
    },
    async backupOfficialToVault() {
      return fail();
    },
    async writeVaultSlot() {
      return fail();
    },
    async restoreVaultToOfficial() {
      return fail();
    },
    async deleteOfficialSlot() {
      return fail();
    },
    async deleteVaultSlot() {
      return fail();
    },
    async probeGuiVaultSlot() {
      return { exists: false, supported: false, platform };
    },
    async writeGuiVaultSlot() {
      return fail();
    },
    async readGuiVaultSlot() {
      return fail();
    },
    async deleteGuiVaultSlot() {
      return fail();
    },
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
    },
    async unlockKeychain() {
      return fail();
    }
  };
}

module.exports = {
  createUnsupportedKeychainAdapter
};

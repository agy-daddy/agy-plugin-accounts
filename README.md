# agy-plugin-accounts

Zero-patch **T2 community plugin** (`community.accounts`) for [Agy-Daddy](https://github.com/agy-daddy/agy-daddy): safe multi-account cold switching backed by the native OS keychain vault.

## Features

- **100% Zero-Patch**: Never modifies `/Applications/Antigravity.app`, `app.asar`, or binary executables.
- **Zero Plaintext Tokens on Disk**: OAuth credentials stay inside macOS Keychain (`("gemini", "antigravity")` ↔ `agy-daddy-accounts`) and are transferred via `/usr/bin/security -i` stdin pipes (`-X` hex encoding). Only non-secret metadata (email, label, tier, timestamps) is stored in plugin data.
- **Safety Guards**:
  - Detects active `agy` CLI processes before cold switching.
  - Verifies active session email against embedded keychain identity to prevent overwriting another account's snapshot.
  - Two-step confirmation for cold switching, adding new accounts, and deleting Vault snapshots.
  - Explicit Remote SSH notice (does not attempt in-place switching over built-in SSH).
  - Explicit unsupported notice on Windows/Linux (never falls back to plaintext files).
- **Detached Cold-Switch Helper**:
  - Gracefully stops Antigravity, `language_server`, and sidecars until process count reaches 0.
  - Cleans `SingletonLock` and account-level residues (`credential-user-scope`, degraded token files, cached Mendel flags) while preserving `installation_id` and shared conversation history.
  - Backs up and restores per-account onboarding completion flags.
  - Relaunches via `agy-daddy` Launcher with a clean environment.

## Installation

```bash
agy-daddy plugin install github:agy-daddy/agy-plugin-accounts
```

## Development & Testing

```bash
npm test
```

## License

MIT

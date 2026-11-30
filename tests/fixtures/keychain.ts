import { vi } from 'vitest';

vi.mock('electron', async importOriginal => ({
  ...await importOriginal<typeof import('electron')>(),
  safeStorage: {
    isEncryptionAvailable: () => true,
    getSelectedStorageBackend: () => 'gnome_libsecret',
    encryptString: (value: string) => Buffer.from('test:' + value),
    decryptString: (value: Buffer) => value.toString().slice(5),
  },
}));

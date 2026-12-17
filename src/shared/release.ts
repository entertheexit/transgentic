export const TRANSGENTIC_SYNC_ARCHIVE = 'transgentic-sync-v1.2.3.zip';
export const TRANSGENTIC_RELEASES_URL = 'https://github.com/entertheexit/transgentic/releases';
export const UPDATE_CHECK_INTERVAL_MS = 60 * 60 * 1000;

const previousArchives: Record<string, string> = {
  '2.4.4': 'transgentic-sync-v1.2.1.zip',
  '2.5.0': 'transgentic-sync-v1.2.2.zip',
};

export function getExtensionDownloadUrl(appVersion: string): string {
  const archive = previousArchives[appVersion] ?? TRANSGENTIC_SYNC_ARCHIVE;
  return `${TRANSGENTIC_RELEASES_URL}/download/v${appVersion}/${archive}`;
}

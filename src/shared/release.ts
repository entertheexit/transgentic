export const TRANSGENTIC_SYNC_ARCHIVE = 'transgentic-sync-v1.2.2.zip';
export const TRANSGENTIC_RELEASES_URL = 'https://github.com/entertheexit/transgentic/releases';
export const UPDATE_CHECK_INTERVAL_MS = 60 * 60 * 1000;

export function getExtensionDownloadUrl(appVersion: string): string {
  const archive = appVersion === '2.4.4' ? 'transgentic-sync-v1.2.1.zip' : TRANSGENTIC_SYNC_ARCHIVE;
  return `${TRANSGENTIC_RELEASES_URL}/download/v${appVersion}/${archive}`;
}

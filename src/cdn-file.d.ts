import type { CdnStore } from './index.js'
/** El CDN de la cuenta en disco (Node): un archivo por sobre y destinatario, 0700/0600. */
export function fileCdnStore(dir: string, opts?: { keepMs?: number; maxBytes?: number }): CdnStore

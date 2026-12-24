export { WebSocketProxyClient } from './client.js'
export { canonicalStringify } from './canonical.js'
export { getPublicKeyJwk, signData, verifyData, samePubkey, buildSignedChannel, setKeypairStore } from './signature.js'
export {
  seal, open, isSealed, makeEncKeypair, importEncPrivate, exportEncPrivate,
  setSealingPrimitives, identitySealing,
} from './sealing.js'
export {
  ENCPUB_V, ENCPUB_AUD, encPubBody, isEncPub,
  buildEncPubStatement, readEncPubStatement,
} from './encpub.js'
export { inviteKeys, sealInvite, openInvite, isInviteSealed } from './invite-seal.js'

export { listTransports, routeOf } from './stats.js'
export { WAITING_CACHE, waitingAccounts, setAccountWaiting } from './waiting.js'
export { MAILBOX_TAG, MAILBOX_NACK_TAG } from './mailbox.js'
export { NODES_CHANNEL, NODE_APP, NODE_CLAIM_AUD, RELAY_TAG, RELAY_ACK_TAG, checkNodeClaim } from './superpeer.js'
export { CDN_TAG, CDN_KEEP_MS, CDN_MAX_HASHES, CDN_MAX_BYTES, CDN_RELAY_MAX_BYTES, memoryCdnStore, wireHash, recipientKey, wrapKeyOf, sealedFor } from './cdn.js'
export { PART_TAG, DIRECT_PART_CHARS, PROXY_PART_CHARS, QUEUE_MAX_CHARS, RELAY_MAX_CHARS, DIRECT_PART_BYTES, PROXY_PART_BYTES, QUEUE_MAX_BYTES, RELAY_MAX_BYTES } from './parts.js'
export { pack, unpack, hasBinary, encodeFrame, decodeFrame } from './binpack.js'
export { logStats, formatStats, netReport, splitPeers } from './stats-log.js'
export { RING_MARK_PAD, RING_SEALED_MAX, isMarkId } from './ring-mark.js'
export { encodeContact, decodeContact, KIND_PAIR, KIND_CONTACT } from './ble/wire.js'
export { TRANSPORT_DRAWER, TURN_TTL_S, transportStatus, turnProvider, iceServersFrom, mailboxConfig, mailboxUrlsFrom } from './profileTransport.js'

import { WebSocketProxyClient } from './client.js'

/** @type {WebSocketProxyClient | null} */
let _singleton = null
/**
 * Singleton helper. Returns the same instance across calls.
 * Useful in apps that want a single global client.
 *
 * @param {import('./index.js').WebSocketProxyClientOptions} [options]
 * @returns {WebSocketProxyClient}
 */
export function getWebSocketProxyClient (options) {
  if (!_singleton) _singleton = new WebSocketProxyClient(options)
  else if (options) _singleton.updateConfig(options)
  return _singleton
}

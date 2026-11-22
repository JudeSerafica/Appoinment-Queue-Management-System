// Payload encryption for every API call (an extra layer on top of HTTPS).
//
// For each request the browser makes a new random AES-256-GCM key and encrypts it with the
// server's RSA public key (RSA-OAEP). The wrapped key goes in the X-AQMS-Key header; the
// request body and the server's response are AES-GCM encrypted with it. Only the API (which
// holds the RSA private key) and this page can read them, so the browser's Network tab and
// anything between the browser and the API see only {"iv", "data"} ciphertext.
//
// The matching server code is config/payload_crypto.php in the backend.
import API_BASE from './config'

export interface PayloadSession {
  /** RSA-encrypted AES key, base64 (sent as X-AQMS-Key) */
  header: string
  key: CryptoKey
}

interface Envelope {
  iv: string
  data: string
}

const toBase64 = (bytes: ArrayBuffer | Uint8Array): string => {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)
  let text = ''
  for (let i = 0; i < view.length; i++) text += String.fromCharCode(view[i])
  return btoa(text)
}

const fromBase64 = (text: string): Uint8Array<ArrayBuffer> => {
  const binary = atob(text)
  const bytes = new Uint8Array(new ArrayBuffer(binary.length))
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  return bytes
}

export const isEnvelope = (value: unknown): value is Envelope =>
  typeof value === 'object' && value !== null &&
  typeof (value as Envelope).iv === 'string' && typeof (value as Envelope).data === 'string'

const subtle = (): SubtleCrypto => {
  // Web Crypto only exists on https:// pages and http://localhost
  if (!globalThis.crypto?.subtle) {
    throw new Error('Encryption is unavailable. Open the app over https:// or http://localhost.')
  }
  return globalThis.crypto.subtle
}

let serverKey: Promise<CryptoKey> | null = null

// The server's RSA public key, fetched once and reused
function getServerKey(): Promise<CryptoKey> {
  if (!serverKey) {
    serverKey = (async () => {
      const headers = new Headers({ 'X-Requested-With': 'AQMS' })
      if (API_BASE.includes('ngrok')) headers.set('ngrok-skip-browser-warning', 'true')
      const response = await fetch(`${API_BASE}/crypto/public-key`, { headers })
      const body: unknown = await response.json().catch(() => null)
      const pem = (body as { data?: { key?: unknown } } | null)?.data?.key
      if (!response.ok || typeof pem !== 'string') {
        throw new Error('Could not set up a secure connection to the server.')
      }
      const der = fromBase64(pem.replace(/-----[^-]+-----/g, '').replace(/\s+/g, ''))
      // SHA-1 is what PHP's OAEP padding uses; RSA-OAEP with SHA-1 is still secure for key wrapping
      return subtle().importKey('spki', der, { name: 'RSA-OAEP', hash: 'SHA-1' }, false, ['encrypt'])
    })()
    serverKey.catch(() => { serverKey = null })   // allow a retry after a network error
  }
  return serverKey
}

// Forget the cached public key (the server's key pair was replaced)
export function resetServerKey(): void {
  serverKey = null
}

export async function newPayloadSession(): Promise<PayloadSession> {
  const crypto = subtle()
  const rsaKey = await getServerKey()
  const key = await crypto.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt'])
  const raw = await crypto.exportKey('raw', key)
  const wrapped = await crypto.encrypt({ name: 'RSA-OAEP' }, rsaKey, raw)
  return { header: toBase64(wrapped), key }
}

// Encrypts a request body. The timestamp lets the server refuse old, replayed requests.
export async function sealBody(session: PayloadSession, body: unknown): Promise<string> {
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(12))
  const plain = new TextEncoder().encode(JSON.stringify({ ts: Date.now(), body }))
  const cipher = await subtle().encrypt({ name: 'AES-GCM', iv }, session.key, plain)
  const envelope: Envelope = { iv: toBase64(iv), data: toBase64(cipher) }
  return JSON.stringify(envelope)
}

// Decrypts a response sent by the server with this request's key
export async function openEnvelope(session: PayloadSession, envelope: Envelope): Promise<unknown> {
  try {
    const plain = await subtle().decrypt(
      { name: 'AES-GCM', iv: fromBase64(envelope.iv) },
      session.key,
      fromBase64(envelope.data),
    )
    return JSON.parse(new TextDecoder().decode(plain))
  } catch {
    throw new Error('The server returned a response that could not be decrypted.')
  }
}

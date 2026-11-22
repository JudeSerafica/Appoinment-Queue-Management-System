// Payload encryption for every API call (an extra layer on top of HTTPS).
//
// For each request the browser makes a new random AES-256-GCM key and encrypts it with the
// server's RSA public key (RSA-OAEP). The wrapped key goes in the X-AQMS-Key header; the
// request body and the server's response are AES-GCM encrypted with it. Only the API (which
// holds the RSA private key) and this page can read them, so the browser's Network tab and
// anything between the browser and the API see only {"iv", "data"} ciphertext.
//
// The matching server code is config/payload_crypto.php in the backend.

// This public key matches the backend private key. Update it when that key pair is rotated.
const SERVER_PUBLIC_KEY = `-----BEGIN PUBLIC KEY-----
MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAv5CKiJWf1/rcKJleJWkI
wT3fUmw+tsvOO+Qgbf47+dmUe0Zk0iPu4zix/ouNpEUSAfN0NWlvs4F4zRSoA7rI
LgtxsZ79tgqQVQx+uJ+ROIqqgJvPjLl9hZdUA58YXhBjCkVLyD+Xdf8SWNyqdrT6
83q8ncAV/FIaeQl847xH7hNgPPqcDD2NJq4ile/4FSrlDTtl3+U2uG23YslVxmHH
4DjO6daU+4mliA6IRX7xQFFWmK1QuiXkzYEZCYcOWp/Miqw//CLxPlBUUDOlaUim
y/CoTNzSfsRT4GofbzaCuir9agD6eLeN/k/RhLJNFdFBOUYh7laNTwB2+RT1o3oM
aQIDAQAB
-----END PUBLIC KEY-----`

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

// Import the bundled public key once; the public key is safe to include in the client.
function getServerKey(): Promise<CryptoKey> {
  if (!serverKey) {
    const der = fromBase64(SERVER_PUBLIC_KEY.replace(/-----[^-]+-----/g, '').replace(/\s+/g, ''))
    // SHA-1 is what PHP's OAEP padding uses; RSA-OAEP with SHA-1 is still secure for key wrapping.
    serverKey = subtle().importKey('spki', der, { name: 'RSA-OAEP', hash: 'SHA-1' }, false, ['encrypt'])
  }
  return serverKey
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

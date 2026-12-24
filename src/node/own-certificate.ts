// TLS with no certificate from anyone: the node makes one from a key of its own, and its address carries that
// key, as `https://192.168.1.5:7443#<key>`. Whoever is given the address checks the key and nothing else, so
// neither a name, nor a date, nor an authority has a say, and a new address of the machine needs no new one.
//
// The certificate is only what TLS asks for to carry the key: the least that X.509 v3 allows, always the same
// for the same key, so the key is all there is to keep.
//
// No browser takes a certificate with a key of that kind, nor does the curl of a Mac. For them there is a second one, of a
// kind that all of them take, at the same port: a client that knows the first kind goes on being shown that one.

import { createECDH, createHash, createHmac, createPrivateKey, createPublicKey, sign as signWith, X509Certificate, type KeyObject } from 'node:crypto';
import { fromBase64Url, keyPairFromSeed } from '../protocol/index.ts';

export interface OwnCertificate {
  /** PEM, for the server. */
  cert: string;
  key: string;
  /** The public key, as an address carries it. */
  pin: string;
}

const hex = (text: string): Buffer => Buffer.from(text.replaceAll(' ', ''), 'hex');

/** One value of DER: what it is, how long, and its bytes. */
function der(tag: number, ...parts: Uint8Array[]): Buffer {
  const body = Buffer.concat(parts);
  const length = body.length < 0x80 ? [body.length] : body.length < 0x100 ? [0x81, body.length] : [0x82, body.length >> 8, body.length & 0xff];
  return Buffer.concat([Buffer.from([tag, ...length]), body]);
}

const SEQUENCE = 0x30;
const ED25519 = der(SEQUENCE, hex('06 03 2b6570'));
/** ecdsa-with-SHA256 */
const ECDSA = der(SEQUENCE, hex('06 08 2a8648ce3d040302'));
/** CN=nectary node */
const NAME = der(SEQUENCE, der(0x31, der(SEQUENCE, hex('06 03 550403'), der(0x0c, Buffer.from('nectary node')))));
/** From 2020 to the date that X.509 has for "no end". */
const VALIDITY = der(SEQUENCE, der(0x17, Buffer.from('200101000000Z')), der(0x18, Buffer.from('99991231235959Z')));
/** basicConstraints, critical and empty: it vouches for no other certificate. */
const EXTENSIONS = der(0xa3, der(SEQUENCE, der(SEQUENCE, hex('06 03 551d13'), hex('01 01 ff'), hex('04 02 3000'))));

const pem = (what: string, bytes: Uint8Array): string => `-----BEGIN ${what}-----\n${Buffer.from(bytes).toString('base64').replace(/.{64}(?=.)/g, '$&\n')}\n-----END ${what}-----\n`;

/** `spki`: the public key as X.509 has it. `sign` gives the signature of `algorithm` over what it is handed. */
function certificate(spki: Uint8Array, algorithm: Uint8Array, sign: (bytes: Uint8Array) => Uint8Array): string {
  const signed = der(SEQUENCE, der(0xa0, hex('02 01 02')), hex('02 01 01'), algorithm, NAME, VALIDITY, NAME, spki, EXTENSIONS);
  return pem('CERTIFICATE', der(SEQUENCE, signed, algorithm, der(0x03, hex('00'), sign(signed))));
}

const pkcs8 = (key: KeyObject): string => key.export({ format: 'pem', type: 'pkcs8' }) as string;

/** `seed`: 32 random bytes, the node's to keep. */
export function ownCertificate(seed: Uint8Array): OwnCertificate {
  const { id, sign } = keyPairFromSeed(seed);
  const pin = id.slice('ed25519:'.length);
  const spki = der(SEQUENCE, ED25519, der(0x03, hex('00'), fromBase64Url(pin)!));
  const key = createPrivateKey({ key: Buffer.concat([hex('302e020100300506032b657004220420'), seed]), format: 'der', type: 'pkcs8' });
  return { cert: certificate(spki, ED25519, sign), key: pkcs8(key), pin };
}

/** The key of the second certificate, from the same seed: there is no other secret to keep. */
function browserKey(seed: Uint8Array): KeyObject {
  // A number over the order of the curve is no key: one in four thousand million.
  for (let round = 0; ; round += 1) {
    const d = createHmac('sha256', seed).update(`nectary/browser-key.v1\n${round}`).digest();
    const curve = createECDH('prime256v1');
    try {
      curve.setPrivateKey(d);
    } catch {
      continue;
    }
    const point = curve.getPublicKey();
    return createPrivateKey({ key: { kty: 'EC', crv: 'P-256', d: d.toString('base64url'), x: point.subarray(1, 33).toString('base64url'), y: point.subarray(33).toString('base64url') }, format: 'jwk' });
  }
}

/**
 * The certificate for browsers. Its signature is another each time it is made, and a browser that was told to go on
 * remembers the certificate: so `kept`, the one made before, is given back when it is of this key.
 */
export function browserCertificate(seed: Uint8Array, kept?: string): { cert: string; key: string } {
  const key = browserKey(seed);
  const spki = createPublicKey(key).export({ format: 'der', type: 'spki' });
  if (kept !== undefined && isOf(kept, spki)) return { cert: kept, key: pkcs8(key) };
  return { cert: certificate(spki, ECDSA, (bytes) => signWith('sha256', bytes, key)), key: pkcs8(key) };
}

function isOf(cert: string, spki: Uint8Array): boolean {
  try {
    return new X509Certificate(cert).publicKey.export({ format: 'der', type: 'spki' }).equals(spki);
  } catch {
    return false;
  }
}

/** How curl is told which key to take, `--pinnedpubkey`: of either certificate, since which one it is shown is up to it. */
export const curlPins = (...certs: string[]): string =>
  certs.map((cert) => `sha256//${createHash('sha256').update(new X509Certificate(cert).publicKey.export({ format: 'der', type: 'spki' })).digest('base64')}`).join(';');

/** Both on one port. Who takes either gets the first kind, whose key is the one in the node's address. */
export const bothCertificates = (own: OwnCertificate, browser: { cert: string; key: string }): NodeTls => ({
  cert: [browser.cert, own.cert],
  key: [browser.key, own.key],
  sigalgs: 'ed25519:ecdsa_secp256r1_sha256',
  honorCipherOrder: true,
});

/** What the server of a node is given to speak TLS. */
export interface NodeTls {
  cert: string | string[];
  key: string | string[];
  sigalgs?: string;
  honorCipherOrder?: boolean;
}

// TLS with no certificate from anyone: the node makes one from a key of its own, and its address carries that
// key, as `https://192.168.1.5:7443#<key>`. Whoever is given the address checks the key and nothing else, so
// neither a name, nor a date, nor an authority has a say, and a new address of the machine needs no new one.
//
// The certificate is only what TLS asks for to carry the key: the least that X.509 v3 allows, always the same
// for the same key, so the key is all there is to keep.

import { createPrivateKey } from 'node:crypto';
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
/** CN=nectary node */
const NAME = der(SEQUENCE, der(0x31, der(SEQUENCE, hex('06 03 550403'), der(0x0c, Buffer.from('nectary node')))));
/** From 2020 to the date that X.509 has for "no end". */
const VALIDITY = der(SEQUENCE, der(0x17, Buffer.from('200101000000Z')), der(0x18, Buffer.from('99991231235959Z')));
/** basicConstraints, critical and empty: it vouches for no other certificate. */
const EXTENSIONS = der(0xa3, der(SEQUENCE, der(SEQUENCE, hex('06 03 551d13'), hex('01 01 ff'), hex('04 02 3000'))));

const pem = (what: string, bytes: Uint8Array): string => `-----BEGIN ${what}-----\n${Buffer.from(bytes).toString('base64').replace(/.{64}(?=.)/g, '$&\n')}\n-----END ${what}-----\n`;

/** `seed`: 32 random bytes, the node's to keep. */
export function ownCertificate(seed: Uint8Array): OwnCertificate {
  const { id, sign } = keyPairFromSeed(seed);
  const pin = id.slice('ed25519:'.length);
  const publicKey = fromBase64Url(pin)!;
  const signed = der(
    SEQUENCE,
    der(0xa0, hex('02 01 02')),
    hex('02 01 01'),
    ED25519,
    NAME,
    VALIDITY,
    NAME,
    der(SEQUENCE, ED25519, der(0x03, hex('00'), publicKey)),
    EXTENSIONS,
  );
  const certificate = der(SEQUENCE, signed, ED25519, der(0x03, hex('00'), sign(signed)));
  const key = createPrivateKey({ key: Buffer.concat([hex('302e020100300506032b657004220420'), seed]), format: 'der', type: 'pkcs8' });
  return { cert: pem('CERTIFICATE', certificate), key: key.export({ format: 'pem', type: 'pkcs8' }) as string, pin };
}

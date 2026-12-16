import { createHmac, timingSafeEqual } from 'node:crypto';

export function signReceiptDigest(digest: string, signingKey: string): string {
  return createHmac('sha256', signingKey).update(digest).digest('hex');
}

export function verifyReceiptSignature(digest: string, signature: string, signingKey: string): boolean {
  return /^[a-f0-9]{64}$/i.test(signature)
    && timingSafeEqual(Buffer.from(signature, 'hex'), Buffer.from(signReceiptDigest(digest, signingKey), 'hex'));
}

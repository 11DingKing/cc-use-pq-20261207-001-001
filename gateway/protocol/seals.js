import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { requireWhen } from './input.js';

export function canonical(value) {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (value && typeof value === 'object') {
    return '{' + Object.keys(value).sort().map(
      key => JSON.stringify(key) + ':' + canonical(value[key])
    ).join(',') + '}';
  }
  const json = JSON.stringify(value);
  if (json === undefined || (typeof value === 'number' && !Number.isSafeInteger(value))) {
    throw new TypeError('Unsupported value in sealed document');
  }
  return json;
}

export const sha = value => createHash('sha256').update(value).digest('hex');
export const secret = () => randomBytes(32).toString('base64url');
export const reference = () => randomBytes(32).toString('hex');

export function same(left, right) {
  if (typeof left !== 'string' || typeof right !== 'string') return false;
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a,b);
}

export function mac(master, domain, value) {
  return createHmac('sha256', master).update('venue-entry/v1/' + domain + '\n' + canonical(value)).digest('hex');
}

export function decodeKey(value) {
  requireWhen(typeof value === 'string' && /^[A-Za-z0-9_-]{43}$/.test(value), 500, 'INVALID_MASTER_KEY');
  const bytes = Buffer.from(value,'base64url');
  requireWhen(bytes.length === 32 && bytes.toString('base64url') === value, 500, 'INVALID_MASTER_KEY');
  return bytes;
}

export function seal(master, domain, value) {
  const encoded = Buffer.from(canonical(value)).toString('base64url');
  return encoded + '.' + mac(master,domain,value);
}

export function unseal(master, domain, token) {
  requireWhen(typeof token === 'string' && token.length <= 1200 &&
    /^[A-Za-z0-9_-]+\.[a-f0-9]{64}$/.test(token), 403, 'INVALID_PERMIT');
  const [coded, signature] = token.split('.');
  let value;
  try {
    const buffer = Buffer.from(coded,'base64url');
    requireWhen(buffer.toString('base64url') === coded, 403, 'INVALID_PERMIT');
    value = JSON.parse(new TextDecoder('utf8',{fatal:true}).decode(buffer));
    requireWhen(Buffer.from(canonical(value)).equals(buffer),403,'INVALID_PERMIT');
  } catch {
    requireWhen(false,403,'INVALID_PERMIT');
  }
  requireWhen(same(signature,mac(master,domain,value)),403,'INVALID_PERMIT');
  return value;
}

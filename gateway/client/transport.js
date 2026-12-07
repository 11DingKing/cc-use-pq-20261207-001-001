import { requireWhen,serial } from '../protocol/input.js';

export class ResponseFailure extends Error {
  constructor(status,detail) {
    super(detail.error ?? 'BAD_GATEWAY_RESPONSE');
    this.status = status;
    this.data = detail;
  }
}

function gatewayAddress(value) {
  const url = new URL(value);
  const trusted = url.protocol === 'https:' ||
    (url.protocol === 'http:' && url.hostname === '127.0.0.1');
  requireWhen(trusted && url.pathname === '/' && !url.search && !url.hash &&
    !url.username && !url.password,422,'BAD_GATEWAY_ADDRESS');
  return url;
}

async function readResponse(response) {
  requireWhen(response.headers.get('content-type')?.startsWith('application/json'),
    502,'BAD_GATEWAY_RESPONSE');
  const stream = response.body.getReader();
  const pieces = [];
  let length = 0;
  try {
    for (;;) {
      const { value,done } = await stream.read();
      if (done) break;
      length += value.byteLength;
      requireWhen(length <= 524288,502,'GATEWAY_RESPONSE_TOO_LARGE');
      pieces.push(value);
    }
  } catch (error) {
    await stream.cancel().catch(()=>{});
    throw error;
  } finally {
    stream.releaseLock();
  }
  let parsed;
  try {
    parsed = JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(pieces)));
  } catch {
    requireWhen(false,502,'BAD_GATEWAY_RESPONSE');
  }
  if (!response.ok) throw new ResponseFailure(response.status,parsed);
  return parsed;
}

export function transport(address,credential,{timeout=9000}={}) {
  const gateway = gatewayAddress(address);
  requireWhen(typeof credential === 'string' && /^[A-Za-z0-9_-]{32,128}$/.test(credential),
    401,'CREDENTIAL_REQUIRED');
  serial(timeout,'timeout',1000,30000);
  return {
    async send(path,method='GET',body) {
      requireWhen(/^\/v1\/[a-z0-9/-]+(?:\?[a-z0-9=&]+)?$/.test(path),422,'BAD_GATEWAY_PATH');
      const headers = { authorization:'Bearer '+credential };
      if (body !== undefined) headers['content-type'] = 'application/json';
      const response = await fetch(new URL(path,gateway),{
        method,body:body===undefined?undefined:JSON.stringify(body),headers,
        redirect:'error',signal:AbortSignal.timeout(timeout)
      });
      return readResponse(response);
    }
  };
}

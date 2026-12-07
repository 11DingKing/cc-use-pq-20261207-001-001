import { createServer } from 'node:http';
import { Fault,requireWhen } from './input.js';
import { authenticate,actorName } from './identity.js';
import { rateGate } from './rate.js';

function selectRoute(routes,request) {
  const target = request.url;
  requireWhen(typeof target === 'string' && target.length <= 1024 &&
    /^\/v1\/[a-z0-9/-]+(?:\?[a-z0-9=&]+)?$/.test(target),404,'ROUTE_UNKNOWN');
  const url = new URL(target,'http://venue.invalid');
  const matches = routes.flatMap(route=>{
    const match = route.path.exec(url.pathname);
    return match ? [{route,args:match.slice(1)}] : [];
  });
  requireWhen(matches.length > 0,404,'ROUTE_UNKNOWN');
  const found = matches.find(entry=>entry.route.method===request.method);
  requireWhen(found,405,'METHOD_NOT_ALLOWED',{allowed:matches.map(x=>x.route.method)});
  for (const k of url.searchParams.keys()) {
    requireWhen(found.route.query.includes(k),400,'UNEXPECTED_QUERY');
  }
  return { ...found,url };
}

function readBytes(request,maximum) {
  const length = request.headers['content-length'];
  requireWhen(length===undefined||(/^\d+$/.test(length)&&Number(length)<=maximum),413,'BODY_TOO_LARGE');
  return new Promise((resolve,reject)=>{
    const chunks = [];
    let size = 0;
    let oversized = false;
    request.on('data',chunk=>{
      size += chunk.length;
      if (size > maximum) {
        oversized = true;
        chunks.length = 0;
        reject(new Fault(413,'BODY_TOO_LARGE'));
      } else if (!oversized) {
        chunks.push(chunk);
      }
    });
    request.once('end',()=>{ if (!oversized) resolve(Buffer.concat(chunks,size)); });
    request.once('aborted',()=>reject(new Fault(400,'REQUEST_ABORTED')));
    request.once('error',reject);
  });
}

async function parseBody(request,needed) {
  if (!needed) {
    requireWhen(!request.headers['transfer-encoding'] &&
      (!request.headers['content-length']||request.headers['content-length']==='0'),400,'UNEXPECTED_BODY');
    return;
  }
  requireWhen(request.headers['content-type']?.split(';',1)[0].trim().toLowerCase()==='application/json' &&
    request.headers['content-encoding']===undefined,415,'UNSUPPORTED_MEDIA_TYPE');
  const bytes = await readBytes(request,16384);
  try{
    return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes));
  }catch{
    throw new Fault(400,'BAD_JSON');
  }
}

function bearer(request) {
  return /^Bearer ([A-Za-z0-9_-]+)$/.exec(request.headers.authorization ?? '')?.[1];
}

function send(response,status,body,extra={}) {
  const output = JSON.stringify(body);
  response.writeHead(status,{'content-type':'application/json; charset=utf-8',
    'cache-control':'no-store','content-length':Buffer.byteLength(output),
    'x-content-type-options':'nosniff',...extra});
  response.end(output);
}

export function httpServer({ db,routes,clock,onUnexpected,pollLimit }) {
  const anonymous = rateGate({maximumSubjects:5000});
  const users = rateGate();
  return createServer({requestTimeout:15000,headersTimeout:9000,keepAliveTimeout:3500,maxHeaderSize:8192},
    async (request,response)=>{
      try{
        const {route,args,url} = selectRoute(routes,request);
        const received = clock();
        const credential = bearer(request);
        let identified;
        try{
          identified = authenticate(db,credential,route.roles);
        }catch(error){
          if (error.status===401) anonymous.hit(request.socket.remoteAddress,received,80);
          throw error;
        }
        const subject = actorName(identified)+'/'+route.method+'/'+route.path.source;
        const maximum = identified.role==='attendee' ? Math.min(route.rate,pollLimit) : 120;
        users.hit(subject,received,maximum);
        const body = await parseBody(request,route.body);
        const result = db.atomic(()=>{
          const actor = authenticate(db,credential,route.roles);
          return route.handle({actor,args,url,body,at:clock()});
        });
        send(response,200,result);
      }catch(error){
        if (response.destroyed || request.aborted) return;
        request.resume();
        const headers = {connection:'close'};
        if (error instanceof Fault) {
          if (error.status===429) headers['retry-after'] = String(error.data.retry);
          if (error.status===401) headers['www-authenticate'] = 'Bearer realm="venue-entry"';
          if (error.status===405) headers.allow = error.data.allowed.join(', ');
          send(response,error.status,{error:error.message,...error.data},headers);
        } else if (error.errcode===5 || error.errcode===6) {
          send(response,503,{error:'STORE_BUSY'},{...headers,'retry-after':'1'});
        } else {
          onUnexpected(error);
          send(response,500,{error:'INTERNAL_FAILURE'},headers);
        }
      }
    });
}

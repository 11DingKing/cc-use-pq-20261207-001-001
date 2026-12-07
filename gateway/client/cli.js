import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { choice,key,requireWhen,serial } from '../protocol/input.js';
import { transport } from './transport.js';
import { localProcessor,settlementStore } from './settlement-store.js';
import { worker } from './worker.js';

function exact(args,n) {
  requireWhen(args.length===n,422,'BAD_ACTION_ARGUMENTS');
}

async function execute(args) {
  const [action,event,...values] = args;
  choice(action,['join','turn','checkout','checkout-status','advance','summary','work'],'action');
  key(event,'event');
  const client = transport(process.env.VENUE_GATEWAY ?? 'http://127.0.0.1:8080',
    process.env.VENUE_ACTOR_TOKEN);
  const path = '/v1/events/'+event;
  if (action==='join') {
    exact(values,0);
    return client.send(path+'/join','POST');
  }
  if (action==='turn' || action==='summary') {
    exact(values,0);
    return client.send(path+'/'+action);
  }
  if (action==='checkout') {
    exact(values,2);
    const body = JSON.parse(await readFile(resolve(values[1]),'utf8'));
    return client.send(path+'/checkouts','POST',{
      request:key(values[0],'request'),permit:body.permit
    });
  }
  if (action==='checkout-status') {
    exact(values,1);
    return client.send(path+'/checkouts/'+values[0]);
  }
  if (action==='advance') {
    requireWhen(values.length<=1,422,'BAD_ACTION_ARGUMENTS');
    return client.send(path+'/advance','POST',{
      limit:serial(Number(values[0]??'100'),'limit',1,100)
    });
  }
  exact(values,2);
  requireWhen(resolve(values[0])!==resolve(values[1]),422,'DATABASES_MUST_DIFFER');
  const store = settlementStore(resolve(values[0]));
  let processor;
  try {
    processor = localProcessor(resolve(values[1]));
    const report = await worker({client,store,processor}).drain(event);
    if (report.errors.length) process.exitCode = 2;
    return report;
  } finally {
    processor?.close();
    store.close();
  }
}

execute(process.argv.slice(2)).then(result=>{
  console.log(JSON.stringify(result,null,2));
}).catch(error=>{
  console.error(error.message);
  process.exitCode = 1;
});

import { once } from 'node:events';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { decodeKey } from './protocol/seals.js';
import { serial } from './protocol/input.js';
import { initializeAdmin } from './protocol/identity.js';
import { router } from './protocol/routes.js';
import { httpServer } from './protocol/http.js';
import { openStore } from './persistence/store.js';
import { verifyJournal } from './persistence/journal.js';
import { scheduler } from './admission/scheduler.js';
import { inspectState } from './operators/oversight.js';

export async function start({ location,master,admin,port=0,clock=Date.now,pollLimit=6,tickMs=0,
  onUnexpected=error=>console.error(error) }) {
  serial(port,'port',0,65535);
  serial(pollLimit,'pollLimit',1,15);
  if (tickMs!==0) serial(tickMs,'tickMs',100,60000);
  const db = openStore(location,decodeKey(master));
  try{
    db.atomic(()=>{
      verifyJournal(db);
      inspectState(db,clock());
      initializeAdmin(db,admin,clock());
    });
    const server = httpServer({db,routes:router(db),clock,onUnexpected,pollLimit});
    server.listen(port,'127.0.0.1');
    await once(server,'listening');
    const dispatch = scheduler(db);
    const timer = tickMs===0?null:setInterval(()=>{
      try { dispatch.tick(clock()); } catch (error) { onUnexpected(error); }
    },tickMs);
    timer?.unref();
    let closing;
    return {
      origin:'http://127.0.0.1:'+server.address().port,
      advance(){ return dispatch.tick(clock()); },
      close(){
        if (timer) clearInterval(timer);
        closing ??= new Promise((resolve,reject)=>{
          server.close(error=>error?reject(error):resolve());
        }).finally(()=>db.close());
        return closing;
      }
    };
  }catch(error){
    db.close();
    throw error;
  }
}

async function main(){
  const app = await start({
    location:resolve(process.env.VENUE_DB ?? 'venue.sqlite'),
    port:Number(process.env.VENUE_PORT ?? '8080'),
    tickMs:Number(process.env.VENUE_TICK_MS ?? '1000'),
    master:process.env.VENUE_MASTER_KEY,
    admin:process.env.VENUE_ADMIN_TOKEN
  });
  console.log(app.origin);
  const stop = ()=>app.close().catch(error=>{console.error(error.message);process.exitCode=1;});
  process.once('SIGTERM',stop);
  process.once('SIGINT',stop);
}

if (process.argv[1] && import.meta.url===pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(error=>{console.error(error.message);process.exitCode=1;});
}

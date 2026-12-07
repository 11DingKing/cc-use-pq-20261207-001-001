import assert from 'node:assert/strict';
import { join } from 'node:path';
import { fixture } from './fixture.js';
import { worker } from '../gateway/client/worker.js';
import { localProcessor,settlementStore } from '../gateway/client/settlement-store.js';

let cleanup;
const f=await fixture({after(fn){cleanup=fn;}});
const store=settlementStore(join(f.root,'worker.sqlite'));
const processor=localProcessor(join(f.root,'processor.sqlite'));
try {
  await f.event('show',{capacity:1,pace:1,permitMs:10000});
  await f.enrol('alice');
  await f.enrol('bea');
  const first=await f.joinLine('alice');
  const second=await f.joinLine('bea');
  const round=await f.advance();
  assert.deepEqual(round.issued.map(x=>x.turn),[first.turn]);
  const permit=await f.turn('alice');
  const checkout=await f.begin('alice',permit);
  const same=await f.begin('alice',permit);
  assert.equal(same.repeated,true);
  assert.equal(checkout.id,same.id);
  await f.call('op','gate','POST',{expectedVersion:1,action:'pause',reason:'Payment path under review'});
  const interrupted={
    async send(path,method,body){
      const result=await f.link('work-a').send(path,method,body);
      if(path.endsWith('/outcome'))throw new Error('Acknowledgement lost');
      return result;
    }
  };
  const incomplete=await worker({client:interrupted,store,processor}).drain('show');
  assert.equal(incomplete.errors[0].code,'Acknowledgement lost');
  assert.equal((await f.turn('bea')).status,'waiting');
  await f.restart();
  const retried=await worker({client:f.link('work-a'),store,processor}).drain('show');
  assert.equal(retried.completed[0].outcome,'accepted');
  assert.equal((await f.summary()).settlements.accepted,1);
  f.advanceClock(1000);
  await f.call('op','gate','POST',{expectedVersion:2,action:'resume',reason:'Processor current'});
  const continued=await f.advance();
  assert.deepEqual(continued.issued.map(x=>x.turn),[second.turn]);
  const recovery=await f.req('audit','integrity');
  assert.deepEqual(recovery.state,{turns:2,permits:2,checkouts:1,outcomes:1});
  console.log(JSON.stringify({
    firstTurn:first.turn,retryCheckout:same.id,firstOutcome:retried.completed[0].outcome,
    nextTurn:second.turn,integrity:recovery
  },null,2));
}finally{
  store.close();
  processor.close();
  await cleanup();
}

import { key,requireWhen,serial } from '../protocol/input.js';

export function worker({ client,store,processor }) {
  const handling = new Set();
  async function finish(row) {
    let current = row;
    if (row.status === 'assigned') {
      const result = await processor.settle({
        checkout:row.checkout,event:row.event,request:row.request
      });
      current = store.resolved(row.checkout,row.token,result);
    }
    if (current.status === 'reported') return current;
    const confirmation = await client.send('/v1/work/'+row.checkout+'/outcome','POST',{
      token:row.token,outcome:current.outcome,reference:current.provider_reference
    });
    serial(confirmation.completedAt,'completedAt');
    return store.reported(row.checkout,row.token,confirmation);
  }

  async function once(id,operation) {
    requireWhen(!handling.has(id),409,'LOCAL_WORK_ACTIVE');
    handling.add(id);
    try {
      const result = await operation();
      return {checkout:result.checkout,outcome:result.outcome,reportedAt:result.reported_at};
    } finally {
      handling.delete(id);
    }
  }

  return {
    async drain(event,limit=16) {
      key(event,'event');
      serial(limit,'limit',1,100);
      const report = {completed:[],errors:[]};
      const seen = new Set();
      const operate = async (checkout,action)=>{
        seen.add(checkout);
        try {
          report.completed.push(await once(checkout,action));
        } catch (error) {
          report.errors.push({checkout,code:error.message});
        }
      };
      for (const row of store.outstanding(event,limit)) {
        await operate(row.checkout,()=>finish(row));
      }
      const remaining = limit-seen.size;
      if (remaining <= 0) return report;
      const pending = await client.send('/v1/events/'+event+'/work?limit='+limit);
      for (const item of pending.filter(row=>!seen.has(row.id)).slice(0,remaining)) {
        await operate(item.id,async()=>{
          const assignment = await client.send('/v1/events/'+event+'/work','POST',{checkout:item.id});
          requireWhen(assignment.id===item.id && assignment.event===event &&
            assignment.request===item.request,502,'ASSIGNMENT_SCOPE_MISMATCH');
          return finish(store.prepare(assignment));
        });
      }
      return report;
    }
  };
}

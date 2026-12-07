import assert from 'node:assert/strict';
import { mkdtemp,rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { start } from '../gateway/server.js';
import { secret } from '../gateway/protocol/seals.js';
import { transport } from '../gateway/client/transport.js';

export async function fixture(t,{pollLimit=6}={}) {
  const root=await mkdtemp(join(tmpdir(),'venue-entry-'));
  const location=join(root,'gateway.sqlite');
  let now=1_900_000_000_000;
  const base=now;
  const master=secret();
  const admin=secret();
  const credentials={admin};
  const errors=[];
  let service;
  async function launch() {
    service=await start({location,master,admin,clock:()=>now,pollLimit,
      onUnexpected:error=>errors.push(error)});
  }
  await launch();
  t.after(async()=>{
    await service.close();
    await rm(root,{recursive:true,force:true});
    assert.deepEqual(errors,[]);
  });
  const link=name=>transport(service.origin,credentials[name]);
  const req=(name,path,method,body)=>link(name).send('/v1/'+path,method,body);
  const staff=async(name,role)=>{
    const created=await req('admin','staff','POST',{name,role});
    credentials[name]=created.credential;
    return created;
  };
  for(const [name,role] of [['desk','registrar'],['op','operator'],['work-a','worker'],
    ['work-b','worker'],['audit','auditor']])await staff(name,role);
  const event=(name='show',changes={})=>req('op','events','POST',{
    event:name,title:'Local music hall',opensAt:base,closesAt:base+90000,capacity:2,
    pace:2,intervalMs:1000,permitMs:4000,...changes
  });
  const call=(actor,path,method,body,id='show')=>req(actor,'events/'+id+'/'+path,method,body);
  const enrol=async(name,id='show',registration=secret(),partySize=1)=>{
    const entry=await call('desk','registrations','POST',
      partySize===1?{registration}:{registration,partySize},id);
    credentials[name]=entry.credential;
    return {...entry,registration,name};
  };
  const joinLine=(person,id='show')=>call(person,'join','POST',undefined,id);
  const turn=(person,id='show')=>call(person,'turn','GET',undefined,id);
  const advance=(id='show',body={})=>call('op','advance','POST',body,id);
  const admit=async(person,id='show')=>{
    await enrol(person,id);
    const joined=await joinLine(person,id);
    await advance(id);
    return {...await turn(person,id),turn:joined.turn};
  };
  const begin=(name,t,request='order-a',id='show')=>call(name,'checkouts','POST',{permit:t.permit,request},id);
  const claim=(order,worker='work-a',id='show')=>call(worker,'work','POST',{checkout:order.id},id);
  const settle=(assignment,reference='processor-a',worker='work-a',outcome='accepted')=>
    req(worker,'work/'+assignment.id+'/outcome','POST',{token:assignment.token,outcome,reference});
  const summary=(id='show')=>call('op','summary','GET',undefined,id);
  const preview=(id='show')=>call('op','preview','GET',undefined,id);
  const history=async()=>{
    let after=0;
    const entries=[];
    do{
      const page=await req('audit','journal?after='+after+'&limit=7');
      entries.push(...page.entries);
      after=page.next;
    }while(after!==null);
    return entries;
  };
  return {root,location,master,admin,base,staff,credentials,req,link,event,call,enrol,joinLine,turn,
    advance,admit,begin,claim,settle,summary,preview,history,
    origin:()=>service.origin,advanceClock:time=>{now+=time;},tick:()=>service.advance(),
    stop:()=>service.close(),async restart(){await service.close();await launch();}};
}
export function fails(promise,status,code) {
  return assert.rejects(promise,error=>{
    assert.equal(error.status,status);
    assert.equal(error.message,code);
    return true;
  });
}

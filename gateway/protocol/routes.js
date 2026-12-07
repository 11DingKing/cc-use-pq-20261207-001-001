import { hex,queryValue,record,requireWhen } from './input.js';
import { addAttendee,addStaff,disableStaff,scopeAttendee } from './identity.js';
import { createEvent,changeLimits,eventView,getEvent,setGate } from '../operators/events.js';
import { eventSummary,inspectState,settlementReview } from '../operators/oversight.js';
import { attendeePermit,advanceLine,expireOffers } from '../admission/permits.js';
import { joinLine,leaveLine,suspendAttendee } from '../admission/line.js';
import { orderStatus,startCheckout } from '../checkout/orders.js';
import { claimOrder,completeOrder,pendingOrders,releaseOrder } from '../checkout/processor.js';
import { admissionPreview,pollClosedTurn,sweepClosedLine } from '../admission/scheduler.js';
import { flagReview } from '../operators/review.js';
import { history,turnTrace } from '../operators/trace.js';
import { journalPage,verifyJournal } from '../persistence/journal.js';

const monitoring = ['admin','operator','auditor'];
const eventRoute = '/v1/events/([a-z][a-z0-9-]{0,47})';
const idPart = '([a-f0-9]{64})';
const staffPart = '([a-z][a-z0-9-]{0,47})';

function endpoint(method,path,roles,handle,{body=false,query=[],rate=15}={}) {
  return {method,path:new RegExp('^'+path+'$'),roles,handle,body,query,rate};
}

export function router(db) {
  return [
    endpoint('POST','/v1/staff',['admin'],({actor,body,at})=>addStaff(db,actor,body,at),{body:true}),
    endpoint('POST','/v1/staff/'+staffPart+'/disable',['admin'],({actor,args:[id],at})=>disableStaff(db,actor,id,at)),
    endpoint('POST','/v1/events',['operator'],({actor,body,at})=>createEvent(db,actor,body,at),{body:true}),
    endpoint('GET',eventRoute,['attendee'],({actor,args:[id],at})=>{
      scopeAttendee(actor,id);
      const event = eventView(getEvent(db,id),at);
      return {event:id,title:event.title,opensAt:event.opensAt,closesAt:event.closesAt,phase:event.phase};
    }),
    endpoint('POST',eventRoute+'/limits',['operator'],({actor,args:[id],body,at})=>
      changeLimits(db,actor,id,body,at),{body:true}),
    endpoint('POST',eventRoute+'/gate',['operator'],({actor,args:[id],body,at})=>
      setGate(db,actor,id,body,at),{body:true}),
    endpoint('POST',eventRoute+'/registrations',['registrar'],({actor,args:[id],body,at})=>{
      const event = getEvent(db,id);
      requireWhen(at<event.closes_at,409,'EVENT_CLOSED');
      return addAttendee(db,actor,id,body,at);
    },{body:true}),
    endpoint('POST',eventRoute+'/registrations/'+idPart+'/suspend',['registrar'],({actor,args:[id,subject],at})=>
      suspendAttendee(db,actor,id,subject,at)),
    endpoint('POST',eventRoute+'/join',['attendee'],({actor,args:[id],at})=>joinLine(db,actor,id,at),{rate:6}),
    endpoint('GET',eventRoute+'/turn',['attendee'],({actor,args:[id],at})=>{
      scopeAttendee(actor,id);
      expireOffers(db,id,at);
      pollClosedTurn(db,id,actor.subject,at);
      return attendeePermit(db,actor,id,at);
    },{rate:6}),
    endpoint('DELETE',eventRoute+'/turn',['attendee'],({actor,args:[id],at})=>{
      scopeAttendee(actor,id);
      expireOffers(db,id,at);
      return leaveLine(db,actor,id,at);
    }),
    endpoint('POST',eventRoute+'/advance',['operator'],({actor,args:[id],body,at})=>{
      record(body,[],['limit']);
      const result = advanceLine(db,actor,id,at,body.limit);
      const closed = sweepClosedLine(db,getEvent(db,id),at);
      return {...result,closed};
    },{body:true}),
    endpoint('POST',eventRoute+'/checkouts',['attendee'],({actor,args:[id],body,at})=>
      startCheckout(db,actor,id,body,at),{body:true}),
    endpoint('GET',eventRoute+'/checkouts/'+idPart,['attendee'],({actor,args:[id,order]})=>
      orderStatus(db,actor,id,order)),
    endpoint('GET',eventRoute+'/work',['worker'],({actor,args:[id],url})=>
      pendingOrders(db,id,actor,queryValue(url,'limit',50,100)),{query:['limit']}),
    endpoint('POST',eventRoute+'/work',['worker'],({actor,args:[id],body,at})=>
      claimOrder(db,actor,id,body,at),{body:true}),
    endpoint('POST','/v1/work/'+idPart+'/release',['worker'],({actor,args:[id],body,at})=>
      releaseOrder(db,actor,id,body,at),{body:true}),
    endpoint('POST','/v1/work/'+idPart+'/outcome',['worker'],({actor,args:[id],body,at})=>
      completeOrder(db,actor,id,body,at),{body:true}),
    endpoint('GET',eventRoute+'/summary',monitoring,({args:[id],at})=>eventSummary(db,id,at)),
    endpoint('GET',eventRoute+'/preview',monitoring,({args:[id],at})=>admissionPreview(db,id,at)),
    endpoint('GET',eventRoute+'/trace/([1-9][0-9]{0,15})',monitoring,({args:[id,turn]})=>
      turnTrace(db,id,Number(turn))),
    endpoint('GET',eventRoute+'/history',['admin','auditor'],({args:[id],url})=>
      history(db,id,queryValue(url,'after',0,Number.MAX_SAFE_INTEGER),queryValue(url,'limit',50,100)),
      {query:['after','limit']}),
    endpoint('POST',eventRoute+'/review/'+idPart,['operator'],({actor,args:[event,id],body,at})=>
      flagReview(db,actor,event,id,body,at),{body:true}),
    endpoint('GET',eventRoute+'/review',monitoring,({args:[id],url,at})=>
      settlementReview(db,id,at,queryValue(url,'limit',50,100)),{query:['limit']}),
    endpoint('GET','/v1/journal',['admin','auditor'],({url})=>
      journalPage(db,queryValue(url,'after',0,Number.MAX_SAFE_INTEGER),queryValue(url,'limit',50,100)),
      {query:['after','limit']}),
    endpoint('GET','/v1/integrity',['admin','auditor'],({at})=>
      ({journal:verifyJournal(db),state:inspectState(db,at)}))
  ];
}

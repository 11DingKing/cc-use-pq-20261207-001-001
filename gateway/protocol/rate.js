import { requireWhen,serial } from './input.js';

export function rateGate({ intervalMs = 1000, maximumSubjects = 20000 } = {}) {
  serial(intervalMs,'intervalMs',100,60000);
  serial(maximumSubjects,'maximumSubjects',100,200000);
  const buckets = new Map();
  let boundary = -1;
  return {
    hit(subject,at,maximum) {
      const slot = Math.floor(at/intervalMs);
      if (slot > boundary) {
        buckets.clear();
        boundary = slot;
      }
      const count = buckets.get(subject);
      const retry = Math.ceil(Math.max(1,(boundary+1)*intervalMs-at)/1000);
      if (count === undefined) {
        requireWhen(buckets.size < maximumSubjects,429,'LIMITER_FULL',{retry});
      }
      requireWhen((count ?? 0) < maximum,429,'RATE_LIMITED',{retry});
      buckets.set(subject,(count ?? 0)+1);
    }
  };
}

import { randomUUID } from 'node:crypto';

export const PASSWORD_POLICY_MESSAGE = 'Новый пароль: 12–128 символов. Используйте длинную уникальную фразу, без простых последовательностей и распространённых паролей.';
const commonRoots = new Set(['password','passw0rd','qwerty','qwertyuiop','qwertyuiopasdfghjkl','asdfghjkl','zxcvbnm','letmein','welcome','admin','administrator','changeme','iloveyou','monkey','dragon','football','baseball','sunshine','princess','trustno','пароль','йцукен','йцукенгшщз','фывапролдж','любовь']);
export function validateNewPassword(value) {
  const invalid = () => { throw Object.assign(new Error(PASSWORD_POLICY_MESSAGE), {status:400,code:'INVALID_PASSWORD'}); };
  if (typeof value !== 'string' || [...value].length < 12 || value.length > 128 || value.trim().length < 12) invalid();
  // Comparison only: never normalize, trim or change the value passed to scrypt.
  const folded = value.normalize('NFKC').toLowerCase();
  const letters = folded.replace(/[013457@$]/g, c => ({'0':'o','1':'i','3':'e','4':'a','5':'s','7':'t','@':'a','$':'s'}[c]));
  const root = letters.replace(/[^\p{L}]/gu,'');
  const plainRoot = folded.replace(/[^\p{L}]/gu,'');
  if (commonRoots.has(root) || commonRoots.has(plainRoot) || /^(?:\p{N}|[\s\p{P}\p{S}])+$/u.test(folded) || /^(.{1,4})\1+$/us.test(folded)) invalid();
  // Common roots with number/symbol suffixes, including basic leetspeak.
  const core = folded.replace(/^[\p{N}\s\p{P}\p{S}]+|[\p{N}\s\p{P}\p{S}]+$/gu,'')
    .replace(/[013457@$]/g,c=>({'0':'o','1':'i','3':'e','4':'a','5':'s','7':'t','@':'a','$':'s'}[c]));
  if (commonRoots.has(core)) invalid();
  return value;
}

export const LOGIN_LIMITS = Object.freeze({pair:10,account:30,ip:1500,windowMs:15*60*1000,ipWindowMs:5*60*1000});
export function createLoginGuard(clock = Date.now) {
  const buckets = new Map(), pairs = new Map();
  const active = (key,window,now) => (buckets.get(key)?.times || []).filter(t=>now-t<window);
  const prune = () => {
    const now=clock();
    for(const [key,b] of buckets) if(now-b.times.at(-1)>=b.window) buckets.delete(key);
    for(const [key,p] of pairs) if(now-p.touched>=LOGIN_LIMITS.windowMs) pairs.delete(key);
  };
  return {
    prune,
    begin({address,login}) {
      const now=clock(), key=JSON.stringify([address,login]);
      let pair=pairs.get(key);
      const rules=[['pair:'+key,LOGIN_LIMITS.pair,LOGIN_LIMITS.windowMs],['account:'+login,LOGIN_LIMITS.account,LOGIN_LIMITS.windowMs],['ip:'+address,LOGIN_LIMITS.ip,LOGIN_LIMITS.ipWindowMs]];
      let wait=pair ? Math.max(0,pair.blockedUntil-now,pair.pendingUntil-now) : 0;
      const entries=rules.map(([k,max,window])=>{
        const times=active(k,window,now);if(times.length>=max)wait=Math.max(wait,times[0]+window-now);
        return {key:k,times,window};
      });
      if(wait>0)return {allowed:false,retryAfter:Math.max(1,Math.ceil(wait/1000))};
      if(buckets.size>=60000 || pairs.size>=20000) {prune();if(buckets.size>=60000 || pairs.size>=20000)return {allowed:false,retryAfter:60};}
      for(const b of entries){b.times.push(now);buckets.set(b.key,b);}
      if(!pair || now-pair.touched>=LOGIN_LIMITS.windowMs)pair={failures:0,blockedUntil:0};
      const reservation=randomUUID();
      pairs.set(key,{...pair,reservation,pendingUntil:now+15000,touched:now});
      return {allowed:true,reservation,key};
    },
    finish({key,reservation,outcome}) {
      const p=pairs.get(key);if(!p || p.reservation!==reservation)return;
      const now=clock();p.pendingUntil=0;p.reservation=null;p.touched=now;
      if(outcome==='failure') {p.failures++;p.blockedUntil=now+(p.failures>=3?Math.min(60000,1000*2**Math.min(6,p.failures-3)):0);}
      else if(outcome==='success'){p.failures=0;p.blockedUntil=0;}
      // Success never resets attempt budgets; restarting a worker does not either.
    }
  };
}

export function loginRateLimitError(retryAfter) {
  const seconds=Math.max(1,Math.ceil(retryAfter));
  return Object.assign(new Error(`Слишком много попыток входа. Повторите через ${seconds} сек.`),{status:429,code:'RATE_LIMITED',retryAfter:seconds});
}

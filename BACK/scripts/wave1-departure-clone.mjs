import {checkDeparture} from './wave1-departure.mjs';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import pg from 'pg';
const url=new URL(process.env.DATABASE_URL);
assert.match(url.pathname,/^\/qa_(at62_[a-f0-9]{12}_(lb|la|xb|xa)|exit_[a-f0-9]{12}_(buy|market|lb|xa))$/);
assert.equal(process.env.HOST,'127.0.0.1');
const db=new pg.Pool({connectionString:url.href});
assert.equal((await db.query('SELECT current_database() AS name')).rows[0].name,url.pathname.slice(1));
process.env.OPERATOR_TOKEN=randomBytes(32).toString('hex');
process.env.TOKEN_SECRET=randomBytes(32).toString('hex');
const chunks=[];
for await(const chunk of process.stdin) chunks.push(chunk);
const book=JSON.parse(Buffer.concat(chunks).toString().trim().split('\n').at(-1));
async function request(path,data,token,expected=200,method=data?'POST':'GET') {
  const res=await fetch('http://127.0.0.1:'+process.env.PORT+'/api/v1'+path,{method,headers:{'content-type':'application/json',...(token?{authorization:'Bearer '+token}:{})},body:data?JSON.stringify(data):undefined});
  const body=await res.json();
  assert.equal(res.status,expected,JSON.stringify({path,status:res.status,error:body.error?.code}));
  return body;
}
async function company(name) {
  const corp=book.companies.find(c=>c.name===name);
  assert.equal((await db.query('SELECT id FROM corporations WHERE name=$1',[name])).rows[0].id,corp.id);
  return corp;
}
async function invite(corp,login,role,netrunner=false) {
  const user=book.accounts.find(u=>u.username===login);
  const {accessToken}=await request('/auth/login',{username:login,password:user.password});
  const me=await request('/me',null,accessToken);
  assert.deepEqual([me.player.id,me.corporation.id,me.corporation.role],[user.playerId,corp.id,role]);
  if(netrunner&&!me.wave.training.netrunner) await request('/operator/wave1/netrunner',{corporationId:corp.id,playerId:user.playerId,allowed:netrunner},process.env.OPERATOR_TOKEN);
  return accessToken;
}
try {
  await import('../src/server.mjs');
  await checkDeparture({db,request,company,invite});
  console.log('PASS restored database: real account IDs and passwords, same corporation IDs and memberships.');
  process.exit(0);
} catch(error){console.error(error);process.exit(1);}

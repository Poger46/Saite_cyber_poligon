import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
const base=process.env.BASE_URL;
assert.equal(base,'http://127.0.0.1:18092','Only isolated test service is allowed');
let token; let checks=0;
async function call(path,body,expected,{operator=false,method='POST',code}={}) {
  const response=await fetch(base+path,{method,headers:{'content-type':'application/json',...(token?{authorization:`Bearer ${token}`} : {}),...(operator?{'x-operator-token':process.env.OPERATOR_TOKEN}:{})},body:method==='GET'?undefined:JSON.stringify(body)});
  const data=await response.json();
  assert.equal(response.status,expected,`${method} ${path}: ${data.error?.code}`);
  if(code)assert.equal(data.error?.code,code);
  checks++;return data;
}
const registration=await call('/api/v1/auth/register',{username:'uuid_'+Date.now(),displayName:'UUID regression',password:'Regression-UUID-2026!'},201);
token=registration.accessToken;
await call('/api/v1/corporations',{name:'UUID regression '+Date.now()},201);
for(const value of [undefined,null,'','abc','dead-beef','-',123,{},[],['550e8400-e29b-41d4-a716-446655440000'],'550e8400e29b41d4a716446655440000','550e8400-e29b-41d4-a716-44665544000z']) {
  await call('/api/v1/incidents',{targetNodeId:value},400,{code:'VALIDATION_ERROR'});
}
for(const command of ['connect','focus','respond','block','upgrade']) {
  for(const suffix of ['', ' dead-beef'])await call('/api/v1/cli',{input:command+suffix},400,{code:'VALIDATION_ERROR'});
  const result=await call('/api/v1/cli',{input:command+' '+randomUUID()},200);
  assert.ok(result.action);
}
for(const path of ['/api/v1/incidents/dead-beef/claim','/api/v1/incidents/abc/action','/api/v1/profile/items/abc/equip','/api/v1/incidents/abc/scripts/def/use'])await call(path,{},404);
await call('/api/v1/operator/tokens/bind',{playerId:'abc',serial:'UUIDTEST'},400,{operator:true,code:'VALIDATION_ERROR'});
await call('/api/v1/operator/rewards/redeem-batch',{playerId:registration.player.id,rewardIds:['abc']},400,{operator:true,code:'VALIDATION_ERROR'});
await call('/api/v1/operator/approval-requests/batch',{requestIds:['abc'],decision:'APPROVE'},400,{operator:true,code:'VALIDATION_ERROR'});
await call('/api/v1/operator/system-nodes',{name:'Invalid parent',serverType:'INFORMATION',difficulty:1,parentNodeId:'abc'},400,{operator:true,code:'VALIDATION_ERROR'});
await call('/api/v1/corporations/proposals',{proposalType:'SERVER_UPGRADE',targetNodeId:'abc'},400,{code:'VALIDATION_ERROR'});
await call('/api/v1/incidents',{targetNodeId:randomUUID()},404,{code:'NODE_NOT_FOUND'});
const node=await call('/api/v1/operator/system-nodes',{name:'Valid target',serverType:'INFORMATION',difficulty:1},201,{operator:true});
const incident=await call('/api/v1/incidents',{targetNodeId:' '+node.id.toUpperCase()+' '},201);
await call(`/api/v1/incidents/${incident.id}/abort`,{},200);
await call('/api/v1/me',undefined,200,{method:'GET'});
console.log(`UUID_HTTP_CHECKS_PASSED=${checks}`);

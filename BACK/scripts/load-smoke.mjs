const baseUrl=(process.env.BASE_URL||"http://127.0.0.1:8080").replace(/\/$/,"");
const clients=Math.max(1,Math.min(100,Number(process.env.LOAD_CLIENTS||50)));
const usernamePrefix=process.env.LOAD_USERNAME_PREFIX||"loadtest";
const password=process.env.LOAD_PASSWORD||"LoadTest-Only-123!";
const operatorToken=process.env.OPERATOR_TOKEN||"";
const durationSeconds=Math.max(10,Number(process.env.LOAD_DURATION_SECONDS||60));
const latencies=[];let errors=0,requests=0;
async function request(path,options={}){const start=performance.now();const response=await fetch(`${baseUrl}${path}`,options);latencies.push(performance.now()-start);requests++;const data=await response.json().catch(()=>({}));if(!response.ok)throw new Error(data.error?.message||`HTTP ${response.status}`);return data}
async function login(index){const username=`${usernamePrefix}${String(index).padStart(3,"0")}`;try{return await request("/api/v1/auth/login",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({username,password,clientPlatform:"load-test",clientDeviceId:`load-${index}`})})}catch(error){if(!operatorToken)throw new Error(`Нет учётной записи ${username}; задайте OPERATOR_TOKEN для автоматической подготовки`);try{await request("/api/v1/operator/players",{method:"POST",headers:{"content-type":"application/json","x-operator-token":operatorToken},body:JSON.stringify({username,password,displayName:`Load Player ${index}`})})}catch(createError){if(!/используется/i.test(createError.message))throw createError}return request("/api/v1/auth/login",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({username,password,clientPlatform:"load-test",clientDeviceId:`load-${index}`})})}}
const sessions=await Promise.all(Array.from({length:clients},(_,index)=>login(index+1)));
const controllers=[];
await Promise.all(sessions.map(async(session)=>{const headers={authorization:`Bearer ${session.accessToken}`},ticket=await request("/api/v1/events-ticket",{method:"POST",headers});const controller=new AbortController();controllers.push(controller);const response=await fetch(`${baseUrl}/api/v1/events?ticket=${encodeURIComponent(ticket.ticket)}`,{signal:controller.signal});if(!response.ok)throw new Error(`SSE HTTP ${response.status}`);}));
const deadline=Date.now()+durationSeconds*1000;
async function worker(session){const headers={authorization:`Bearer ${session.accessToken}`};while(Date.now()<deadline){try{await request("/api/v1/me",{headers});await request("/api/v1/leaderboard",{headers})}catch(error){errors++;process.stderr.write(`${error.message}\n`)}await new Promise(resolve=>setTimeout(resolve,250))}}
await Promise.all(sessions.map(worker));controllers.forEach(controller=>controller.abort());latencies.sort((a,b)=>a-b);const percentile=p=>latencies[Math.min(latencies.length-1,Math.floor(latencies.length*p))]||0;
const result={clients,durationSeconds,requests,errors,p50Ms:Number(percentile(.5).toFixed(1)),p95Ms:Number(percentile(.95).toFixed(1)),p99Ms:Number(percentile(.99).toFixed(1))};console.log(JSON.stringify(result,null,2));if(errors||result.p95Ms>250)process.exitCode=1;

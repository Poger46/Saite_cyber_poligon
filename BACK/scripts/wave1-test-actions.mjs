export function waveActions(db,request) {
  const me=token=>request('/me',null,token);
  const view=async token=>(await me(token)).wave;
  const one=async(sql,args)=>(await db.query(sql,args)).rows[0];
  const due=async corp=>Number((await one("SELECT state->>'due' AS due FROM wave1_training WHERE corporation_id=$1",[corp.id])).due);
  const jump=ms=>db.query("UPDATE wave1_clock SET epoch=clock_timestamp()-($1::bigint*interval '1 millisecond')",[ms+1]);
  const cmd=async(token,action,args={})=>{
    const {version}=(await view(token)).training;
    const body={action,version,...args};
    await request('/wave1/training',body,token);
    return body;
  };
  async function access(corp,token) {
    if((await view(token)).training.phase==='unknown') {
      await cmd(token,'scan');
      await jump(await due(corp));
    }
    await cmd(token,'play');
    for (const node of ['A1','D1','G1']) await cmd(token,'move',{node});
    const winningMove=await cmd(token,'move',{node:'EXIT'});
    await cmd(token,'decode');
    await jump(await due(corp));
    return winningMove;
  }
  async function deliver(corp,token,amount) {
    await cmd(token,'transfer',{amount});
    await jump(await due(corp));
    return view(token);
  }
  return {me,view,one,jump,due,cmd,access,deliver};
}

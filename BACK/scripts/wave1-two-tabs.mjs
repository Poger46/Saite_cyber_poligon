import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {pathToFileURL} from 'node:url';

export async function twoTabRetry({origin,token,lot,amount}) {
  const {chromium}=createRequire(import.meta.url)(process.env.WAVE1_BROWSER_DRIVER);
  const browser=await chromium.launch({executablePath:process.env.WAVE1_BROWSER_EXE,headless:true});
  try {
    const context=await browser.newContext();
    context.setDefaultTimeout(15000);
    await context.addInitScript(token=>{
      localStorage.setItem('hvdToken',token);
      sessionStorage.setItem('hvdTab','corporation');
    },token);
    const pages=await Promise.all([context.newPage(),context.newPage()]);
    await Promise.all(pages.map(page=>page.goto(origin,{waitUntil:'domcontentloaded'})));
    const offer='[data-action="wave-bid"][data-id="'+lot+'"]';
    await Promise.all(pages.map(page=>page.locator(offer).waitFor()));
    let original;
    const queued=[];
    await context.route('**/api/v1/wave1/bids',async route=>{
      const command=route.request().postDataJSON();
      if(command.action!=='bid') return route.continue();
      if(!original) {
        original=command;
        return route.abort('connectionreset');
      }
      queued.push({route,command,page:route.request().frame().page()});
      // Neither retry reaches the game until both tabs have independently sent it.
      if(queued.length===2) await Promise.all(queued.map(entry=>entry.route.continue()));
    });
    pages[0].once('dialog',dialog=>dialog.accept(amount));
    await pages[0].locator(offer).click();
    await pages[0].getByRole('button',{name:'Сделать ставку',exact:true}).click();
    const retry=page=>page.getByRole('button',{name:'Повторить отправку',exact:true});
    await Promise.all(pages.map(page=>retry(page).waitFor()));
    // A replayed preview would return the stored receipt if the first bid had arrived.
    const preview=await context.request.post(origin+'/api/v1/wave1/bids',{
      headers:{authorization:'Bearer '+token},data:{...original,action:'bid-preview'}
    });
    assert.equal(preview.status(),200);
    const before=await preview.json();
    assert.equal(before.accepted,undefined);
    assert.equal(before.forecastToken,original.forecastToken);
    const responses=await Promise.all(pages.map(async page=>{
      const [response]=await Promise.all([
        page.waitForResponse(r=>r.url().endsWith('/wave1/bids') && r.request().postDataJSON()?.action==='bid'),
        retry(page).click()
      ]);
      assert.equal(response.status(),200);
      const receipt=await response.json();
      assert.equal(receipt.accepted,true);
      assert.equal(receipt.requestId,original.requestId);
      assert.equal(receipt.amount,amount);
      assert.equal(receipt.lotId,lot);
      await page.locator('#notice').getByText('Квитанция '+receipt.requestId.slice(0,8),{exact:false}).waitFor();
      await retry(page).waitFor({state:'detached'});
      return receipt;
    }));
    assert.equal(queued.length,2);
    assert.notEqual(queued[0].page,queued[1].page);
    for(const entry of queued) assert.deepEqual(entry.command,original);
    assert.deepEqual(responses[0],responses[1]);
    return {requestId:original.requestId,amount,free:responses[0].free,now:responses[0].now};
  } finally {await browser.close();}
}

if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const chunks=[];
  for await(const chunk of process.stdin) chunks.push(chunk);
  const result=await twoTabRetry(JSON.parse(Buffer.concat(chunks).toString()));
  console.log(JSON.stringify(result));
}

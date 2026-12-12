import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {createRequire} from 'node:module';
import {pathToFileURL} from 'node:url';

export async function twoTabRetry({origin,token,lot,amount,change,scenario,node,phase,attempt}) {
  const {chromium}=createRequire(import.meta.url)(process.env.WAVE1_BROWSER_DRIVER);
  const browser=await chromium.launch({executablePath:process.env.WAVE1_BROWSER_EXE,headless:true});
  try {
    const context=await browser.newContext();
    context.setDefaultTimeout(15000);
    await context.addInitScript(token=>{
      localStorage.setItem('hvdToken',token);
      sessionStorage.setItem('hvdTab','corporation');
    },token);
    if(scenario==='transfer-history-pages') {
      const historyTab=await context.newPage(),transferTab=await context.newPage();
      await Promise.all([historyTab.goto(origin+'/#trainingRaid'),transferTab.goto(origin+'/#trainingRaid')]);
      const dialog=historyTab.getByRole('dialog',{name:'История квитанций'});
      const rows=dialog.locator('details > summary');
      const shownVersions=async()=>(await rows.allTextContents()).map(label=>Number(label.match(/№(\d+)/u)[1]));
      const historyRequest=req=>new URL(req.url()).pathname==='/api/v1/wave1/transfer-receipts';
      const [initial]=await Promise.all([
        historyTab.waitForResponse(historyRequest),
        historyTab.getByRole('button',{name:'История квитанций'}).click()
      ]);
      assert.equal(initial.status(),200);
      assert.equal(new URL(initial.url()).searchParams.get('before'),String(attempt.current));
      const first=await initial.json();
      await rows.nth(19).waitFor();
      assert.equal(await rows.count(),20);

      const [reply]=await Promise.all([
        transferTab.waitForResponse(r=>r.request().method()==='POST' && r.url().endsWith('/wave1/training')),
        transferTab.locator('#trainingRaid [data-command="transfer"]').click()
      ]);
      assert.equal(reply.status(),200);
      const accepted=await reply.json();
      async function reservation() {
        const result=await context.request.get(origin+'/api/v1/me',{headers:{authorization:'Bearer '+token}});
        assert.ok(result.ok());
        const {wave}=await result.json();
        return {reserved:wave.reserved,receipt:wave.training.latestTransfer.receipt,actions:wave.training.actions,stock:wave.storedData};
      }
      const pending=await reservation();
      assert.equal(pending.reserved,10);
      assert.deepEqual(pending.receipt,accepted);
      const more=dialog.getByRole('button',{name:'Показать ещё'});
      const firstLabels=await rows.allTextContents();
      const isContinuation=url=>url.pathname==='/api/v1/wave1/transfer-receipts' && url.searchParams.get('before')===String(first.nextBefore);
      let lostStatus,lostPage;
      // Forward the real request and read the complete server response before cutting off the tab.
      await historyTab.route(isContinuation,async route=>{
        const upstream=await route.fetch();
        lostStatus=upstream.status();
        lostPage=await upstream.json();
        await upstream.dispose();
        await route.abort('connectionreset');
      },{times:1});
      const [failed]=await Promise.all([
        historyTab.waitForEvent('requestfailed',{predicate:req=>isContinuation(new URL(req.url()))}),
        more.click()
      ]);
      const retry=dialog.getByRole('button',{name:'Повторить загрузку'});
      await retry.waitFor();
      assert.equal(lostStatus,200);
      assert.equal(failed.method(),'GET');
      assert.equal(await failed.response(),null);
      assert.deepEqual(await rows.allTextContents(),firstLabels);
      assert.deepEqual(await reservation(),pending);
      if(attempt.reopen) {
        await historyTab.locator('[data-transfer-receipt]').filter({hasText:'№'+accepted.version}).waitFor({state:'attached'});
      }
      const retryRequests=[];
      historyTab.on('request',req=>{
        if(historyRequest(req)) retryRequests.push([req.method(),req.url()]);
      });
      async function holdPage(button,matches,failOnce=false) {
        const held=Promise.withResolvers(),release=Promise.withResolvers();
        let intercepted=false;
        await historyTab.route(matches,async route=>{
          if(intercepted) return route.continue();
          intercepted=true;
          const upstream=await route.fetch();
          held.resolve({url:route.request().url(),status:upstream.status()});
          await release.promise;
          if(failOnce) await route.fulfill({status:503,json:{error:{message:'Догрузка временно недоступна'}}});
          else await route.fulfill({response:upstream});
          await upstream.dispose();
        });
        await button.click();
        const {url,status}=await held.promise;
        assert.equal(status,200);
        return async()=>{
          const arrival=historyTab.waitForResponse(r=>r.url()===url);
          release.resolve();
          const response=await arrival;
          assert.equal(response.status(),failOnce?503:200);
          return response.json();
        };
      }
      const releaseRetry=await holdPage(retry,isContinuation);
      assert.equal(await more.isDisabled(),true);
      // Use physical mouse input so the driver does not wait for the button to become enabled.
      await more.click({force:true});
      assert.deepEqual(await rows.allTextContents(),firstLabels);
      assert.deepEqual(await reservation(),pending);
      assert.deepEqual(retryRequests,[['GET',failed.url()]]);
      let oldButton,reopened;
      if(attempt.reopen) {
        oldButton=await more.elementHandle();
        await dialog.getByRole('button',{name:'Закрыть'}).click();
        await historyTab.locator('#transferHistory').waitFor({state:'detached'});
        const [fresh]=await Promise.all([
          historyTab.waitForResponse(historyRequest),
          historyTab.getByRole('button',{name:'История квитанций'}).click()
        ]);
        assert.equal(fresh.status(),200);
        assert.equal(new URL(fresh.url()).searchParams.get('before'),String(accepted.version));
        reopened=await fresh.json();
        await rows.nth(19).waitFor();
        assert.deepEqual(await shownVersions(),[attempt.current,...first.receipts.slice(0,19).map(r=>r.version)]);
        assert.deepEqual(await reservation(),pending);
      }
      async function finishRetry() {
        const page=await releaseRetry();
        assert.deepEqual(page,lostPage);
        if(oldButton) {
          // Wait until the old dialog's finally block has run.
          await historyTab.waitForFunction(button=>!button.isConnected && !button.disabled,oldButton);
          await oldButton.dispose();
        }
        assert.deepEqual(await reservation(),pending);
        return page;
      }
      let second;
      const order=attempt.responseOrder ?? '';
      const phase=order.replace(/^old-(before|after)-/,'');
      const failuresByPhase={
        'old-first':1, 'new-first':1, retry:1, 'final-retry':2, 'third-retry':3, 'fourth-retry':4,
        'second-error':2, 'third-error':3, 'fourth-error':4, 'fifth-error':5
      };
      const failures=attempt.failContinuation ? failuresByPhase[phase] : 0;
      assert.ok(Number.isInteger(failures));
      const overlapRequest=phase.endsWith('error') ? failures : failures+1;
      if(attempt.reopen) {
        const initialVersions=reopened.receipts.map(r=>r.version);
        const continuation=url=>url.pathname==='/api/v1/wave1/transfer-receipts' && url.searchParams.get('before')===String(reopened.nextBefore);
        if(!attempt.responseOrder) {
          second=await finishRetry();
          assert.deepEqual(await shownVersions(),initialVersions);
          assert.equal(await more.isEnabled(),true);
        }
        assert.notEqual(reopened.nextBefore,first.nextBefore);
        const arrivals=[];
        historyTab.on('response',response=>{
          const url=new URL(response.url());
          if(isContinuation(url)) arrivals.push('old');
          if(continuation(url)) arrivals.push(response.status()===503?'error':'new');
        });
        const releaseNew=await holdPage(more,continuation,attempt.failContinuation);
        assert.deepEqual(arrivals,[]);
        assert.equal(await more.isDisabled(),true);
        assert.deepEqual(await shownVersions(),initialVersions);
        if(attempt.responseOrder==='old-first') {
          second=await finishRetry();
          assert.deepEqual(await shownVersions(),initialVersions);
          assert.equal(await more.isDisabled(),true);
        }
        let tail=await releaseNew();
        if(attempt.failContinuation) {
          async function checkRetryInFlight() {
            assert.deepEqual(await shownVersions(),initialVersions);
            assert.equal(await more.isDisabled(),true);
            assert.deepEqual(await reservation(),pending);
          }
          async function checkRetryAvailable() {
            await retry.waitFor();
            assert.equal(await retry.isEnabled(),true);
            assert.equal(await dialog.getByRole('status').textContent(),'Догрузка временно недоступна');
            assert.deepEqual(await shownVersions(),initialVersions);
            assert.deepEqual(await reservation(),pending);
          }
          await checkRetryAvailable();
          if(attempt.responseOrder==='new-first') {
            second=await finishRetry();
            await checkRetryAvailable();
          }
          const failedGet=retryRequests.at(-1);
          assert.equal(failedGet[0],'GET');
          for(let request=2;request<=failures+1;request++) {
            const willFail=request<=failures;
            const release=await holdPage(retry,continuation,willFail);
            assert.deepEqual(retryRequests.at(-1),failedGet);
            await checkRetryInFlight();
            if(request===overlapRequest && order.startsWith('old-before-')) {
              second=await finishRetry();
              await checkRetryInFlight();
            }
            tail=await release();
            if(willFail) {
              await checkRetryAvailable();
              if(request===overlapRequest && order.startsWith('old-after-')) {
                second=await finishRetry();
                await checkRetryAvailable();
              }
            }
          }
        }
        assert.equal(tail.nextBefore,null);
        assert.equal(tail.receipts.length,2);
        await more.waitFor({state:'hidden'});
        const completed=[...initialVersions,...tail.receipts.map(r=>r.version)];
        assert.deepEqual(await shownVersions(),completed);
        assert.deepEqual(await reservation(),pending);
        if((attempt.responseOrder==='new-first' && !attempt.failContinuation) || ['old-after-retry','old-after-final-retry','old-after-third-retry','old-after-fourth-retry'].includes(attempt.responseOrder)) {
          second=await finishRetry();
          assert.deepEqual(await shownVersions(),completed);
          assert.equal(await more.isVisible(),false);
        }
        if(attempt.failContinuation) {
          assert.equal(await retry.isVisible(),false);
          const expectedOrder={'old-first':['old','error','new'],'new-first':['error','old','new'],
            'old-before-fifth-error':['error','error','error','error','old','error','new'],'old-after-fifth-error':['error','error','error','error','error','old','new'],
            'old-before-fourth-retry':['error','error','error','error','old','new'],'old-after-fourth-retry':['error','error','error','error','new','old'],
            'old-before-fourth-error':['error','error','error','old','error','new'],'old-after-fourth-error':['error','error','error','error','old','new'],
            'old-before-third-retry':['error','error','error','old','new'],'old-after-third-retry':['error','error','error','new','old'],
            'old-before-third-error':['error','error','old','error','new'],'old-after-third-error':['error','error','error','old','new'],
            'old-before-final-retry':['error','error','old','new'],'old-after-final-retry':['error','error','new','old'],
            'old-before-second-error':['error','old','error','new'],'old-after-second-error':['error','error','old','new'],
            'old-before-retry':['error','old','new'],'old-after-retry':['error','new','old']};
          assert.deepEqual(arrivals,expectedOrder[attempt.responseOrder]);
        } else if(attempt.responseOrder) {
          assert.deepEqual(arrivals,attempt.responseOrder==='old-first'?['old','new']:['new','old']);
        }
      } else {
        second=await finishRetry();
      }
      const total=attempt.reopen?22:21;
      await rows.nth(total-1).waitFor();
      await more.waitFor({state:'hidden'});
      const shown=await shownVersions();
      assert.equal(new Set(shown).size,total);
      assert.deepEqual(await reservation(),pending);
      assert.equal(retryRequests.length,(attempt.reopen?3:1)+failures);
      return {first,second,shown,accepted};
    }
    if(scenario==='transfer-history') {
      const page=await context.newPage(),trainingPosts=[];
      page.on('request',req=>{
        if(req.method()==='POST' && req.url().endsWith('/wave1/training')) trainingPosts.push(req.postData());
      });
      await page.goto(origin+'/#trainingRaid');
      const pending=page.locator('[data-transfer-receipt]').filter({hasText:'№'+attempt.newVersion})
        .filter({hasText:'Зарезервировано мест: 10.'});
      await pending.waitFor();
      const response=page.waitForResponse(r=>r.request().method()==='GET' && new URL(r.url()).pathname==='/api/v1/wave1/transfer-receipts');
      await page.getByRole('button',{name:'История квитанций'}).click();
      const history=page.getByRole('dialog',{name:'История квитанций'});
      const entry=history.locator('details').filter({hasText:'Квитанция №'+attempt.oldVersion+' ·'});
      await entry.locator('summary').click();
      const expected=attempt.delivered?'Доставлено 10 из 10. Резерв снят.':'Защитник отозвал сеанс до доставки. Доставлено 0 из 10. Резерв снят.';
      await entry.getByText(expected,{exact:true}).waitFor();
      await history.getByRole('button',{name:'Закрыть'}).click();
      await pending.waitFor();
      assert.deepEqual(trainingPosts,[]);
      const reply=await response;
      assert.equal(reply.status(),200);
      return await reply.json();
    }
    if(scenario==='transfer-receipt') {
      const page=await context.newPage();
      await page.goto(origin+'/segment.html?gateway='+attempt.gateway);
      await page.getByText('Доступ к внутренней сети закрыт').waitFor();
      await page.getByRole('link',{name:'Квитанция переноса в операциях'}).click();
      const expected=attempt.cancelled?'Перенос отменён. Доставлено 0 из 10. Резерв снят.':
        attempt.delivered?'Доставлено 10 из 10. Резерв снят.':'Защитник отозвал сеанс до доставки. Доставлено 0 из 10. Резерв снят.';
      await page.locator('[data-transfer-receipt]').filter({hasText:expected}).waitFor();
      const reply=page.waitForResponse(r=>r.request().method()==='POST' && r.url().endsWith('/wave1/training'));
      await page.getByRole('button',{name:'Проверить результат переноса'}).click();
      const response=await reply;
      assert.equal(response.status(),200);
      return {command:response.request().postDataJSON(),receipt:await response.json()};
    }
    if(scenario==='backdoor-control') {
      const page=await context.newPage();
      const {action,gateway}=attempt;
      let button;
      if(action==='release-backdoor') {
        page.once('dialog',d=>d.accept());
        await page.goto(origin+'/#corporation');
        button=page.locator(`#corporation [data-command="release-backdoor"][data-link="${attempt.link}"]`);
      } else {
        await page.goto(origin+'/#nodes');
        await page.locator(`.map-node-button[data-id="${gateway}"]`).click();
        const card=page.locator('.map-inspector');
        if(action==='remove-backdoor' || action==='scan-network') {
          await card.locator('a.segment-link').click();
          button=page.getByRole('button',{name:action==='scan-network'?/Сканировать свою сеть/:/Удалить игровой бэкдор/});
        } else button=card.locator(`[data-command="${action}"]`);
      }
      // Capture the real HTTP receipt before the client refresh replaces the page.
      let reply;
      await page.route('**/api/v1/wave1/training',async route=>{
        const command=route.request().postDataJSON();
        const response=await route.fetch();
        if(command.action===action) reply={command,result:await response.json()};
        await route.fulfill({response});
      });
      const [response]=await Promise.all([page.waitForResponse(r=>r.request().method()==='POST' &&
        r.url().endsWith('/wave1/training') && r.request().postDataJSON().action===action),button.click()]);
      assert.equal(response.status(),200);
      assert.ok(reply);
      return reply;
    }
    if(scenario==='raid-defense') {
      const page=await context.newPage(),commands=[];
      await page.goto(origin+'/#nodes');
      await page.locator(`.map-node-button[data-id="${attempt.gateway}"]`).click();
      await page.locator('.map-inspector a.segment-link').click();
      for(const label of [/Сканировать свою сеть/,/Отозвать сеанс/]) {
        const reply=page.waitForResponse(r=>r.request().method()==='POST' && r.url().endsWith('/wave1/training'));
        await page.getByRole('button',{name:label}).click();
        const response=await reply;
        assert.equal(response.status(),200);
        commands.push(response.request().postDataJSON());
      }
      return {commands};
    }
    if(scenario==='raid-memory-request' || scenario==='raid-memory-approve') {
      const page=await context.newPage();
      await page.goto(origin);
      const applying=scenario==='raid-memory-request';
      await page.locator(applying?'[data-tab="profile"]':'[data-tab="corporation"]').click();
      const action=applying?'request-memory':'approve-memory';
      if(!applying) page.once('dialog',d=>d.accept());
      const button=applying?page.locator('#trainingMemory [data-action="data-request"]'):
        page.locator(`#memoryQueue [data-command="approve-memory"][data-id="${attempt.requestId}"]`);
      const [response]=await Promise.all([
        page.waitForResponse(r=>r.request().method()==='POST' && r.url().endsWith('/wave1/training') && r.request().postDataJSON().action===action),
        button.click()
      ]);
      assert.equal(response.status(),200);
      if(applying) {
        await page.locator('#trainingMemory').getByText('Заявка на согласовании').waitFor();
      } else {
        await page.locator('#memoryReceipts').getByText(/Согласовал\(а\): map_raid_director/).waitFor();
        const applicant=await browser.newContext();
        await applicant.addInitScript(value=>localStorage.setItem('hvdToken',value),change.token);
        const profile=await applicant.newPage();
        await profile.goto(origin);
        await profile.locator('[data-tab="profile"]').click();
        await profile.locator('#trainingMemory').getByText(/Установлена · предел 22 действия/).waitFor();
      }
      return response.request().postDataJSON();
    }
    if(scenario==='decline-gateway-sale') {
      const page=await context.newPage();
      await page.goto(origin);await page.locator('[data-tab="corporation"]').click();
      let sales=0;
      page.on('request',r=>{if(r.url().endsWith('/wave1/recovery') && r.postDataJSON()?.action==='sell') sales++;});
      const seen=page.waitForEvent('dialog');
      page.once('dialog',d=>d.dismiss());
      await page.locator('[data-action="wave-sell"]').click();
      assert.match((await seen).message(),/Подтвердить действие/);
      assert.equal(sales,0);return {sales};
    }
    if(scenario==='cancel-pending') {
      const page=await context.newPage();
      await page.goto(origin+'/segment.html?gateway='+attempt.gateway);
      const [response]=await Promise.all([page.waitForResponse(r=>r.request().method()==='POST' &&
        r.url().endsWith('/wave1/training') && r.request().postDataJSON().action===attempt.action),
        page.getByRole('button',{name:'Отменить действие',exact:true}).click()]);
      assert.equal(response.status(),200);
      await page.getByRole('button',{name:'Отменить действие',exact:true}).waitFor({state:'hidden'});
      return {accepted:true};
    }
    if(scenario==='disconnect-raid') {
      const page=await context.newPage();
      const {gateway}=attempt;
      let button;
      if(phase==='segment') {
        await page.goto(origin+'/segment.html?gateway='+gateway);
        button=page.getByRole('button',{name:'Отключиться',exact:true});
        page.once('dialog',d=>d.dismiss());
        await button.click();
        await button.waitFor();
        page.once('dialog',d=>d.accept());
      } else {
        await page.goto(origin+'/#nodes');
        await page.locator(`.map-node-button[data-id="${gateway}"]`).click();
        button=page.locator('.map-inspector').getByRole('button',{name:'Отключиться',exact:true});
      }
      const [response]=await Promise.all([
        page.waitForResponse(r=>r.request().method()==='POST' && r.url().endsWith('/wave1/training') && r.request().postDataJSON().action==='disconnect'),
        button.click()
      ]);
      assert.equal(response.status(),200);
      if(phase==='segment') await page.waitForURL('**/#nodes');
      return response.request().postDataJSON();
    }
    if(scenario==='map-raid') {
      const {gateway,gpu,storage}=attempt;
      const page=await context.newPage(), commands=[];
      let trainingPosts=0;
      page.on('request',req=>{
        if(req.method()!=='POST' || !req.url().endsWith('/wave1/training')) return;
        trainingPosts++;
        const body=req.postDataJSON();
        if(body.node==='EXIT' || ['decode','transfer'].includes(body.action)) commands.push(body);
      });
      await page.goto(origin+'/#nodes');
      await page.locator('#nodes [data-command="discover"]').click();
      const card=page.locator('.map-inspector');
      async function choose(id) {
        await page.locator(`.map-node-button[data-id="${id}"]`).click();
        const chooseButton=card.locator(`[data-action="choose-raid-server"][data-id="${id}"]`);
        await chooseButton.waitFor();
        const name=await card.getByRole('heading').innerText();
        await chooseButton.click();
        return name;
      }
      async function checkSelectedCard(id) {
        await page.waitForURL(url=>url.pathname==='/segment.html' &&
          url.searchParams.get('gateway')===gateway && url.hash==='#node-'+id);
        const selected=page.locator('#segmentTree .node.selected-server');
        await selected.getByText('Выбранный сервер',{exact:true}).waitFor();
        assert.deepEqual(await selected.evaluateAll(cards=>cards.map(c=>c.parentElement.dataset.nodeId)),[id]);
      }
      const gatewayTarget=card.locator('p').filter({hasText:'Выбранный сервер:'}).locator('b');
      for(const id of [gpu,storage]) {
        const name=await choose(id);
        await gatewayTarget.filter({hasText:name}).waitFor();
        assert.equal(await gatewayTarget.innerText(),name);
      }
      await card.locator('[data-command="scan-gateway"]').click();
      await card.locator('[data-command="play"]').click();
      for(const node of ['A1','D1','G1','EXIT']) await card.locator(`[data-node="${node}"]`).click();
      await card.getByRole('link',{name:'Открыть выбранный сервер'}).click();
      await checkSelectedCard(storage);
      const beforeSwitch=trainingPosts;
      for(const id of [gpu,storage]) {
        await page.locator('#returnMap').click();
        await choose(id);
        await checkSelectedCard(id);
      }
      assert.equal(trainingPosts,beforeSwitch);
      const warehouse=page.locator(`[data-node-id="${storage}"]`);
      await warehouse.getByText('Выбранный сервер',{exact:true}).waitFor();
      await warehouse.getByRole('button',{name:/Расшифровать/}).click();
      await warehouse.getByRole('combobox').selectOption('10');
      await warehouse.getByRole('button',{name:/Вывезти/}).click();
      await warehouse.getByText(/Доставлено 10 из 10/).waitFor();
      await page.reload();
      await warehouse.getByText(/Доставлено 10 из 10/).waitFor();
      await page.locator('#returnMap').click();
      await page.locator(`.map-node-button[data-id="${gateway}"]`).waitFor();
      await page.locator(`.map-node-button[data-id="${storage}"]`).waitFor();
      return {commands};
    }
    if(scenario==='internal-segment') {
      const {gateway,gpu,storage}=attempt;
      const a=await context.newPage();
      const url=origin+'/segment.html?gateway='+gateway;
      if(phase==='open') {
        await a.goto(origin);
        await a.locator('[data-tab="game"]').click();
        await a.locator(`.map-node-button[data-id="${gateway}"]`).click();
        await a.locator('#nodes a.segment-link').click();
      } else await a.goto(url);
      assert.equal(a.url(),url);
      const nodes=a.locator('#segmentTree [data-node-id]');
      await a.locator(`[data-node-id="${gpu}"]`).waitFor();
      assert.deepEqual((await nodes.evaluateAll(els=>els.map(e=>e.dataset.nodeId))).sort(),[gateway,gpu,storage].sort());
      if(phase==='open') {
        await a.reload();
        await a.locator(`[data-node-id="${storage}"]`).waitFor();
        const beta=await browser.newContext();
        await beta.addInitScript(value=>localStorage.setItem('hvdToken',value),change.token);
        const b=await beta.newPage();await b.goto(url);
        await b.getByText('Доступ к внутренней сети закрыт',{exact:true}).waitFor();
        assert.equal(await b.locator('[data-node-id]').count(),0);
      } else {
        await a.getByText('Доступ к внутренней сети закрыт',{exact:true}).waitFor({timeout:35000});
        assert.equal(await nodes.count(),0);
        await a.reload();await a.getByText('Доступ к внутренней сети закрыт',{exact:true}).waitFor();
      }
      await a.locator('#returnMap').click();
      await a.locator(`.map-node-button[data-id="${gateway}"]`).waitFor();
      await a.locator(`.map-node-button[data-id="${storage}"]`).waitFor();
      return {passed:true};
    }
    if(scenario==='gateway-discovery') {
      const {ownA,ownB,gamma}=attempt;
      const [foreign,,storage]=gamma;
      const beta=await browser.newContext();
      await beta.addInitScript(value=>localStorage.setItem('hvdToken',value),change.token);
      for (const ctx of [context,beta]) await ctx.addInitScript(()=>{
        window.discoveryEvents=[];
        window.EventSource=class extends EventSource {
          constructor(...args) {
            super(...args);
            for(const type of ['state.snapshot','gateway-discovery']) this.addEventListener(type,e=>{
              window.discoveryEvents.push({type,payload:JSON.parse(e.data).payload});
            });
          }
        };
      });
      const [a,b]=await Promise.all([context.newPage(),beta.newPage()]);
      const diagnostics=[];
      for (const page of [a,b]) {
        page.on('pageerror',err=>diagnostics.push(err.name+': '+err.message.slice(0,160)));
        page.on('response',r=>{const path=new URL(r.url()).pathname;if(path.startsWith('/api/')) diagnostics.push(r.status()+' '+path);});
      }
      async function map(page,expected) {
        await page.locator('[data-tab="game"]').click();
        await page.locator('#mapSearch').fill('');
        const nodes=page.locator('.map-node-button');
        await nodes.first().waitFor();
        assert.deepEqual((await nodes.evaluateAll(els=>els.map(e=>e.dataset.id))).sort(),expected.toSorted());
        await page.locator('#mapSearch').fill('Гамма QA');
        assert.equal(await nodes.count(),expected.includes(foreign)?gamma.length:0);
        if(expected.includes(foreign)) {
          await page.locator(`.map-node-button[data-id="${storage}"]`).click();
          await page.getByText('Для действий внутри сети откройте сеанс через её шлюз.').waitFor();
          assert.equal(await page.locator('.map-inspector [data-action="attack"]').count(),0);
        }
        await page.locator('#mapSearch').fill('');
        await page.locator('[data-tab="terminal"]').click();
        await page.locator('#cliInput').fill('nodes');
        const response=page.waitForResponse(r=>r.url().endsWith('/cli') && r.request().method()==='POST');
        await page.locator('#cliInput').press('Enter');
        const {output}=await (await response).json();
        assert.deepEqual(output.map(line=>line.split(' ')[0]).sort(),expected.toSorted());
        await page.waitForFunction(id=>document.querySelector('#cliOutput').textContent.includes(id),expected[0]);
        assert.equal((await page.locator('#cliOutput').innerText()).includes(foreign),expected.includes(foreign));
        await page.locator('[data-tab="game"]').click();
      }
      for(const [page,own] of [[a,ownA],[b,ownB]]) {
        await page.goto(origin);
        try { await page.waitForFunction(()=>window.discoveryEvents.some(e=>e.type==='state.snapshot'),null,{polling:100}); }
        catch(error) { throw new Error('Missing initial map snapshot. '+diagnostics.slice(-16).join(', '),{cause:error}); }
        const snapshot=await page.evaluate(()=>window.discoveryEvents.find(e=>e.type==='state.snapshot').payload.nodes);
        assert.deepEqual(snapshot.map(n=>n.id).sort(),own.toSorted());
        await map(page,own);
      }
      await a.locator('#nodes [data-command="discover"]').click();
      await a.waitForFunction(()=>window.discoveryEvents.some(e=>e.type==='gateway-discovery'));
      await a.locator(`.map-node-button[data-id="${foreign}"]`).waitFor();
      await map(a,[...ownA,...gamma]);await map(b,ownB);
      assert.equal(await b.evaluate(()=>window.discoveryEvents.filter(e=>e.type==='gateway-discovery').length),0);
      for(const [page,expected] of [[a,[...ownA,...gamma]],[b,ownB]]) {
        await page.reload();
        await page.waitForFunction(()=>window.discoveryEvents.some(e=>e.type==='state.snapshot'));
        const ids=await page.evaluate(()=>window.discoveryEvents[0].payload.nodes.map(n=>n.id));
        assert.deepEqual(ids.sort(),expected.toSorted());
        await map(page,expected);
      }
      return {passed:true};
    }
    if(scenario==='replacement-storage') {
      const page=await context.newPage();
      const copies=[];
      let confirmation;
      page.on('dialog',async dialog=>{confirmation=dialog.message();await dialog.accept();});
      await page.route('**/wave1/replacement-storage',async route=>{
        if(route.request().postDataJSON().action!=='confirm') return route.continue();
        const responses=await Promise.all([route.fetch(),route.fetch()]);
        for(const response of responses) {
          assert.equal(response.status(),200);
          copies.push(await response.json());
        }
        await route.fulfill({response:responses[0]});
      });
      await page.goto(origin);
      const button=page.locator(`[data-action="wave-replacement"][data-id="${node}"]`);
      const result=page.waitForResponse(r=>r.url().endsWith('/wave1/replacement-storage') && r.request().postDataJSON()?.action==='confirm');
      await button.click();
      const res=await result;
      assert.equal(res.status(),200);assert.deepEqual(copies[0],copies[1]);
      assert.match(confirmation,/800 кр/);assert.match(confirmation,/0\/100/);
      await button.waitFor({state:'detached'});
      return {cmd:res.request().postDataJSON(),receipt:await res.json()};
    }
    if(scenario==='sale-accept') {
      const page=await context.newPage();
      await page.goto(origin);
      let message;
      page.on('dialog',async d=>{message=d.message();await d.accept();});
      const result=page.waitForResponse(r=>r.url().endsWith('/wave1/sales') && r.request().postDataJSON()?.action==='accept');
      await page.locator(`[data-action="wave-sale-accept"][data-id="${node}"]`).click();
      const res=await result;assert.equal(res.status(),200);
      assert.match(message,/было 7 ед/);assert.match(message,/перейдёт 1 ед/);assert.match(message,/10 кр/);
      await page.locator(`[data-sale-receipt="${node}"]`).waitFor();
      return {cmd:res.request().postDataJSON(),receipt:await res.json()};
    }
    if(scenario==='sale-create' || scenario==='sale-withdraw') {
      const page=await context.newPage();
      await page.goto(origin);
      if(scenario==='sale-create') {
        let warning;
        page.on('dialog',async dialog=>{
          if(dialog.type()==='confirm') warning=dialog.message();
          await dialog.accept(dialog.type()==='prompt'?attempt.buyer:undefined);
        });
        const response=page.waitForResponse(r=>r.url().endsWith('/wave1/sales') && r.request().method()==='POST');
        await page.locator(`[data-action="wave-sale-create"][data-id="${node}"]`).click();
        const res=await response;assert.equal(res.status(),200);
        const result=await res.json();
        assert.ok(warning.includes('600 кр.') && warning.includes('7 ед.'));
        await page.locator(`[data-action="wave-sale-withdraw"][data-id="${result.id}"]`).waitFor();
        return result;
      }
      const response=page.waitForResponse(r=>r.url().endsWith('/wave1/sales') && r.request().method()==='POST');
      page.once('dialog',d=>d.accept());
      await page.locator(`[data-action="wave-sale-withdraw"][data-id="${node}"]`).click();
      const res=await response;assert.equal(res.status(),200);
      await page.locator(`[data-action="wave-sale-withdraw"][data-id="${node}"]`).waitFor({state:'detached'});
      return await res.json();
    }
    if(scenario==='equipment-double-confirm') {
      if(attempt) await context.addInitScript(({key,cmd})=>sessionStorage.setItem(key,JSON.stringify(cmd)),attempt);
      const pages=await Promise.all([context.newPage(),context.newPage()]);
      const path='/api/v1/wave1/equipment-upgrade',pending=[];
      await context.route('**'+path,async route=>{
        pending.push(route);
        if(pending.length===2) await Promise.all(pending.map(r=>r.continue()));
      });
      await Promise.all(pages.map(page=>page.goto(origin,{waitUntil:'domcontentloaded'})));
      const replies=await Promise.all(pages.map(async page=>{
        page.on('dialog',d=>d.accept(d.type()==='prompt'?d.defaultValue():undefined));
        const button=page.locator('[data-node="'+node+'"]').getByRole('button',
          {name:attempt?'Проверить отправленный взнос':'Внести в улучшение'});
        const [response]=await Promise.all([page.waitForResponse(r=>r.url().endsWith(path)),button.click()]);
        return {status:response.status(),cmd:response.request().postDataJSON(),result:await response.json()};
      }));
      return {replies};
    }
    if(scenario==='equipment-lot-open') {
      const page=await context.newPage();
      await page.goto(origin,{waitUntil:'domcontentloaded'});
      const lotCard=page.locator('[data-auction-lot="'+lot+'"]');
      await lotCard.waitFor();
      for(const asset of node) {
        const card=page.locator('[data-equipment-upgrade][data-node="'+asset.id+'"]');
        await card.getByText('Взносы приостановлены до закрытия лота.').waitFor();
        assert.equal(await card.getByRole('button',{name:'Внести в улучшение'}).count(),0);
        assert.ok((await lotCard.innerText()).includes(asset.summary));
      }
      return {locked:node.length};
    }
    if(scenario==='equipment-finish-l3') {
      const page=await context.newPage();
      await page.goto(origin,{waitUntil:'domcontentloaded'});
      const card=page.locator('[data-equipment-upgrade][data-node="'+node+'"]');
      await card.getByText(/L2 → L3/).waitFor();
      page.on('dialog',dialog=>dialog.accept(dialog.type()==='prompt'?dialog.defaultValue():undefined));
      const response=page.waitForResponse(r=>r.url().endsWith('/api/v1/wave1/equipment-upgrade'));
      await card.getByRole('button',{name:'Внести в улучшение'}).click();
      const saved=await response;
      assert.equal(saved.status(),200);
      await card.getByText(/L3 → L4/).waitFor();
      await card.getByRole('button',{name:'Внести в улучшение'}).waitFor();
      return {cmd:saved.request().postDataJSON()};
    }
    if(['kit-change-goal','kit-turn-off','kit-lower-goal'].includes(scenario)) {
      const page=await context.newPage();
      await page.goto(origin,{waitUntil:'domcontentloaded'});
      const stop=page.locator('[data-action="wave-kit-stop"]');
      const edit=page.getByRole('button',{name:'Изменить цель',exact:true});
      const commands=[];
      page.on('request',req=>{
        if(req.method()==='POST' && req.url().endsWith('/api/v1/wave1/recovery')) commands.push(req.postDataJSON().action);
      });
      const receipt=()=>page.waitForResponse(r=>r.request().method()==='POST' && r.url().endsWith('/api/v1/wave1/recovery'));
      await stop.waitFor();
      await edit.waitFor();
      if(scenario==='kit-turn-off') {
        page.once('dialog',d=>d.accept());
        const [response]=await Promise.all([receipt(),stop.click()]);
        assert.equal(response.status(),200);
        await page.getByRole('button',{name:'Настроить накопление',exact:true}).waitFor();
        assert.deepEqual(commands,['kit-stop']);
        return {action:'kit-stop'};
      }
      if(scenario==='kit-lower-goal') {
        const dialog=page.waitForEvent('dialog').then(async prompt=>{
          assert.equal(prompt.defaultValue(),'1920');
          await prompt.accept('1800');
        });
        const [response]=await Promise.all([receipt(),edit.click(),dialog]);
        assert.equal(response.status(),200);
        const command=response.request().postDataJSON();
        assert.equal(command.amount,1800);
        const notice=page.locator('#corporation [role="status"]').filter({hasText:/Цель 1\s?800 кр. достигнута/});
        await notice.waitFor();
        assert.equal(await notice.count(),1);
        assert.equal(await stop.count(),0);
        assert.deepEqual(commands,['kit-save']);
        return {action:command.action,requestId:command.requestId};
      }
      const cancel=page.waitForEvent('dialog').then(async dialog=>{
        assert.equal(dialog.defaultValue(),'1800');
        await dialog.dismiss();
      });
      await Promise.all([cancel,edit.click()]);
      assert.deepEqual(commands,[]);
      page.once('dialog',dialog=>dialog.accept('1920'));
      const [response]=await Promise.all([receipt(),edit.click()]);
      assert.equal(response.status(),200);
      const cmd=response.request().postDataJSON();
      assert.equal(cmd.amount,1920);
      await page.getByText(/Шлюз копит до 1\s?920 кр/).waitFor();
      await edit.waitFor();await stop.waitFor();
      assert.deepEqual(commands,['kit-save']);
      return {action:cmd.action};
    }
    if(scenario==='kit-notice') {
      const page=await context.newPage();
      await page.goto(origin,{waitUntil:'domcontentloaded'});
      const notice=page.locator('#corporation [role="status"]').filter({hasText:'Шлюз остановил продажи'});
      await notice.waitFor();
      assert.ok((await notice.innerText()).replace(/\s/g,'').includes(String(amount)));
      const cancel=page.waitForEvent('dialog').then(dialog=>dialog.dismiss());
      await Promise.all([cancel,page.locator('[data-action="wave-kit"]').click()]);
      return {notice:true,cancelled:true};
    }
    if(['funded-lot-open','funded-lot-complete','storage-finish-l3'].includes(scenario)) {
      const page=await context.newPage();
      await page.goto(origin,{waitUntil:'domcontentloaded'});
      const card=page.locator('[data-storage-upgrade][data-node="'+node+'"]');
      const toL3=scenario==='storage-finish-l3';
      await card.getByText(toL3?'Внесено 600 кр. и 30 данных. Осталось 894 кр. и 41 данных.':'Внесено 200 кр. и 10 данных. Осталось 280 кр. и 13 данных.').waitFor();
      const button=card.getByRole('button',{name:'Внести в улучшение'});
      if(scenario==='funded-lot-open') {
        await card.getByText('Взносы приостановлены до закрытия лота.').waitFor();
        assert.equal(await button.count(),0);
        await page.locator('[data-auction-lot="'+lot+'"]').getByText(/внесено 200 кр. и 10 данных, осталось 280 кр. и 13 данных/).waitFor();
        return {locked:true};
      }
      const defaults=[];
      let confirmation;
      page.on('dialog',async dialog=>{
        if(dialog.type()==='prompt') defaults.push(dialog.defaultValue());
        if(dialog.type()==='confirm') confirmation=dialog.message();
        await dialog.accept(dialog.type()==='prompt'?dialog.defaultValue():undefined);
      });
      const response=page.waitForResponse(r=>r.url().endsWith('/api/v1/wave1/storage-upgrade'));
      await button.click();
      const saved=await response;
      assert.equal(saved.status(),200);assert.deepEqual(defaults,toL3?['894','41']:['280','13']);
      if(toL3) assert.match(confirmation,/Будет установлен L3/);
      await card.getByText(toL3?'Улучшение хранилища L3 → L4':'Улучшение хранилища L2 → L3').waitFor();
      if(toL3) await button.waitFor();
      return {command:saved.request().postDataJSON(),result:await saved.json()};
    }
    if(scenario==='storage-funding') {
      const page=await context.newPage();
      await page.goto(origin,{waitUntil:'domcontentloaded'});
      const card=page.locator('.item:has(> [data-storage-forecast]) > [data-storage-upgrade]');
      await card.getByText('Внесено 200 кр. и 10 данных.',{exact:false}).waitFor();
      const replies=['280','0',''];
      page.on('dialog',dialog=>dialog.accept(replies.shift()));
      const response=page.waitForResponse(r=>r.url().endsWith('/api/v1/wave1/storage-upgrade'));
      await card.getByRole('button',{name:'Внести в улучшение'}).click();
      assert.equal((await response).status(),200);
      await card.getByText('Осталось 0 кр. и 13 данных.',{exact:false}).waitFor();
      return {paid:true};
    }
    if(scenario==='storage-forecast'||scenario==='storage-upgrade') {
      const page=await context.newPage();
      await page.goto(origin,{waitUntil:'domcontentloaded'});
      const card=page.locator('#corporation .item:has(> [data-storage-forecast]) > [data-'+scenario+']');
      await card.waitFor({state:'visible'});
      return {message:await card.innerText()};
    }
    if(scenario==='support-restocked') {
      const {confirmRestocked}=await import('./wave1-support-requote.mjs');
      return await confirmRestocked(context,origin,token,attempt);
    }
    if(['support-theft','support-upkeep','support-short-theft','support-short-upkeep','support-short-combined'].includes(scenario)) {
      const {confirmAfterChange}=await import('./wave1-support-requote.mjs');
      return await confirmAfterChange(context,origin,token,scenario.slice('support-'.length),phase);
    }
    if(scenario==='support') {
      const page=await context.newPage();
      await page.goto(origin,{waitUntil:'domcontentloaded'});
      const button=page.locator('[data-action="wave-support"]');
      const readDialog=page.waitForEvent('dialog').then(async dialog=>{
        const message=dialog.message();
        await dialog.dismiss();
        return message;
      });
      const [message]=await Promise.all([readDialog,button.click()]);
      return {message};
    }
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
      if(queued.length%2===0) await Promise.all(queued.slice(-2).map(entry=>entry.route.continue()));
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
    const bidResponse=page=>page.waitForResponse(r=>r.url().endsWith('/wave1/bids') && r.request().postDataJSON()?.action==='bid');
    const clickBoth=buttons=>Promise.all(pages.map(async(page,i)=>{
      const [response]=await Promise.all([bidResponse(page),buttons[i].click()]);
      return {status:response.status(),data:await response.json()};
    }));
    let finalAmount=amount, requestId=original.requestId, forecast=null;
    if(change) {
      // The competing company changes the price only after the original request was dropped.
      const api=context.request, url=origin+'/api/v1/wave1/bids';
      const competitor={lotId:lot,amount:change.price,requestId:randomUUID()};
      const options=data=>({headers:{authorization:'Bearer '+change.token},data});
      const q=await api.post(url,options({...competitor,action:'bid-preview'}));
      assert.equal(q.status(),200);
      const accepted=await api.post(url,options({...competitor,action:'bid',forecastToken:(await q.json()).forecastToken}));
      assert.equal(accepted.status(),200);
      const minimum=String(BigInt(change.price)+1n);
      const replace=BigInt(amount)<BigInt(minimum);
      if(replace) for(const page of pages) page.once('dialog',dialog=>dialog.accept(minimum));
      const stale=await clickBoth(pages.map(retry));
      for(const {status,data} of stale) {
        assert.equal(status,409);
        assert.equal(data.error.code,replace?'BID_RANGE':'BID_PREVIEW_CHANGED');
      }
      if(replace) {
        finalAmount=minimum;
        requestId=stale[0].data.market.replacementRequestId;
        assert.notEqual(requestId,original.requestId);
        assert.equal(requestId,stale[1].data.market.replacementRequestId);
      }
      const dialogs=pages.map(page=>page.getByRole('dialog',{name:'Подтвердить ставку '+finalAmount+' кр.?'}));
      for(const dialog of dialogs) {
        await dialog.getByText('Минимальная ставка '+minimum+' кр.',{exact:false}).waitFor();
        await dialog.getByText('После резерва свободно '+change.free+' кр.',{exact:true}).waitFor();
        await dialog.getByText('Дело о банкротстве не откроется.').waitFor();
      }
      // Both reviews are open. Query the actual reserve and verify the receipt is still absent.
      const me=await api.get(origin+'/api/v1/me',{headers:{authorization:'Bearer '+token}});
      assert.equal(me.status(),200);
      assert.equal(String((await me.json()).wave.reservedCredits),change.beforeReserve);
      const check=await api.post(url,{headers:{authorization:'Bearer '+token},
        data:{requestId,lotId:lot,amount:finalAmount,action:'bid-preview'}});
      assert.equal(check.status(),200);
      forecast=await check.json();
      assert.equal(forecast.accepted,undefined);
      assert.deepEqual([forecast.market.price,forecast.market.minimum,forecast.free],[change.price,minimum,change.free]);
      for(const dialog of dialogs) {
        const projected=forecast.forecast.at(-1);
        await dialog.getByText('Свободно после списаний '+projected.available+' кр. · Долг по делу '+projected.caseDebt+' кр.',{exact:true}).last().waitFor();
      }
    }
    const buttons=change?pages.map(page=>page.getByRole('dialog').getByRole('button',{name:'Сделать ставку',exact:true})):pages.map(retry);
    const responses=await clickBoth(buttons);
    assert.deepEqual(responses[0],responses[1]);
    const {status,data:receipt}=responses[0];
    assert.equal(status,200);
    assert.deepEqual([receipt.accepted,receipt.requestId,receipt.amount,receipt.lotId],[true,requestId,finalAmount,lot]);
    assert.equal(queued.length,change?4:2);
    for(let i=0;i<queued.length;i+=2) {
      assert.notEqual(queued[i].page,queued[i+1].page);
      assert.deepEqual(queued[i].command,queued[i+1].command);
    }
    assert.deepEqual(queued[0].command,original);
    if(change) {
      assert.equal(queued[2].command.forecastToken,forecast.forecastToken);
      assert.notEqual(queued[2].command.forecastToken,original.forecastToken);
    }
    for(const page of pages) {
      await page.locator('#notice').getByText('Квитанция '+receipt.requestId.slice(0,8),{exact:false}).waitFor();
      await retry(page).waitFor({state:'detached'});
    }
    return {requestId,amount:finalAmount,free:receipt.free,now:receipt.now};

  } finally {await browser.close();}
}

if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  const chunks=[];
  for await(const chunk of process.stdin) chunks.push(chunk);
  const result=await twoTabRetry(JSON.parse(Buffer.concat(chunks).toString()));
  console.log(JSON.stringify(result));
}

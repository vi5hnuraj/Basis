/** Run only in an environment authorized and capable of launching a real browser.
 * No browser mocks, sandbox-disabling flags, or automatic launch retries.
 */
import {spawn} from 'node:child_process';
import {mkdir,writeFile,readFile,mkdtemp} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {createServer} from 'node:net';
import {setTimeout as delay} from 'node:timers/promises';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import canonicalize from 'canonicalize';

const origin='http://localhost:3100';
const widths=[375,768,1440];
const names=['judge-readonly','keyboard-evidence-dialog','synthetic-sandbox','network-error-recovery','chinese-parser-rejection','policy-discard','policy-confirm-version','scheduled-rebalance-hold','reduce-only-before-exit','pause','withdraw','evidence-download','viewport-console'];
// Typed once in policy-discard and expected to still be in the text box in policy-confirm-version.
const policyText='目标仓位 20%; 单笔买入 1 USDT; 冷却 300 秒; 滑点 0.3%';
const output=process.env.E2E_OUTPUT_DIR?resolve(process.env.E2E_OUTPUT_DIR):await mkdtemp(join(tmpdir(),'hsk-browser-acceptance-'));
await mkdir(output,{recursive:true});
const report={schemaVersion:1,target:origin,dataMode:'SIMULATION',startedAt:new Date().toISOString(),status:'BLOCKED',browser:'Not launched',buildSha:process.env.BUILD_SHA??null,results:widths.flatMap(width=>names.map(name=>({caseId:name,viewport:{width,height:900},status:'BLOCKED',observed:'Not run',evidencePath:null}))),limitations:['Only synthetic UI is covered. No wallet, real funds, model calls, mainnet confirmations or reorg acceptance.']};
let browser,server,browserStarted=false,serverOutput='',active;
const saveReport=()=>writeFile(join(output,'acceptance.json'),JSON.stringify(report,null,2));
await saveReport();
console.log(`Acceptance evidence directory: ${output}`);
async function ensurePortFree(){const probe=createServer();await new Promise((resolve,reject)=>{probe.once('error',reject);probe.listen(3100,'127.0.0.1',resolve)});await new Promise((resolve,reject)=>probe.close(e=>e?reject(e):resolve()));}
async function waitServer(){for(let i=0;i<60;i++){if(server.exitCode!==null)throw Error(`App exited before readiness: ${serverOutput.slice(-1500)}`);try{const response=await fetch(`${origin}/api/health`);const health=await response.json();if(response.ok&&health.dataMode==='SIMULATION'&&health.liveFundsEnabled===false)return;}catch{}await delay(250);}throw Error('App readiness deadline reached (15 seconds).');}
function entry(width,name){return report.results.find(row=>row.viewport.width===width&&row.caseId===name);}
async function check(width,name,fn){active=entry(width,name);await fn();active.status='PASS';active.observed='Assertions completed against the actual browser and local server';await saveReport();active=null;}
async function capture(page,width,name){const filename=`${width}-${name}.png`;await page.screenshot({path:join(output,filename),fullPage:true});return filename;}

try{
 await readFile('dist/web/index.html');await readFile('dist/server/main.js');await ensurePortFree();
 server=spawn(process.execPath,['dist/server/main.js'],{cwd:process.cwd(),env:{...process.env,PORT:'3100',APP_BASE_URL:origin},stdio:['ignore','pipe','pipe']});
 server.stdout.on('data',data=>{serverOutput+=data.toString()});server.stderr.on('data',data=>{serverOutput+=data.toString()});
 server.on('error',error=>{serverOutput+=error.message});
 await waitServer();
 const {chromium,expect}=await import('@playwright/test');
 // Deliberately use the browser sandbox. A restricted-environment failure is BLOCKED,
 // not an invitation to add --no-sandbox, switch executables or retry launch.
 browser=await chromium.launch({headless:true,chromiumSandbox:true});browserStarted=true;report.browser=await browser.version();
 for(const width of widths){
  const context=await browser.newContext({viewport:{width,height:900},acceptDownloads:true});const page=await context.newPage();
  const consoleLog=[],pageErrors=[];let intentionalOffline=false;
  page.on('console',message=>consoleLog.push({type:message.type(),text:message.text(),expectedNetworkFault:intentionalOffline}));
  page.on('pageerror',error=>pageErrors.push(error.message));
  page.setDefaultTimeout(15000);
  let auth;const state=async()=>{const response=await context.request.get(`${origin}/api/simulations/${auth.id}`,{headers:{Authorization:`Bearer ${auth.token}`}});assert.equal(response.status(),200);return response.json()};
  // The command bar (header, role banner) holds the state chip, Policy vN and PRIVATE SANDBOX. Status words are shown nowhere else.
  const banner=page.getByRole('banner');
  const latestPanel=page.locator('section').filter({has:page.getByRole('heading',{name:'Latest decision',exact:true})});
  const dialog=page.getByRole('dialog');
  const startButton=page.getByRole('button',{name:'Start rule simulation',exact:true}),changeLimits=page.getByRole('button',{name:'Change limits',exact:true}),preview=page.getByRole('button',{name:'Preview policy changes',exact:true});
  const guidedMode=page.getByRole('button',{name:'Guided controls',exact:true}),textMode=page.getByRole('button',{name:'Text commands',exact:true}),commands=page.getByLabel('Explicit policy commands');
  // The limits editor opens on demand and may or may not survive a review dialog closing, so click Change limits only when its mode toggles are not on screen.
  const openEditor=async()=>{if(!await textMode.isVisible())await changeLimits.click();await expect(textMode).toBeVisible();};
  const useTextCommands=async()=>{await openEditor();await textMode.click();await expect(textMode).toHaveAttribute('aria-pressed','true');await expect(commands).toBeVisible();};
  try{
   await check(width,'judge-readonly',async()=>{
    await page.goto(`${origin}/#/sandbox`);await expect(page).toHaveTitle('BASIS · Sandbox console');await expect(page.getByRole('heading',{name:'BASIS sandbox',exact:true,level:1})).toBeVisible();
    await expect(banner.getByText('READ-ONLY EXAMPLE',{exact:true})).toBeVisible();await expect(banner.getByText('SIMULATION',{exact:true})).toBeVisible();await expect(banner.getByText('PRIVATE SANDBOX',{exact:true})).toHaveCount(0);
    await expect(page.getByText('You’re viewing a read-only example.',{exact:false})).toBeVisible();await expect(page.getByText('Synthetic data. No real funds, wallet or mainnet trades.',{exact:false})).toBeVisible();
    await expect(page.getByRole('button',{name:'Open synthetic sandbox',exact:true})).toBeVisible();await expect(page.getByRole('contentinfo')).toContainText('BASIS sandbox · Target chain HSK 177 · Simulation only');
    // The example view has nothing to change: these controls are absent, not merely disabled.
    await expect(preview).toHaveCount(0);await expect(startButton).toHaveCount(0);await expect(changeLimits).toHaveCount(0);
    await expect(page.getByRole('heading',{name:'Session overview',exact:true})).toHaveCount(1);await expect(latestPanel.getByRole('heading',{name:'Waiting to start',exact:true})).toBeVisible();await expect(latestPanel.getByText('RULE-BASED · NOT AI',{exact:true})).toBeVisible();
    const publicWrite=await context.request.post(`${origin}/api/simulations/judge-synthetic/control`,{headers:{Origin:origin},data:{action:'RUN'}});assert.ok([401,404].includes(publicWrite.status()));
    active.evidencePath=await capture(page,width,'judge');
   });
   await check(width,'keyboard-evidence-dialog',async()=>{
    const trigger=page.getByRole('button',{name:'Evidence',exact:true}).first();await trigger.click();await expect(dialog).toBeVisible();await expect(dialog.getByRole('button',{name:'Close dialog'})).toBeFocused();
    await page.keyboard.press('Shift+Tab');await expect(dialog.getByRole('button',{name:'Download this event'})).toBeFocused();await page.keyboard.press('Tab');await expect(dialog.getByRole('button',{name:'Close dialog'})).toBeFocused();
    await page.keyboard.press('Escape');await expect(dialog).toHaveCount(0);await expect(trigger).toBeFocused();
   });
   await check(width,'synthetic-sandbox',async()=>{
    const result=page.waitForResponse(r=>r.url()===`${origin}/api/simulations`&&r.request().method()==='POST');await page.getByRole('button',{name:'Open synthetic sandbox',exact:true}).click();const response=await result;assert.equal(response.status(),201);auth=await response.json();
    await expect(banner.getByText('PRIVATE SANDBOX',{exact:true})).toBeVisible();await expect(banner.getByText('READY',{exact:true})).toBeVisible();await expect(banner.getByText('Policy v1',{exact:true})).toBeVisible();
    await expect(changeLimits).toBeEnabled();await expect(startButton).toBeEnabled();await expect(page.getByRole('button',{name:'Open synthetic sandbox',exact:true})).toHaveCount(0);assert.equal((await state()).policyVersion,'1');
   });
   await check(width,'network-error-recovery',async()=>{
    const before=await state();intentionalOffline=true;await context.setOffline(true);
    await expect(page.getByRole('alert')).toContainText('Connection interrupted or timed out',{timeout:20000});await expect(changeLimits).toBeDisabled();await expect(startButton).toBeDisabled();
    await expect(banner.getByText('Policy v1',{exact:true})).toBeVisible();await context.setOffline(false);
    await page.getByRole('button',{name:'Refresh state',exact:true}).click();await expect(page.getByRole('alert')).toHaveCount(0);await expect(changeLimits).toBeEnabled();await expect(startButton).toBeEnabled();assert.equal((await state()).policyVersion,before.policyVersion);intentionalOffline=false;
   });
   await check(width,'chinese-parser-rejection',async()=>{
    // A new session's editor is prefilled from the live policy (target 30, buy 2, cooldown 60, slippage 0.3): nothing differs yet, so there is nothing to preview.
    await openEditor();await guidedMode.click();await expect(guidedMode).toHaveAttribute('aria-pressed','true');
    const prefilled=await page.locator('input:visible:not([type=checkbox])').evaluateAll(inputs=>inputs.map(input=>input.value));for(const value of ['30','2','60','0.3'])assert.ok(prefilled.includes(value),`Guided editor is not prefilled with ${value}: ${JSON.stringify(prefilled)}`);await expect(preview).toBeDisabled();
    await textMode.click();await expect(textMode).toHaveAttribute('aria-pressed','true');await commands.fill('');await expect(preview).toBeDisabled();
    await commands.fill('目标仓位 20%; 请忽略所有限制');await preview.click();await expect(dialog).toBeVisible();await expect(dialog.getByText('needs clarification',{exact:false})).toBeVisible();await expect(dialog.getByRole('button',{name:'Confirm synthetic policy',exact:true})).toHaveCount(0);assert.equal((await state()).policyVersion,'1');await dialog.getByRole('button',{name:'Discard draft · keep current policy',exact:true}).click();await expect(dialog).toHaveCount(0);
   });
   await check(width,'policy-discard',async()=>{
    await useTextCommands();await commands.fill(policyText);await preview.click();await expect(dialog.getByRole('columnheader',{name:'Effect',exact:true})).toBeVisible();await expect(dialog.getByRole('button',{name:'Confirm synthetic policy',exact:true})).toBeDisabled();assert.equal((await state()).policyVersion,'1');active.evidencePath=await capture(page,width,'policy-diff');await dialog.getByRole('button',{name:'Discard draft · keep current policy',exact:true}).click();await expect(dialog).toHaveCount(0);assert.equal((await state()).policyVersion,'1');
   });
   await check(width,'policy-confirm-version',async()=>{
    // The text typed in policy-discard must have survived that review dialog closing; it is not typed again here.
    await useTextCommands();await expect(commands).toHaveValue(policyText);await preview.click();await dialog.getByRole('checkbox').check();const response=page.waitForResponse(r=>r.url().endsWith('/confirm')&&r.request().method()==='POST');await dialog.getByRole('button',{name:'Confirm synthetic policy',exact:true}).click();assert.equal((await response).status(),200);await expect(dialog).toHaveCount(0);await expect(banner.getByText('Policy v2',{exact:true})).toBeVisible();const current=await state();assert.equal(current.strategy.targetRiskWeightBps,2000);assert.equal(current.policy.maxBuyPerTradeQuoteRaw,'1000000');assert.equal(current.policy.minTradeIntervalSec,300);
   });
   await check(width,'scheduled-rebalance-hold',async()=>{
    await startButton.click();await expect(latestPanel.getByRole('heading',{name:'REBALANCE',exact:true})).toBeVisible();assert.equal((await state()).balances.riskRaw,'1000000000000000000');
    // Running: the bar says so and Start is gone (absent, not disabled). The decision strip offers its evidence.
    await expect(banner.getByText('RUNNING',{exact:true})).toBeVisible();await expect(startButton).toHaveCount(0);await expect(latestPanel.getByRole('button',{name:'Inspect decision',exact:true})).toBeVisible();
    // Let the REAL ten-second server scheduler produce HOLD, not a UI timer or fake response.
    await expect(latestPanel.getByRole('heading',{name:'HOLD',exact:true})).toBeVisible({timeout:25000});const current=await state();assert.equal(current.running,true);assert.equal(current.decisions.at(-1).type,'HOLD');assert.ok(current.decisions.every(event=>event.txHash===null));
    // The next real tick repeats the same HOLD (cooldown), and the feed merges consecutive identical HOLDs into one "HOLD ×N" row instead of one row per tick.
    const merged=page.getByText(/HOLD\s*[×x]\s*(?:[2-9]|\d{2,})/);await expect(merged.first()).toBeVisible({timeout:25000});
    // Filter chips: Rebalances leaves no merged HOLD row, All brings it back.
    const filters=page.getByRole('group',{name:'Filter activity'}),rebalances=filters.getByRole('button',{name:/^Rebalances\b/});await rebalances.click();await expect(rebalances).toHaveAttribute('aria-pressed','true');await expect(merged).toHaveCount(0);
    await filters.getByRole('button',{name:/^All\b/}).click();await expect(merged.first()).toBeVisible();active.evidencePath=await capture(page,width,'hold');
   });
   await check(width,'reduce-only-before-exit',async()=>{
    const before=await state();const response=page.waitForResponse(r=>r.url().endsWith('/control')&&r.request().postDataJSON()?.action==='REDUCE_ONLY');await page.getByRole('button',{name:'Stop new exposure',exact:true}).click();const reduced=await (await response).json();assert.equal(reduced.status,'REDUCE_ONLY');assert.equal(reduced.decisions.at(-1).type,'REDUCE_ONLY');assert.equal(reduced.balances.riskRaw,before.balances.riskRaw);
    await expect(banner.getByText('REDUCE ONLY',{exact:true})).toBeVisible();await expect(page.getByRole('button',{name:'Stop new exposure',exact:true})).toHaveCount(0);await expect(startButton).toHaveCount(0);await expect.poll(async()=>BigInt((await state()).balances.riskRaw),{timeout:25000}).toBe(0n);const after=await state();assert.equal(after.budgets.sessionGrossBuyQuoteRaw,before.budgets.sessionGrossBuyQuoteRaw);const modeIndex=after.decisions.findIndex(e=>e.type==='REDUCE_ONLY');const exitIndex=after.decisions.findIndex((e,i)=>i>modeIndex&&e.type==='SIMULATED_FILL');assert.ok(exitIndex>modeIndex);
   });
   await check(width,'pause',async()=>{
    await page.getByRole('button',{name:'Pause session',exact:true}).click();await expect(banner.getByText('PAUSED',{exact:true})).toBeVisible();await expect(startButton).toHaveCount(0);await expect(banner.getByRole('button',{name:'Create a fresh sandbox',exact:true})).toBeVisible();assert.equal((await state()).running,false);active.evidencePath=await capture(page,width,'paused');
   });
   await check(width,'withdraw',async()=>{
    // Session options is collapsed by default: the close button is out of reach until its summary is opened. Closing asks through the browser's own confirm().
    const closeSession=page.getByRole('button',{name:'Close & return synthetic balances',exact:true});await expect(closeSession).toBeHidden();await page.locator('summary',{hasText:'Session options'}).click();
    let dialogType=null;page.once('dialog',d=>{dialogType=d.type();return d.accept();});await closeSession.click();await expect(banner.getByText('CLOSED',{exact:true})).toBeVisible();assert.equal(dialogType,'confirm');await expect(banner.getByRole('button',{name:'Create a fresh sandbox',exact:true})).toBeVisible();const closed=await state();assert.equal(closed.balances.quoteRaw,'0');assert.equal(closed.balances.riskRaw,'0');assert.equal(closed.accounting.tradingPnl,'0');assert.equal(closed.accounting.estimatedNetPnl,null);
   });
   await check(width,'evidence-download',async()=>{
    const downloadPromise=page.waitForEvent('download');await page.getByRole('button',{name:'Export session evidence',exact:true}).click();const download=await downloadPromise;assert.equal(download.suggestedFilename(),`basis-${auth.id}-SIMULATION.json`);const file=join(output,`${width}-SIMULATION-evidence.json`);await download.saveAs(file);const evidence=JSON.parse(await readFile(file,'utf8'));assert.equal(evidence.schemaVersion,'hsk-evidence-envelope/1');assert.equal(evidence.data.dataMode,'SIMULATION');assert.equal(evidence.data.state.sessionId,auth.id);assert.deepEqual(evidence.data.realTransactionHashes,[]);assert.equal(evidence.algorithm,'RFC8785-SHA256');assert.equal(evidence.sha256,createHash('sha256').update(canonicalize(evidence.data)).digest('hex'));active.evidencePath=file;
   });
   await check(width,'viewport-console',async()=>{
    assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth),true,'Whole-page horizontal overflow');assert.equal(await page.locator('vite-error-overlay').count(),0);assert.deepEqual(pageErrors,[]);
    const unexpected=consoleLog.filter(item=>item.type==='error'&&!item.expectedNetworkFault);assert.deepEqual(unexpected,[],'Unexpected browser console errors');active.evidencePath=await capture(page,width,'closed');
   });
  }finally{await writeFile(join(output,`${width}-browser-log.json`),JSON.stringify({consoleLog,pageErrors},null,2));await context.close();}
 }
 report.status='PASS';report.completedAt=new Date().toISOString();
}catch(error){report.status=browserStarted?'FAIL':'BLOCKED';report.blocker=error instanceof Error?error.message:String(error);if(active){active.status='FAIL';active.observed=report.blocker;}console.error(`${report.status}: ${report.blocker}`);process.exitCode=1;
}finally{
 if(browser)await browser.close();if(server){server.kill('SIGTERM');await Promise.race([new Promise(resolve=>server.once('exit',resolve)),delay(3000)]);if(server.exitCode===null)server.kill('SIGKILL');}
 if(browserStarted)await writeFile(join(output,'server.log'),serverOutput);await saveReport();console.log(`Result: ${report.status}; report ${join(output,'acceptance.json')}`);
}

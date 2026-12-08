import {createInterface} from 'node:readline/promises';
import {twoTabRetry} from './wave1-two-tabs.mjs';

export const withTabs=process.env.WAVE1_TWO_TAB_BRIDGE==='1'||!!process.env.WAVE1_BROWSER_DRIVER;

export async function browserRun(scenario) {
  if(process.env.WAVE1_TWO_TAB_BRIDGE!=='1') return twoTabRetry(scenario);
  const control=createInterface({input:process.stdin,terminal:false});
  try {
    const answer=control.question('',{signal:AbortSignal.timeout(90000)});
    console.log('QA_TWO_TABS '+JSON.stringify(scenario));
    return JSON.parse(await answer);
  } finally {control.close();}
}

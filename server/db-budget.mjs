import {createHmac,randomBytes} from 'node:crypto'
const blocked=new Map()
export async function reserveDB(scope,reads=0,writes=0,deletes=0){
 const key=process.env.RESERVATION_BUDGET_SECRET?.trim()
 if(scope!=='reserve'||key?.length!==64||![reads,writes,deletes].every(x=>Number.isSafeInteger(x)&&x>=0&&x<=30000)||reads+writes+deletes<1)return false
 const t=Date.now()
 const cost=[scope,reads,writes,deletes].join('|')
 if(t<(blocked.get(cost)||0))return false
 const payload='db1|'+cost+'|'+t+'|'+randomBytes(16).toString('hex')
 const sign=s=>createHmac('sha256',key).update(s).digest('hex')
 try{
  const r=await fetch('https://learncompass2.vercel.app/api/db-budget',{method:'POST',redirect:'error',cache:'no-store',signal:AbortSignal.timeout(10000),headers:{'content-type':'text/plain','x-budget-signature':sign(payload)},body:payload})
  if(r.status===429){if(blocked.size<200)blocked.set(cost,t+300000);return false}
  return r.status===200&&(await r.json()).receipt===sign('ok|'+payload)&&Date.now()-t<15000
 }catch{return false}
}

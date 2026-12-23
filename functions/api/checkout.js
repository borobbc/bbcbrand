import {load, json, adminIds, tg, orderText, orderKeyboard, isPaid} from '../../lib/common.js';

const base='https://api.monobank.ua/api/merchant/invoice/';
const validity=3600;

async function mono(env,path,body){
  const response=await fetch(base+path,{
    method:body?'POST':'GET',redirect:'error',
    headers:{'X-Token':env.MONO_TOKEN,'Content-Type':'application/json'},
    body:body?JSON.stringify(body):undefined,signal:AbortSignal.timeout(12000)
  });
  if(!response.ok){
    const error=new Error('Payment service unavailable');
    error.rejected=[400,401,403,404,405,429].includes(response.status);
    throw error;
  }
  return response.json();
}
function due(o){
  return Math.round(Number(o.pay_mode==='full'?o.pay_amount:o.prepay)*100);
}
async function notify(env,text,order){
  await Promise.all(adminIds(env).map(chat_id=>tg(env,'sendMessage',{
    chat_id,text,parse_mode:'HTML',...(order?{reply_markup:orderKeyboard(order)}:{})
  })));
}
// The callback is only a signal. Confirm the amount and status directly with mono.
async function reconcile(env,row){
  const status=await mono(env,'status?invoiceId='+encodeURIComponent(row.invoice));
  if(status.invoiceId!==row.invoice||status.reference!==row.ref||
    status.ccy!==980||status.amount!==row.amount)throw Error('Mismatched invoice');
  if(status.status!=='success')return status.status;
  if(status.finalAmount!=null&&status.finalAmount!==row.amount)throw Error('Incorrect total');
  for(let attempt=0;attempt<5;attempt++){
    const previous=await env.DB.prepare("SELECT v FROM kv WHERE k='state'").first();
    const state=JSON.parse(previous.v);
    const order=state.orders.find(o=>o.id===row.id&&o.token===row.token);
    if(order?.monoInvoice===row.invoice)return 'success';
    if(!order||isPaid(order)||order.status!=='new'||due(order)!==row.amount){
      const claim=await env.DB.prepare('UPDATE mono_invoices SET review=1 WHERE ref=? AND review=0').bind(row.ref).run();
      if(claim.meta.changes)await notify(env,'⚠️ mono · '+row.id+' · получено '+row.amount/100+' ₴. Проверь статус заказа вручную.');
      return 'review';
    }
    Object.assign(order,{status:'paid',pay:'ok',paid_at:Date.now(),monoInvoice:row.invoice});
    const result=await env.DB.prepare("UPDATE kv SET v=? WHERE k='state' AND v=?")
      .bind(JSON.stringify(state),previous.v).run();
    if(result.meta.changes){
      await notify(env,'✅ mono · '+row.amount/100+' ₴\n\n'+orderText(order),order);
      return 'success';
    }
  }
  throw Error('Concurrent change');
}
async function handle({request,env}){
  if(!env.MONO_TOKEN)return json({error:'offline'},503);
  const url=new URL(request.url);
  const db=env.DB;
  await db.prepare(`CREATE TABLE IF NOT EXISTS mono_invoices (
    id TEXT, token TEXT, ref TEXT UNIQUE, amount INTEGER, invoice TEXT UNIQUE,
    page TEXT, created INTEGER, review INTEGER DEFAULT 0, PRIMARY KEY(id,token))`).run();
  if(url.searchParams.has('notify')){
    const row=await db.prepare('SELECT * FROM mono_invoices WHERE ref=?').bind(url.searchParams.get('notify')).first();
    if(!row)return json({},404);
    if(!row.invoice)return json({},503);
    await reconcile(env,row);
    return json({ok:true});
  }
  if(!request.headers.get('content-type')?.startsWith('application/json'))return json({},415);
  const data=await request.json().catch(()=>null);
  if(!data?.token||!data.id)return json({},400);
  const state=await load(env);
  const o=state.orders.find(item=>item.id===data.id&&item.token===data.token);
  if(!o||!o.online)return json({},404);
  if(isPaid(o))return json({paid:true});
  const amount=due(o);
  if(!Number.isSafeInteger(amount)||amount<1||o.status!=='new'||o.pay==='review')return json({},409);
  const old=await db.prepare('SELECT * FROM mono_invoices WHERE id=? AND token=?').bind(o.id,o.token).first();
  if(old){
    if(old.amount!==amount)return json({},409);
    if(old.invoice){
      const current=await reconcile(env,old);
      if(current==='success')return json({paid:true});
      if(current==='created'||current==='processing')return json({url:old.page});
      if(current!=='expired')return json({error:'review'},409);
    }else if(Date.now()-old.created<(validity+120)*1000)return json({error:'pending'},409);
    await db.prepare('DELETE FROM mono_invoices WHERE ref=?').bind(old.ref).run();
  }
  const ref=crypto.randomUUID();
  const lock=await db.prepare('INSERT OR IGNORE INTO mono_invoices(id,token,ref,amount,created) VALUES (?,?,?,?,?)')
    .bind(o.id,o.token,ref,amount,Date.now()).run();
  if(!lock.meta.changes)return json({error:'pending'},409);
  const origin=new URL(env.SHOP_URL||'https://bbcbrand.pages.dev').origin;
  let receipt;
  try{
    receipt=await mono(env,'create',{
      amount,ccy:980,validity,
      merchantPaymInfo:{reference:ref,destination:'BBC BRAND · '+o.id},
      redirectUrl:origin+'/#orders',webHookUrl:origin+'/api/checkout?notify='+ref
    });
  }catch(error){
    // Only a definite rejection allows a fresh invoice immediately.
    if(error.rejected)await db.prepare('DELETE FROM mono_invoices WHERE ref=? AND invoice IS NULL').bind(ref).run();
    throw error;
  }
  const page=new URL(receipt.pageUrl);
  const allowed=['pay.mbnk.biz','pay.monobank.ua','pay.mono.ua'];
  if(!receipt.invoiceId||page.protocol!=='https:'||!allowed.includes(page.host))throw Error('Invalid payment URL');
  await db.prepare('UPDATE mono_invoices SET invoice=?,page=? WHERE ref=?')
    .bind(receipt.invoiceId,page.href,ref).run();
  return json({url:page.href});
}
export async function onRequestPost(ctx){
  try{return await handle(ctx);}
  catch{return json({error:'unavailable'},503);}
}

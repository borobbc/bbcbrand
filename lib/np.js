const cache=new Map();
function shape(d){
  const code=Number(d.StatusCode);
  if(!code||code===3||!d.Status)return null;
  const phase=code===1?'label':[4,41,5,6].includes(code)?'moving':
    [7,8].includes(code)?'ready':[9,10,11].includes(code)?'received':'other';
  const city=[4,41].includes(code)?d.CitySender:[6,7,8,9,10,11].includes(code)?d.CityRecipient:null;
  return {phase,status:String(d.Status),city:city||'',eta:d.ScheduledDeliveryDate||'',actual:d.ActualDeliveryDate||'',checked:Date.now()};
}
export async function enrich(orders,env){
  const pending=new Set(), group=orders.filter(o=>o.status==='sent'&&/^\d{14}$/.test(o.ttn));
  for(const o of group){
    const hit=cache.get(o.ttn);
    if(!hit||Date.now()-hit.checked>45000)pending.add(o.ttn);
  }
  if(pending.size)try{
    const response=await fetch('https://api.novaposhta.ua/v2.0/json/',{
      method:'POST',signal:AbortSignal.timeout(4500),headers:{'Content-Type':'application/json'},
      body:JSON.stringify({apiKey:env.NP_API_KEY||'',modelName:'TrackingDocument',calledMethod:'getStatusDocuments',
        methodProperties:{Documents:Array.from(pending,DocumentNumber=>({DocumentNumber}))}})
    });
    if(response.ok){
      const data=await response.json();
      if(data.success)for(const d of data.data){
        const key=String(d.Number), value=shape(d);
        if(!pending.has(key)||!value)continue;
        if(cache.size>=500)cache.delete(cache.keys().next().value);
        cache.set(key,value);
      }
    }
  }catch{}
  for(const o of group){
    const hit=cache.get(o.ttn);
    if(hit&&Date.now()-hit.checked<45000)o.shipment=hit;
    else o.npUnavailable=true;
  }
}

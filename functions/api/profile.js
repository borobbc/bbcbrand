// BBC BRAND customer accounts. The email is a sign-in name only. It never grants access to guest orders.
import {load, isPaid, newToken} from '../../lib/common.js';
const enc=new TextEncoder();
const cookieName='__Host-bbc_member';
const lifetime=30*86400;
const hex=a=>Array.from(new Uint8Array(a),n=>n.toString(16).padStart(2,'0')).join('');
const digest=async s=>hex(await crypto.subtle.digest('SHA-256',enc.encode(s)));
function reply(data,status=200,token){
  const headers={'Content-Type':'application/json','Cache-Control':'private, no-store','Vary':'Cookie','X-Content-Type-Options':'nosniff'};
  if(token!==undefined)headers['Set-Cookie']=cookieName+'='+token+'; Path=/; Max-Age='+(token?lifetime:0)+'; HttpOnly; Secure; SameSite=Lax';
  return new Response(JSON.stringify(data),{status,headers});
}
const fail=(code,status=400)=>reply({error:code},status);
const normName=n=>typeof n==='string'?n.normalize('NFC').trim().replace(/\s+/g,' '):'';
const nameOk=n=>n.length>=1&&n.length<=32&&!/[<>\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/.test(n);
const avatarOk=a=>a===''||(typeof a==='string'&&a.length<=82000&&/^data:image\/jpeg;base64,\/9j\/[A-Za-z0-9+/]+={0,2}$/.test(a)&&a.length>128);
async function init(db){
  await db.batch([
    'CREATE TABLE IF NOT EXISTS members(id TEXT PRIMARY KEY, email TEXT UNIQUE NOT NULL, salt TEXT NOT NULL, verifier TEXT NOT NULL, nick TEXT NOT NULL, avatar TEXT NOT NULL DEFAULT \'\', pin TEXT NOT NULL DEFAULT \'\')',
    'CREATE TABLE IF NOT EXISTS member_sessions(hash TEXT PRIMARY KEY, uid TEXT NOT NULL, expires INTEGER NOT NULL)',
    'CREATE TABLE IF NOT EXISTS member_limits(k TEXT PRIMARY KEY, hits INTEGER NOT NULL, expires INTEGER NOT NULL)',
    'CREATE TABLE IF NOT EXISTS member_orders(oid TEXT PRIMARY KEY, uid TEXT NOT NULL, bought INTEGER NOT NULL DEFAULT 0)',
  ].map(q=>db.prepare(q)));
  await db.batch([
    'CREATE INDEX IF NOT EXISTS member_orders_by_uid ON member_orders(uid)',
    'CREATE INDEX IF NOT EXISTS member_sessions_by_uid ON member_sessions(uid)'
  ].map(q=>db.prepare(q)));
}
async function allowed(db,id,limit,seconds){
  const now=Date.now(),key=await digest(id+'/'+Math.floor(now/(seconds*1000)));
  const result=await db.prepare('INSERT INTO member_limits(k,hits,expires) VALUES(?,1,?) ON CONFLICT(k) DO UPDATE SET hits=hits+1 RETURNING hits')
     .bind(key,now+seconds*1000).first();
  return result.hits<=limit;
}
// The browser first applies PBKDF2-SHA256 (600k iterations) with the normalized login.
// Derive the stored verifier again with an independent random salt on the server.
async function verifyKey(secret,salt){
  const key=await crypto.subtle.importKey('raw',enc.encode(secret),'PBKDF2',false,['deriveBits']);
  return hex(await crypto.subtle.deriveBits({name:'PBKDF2',hash:'SHA-256',salt:enc.encode(salt),iterations:100000},key,256));
}
function equal(a,b){
  if(a.length!==b.length)return false;
  if(crypto.subtle.timingSafeEqual)return crypto.subtle.timingSafeEqual(enc.encode(a),enc.encode(b));
  let diff=0;for(let i=0;i<a.length;i++)diff|=a.charCodeAt(i)^b.charCodeAt(i);return diff===0;
}
async function summary(env,user,claim,requestedPin){
  const db=env.DB, uid=user.id;
  const {orders=[]}=await load(env);
  const inserts=[];
  if(Array.isArray(claim))for(const item of claim.slice(0,10)){
    const o=orders.find(x=>x.id===item?.id&&x.token&&x.token===item.t);
    if(o&&!o.member)inserts.push(db.prepare('INSERT OR IGNORE INTO member_orders(oid,uid) VALUES(?,?)').bind(o.id,uid));
  }
  if(inserts.length)await db.batch(inserts);
  const previous=(await db.prepare('SELECT oid,bought FROM member_orders WHERE uid=?').bind(uid).all()).results;
  const ledger=new Map(previous.map(r=>[r.oid,r.bought]));
  const mine=orders.filter(o=>o.token&&(o.member?o.member===uid:ledger.has(o.id))).reverse();
  const changes=[];
  for(const o of mine){
    const bought=Number(o.status!=='cancel'&&o.pay!=='bad'&&isPaid(o));
    if(ledger.get(o.id)===bought)continue;
    changes.push(db.prepare('INSERT INTO member_orders(oid,uid,bought) VALUES(?,?,?) ON CONFLICT(oid) DO UPDATE SET bought=excluded.bought WHERE uid=excluded.uid').bind(o.id,uid,bought));
    ledger.set(o.id,bought);
  }
  for(let i=0;i<changes.length;i+=40)await db.batch(changes.slice(i,i+40));
  const keys=mine.slice(0,10);
  if(typeof requestedPin==='string'){
    if(requestedPin&&!keys.some(o=>o.id===requestedPin&&o.status!=='cancel'))return null;
    await db.prepare('UPDATE members SET pin=? WHERE id=?').bind(requestedPin,uid).run();
    user.pin=requestedPin;
  }
  const pin=keys.find(o=>o.id===user.pin&&o.status!=='cancel')?.id||'';
  return {id:uid,email:user.email,nick:user.nick,avatar:user.avatar,pin,purchases:[...ledger.values()].reduce((a,b)=>a+b,0),
    orders:keys.map(o=>({id:o.id,t:o.token}))};
}
export async function onRequest({request,env}){
  const db=env.DB;
  const get=request.method==='GET';
  if(!get&&request.method!=='POST')return fail('method',405);
  if(!get&&(request.headers.get('Origin')!==new URL(request.url).origin||request.headers.get('content-type')?.split(';')[0]!=='application/json'))return fail('origin',403);
  const token=request.headers.get('Cookie')?.match(/(?:^|;\s*)__Host-bbc_member=([a-zA-Z0-9]{48})(?:;|$)/)?.[1];
  if(get&&!token)return reply({member:null});
  try{
    let body={};
    if(!get){
      if(Number(request.headers.get('content-length'))>86000)return fail('size',413);
      const raw=await request.text();
      if(raw.length>86000)return fail('size',413);
      try{body=JSON.parse(raw)}catch{return fail('input')}
      if(!body||typeof body!=='object')return fail('input');
    }
    const action=get?'me':body.action;
    const sessionHash=token?await digest(token):'';
    if(action==='register'||action==='login'){
      const email=typeof body.email==='string'?body.email.trim().toLowerCase():'';
      const nick=normName(body.nick)||'Onyx';
      if(!/^[^\s@]{1,64}@[^\s@]+\.[^\s@]+$/.test(email)||email.length>254||typeof body.secret!=='string'||!/^[a-f0-9]{64}$/.test(body.secret))return fail('input');
      if(action==='register'&&!nameOk(nick))return fail('nick');
      await init(db);
      const ip=request.headers.get('CF-Connecting-IP')||'local';
      if(!await allowed(db,'ip/'+ip,30,600)||!await allowed(db,'email/'+email,10,600))return fail('limit',429);
      let user;
      if(action==='register'){
        if(!await allowed(db,'signup/'+ip,6,3600))return fail('limit',429);
        const salt=newToken(32), id=crypto.randomUUID();
        const result=await db.prepare('INSERT OR IGNORE INTO members(id,email,salt,verifier,nick) VALUES(?,?,?,?,?)')
          .bind(id,email,salt,await verifyKey(body.secret,salt),nick).run();
        if(!result.meta.changes)return fail('taken',409);
        user={id,email,nick,avatar:'',pin:''};
      }else{
        user=await db.prepare('SELECT * FROM members WHERE email=?').bind(email).first();
        const candidate=await verifyKey(body.secret,user?.salt||newToken(32));
        if(!user||!equal(candidate,user.verifier))return fail('login',401);
      }
      const next=newToken(48), now=Date.now();
      const member=await summary(env,user);
      await db.batch([
        db.prepare('DELETE FROM member_sessions WHERE expires<=? OR hash=?').bind(now,sessionHash),
        db.prepare('DELETE FROM member_limits WHERE expires<=?').bind(now),
        db.prepare('INSERT INTO member_sessions(hash,uid,expires) VALUES(?,?,?)').bind(await digest(next),user.id,now+lifetime*1000)
      ]);
      return reply({member},200,next);
    }
    if(action==='logout'){
      if(sessionHash)await db.prepare('DELETE FROM member_sessions WHERE hash=?').bind(sessionHash).run();
      return reply({member:null},200,'');
    }
    const user=token?await db.prepare('SELECT m.id,m.email,m.nick,m.avatar,m.pin FROM members m JOIN member_sessions s ON s.uid=m.id WHERE s.hash=? AND s.expires>?').bind(sessionHash,Date.now()).first():null;
    if(!user)return get?reply({member:null},200,''):fail('session',401);
    if(!get&&body.uid!==user.id)return fail('session',401);
    if(action==='save'){
      const nick=normName(body.nick);
      if(!nameOk(nick))return fail('nick');
      if(!avatarOk(body.avatar))return fail('avatar');
      await db.prepare('UPDATE members SET nick=?,avatar=? WHERE id=?').bind(nick,body.avatar,user.id).run();
      user.nick=nick;user.avatar=body.avatar;
    }else if(!['me','claim','pin'].includes(action))return fail('input');
    const member=await summary(env,user,action==='claim'?body.orders:null,action==='pin'?body.pin:undefined);
    return member?reply({member}):fail('pin');
  }catch(e){return fail('service',503)}
}

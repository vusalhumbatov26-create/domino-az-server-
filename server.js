 'use strict';
const http=require('node:http'),crypto=require('node:crypto');
const users=new Map(),rooms=new Map(),waiting=new Map();
const ttl=25000;
const rates=new Map();
let globalWindow=0,globalCount=0;
const emojis=new Set(['😀','😂','👍','👏','😎','😮','😢','😴','😡','❤️','🤝','🔥','👊']);
const stakes=new Set([250,500,1000,2500,5000,10000]);

function allow(key,limit,ms=60000){
 const t=Date.now();
 let r=rates.get(key);
 if(!r||t-r.t>=ms){
 if(!r&&rates.size>=20000)return false;
 r={t,n:0};
 rates.set(key,r);
 }
 return ++r.n<=limit;
}

setInterval(()=>{
 const t=Date.now();
 for(const [k,r] of rates)
 if(t-r.t>=60000)rates.delete(k);
},30000).unref();

const hashToken=t=>crypto.createHash('sha256').update(t).digest();
const safeInt=(n,min,max)=>Number.isSafeInteger(n)&&n>=min&&n<=max;

function gameMessage(raw,i,u,r){
 let m;
 try{m=JSON.parse(raw)}catch{return false}
 if(!m||typeof m!=='object'||Array.isArray(m))return false;
 switch(m.type){
 case 'stake104':
 return m.stake===r.stake&&safeInt(m.balance,m.stake,Number.MAX_SAFE_INTEGER);
 case 'hello':
 return m.profile?.id===u.id;
 case 'chat':
 return emojis.has(m.text);
 case 'friend':
 return ['request','accept'].includes(m.action);
 case 'state':
 return i===0&&m.state&&typeof m.state==='object'&&m.state.n===2&&m.state.mode===r.mode&&m.state.goal===r.goal&&safeInt(m.state.turn,0,1)&&safeInt(m.state.netRev,0,Number.MAX_SAFE_INTEGER)&&Array.isArray(m.state.chain)&&m.state.chain.length<=28&&Array.isArray(m.state.stock)&&m.state.stock.length<=28&&Array.isArray(m.state.hands)&&m.state.hands.length===2&&m.state.hands.every(h=>Array.isArray(h)&&h.length<=28);
 case 'action':
 return i===1&&safeInt(m.rev,0,Number.MAX_SAFE_INTEGER)&&(m.action==='pass'||(m.action==='draw'&&safeInt(m.i,0,27))||(m.action==='put'&&safeInt(m.i,0,27)&&['L','R'].includes(m.side)));
 default:return false;
 }
}

const now=()=>Date.now();
const valid=id=>typeof id==='string'&&/^[a-z0-9-]{10,80}$/.test(id);
const modes=['draw','write','block'];
const clean=(s,n)=>String(s??'').trim().slice(0,n);

function card(p={}){
 if(!p||typeof p!=='object'||Array.isArray(p))p={};
 return {
 name:clean(p.name,22)||'Oyunçu',
 avatar:Math.min(7,Math.max(0,Math.trunc(Number(p.avatar)||0))),
 bio:clean(p.bio,80),
 country:clean(p.country,30),
 photo:''
 };
}

function leave(u){
 waiting.delete(u.id);
 if(u.room){
 let r=rooms.get(u.room);
 if(r&&!r.closed){
 r.closed=true;
 r.closedAt=now();
 r.closedBy=u.id;
 }
 u.room=null;
 }
}

function prune(){
 for(const u of users.values())
 if(now()-u.seen>ttl&&(u.room||waiting.has(u.id)))leave(u);
 for(const [id,r] of rooms)
 if(r.closed&&now()-r.closedAt>60000)rooms.delete(id);
}

function match(u,mode,goal,stake){
 if(u.room){
 const r=rooms.get(u.room);
 if(r&&!r.closed)return;
 u.room=null;
 }
 waiting.set(u.id,{mode,goal,stake});
 for(const [id,w] of waiting){
 if(id===u.id||w.mode!==mode||w.goal!==goal||w.stake!==stake)continue;
 const v=users.get(id);
 if(!v||isBanned(v.id)||v.room||now()-v.seen>ttl)continue;
 const r={
 id:crypto.randomUUID(),
 players:[v.id,u.id],
 mode,goal,stake,
 closed:false,
 mail:[[],[]],seq:[0,0]
 };
 rooms.set(r.id,r);
 adminStats.matches++;
 v.room=u.room=r.id;
 waiting.delete(v.id);
 waiting.delete(u.id);
 break;
 }
}

function push(q,m){
 if(q.length>=500)throw Error('queue full');
 q.push(m);
}

function answer(res,status,obj){
 res.writeHead(status,{
 'content-type':'application/json; charset=utf-8',
 'access-control-allow-origin':'*',
 'access-control-allow-methods':'POST, GET, OPTIONS',
 'access-control-allow-headers':'Content-Type',
 'cache-control':'no-store',
 'x-content-type-options':'nosniff',
 'referrer-policy':'no-referrer'
 });
 res.end(JSON.stringify(obj));
}


// Owner-only management; credentials are configured in Render, not in the APK.
const adminBans=new Map(),adminSessions=new Map(),adminAttempts=new Map();
let adminNews=null,adminAudit=[],adminStats={matches:0},dbPool=null,dbWrites=Promise.resolve();
function isBanned(id){if(!adminBans.has(id))return false;const until=adminBans.get(id);if(until!==0&&until<=now()){adminBans.delete(id);return false}return true}
function adminRecord(u){return u.control||(u.control={vip:false,adjustments:[],balance:null,capable:false})}
function recordAudit(action,id,detail){adminAudit.unshift({time:now(),action,id,detail});if(adminAudit.length>50)adminAudit.length=50}
function dbSnapshot(){return {version:1,users:[...users.values()].map(u=>({id:u.id,tokenHash:u.tokenHash.toString('hex'),profile:u.profile,control:adminRecord(u)})),bans:[...adminBans.entries()],news:adminNews,audit:adminAudit,stats:adminStats,lastOtpStep}}
function persistState(){if(!dbPool)return Promise.resolve();const json=JSON.stringify(dbSnapshot());const write=dbWrites.then(()=>dbPool.query('INSERT INTO domino_state (id,data) VALUES (1,$1::jsonb) ON CONFLICT (id) DO UPDATE SET data=EXCLUDED.data',[json]));dbWrites=write.catch(()=>{});return write.catch(e=>{console.error('Domino database write failed');server.close();setTimeout(()=>process.exit(1),300).unref();throw e})}
async function restoreState(){if(!process.env.DATABASE_URL)return;const {Pool}=require('pg');dbPool=new Pool({connectionString:process.env.DATABASE_URL,max:3,connectionTimeoutMillis:10000});dbPool.on('error',()=>console.error('Domino database connection error'));await dbPool.query('CREATE TABLE IF NOT EXISTS domino_state (id integer PRIMARY KEY, data jsonb NOT NULL)');const result=await dbPool.query('SELECT data FROM domino_state WHERE id=1');const d=result.rows[0]?.data;if(!d)return;if(d.version!==1||!Array.isArray(d.users))throw Error('invalid database state');for(const u of d.users){if(!valid(u.id)||!/^[a-f0-9]{64}$/.test(u.tokenHash))throw Error('invalid stored identity');users.set(u.id,{id:u.id,tokenHash:Buffer.from(u.tokenHash,'hex'),profile:card(u.profile),seen:0,room:null,social:[],socialSeq:0,control:u.control})}for(const [id,until] of d.bans||[])if(valid(id)&&safeInt(until,0,Number.MAX_SAFE_INTEGER))adminBans.set(id,until);adminNews=d.news||null;adminAudit=Array.isArray(d.audit)?d.audit.slice(0,50):[];adminStats={matches:safeInt(d.stats?.matches,0,Number.MAX_SAFE_INTEGER)?d.stats.matches:0};if(Number.isSafeInteger(d.lastOtpStep))lastOtpStep=d.lastOtpStep}
function adminFields(id,csrf){return '<input type="hidden" name="csrf" value="'+adminEscape(csrf)+'"><input type="hidden" name="id" value="'+adminEscape(id)+'">'}
function adminControls(u,csrf){const a=adminRecord(u),id=u.id;let s='<p>Xal: '+(a.balance===null?'Məlum deyil':adminEscape(a.balance))+' · '+(a.capable?'Yeni tətbiq':'Köhnə tətbiq / sinxronlaşdırılmayıb')+' · Gözləyən xal əmri: '+a.adjustments.length+'</p><small>Xal telefonun bildirdiyi balansdır; ödəniş balansı deyil.</small>';s+='<form method="post" action="/admin/action">'+adminFields(id,csrf)+'<label>Xal əlavə et / çıxart<input name="delta" type="number" min="-100000000" max="100000000" placeholder="Məsələn, 5000 və ya -500" required></label><button name="action" value="points">Xalı dəyiş</button></form>';s+='<p>VIP: '+(a.vip?'Aktiv':'Deaktiv')+'</p>'+adminForm(id,a.vip?'vip_off':'vip_on',csrf,a.vip?'VIP-i ləğv et':'VIP ver');if(isBanned(id)){const until=adminBans.get(id);s+='<p>Blok: '+(until===0?'Daimi':adminEscape(new Date(until).toLocaleString('az-AZ',{timeZone:'Asia/Baku'})))+'</p>'+adminForm(id,'unban',csrf,'Bloku aç')}else{s+='<form method="post" action="/admin/action">'+adminFields(id,csrf)+'<label>Blok müddəti (saat; 0 = daimi)<input name="hours" type="number" min="0" max="8760" value="24" required></label><button name="action" value="ban">Blokla</button></form>'}return s}

const adminOrigin='https://domino-az-server.onrender.com';
const adminPassword=process.env.ADMIN_PASSWORD||'';
const adminSalt=crypto.randomBytes(32);
const adminDigest=adminPassword.length>=16&&adminPassword.length<=256?crypto.scryptSync(adminPassword,adminSalt,32):null;
const adminOtpRaw=(process.env.ADMIN_TOTP_SECRET||'').toUpperCase().replace(/[\s=]/g,'');
function adminDecode32(s){if(!/^[A-Z2-7]{32,128}$/.test(s))return null;let n=0,bits=0,a=[];for(const c of s){n=(n<<5)|'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'.indexOf(c);bits+=5;if(bits>=8){bits-=8;a.push((n>>bits)&255)}}return Buffer.from(a)}
const adminOtpKey=adminOtpRaw?adminDecode32(adminOtpRaw):null;
let lastOtpStep=-1;
function adminOtpStep(code){if(!adminOtpRaw)return 0;if(!adminOtpKey||!/^\d{6}$/.test(code))return -1;const t=Math.floor(Date.now()/30000);for(let i=t-1;i<=t+1;i++){if(i<=lastOtpStep)continue;const b=Buffer.alloc(8);b.writeBigUInt64BE(BigInt(i));const mac=crypto.createHmac('sha1',adminOtpKey).update(b).digest(),o=mac[mac.length-1]&15;const k=String((mac.readUInt32BE(o)&0x7fffffff)%1000000).padStart(6,'0');if(crypto.timingSafeEqual(Buffer.from(k),Buffer.from(code)))return i}return -1}
function adminEscape(s){return String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]))}
function adminSend(res,status,body,headers={}){res.writeHead(status,{'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store','X-Content-Type-Options':'nosniff','X-Frame-Options':'DENY','Referrer-Policy':'same-origin','Content-Security-Policy':"default-src 'none'; style-src 'unsafe-inline'; script-src 'sha256-8x8NvIMzdCbQJmG9vwP5DS+DUlCq1YIG3VXiIRPRofA='; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",...headers});res.end(body)}
function adminPage(content){return '<!doctype html><html lang="az"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Domino — İdarəetmə</title><style>body{font:16px system-ui;background:#111d20;color:#fff2d4;max-width:760px;margin:24px auto;padding:0 16px}h1,h2{color:#ffd57e}section{background:#1b2c30;border:1px solid #846c3b;border-radius:12px;padding:16px;margin:12px 0}label{display:block;margin:8px 0}input,button{font:inherit;padding:10px;border-radius:7px;max-width:100%;box-sizing:border-box}input{width:100%;background:#102023;color:white;border:1px solid #ac975e}button{background:#e9c674;color:#21170a;border:0;font-weight:bold;margin:6px 0}small{display:block;overflow-wrap:anywhere;color:#c5d1d2}form{margin:0}</style><h1>DOMİNO AZ CLUB · ADMIN</h1>'+content+'</html>'}
function adminLogin(msg=''){return adminPage('<section><p>'+adminEscape(msg)+'</p><form method="post" action="/admin/login"><label>Şəxsi admin şifrəsi<input id="admin-password" name="password" type="password" autocomplete="current-password" required maxlength="256"></label>'+(adminOtpRaw?'<label>Təsdiq kodu<input name="otp" inputmode="numeric" autocomplete="one-time-code" maxlength="6" required></label>':'')+"<label><input id=\"show-admin-password\" type=\"checkbox\" style=\"width:auto; margin-right:8px\">Şifrəni göstər</label><button>Giriş</button></form></section><script>document.getElementById('show-admin-password').addEventListener('change',function(){document.getElementById('admin-password').type=this.checked?'text':'password';});</script>")}
function adminRate(key,max){const t=Date.now();let r=adminAttempts.get(key);if(!r||t-r.t>=900000){if(!r&&adminAttempts.size>=2000)return false;r={t,n:0};adminAttempts.set(key,r)}return ++r.n<=max}
function adminCookie(req){return /(?:^|;\s*)domino_admin=([a-f0-9]{64})(?:;|$)/.exec(req.headers.cookie||'')?.[1]||''}
function adminSession(req){const token=adminCookie(req),s=adminSessions.get(token);if(!s||s.until<Date.now()){adminSessions.delete(token);return null}return s}
function adminRedirect(res,cookie){adminSend(res,303,'',{Location:'/admin',...(cookie?{'Set-Cookie':cookie}:{})})}
function adminForm(id,action,csrf,label){return '<form method="post" action="/admin/action"><input type="hidden" name="csrf" value="'+csrf+'"><input type="hidden" name="id" value="'+adminEscape(id)+'"><button name="action" value="'+action+'">'+label+'</button></form>'}
async function adminBody(req){if(!/^application\/x-www-form-urlencoded(?:;|$)/i.test(req.headers['content-type']||''))throw Error('type');let parts=[],n=0;for await(const c of req){n+=c.length;if(n>4096)throw Error('size');parts.push(c)}return new URLSearchParams(Buffer.concat(parts).toString('utf8'))}
async function adminPanel(req,res){try{
 if(!adminDigest||(adminOtpRaw&&!adminOtpKey))return adminSend(res,503,adminPage('<section>Admin girişi hələ aktiv edilməyib.</section>'));
 const path=req.url.split('?')[0],method=req.method;
 if(method==='POST'&&req.headers.origin!==adminOrigin)return adminSend(res,403,'Forbidden');
 if(method==='POST'&&path==='/admin/login'){
  const ip=req.socket.remoteAddress||'unknown';
  if(!adminRate('login:'+ip,5)||!adminRate('global',30))return adminSend(res,429,adminLogin('Çox sayda giriş cəhdi. 15 dəqiqə sonra yenidən yoxla.'));
  const b=await adminBody(req),p=b.get('password')||'';
  if(p.length>256)return adminSend(res,403,adminLogin('Giriş məlumatları yanlışdır.'));
  const digest=await new Promise((resolve,reject)=>crypto.scrypt(p,adminSalt,32,(e,k)=>e?reject(e):resolve(k)));
  const step=adminOtpStep(b.get('otp')||'');
  if(!crypto.timingSafeEqual(digest,adminDigest)||step<0)return adminSend(res,403,adminLogin('Giriş məlumatları yanlışdır.'));
  if(adminOtpRaw){lastOtpStep=step;await persistState()}
  adminAttempts.delete('login:'+ip);adminSessions.clear();
  const t=crypto.randomBytes(32).toString('hex');adminSessions.set(t,{until:Date.now()+1800000,csrf:crypto.randomBytes(24).toString('hex')});
  return adminRedirect(res,'domino_admin='+t+'; Path=/admin; Secure; HttpOnly; SameSite=Strict; Max-Age=1800');
 }
 const s=adminSession(req);
 if(!s){if(method==='GET'&&path==='/admin')return adminSend(res,200,adminLogin());return adminSend(res,403,'Forbidden')}
 if(method==='POST'&&path==='/admin/action'){
  const b=await adminBody(req);if(b.get('csrf')!==s.csrf||adminSession(req)!==s)return adminSend(res,403,'Forbidden');
  const action=b.get('action'),id=b.get('id');
  if(action==='logout'){adminSessions.delete(adminCookie(req));return adminRedirect(res,'domino_admin=; Path=/admin; Secure; HttpOnly; SameSite=Strict; Max-Age=0')}
  if(action==='announce'){const message=clean(b.get('message'),500);if(!message)return adminSend(res,400,adminPage('<section>Elan boş ola bilməz. <a href="/admin">Geri</a></section>'));adminNews={id:crypto.randomUUID(),text:message,time:now()};recordAudit(action,'',message)}
  else if(action==='clear_news'){adminNews=null;recordAudit(action,'','')}
  else {if(!valid(id)||!users.has(id))return adminSend(res,400,'Invalid player');const u=users.get(id),a=adminRecord(u);
   if(action==='ban'){const hours=Number(b.get('hours'));if(!safeInt(hours,0,8760))return adminSend(res,400,'Invalid duration');adminBans.set(id,hours===0?0:now()+hours*3600000);leave(u);recordAudit(action,id,String(hours)+' saat')}
   else if(action==='unban'){adminBans.delete(id);recordAudit(action,id,'')}
   else if(action==='vip_on'||action==='vip_off'){a.vip=action==='vip_on';recordAudit(action,id,'')}
   else if(action==='points'){const delta=Number(b.get('delta'));if(!safeInt(delta,-100000000,100000000)||delta===0||a.adjustments.length>=100)return adminSend(res,400,adminPage('<section>Xal əmri etibarsızdır və ya gözləyən əmrlərin limiti dolub. <a href="/admin">Geri</a></section>'));a.adjustments.push({id:crypto.randomUUID(),delta});recordAudit(action,id,String(delta))}
   else return adminSend(res,400,'Invalid action');
  }
  await persistState();return adminRedirect(res);
 }
 if(method!=='GET'||path!=='/admin')return adminSend(res,404,'Not found');
 prune();const all=[...users.values()],online=all.filter(u=>!isBanned(u.id)&&now()-u.seen<=ttl).length,blockedCount=all.filter(u=>isBanned(u.id)).length,active=[...rooms.values()].filter(r=>!r.closed).length;
 const q=clean(new URL(req.url,adminOrigin).searchParams.get('q'),80).toLocaleLowerCase('az');
 const found=all.filter(u=>!q||u.id.includes(q)||u.profile.name.toLocaleLowerCase('az').includes(q));
 let body='<section><h2>İdarəetmə paneli</h2><p>Qeydiyyatda: '+all.length+' · Onlayn: '+online+' · Bloklanan: '+blockedCount+'</p><p>Aktiv masalar: '+active+' · Rəqib axtaran: '+waiting.size+' · Başlamış onlayn oyunlar: '+adminStats.matches+'</p><p>VIP: '+all.filter(u=>adminRecord(u).vip).length+' · Gözləyən xal əmrləri: '+all.reduce((n,u)=>n+adminRecord(u).adjustments.length,0)+'</p><small>Gəlir: real reklam və ödəniş sistemi hələ qoşulmayıb.</small><p>'+(dbPool?'PostgreSQL məlumat bazası aktivdir.':'Diqqət: daimi baza qoşulmayıb; server yenidən başlayanda məlumatlar itə bilər.')+'</p><p>İki mərhələli giriş: '+(adminOtpRaw?'Aktiv':'Hələ qoşulmayıb')+'</p><a style="color:#ffd57e" href="/admin">Yenilə</a>'+adminForm('','logout',s.csrf,'Çıxış')+'</section>';
 body+='<section><h2>Ümumi elan</h2><p>'+(adminNews?adminEscape(adminNews.text):'Aktiv elan yoxdur')+'</p><form method="post" action="/admin/action">'+adminFields('',s.csrf)+'<label>Oyunçulara mesaj<input name="message" maxlength="500" required></label><button name="action" value="announce">Elanı göndər</button></form>'+adminForm('','clear_news',s.csrf,'Elanı sil')+'<small>Elan yeni APK serverə qoşulanda görünür.</small></section>';
 body+='<h2>Oyunçular ('+found.length+')</h2><form method="get" action="/admin"><label>Ad və ya ID<input name="q" value="'+adminEscape(q)+'" maxlength="80"></label><button>Axtar</button></form>';
 if(!found.length)body+='<section>Oyunçu tapılmadı. Oyun tətbiqini internetə qoşub qeydiyyatdan keçirmək lazımdır.</section>';
 for(const u of found.slice(0,200)){const blocked=isBanned(u.id);body+='<section><b>'+adminEscape(u.profile.name)+'</b><small>'+adminEscape(u.id)+'</small><small>'+(blocked?'Bloklanıb':now()-u.seen<=ttl?'Onlayn':'Oflayn')+'</small>'+adminControls(u,s.csrf)+'</section>'}
 if(found.length>200)body+='<p>İlk 200 nəticə göstərilir. Konkret oyunçu üçün axtarış et.</p>';
 body+='<section><h2>Son idarəetmə əməliyyatları</h2>'+adminAudit.map(x=>'<small>'+adminEscape(new Date(x.time).toLocaleString('az-AZ',{timeZone:'Asia/Baku'}))+' · '+adminEscape(x.action)+' · '+adminEscape(x.id)+' · '+adminEscape(x.detail)+'</small>').join('')+'</section>';
 return adminSend(res,200,adminPage(body));
 }catch{return adminSend(res,400,'Invalid request')}}
setInterval(()=>{const t=Date.now();for(const [k,v] of adminAttempts)if(t-v.t>=900000)adminAttempts.delete(k);for(const [k,v] of adminSessions)if(v.until<t)adminSessions.delete(k)},60000).unref();

const server=http.createServer(async(req,res)=>{
 if(req.url==='/admin'||req.url.startsWith('/admin/')||req.url.startsWith('/admin?'))return adminPanel(req,res);
 if(req.method==='OPTIONS')return answer(res,204,{});
 if(req.method==='GET'&&req.url==='/health')
 return answer(res,200,{ok:true});
 if(req.method!=='POST'||req.url!=='/api')
 return answer(res,404,{error:'not found'});

 try{
 const t=now();
 if(t-globalWindow>=1000){
 globalWindow=t;
 globalCount=0;
 }
 if(++globalCount>500)
 return answer(res,429,{error:'busy'});

 if(!/^application\/json(?:;|$)/i.test(req.headers['content-type']||''))
 return answer(res,415,{error:'json required'});

 let chunks=[],bytes=0;
 for await(const c of req){
 bytes+=c.length;
 if(bytes>300000)return answer(res,413,{error:'too large'});
 chunks.push(c);
 }
 const b=JSON.parse(Buffer.concat(chunks).toString('utf8'));
 if(!b||typeof b!=='object'||Array.isArray(b))
 return answer(res,400,{error:'bad request'});
 prune();

 if(!valid(b.id)||typeof b.token!=='string'||!/^[a-f0-9]{64}$/.test(b.token))
 return answer(res,400,{error:'bad identity'});

 if(isBanned(b.id))return answer(res,403,{error:'account blocked'});
 const tokenHash=hashToken(b.token);
 if(!allow('t:'+tokenHash.toString('hex'),300))
 return answer(res,429,{error:'rate limit'});

 let u=users.get(b.id),dirty=false;

 if(!u){
 if(b.op!=='register')
 return answer(res,401,{error:'register first'});
 if(!allow('new',60))
 return answer(res,429,{error:'registration rate limit'});
 if(users.size>=10000)
 return answer(res,503,{error:'capacity'});

 u={
 id:b.id,tokenHash,
 profile:card(b.profile),
 seen:now(),room:null,
 social:[],socialSeq:0
 };
 users.set(u.id,u);dirty=true;
 }

 if(!crypto.timingSafeEqual(u.tokenHash,tokenHash))
 return answer(res,403,{error:'identity conflict'});

 u.seen=now();
 let out={ok:true};
 if(b.adminProtocol===1){const a=adminRecord(u);if(!a.capable){a.capable=true;dirty=true}if(safeInt(b.adminBalance,0,Number.MAX_SAFE_INTEGER)&&a.balance!==b.adminBalance){a.balance=b.adminBalance;dirty=true}if(Array.isArray(b.adminAck)&&b.adminAck.length<=128){const ack=new Set(b.adminAck.filter(x=>typeof x==='string'&&x.length===36));const remaining=a.adjustments.filter(x=>!ack.has(x.id));if(remaining.length!==a.adjustments.length){a.adjustments=remaining;dirty=true}}out.adminControl={vip:a.vip,adjustments:a.adjustments,announcement:adminNews}}


 switch(b.op){

 case 'register':{
 const next=card(b.profile);if(JSON.stringify(next)!==JSON.stringify(u.profile)){u.profile=next;dirty=true}
 break;}

 case 'search':{
 const q=clean(b.q,80).toLocaleLowerCase('az');
 out.players=q?[...users.values()]
 .filter(v=>v.id!==u.id&&!isBanned(v.id)&&(v.id===q||v.profile.name.toLocaleLowerCase('az').includes(q)))
 .slice(0,40)
 .map(v=>({id:v.id,...v.profile,online:now()-v.seen<=ttl})):[];
 break;
 }

 case 'match':
 if(!modes.includes(b.mode)||![50,101,200,300].includes(b.goal)||!stakes.has(b.stake))
 return answer(res,400,{error:'bad game settings'});
 {const before=adminStats.matches;match(u,b.mode,b.goal,b.stake);if(adminStats.matches!==before)dirty=true}
 break;

 case 'leave':
 leave(u);
 break;

 case 'game':{
 let r=rooms.get(u.room);
 if(!r||r.closed||r.id!==b.room)
 return answer(res,409,{error:'room closed'});
 const i=r.players.indexOf(u.id);
 if(typeof b.data!=='string'||b.data.length>200000)
 return answer(res,400,{error:'bad message'});
 if(i<0||!gameMessage(b.data,i,u,r))
 return answer(res,400,{error:'invalid game message'});
 push(r.mail[1-i],{seq:++r.seq[1-i],data:b.data});
 break;
 }

 case 'social':{
 let v=users.get(b.to);
 if(!v||v===u)
 return answer(res,404,{error:'player not found'});
 const m=b.message;
 if(!m||!['hello','request','accept','message','ack'].includes(m.type)||JSON.stringify(m).length>120000)
 return answer(res,400,{error:'bad social message'});

 if(m.type==='message'&&(typeof m.text!=='string'||m.text.length>300||!m.text.trim()))
 return answer(res,400,{error:'invalid text'});

 if(!allow('s:'+u.id,100))
 return answer(res,429,{error:'social rate limit'});

 if(['hello','request','accept'].includes(m.type))
 m.card=u.profile;
 push(v.social,{seq:++v.socialSeq,from:u.id,message:m});
 break;
 }

 case 'poll':{
 u.social=u.social.filter(m=>m.seq>(Number(b.socialAck)||0));
 out.social=u.social.slice(0,100);
 let r=rooms.get(u.room);
 if(r){
 let i=r.players.indexOf(u.id);
 r.mail[i]=r.mail[i].filter(m=>m.seq>(b.room===r.id?Number(b.gameAck)||0:0));
 out.room={
 id:r.id,
 role:i===0?'host':'guest',
 mode:r.mode,
 goal:r.goal,
 stake:r.stake,
 closed:r.closed,
 closedBy:r.closedBy||null,
 opponent:r.players[1-i],
 messages:r.mail[i].slice(0,100)
 };
 if(r.closed)u.room=null;
 }else out.room=null;
 out.waiting=waiting.has(u.id);
 break;
 }

 default:
 return answer(res,400,{error:'unknown operation'});
 }

 if(dirty)await persistState();
 return answer(res,200,out);
 }catch(e){
 return answer(res,400,{error:'invalid request'});
 }
});

server.requestTimeout=15000;
server.headersTimeout=10000;
server.maxHeadersCount=40;
restoreState().then(()=>server.listen(Number(process.env.PORT)||8080,'0.0.0.0',()=>console.log('Domino lobby listening; storage: '+(dbPool?'postgres':'memory')))).catch(()=>{console.error('Domino database initialization failed');process.exit(1)});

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
 if(!v||v.room||now()-v.seen>ttl)continue;
 const r={
 id:crypto.randomUUID(),
 players:[v.id,u.id],
 mode,goal,stake,
 closed:false,
 mail:[[],[]],seq:[0,0]
 };
 rooms.set(r.id,r);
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

const server=http.createServer(async(req,res)=>{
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

 const tokenHash=hashToken(b.token);
 if(!allow('t:'+tokenHash.toString('hex'),300))
 return answer(res,429,{error:'rate limit'});

 let u=users.get(b.id);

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
 users.set(u.id,u);
 }

 if(!crypto.timingSafeEqual(u.tokenHash,tokenHash))
 return answer(res,403,{error:'identity conflict'});

 u.seen=now();
 let out={ok:true};

 switch(b.op){

 case 'register':
 u.profile=card(b.profile);
 break;

 case 'search':{
 const q=clean(b.q,80).toLocaleLowerCase('az');
 out.players=q?[...users.values()]
 .filter(v=>v.id!==u.id&&(v.id===q||v.profile.name.toLocaleLowerCase('az').includes(q)))
 .slice(0,40)
 .map(v=>({id:v.id,...v.profile,online:now()-v.seen<=ttl})):[];
 break;
 }

 case 'match':
 if(!modes.includes(b.mode)||![50,101,200,300].includes(b.goal)||!stakes.has(b.stake))
 return answer(res,400,{error:'bad game settings'});
 match(u,b.mode,b.goal,b.stake);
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

 return answer(res,200,out);
 }catch(e){
 return answer(res,400,{error:'invalid request'});
 }
});

server.requestTimeout=15000;
server.headersTimeout=10000;
server.maxHeadersCount=40;
server.listen(Number(process.env.PORT)||8080,'0.0.0.0',()=>console.log('Domino lobby listening'));

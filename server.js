 'use strict';
const http=require('node:http'),crypto=require('node:crypto');
const users=new Map(),rooms=new Map(),waiting=new Map();
const ttl=25000;
const now=()=>Date.now();
const valid=id=>typeof id==='string'&&/^[a-z0-9-]{10,80}$/.test(id);
const modes=['draw','write','block'];
const clean=(s,n)=>String(s??'').trim().slice(0,n);

function card(p={}){
 return {
 name:clean(p.name,22)||'Oyunçu',
 avatar:Math.min(7,Math.max(0,Number(p.avatar)||0)),
 bio:clean(p.bio,80),
 country:clean(p.country,30),
 photo:''
 };
}

function leave(u){
 waiting.delete(u.id);
 if(u.room){
 let r=rooms.get(u.room);
 if(r){r.closed=true;r.closedAt=now()}
 u.room=null;
 }
}

function prune(){
 for(const u of users.values())
 if(now()-u.seen>ttl&&(u.room||waiting.has(u.id)))leave(u);
 for(const [id,r] of rooms)
 if(r.closed&&now()-r.closedAt>60000)rooms.delete(id);
}

function match(u,mode,goal){
 if(u.room){
 const r=rooms.get(u.room);
 if(r&&!r.closed)return;
 u.room=null;
 }
 waiting.set(u.id,{mode,goal});
 for(const [id,w] of waiting){
 if(id===u.id||w.mode!==mode||w.goal!==goal)continue;
 const v=users.get(id);
 if(!v||v.room||now()-v.seen>ttl)continue;
 const r={
 id:crypto.randomUUID(),
 players:[v.id,u.id],mode,goal,
 closed:false,mail:[[],[]],seq:[0,0]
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
 'cache-control':'no-store'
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
 let raw='';
 for await(const c of req){
 raw+=c;
 if(raw.length>300000)return answer(res,413,{error:'too large'});
 }
 const b=JSON.parse(raw);
 prune();
 if(!valid(b.id)||typeof b.token!=='string'||!/^[a-f0-9]{64}$/.test(b.token))
 return answer(res,400,{error:'bad identity'});

 let u=users.get(b.id);
 if(!u){
 if(b.op!=='register')return answer(res,401,{error:'register first'});
 if(users.size>=10000)return answer(res,503,{error:'capacity'});
 u={id:b.id,token:b.token,profile:card(b.profile),seen:now(),room:null,social:[],socialSeq:0};
 users.set(u.id,u);
 }
 if(u.token!==b.token)return answer(res,403,{error:'identity conflict'});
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
if(!modes.includes(b.mode)||![50,101,200,300].includes(b.goal))
 return answer(res,400,{error:'bad game settings'});
 match(u,b.mode,b.goal);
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
 push(r.mail[1-i],{seq:++r.seq[1-i],data:b.data});
 break;
 }

 case 'social':{
 let v=users.get(b.to);
 if(!v||v===u)return answer(res,404,{error:'player not found'});
 const m=b.message;
 if(!m||!['hello','request','accept','message','ack'].includes(m.type)||JSON.stringify(m).length>120000)
 return answer(res,400,{error:'bad social message'});
 if(['hello','request','accept'].includes(m.type))m.card=u.profile;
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
 id:r.id,role:i===0?'host':'guest',
 mode:r.mode,goal:r.goal,closed:r.closed,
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
 return answer(res,400,{error:String(e.message||'bad request').slice(0,100)});
 }
});

server.listen(Number(process.env.PORT)||8080,'0.0.0.0',()=>console.log('Domino lobby listening'));

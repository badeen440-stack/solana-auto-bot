'use strict';
const http=require('node:http'),fs=require('node:fs'),path=require('node:path');
const BASE='https://api.dexscreener.com';
const CFG={initial:1000,stake:20,max:3,cost:.015,stop:.05,target:.10,cooldown:600000,cycle:5000,discover:60000,lossLimit:30};
const file=process.env.DATA_DIR?path.join(process.env.DATA_DIR,'paper.json'):null;
const num=x=>x==null||x===''?NaN:Number(x),good=x=>Number.isFinite(x)&&x>0;
const mint=x=>typeof x==='string'&&/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(x);
function freshState(){return {cash:CFG.initial,positions:[],history:[],cooldowns:{},realized:0};}
function load(){if(!file)return freshState();try{const d=JSON.parse(fs.readFileSync(file,'utf8'));if(!Number.isFinite(d.cash)||!Array.isArray(d.positions)||!Array.isArray(d.history)||!d.cooldowns||!Number.isFinite(d.realized))throw Error('invalid ledger');return d;}catch(e){if(e.code==='ENOENT')return freshState();throw e;}}
let ledger=load();
let enabled=false;
const crypto=require('node:crypto');
function authorized(req){const token=process.env.BOT_CONTROL_TOKEN;if(!token)return false;const given=String(req.headers.authorization||'');const a=Buffer.from(given),b=Buffer.from('Bearer '+token);return a.length===b.length&&crypto.timingSafeEqual(a,b);}
function save(){if(!file)return;fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file+'.tmp',JSON.stringify(ledger));fs.renameSync(file+'.tmp',file);}
function normalize(p,now=Date.now()){
 const address=p.baseToken?.address,pair=p.pairAddress,price=num(p.priceUsd),liquidity=num(p.liquidity?.usd),volume=num(p.volume?.m5),change=num(p.priceChange?.m5),hour=num(p.priceChange?.h1),buys=num(p.txns?.m5?.buys),sells=num(p.txns?.m5?.sells),created=num(p.pairCreatedAt);
 if(p.chainId!=='solana'||!mint(address)||!mint(pair)||!good(price))return null;
 const age=(now-created)/60000,activity=buys+sells,ratio=activity>0?buys/activity:0;
 const valid=[liquidity,volume,change,hour,buys,sells,created].every(Number.isFinite)&&buys>=0&&sells>=0;
 const eligible=valid&&age>=30&&age<=7*1440&&liquidity>=50000&&volume>=5000&&activity>=30&&ratio>=.58&&change>=1&&change<=12&&hour>=-5&&hour<=60;
 const score=eligible?Math.round(Math.min(100,65+Math.min(15,liquidity/20000)+Math.min(10,volume/2000)+Math.min(10,(ratio-.5)*50))):0;
 return {address,pair,symbol:String(p.baseToken?.symbol||'?').slice(0,25),price,liquidity:Number.isFinite(liquidity)?liquidity:null,volume:Number.isFinite(volume)?volume:null,change:Number.isFinite(change)?change:null,age:Number.isFinite(age)?age:null,ratio,score,eligible,reason:!valid?'بيانات ناقصة':eligible?'مطابقة فلتر السيولة والزخم (غير مدققة أمنياً)':'لم تتحقق شروط السيولة والعمر والزخم',at:now};
}
function simulate(d,rows,now,allowEntry=true){
 const index=new Map(rows.map(r=>[r.pair,r]));
 for(const p of [...d.positions]){
  const r=index.get(p.pair);if(!r||!good(r.price))continue;
  p.last=r.price;p.lastAt=now;
  const proceeds=p.qty*r.price*(1-CFG.cost),pnl=proceeds-p.stake,ret=pnl/p.stake;
  if(ret<=-CFG.stop||ret>=CFG.target){d.cash+=proceeds;d.realized+=pnl;d.positions=d.positions.filter(x=>x.pair!==p.pair);d.cooldowns[p.address]=now+CFG.cooldown;d.history.unshift({symbol:p.symbol,address:p.address,pair:p.pair,entry:p.entry,exit:r.price,pnl,reason:ret<=-CFG.stop?'STOP':'TARGET',at:now});d.history=d.history.slice(0,200);}
 }
 if(!allowEntry)return d;
 for(const r of rows.filter(x=>x.eligible).sort((a,b)=>b.score-a.score)){
  if(d.positions.length>=CFG.max||d.cash<CFG.stake||d.realized<=-CFG.lossLimit)break;
  if(d.positions.some(p=>p.address===r.address)||d.cooldowns[r.address]>now)continue;
  d.cash-=CFG.stake;d.positions.push({symbol:r.symbol,address:r.address,pair:r.pair,entry:r.price,last:r.price,lastAt:now,stake:CFG.stake,qty:CFG.stake*(1-CFG.cost)/r.price,at:now});
 }
 return d;
}
let rows=[],lastScan=null,lastDiscovery=0,addresses=[],error=null,busy=false,blockedUntil=0;
async function get(route){if(Date.now()<blockedUntil)throw Error('rate limit cooldown');const r=await fetch(BASE+route,{signal:AbortSignal.timeout(8000),redirect:'error'});if(r.status===429)blockedUntil=Date.now()+60000;if(!r.ok)throw Error('Market HTTP '+r.status);return r.json();}
async function scan(){if(busy)return;busy=true;try{
 const now=Date.now();if(now-lastDiscovery>=CFG.discover||!addresses.length){const profiles=await get('/token-profiles/latest/v1');if(!Array.isArray(profiles))throw Error('invalid profiles');addresses=[...new Set(profiles.filter(p=>p.chainId==='solana'&&mint(p.tokenAddress)).map(p=>p.tokenAddress))].slice(0,50);lastDiscovery=now;}
 const all=[...new Set([...ledger.positions.map(p=>p.address),...addresses])];if(!all.length)throw Error('no Solana profiles');
 const pairs=[];for(let i=0;i<all.length;i+=30){const a=await get('/tokens/v1/solana/'+all.slice(i,i+30).join(','));if(!Array.isArray(a))throw Error('invalid pairs');pairs.push(...a);}
 const normalized=pairs.map(p=>normalize(p)).filter(Boolean),byAddress=new Map();for(const r of normalized){if(!all.includes(r.address))continue;const old=byAddress.get(r.address);if(!old||(r.liquidity||0)>(old.liquidity||0))byAddress.set(r.address,r);}
 for(const p of ledger.positions){const r=normalized.find(r=>r.pair===p.pair&&r.address===p.address);if(r)byAddress.set(p.address,r);}
 rows=[...byAddress.values()].sort((a,b)=>b.score-a.score||(b.liquidity||0)-(a.liquidity||0));simulate(ledger,rows,Date.now(),enabled);save();lastScan=Date.now();error=null;
 }catch(e){error=e.message;}finally{busy=false;}}
function snapshot(){return {mode:'PAPER_ONLY',enabled,controlAvailable:Boolean(process.env.BOT_CONTROL_TOKEN),updated:lastScan,error,persistent:Boolean(file),cash:ledger.cash,realized:ledger.realized,positions:ledger.positions.map(p=>({...p,stale:Date.now()-p.lastAt>20000,estimatedPnl:p.qty*p.last*(1-CFG.cost)-p.stake})),history:ledger.history,rows,settings:CFG};}
function start(){const html=fs.readFileSync(path.join(__dirname,'index.html'));const app=http.createServer((req,res)=>{res.setHeader('Cache-Control','no-store');res.setHeader('X-Content-Type-Options','nosniff');const p=new URL(req.url,'http://localhost').pathname;
if(req.method==='POST'&&(p==='/api/bot/start'||p==='/api/bot/stop')){
 res.setHeader('Content-Type','application/json; charset=utf-8');
 if(!authorized(req)){res.writeHead(401);return res.end(JSON.stringify({error:'رمز التحكم غير صحيح أو غير مهيأ'}));}
 enabled=p.endsWith('/start');req.resume();res.end(JSON.stringify({enabled,mode:'PAPER_ONLY'}));if(enabled&&process.env.TEST_OFFLINE!=='1')void scan();return;
}
if(req.method!=='GET'&&req.method!=='HEAD'){res.writeHead(405);return res.end();}if(p==='/'||p==='/dashboard'){res.writeHead(200,{'Content-Type':'text/html; charset=utf-8','Content-Length':html.length});return res.end(req.method==='HEAD'?undefined:html);}if(p==='/api/status'){res.writeHead(200,{'Content-Type':'application/json; charset=utf-8'});return res.end(req.method==='HEAD'?undefined:JSON.stringify(snapshot()));}res.writeHead(404);res.end('Not found');});app.listen(Number(process.env.PORT)||8080,'0.0.0.0',()=>console.log('Solana Auto Bot PAPER ONLY'));if(process.env.TEST_OFFLINE!=='1'){void scan();setInterval(scan,CFG.cycle);}return app;}
module.exports={normalize,simulate,freshState,start,CFG};if(require.main===module)start();

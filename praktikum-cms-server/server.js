const express = require('express');
const crypto = require('crypto');
const { createClient } = require('redis');
const { exportEncryptedReadonly } = require('./backup/backup-export.cjs');
const { withExternalImages } = require('./public-home.cjs');

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);

const port = process.env.PORT || 10000;
const redisUrl = process.env.REDIS_URL;
const adminKey = process.env.ADMIN_KEY;
const backupExportEnabled = process.env.ENABLE_BACKUP_EXPORT === 'true';
const backupKey = process.env.BACKUP_EXPORT_KEY || '';
const baseUrl = process.env.BASE_HTML_URL || 'https://raw.githubusercontent.com/mafiadjeck-cmd/practicum-kg/main/base.html';
const allowedOrigins = new Set([
  'https://practicum.kg',
  'https://www.practicum.kg',
  ...(process.env.NODE_ENV==='development'?['http://localhost:3000','http://127.0.0.1:3000']:[])
]);

if (!redisUrl) throw new Error('REDIS_URL is required');
if (!adminKey) throw new Error('ADMIN_KEY is required');
if(backupExportEnabled && (backupKey.length<32 || safeEqual(backupKey,adminKey))) throw new Error('Dedicated BACKUP_EXPORT_KEY of at least 32 characters is required for export');

const redis = createClient({ url: redisUrl });
redis.on('error', err => console.error('Redis error', err.code || 'unavailable'));
let redisReady = false;
async function ensureRedis(){
  if (!redisReady){
    if (!redis.isOpen) await redis.connect();
    await redis.ping();
    redisReady = true;
  }
}

const failures = new Map();
const publishes = new Map();
const eventsByIp = new Map();
const FAIL_WINDOW_MS = 15 * 60 * 1000;
const BLOCK_MS = 30 * 60 * 1000;
const MAX_FAILURES = 5;
const PUBLISH_WINDOW_MS = 10 * 60 * 1000;
const MAX_PUBLISHES = 20;
const EVENT_WINDOW_MS = 60 * 1000;
const MAX_EVENTS_PER_MINUTE = 120;
const EVENT_NAMES = new Set(['page_view','whatsapp_click','phone_click','instagram_click','cta_click','lang_ru','lang_kg','trainer_action']);

function clientId(req){ return req.ip || req.socket.remoteAddress || 'unknown'; }
function safeEqual(a,b){
  const ah = crypto.createHash('sha256').update(String(a || '')).digest();
  const bh = crypto.createHash('sha256').update(String(b || '')).digest();
  return crypto.timingSafeEqual(ah,bh);
}
function checkBlocked(id){
  const now = Date.now();
  const item = failures.get(id);
  if (!item) return 0;
  if (item.blockedUntil && item.blockedUntil > now) return item.blockedUntil - now;
  item.times = (item.times || []).filter(t => now - t < FAIL_WINDOW_MS);
  item.blockedUntil = 0;
  if (!item.times.length) failures.delete(id);
  return 0;
}
function registerFailure(id){
  const now = Date.now();
  const item = failures.get(id) || {times:[],blockedUntil:0};
  item.times = item.times.filter(t => now - t < FAIL_WINDOW_MS);
  item.times.push(now);
  if (item.times.length >= (id==='all-logins'?40:MAX_FAILURES)) item.blockedUntil = now + (id==='all-logins'?60000:BLOCK_MS);
  failures.set(id,item);
  return item.blockedUntil > now;
}
function allowPublish(id){
  const now = Date.now();
  const list = (publishes.get(id) || []).filter(t => now - t < PUBLISH_WINDOW_MS);
  if (list.length >= MAX_PUBLISHES) { publishes.set(id,list); return false; }
  list.push(now); publishes.set(id,list); return true;
}
function allowEvent(id){
  const now = Date.now();
  const list = (eventsByIp.get(id) || []).filter(t => now - t < EVENT_WINDOW_MS);
  if (list.length >= MAX_EVENTS_PER_MINUTE) { eventsByIp.set(id,list); return false; }
  list.push(now); eventsByIp.set(id,list); return true;
}
function cleanToken(v,max=80){
  return String(v || '').trim().replace(/[^\p{L}\p{N}._:@+\-/ ]/gu,'').slice(0,max) || 'direct';
}
function dayKey(date = new Date()){
  return new Date(date.getTime() + 6*60*60*1000).toISOString().slice(0,10);
}
function statsAuth(req,res){
  const id = clientId(req);
  const wait = Math.max(checkBlocked(id),checkBlocked('all-logins'));
  if (wait > 0) {
    res.setHeader('Retry-After', String(Math.ceil(wait/1000)));
    res.status(429).json({ok:false,error:'too_many_attempts'});
    return false;
  }
  if (!safeEqual(req.get('X-Admin-Key'), adminKey)) {
    registerFailure('all-logins');
    const blocked = registerFailure(id);
    if (blocked) res.setHeader('Retry-After', String(Math.ceil(BLOCK_MS/1000)));
    res.status(blocked ? 429 : 401).json({ok:false,error:blocked ? 'too_many_attempts' : 'unauthorized'});
    return false;
  }
  failures.delete(id);
  return true;
}
function analyticsScript(){
  return `<script id="praktikum-first-party-analytics">(function(){
var API='https://praktikum-cms-api.onrender.com';
function vid(){try{var k='praktikum-anon-visitor',v=localStorage.getItem(k);if(!v){v=(crypto.randomUUID?crypto.randomUUID():Date.now().toString(36)+Math.random().toString(36).slice(2));localStorage.setItem(k,v)}return v}catch(e){return 'session-'+Math.random().toString(36).slice(2)}}
function source(){try{var u=new URL(location.href),s=u.searchParams.get('utm_source');if(s)return s;var r=document.referrer;if(!r)return 'direct';return new URL(r).hostname.replace(/^www\\./,'')}catch(e){return 'direct'}}
function campaign(){try{return new URL(location.href).searchParams.get('utm_campaign')||''}catch(e){return ''}}
function device(){return innerWidth<768?'mobile':innerWidth<1100?'tablet':'desktop'}
function lang(){return document.documentElement.getAttribute('lang-mode')==='ky'?'KG':'RU'}
function send(event,extra){var body=JSON.stringify(Object.assign({event:event,vid:vid(),source:source(),campaign:campaign(),device:device(),lang:lang(),path:location.pathname},extra||{}));try{if(navigator.sendBeacon){var b=new Blob([body],{type:'application/json'});if(navigator.sendBeacon(API+'/event',b))return}}catch(e){}fetch(API+'/event',{method:'POST',headers:{'Content-Type':'application/json'},body:body,keepalive:true}).catch(function(){})}
window.__praktikumTrack=send;
send('page_view');
document.addEventListener('click',function(e){var a=e.target.closest('a,button');if(!a)return;var href=(a.getAttribute('href')||'').toLowerCase();var dl=a.getAttribute('data-lang');if(dl==='ru')send('lang_ru');else if(dl==='ky')send('lang_kg');if(href.indexOf('wa.me/')>=0||href.indexOf('api.whatsapp.com')>=0)send('whatsapp_click');else if(href.indexOf('tel:')===0)send('phone_click');else if(href.indexOf('instagram.com')>=0)send('instagram_click');else if(a.matches('.btn,.btn-primary,.btn-ghost,[class*=cta]'))send('cta_click',{label:(a.textContent||'').trim().slice(0,60)});if(a.closest('[id*=trainer],[class*=trainer],[id*=practice],[class*=practice]'))send('trainer_action')},true);
})();</script>`;
}
function normalizePublicHtml(html){
  let out = String(html).replace(/(<button\b[^>]*\bdata-lang=(['"])ky\2[^>]*>)\s*KY\s*(<\/button>)/gi,'$1KG$3');
  if (!/id=["']praktikum-first-party-analytics["']/i.test(out)) {
    const s = analyticsScript();
    out = /<\/body>/i.test(out) ? out.replace(/<\/body>/i, s + '</body>') : out + s;
  }
  return out;
}

app.use((req,res,next)=>{
  res.setHeader('X-Content-Type-Options','nosniff');
  res.setHeader('Referrer-Policy','strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy','camera=(), microphone=(), geolocation=()');
  res.setHeader('X-Frame-Options','DENY');
  res.setHeader('Content-Security-Policy',"default-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'; sandbox");
  res.setHeader('Cache-Control','no-store');
  res.setHeader('X-Robots-Tag','noindex, nofollow');
  const origin = req.headers.origin;
  if (origin && allowedOrigins.has(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary','Origin');
  }
  if (req.method === 'POST' && origin && !allowedOrigins.has(origin)) {
    return res.status(403).json({ok:false,error:'origin_forbidden'});
  }
  res.setHeader('Access-Control-Allow-Headers','Content-Type, X-Admin-Key, Authorization');
  res.setHeader('Access-Control-Allow-Methods','GET,POST,OPTIONS');
  if (req.method === 'OPTIONS') {
    if (origin && !allowedOrigins.has(origin)) return res.sendStatus(403);
    return res.sendStatus(204);
  }
  next();
});
// Only a short-lived opaque session grants editing rights. Restarting the service invalidates it.
const { promisify } = require('node:util');
const compress = promisify(require('node:zlib').gzip);
const decompress = promisify(require('node:zlib').gunzip);
const editorSessions = new Map();
const sessionTTL=30*60*1000;
const digest=value=>crypto.createHash('sha256').update(value).digest('hex');
function sweep(){
  const now=Date.now();
  for(const [key,end] of editorSessions) if(end<=now)editorSessions.delete(key);
  for(const [key,item] of failures)if(item.blockedUntil<=now && item.times.at(-1)<now-FAIL_WINDOW_MS)failures.delete(key);
  for(const [map,age] of [[publishes,PUBLISH_WINDOW_MS],[eventsByIp,EVENT_WINDOW_MS]])
    for(const [key,items] of map)if(!items.length||items.at(-1)<now-age)map.delete(key);
}
setInterval(sweep,60000).unref();
function requireEditor(req,res,next){
  const token=/^Bearer ([a-f0-9]{64})$/.exec(req.get('Authorization')||'')?.[1];
  const id=token && digest(token);
  if(!id || !(editorSessions.get(id)>Date.now()))return res.status(401).json({ok:false,error:'login_required'});
  req.editorId=id;
  next();
}
app.post('/admin/session',(req,res)=>{
  if(!statsAuth(req,res))return;
  sweep();
  if(editorSessions.size>=100)return res.status(429).json({ok:false,error:'too_many_sessions'});
  const token=crypto.randomBytes(32).toString('hex'),expires=Date.now()+sessionTTL;
  editorSessions.set(digest(token),expires);
  res.json({token,expiresIn:sessionTTL});
});
app.post('/admin/logout',requireEditor,(req,res)=>{
  editorSessions.delete(req.editorId);
  res.sendStatus(204);
});
const contentKey='praktikum:published:html', versionKey='praktikum:published:updatedAt', previousKey='praktikum:published:previous.gz';
app.get('/admin/content',requireEditor,async(req,res)=>{
  try{
    await ensureRedis();
    const [html,version,previous]=await redis.multi().get(contentKey).get(versionKey).exists(previousKey).exec();
    if(req.query.previous==='1'){
      const saved=await redis.get(previousKey);
      if(!saved)return res.status(404).json({ok:false});
      const source=await decompress(Buffer.from(saved,'base64'),{maxOutputLength:14*1024*1024});
      return res.json({html:source.toString('utf8')});
    }
    res.json({html:isCurrentLayout(html)?html:await fallbackHtml(),version:version||'',previous:!!previous});
  }catch{res.status(503).json({ok:false,error:'storage_unavailable'})}
});
function validContent(html){
  const match=html.match(/<script id="site-data" type="application\/json">([\s\S]*?)<\/script>/);
  if(!match)return false;
  try{
    const data=JSON.parse(match[1]),s=data.settings;
    if(data.schemaVersion!==1||!s||!/^\+996\d{9}$/.test(s.phone)||!/^996\d{9}$/.test(s.whatsapp))return false;
    if(!/^https:\/\/(?:www\.)?instagram\.com\//.test(s.instagram)||!/^https:\/\/(?:www\.)?threads\.(?:net|com)\//.test(s.threads))return false;
    if(!['groups','videos','resources','questions'].every(k=>Array.isArray(data[k])&&data[k].length<=500&&data[k].every(v=>v&&typeof v==='object')))return false;
    if(!data.questions.length||!data.groups.every(g=>g.status==='published'&&Number(g.price)>0))return false;
    for(const r of data.resources){
      if(r.url){const url=new URL(r.url);if(url.protocol!=='https:'||url.username||url.password||url.port)return false}
      if(r.download&&(!/^[^/\\]+\.(csv|txt)$/i.test(r.download.filename)||!/^text\/(plain|csv)(;|$)/i.test(r.download.mime)))return false;
    }
    return true;
  }catch{return false}
}


app.get('/', (req,res)=>res.json({ok:true,service:'praktikum-cms'}));
app.get('/health', async (req,res)=>{
  try{ await ensureRedis(); res.json({ok:true}); }
  catch(e){ console.error('Health storage error',e); res.status(500).json({ok:false,error:'storage_unavailable'}); }
});

function isCurrentLayout(html){
  return typeof html === 'string' && html.includes('<meta name="praktikum-layout" content="2026-11">');
}

async function fallbackHtml(){
  const r = await fetch(baseUrl, { cache: 'no-store' });
  if (!r.ok) throw new Error('base_fetch_failed_'+r.status);
  return normalizePublicHtml(await r.text());
}

async function publishedHtml(){
  await ensureRedis();
  const html = await redis.get('praktikum:published:html');
  return isCurrentLayout(html) ? html : fallbackHtml();
}

app.get('/site', async (req,res)=>{
  try{
    const html = normalizePublicHtml(await publishedHtml());
    const publicDelivery = req.query.delivery === 'public-v1';
    res.setHeader('Content-Type','text/html; charset=utf-8');
    res.setHeader('Cache-Control',publicDelivery ? 'private, no-cache' : 'no-store, max-age=0');
    res.send(publicDelivery ? withExternalImages(html) : html);
  }catch(e){
    console.error('CMS request failed',e.code || 'unknown');
    res.status(500).type('text').send('Практикум временно недоступен');
  }
});

app.get('/enrollment', async (req,res)=>{
  res.setHeader('Cache-Control','no-store, max-age=0');
  try{
    const html = await publishedHtml();
    const siteData = html.match(/<script\b[^>]*\sid=["']site-data["'][^>]*>([\s\S]*?)<\/script>/i);
    const { groups } = siteData ? JSON.parse(siteData[1]) : {};
    const online = req.query.format === 'online';
    const program = online ? 'singleTax' : 'basics';
    const format = online ? 'online' : 'onsite';
    const publicGroups = (Array.isArray(groups) ? groups : [])
      .filter(group => group?.status === 'published' && group.program === program && group.format === format)
      .map(({program, format, teacher, start, price, scheduleRu, scheduleKy, status}) =>
        ({program, format, teacher, start, price, scheduleRu, scheduleKy, status}));
    res.json({groups:publicGroups});
  }catch(e){
    console.error('Enrollment fetch failed',e.message);
    res.status(503).json({error:'enrollment_unavailable'});
  }
});

app.get('/meta', async (req,res)=>{
  try{
    await ensureRedis();
    const updatedAt = await redis.get('praktikum:published:updatedAt');
    res.setHeader('Cache-Control','no-store');
    res.json({ok:true,updatedAt:updatedAt || null});
  }catch(e){res.status(500).json({ok:false});}
});

app.post('/event', express.json({limit:'4kb',inflate:false,type:['application/json','text/plain']}), async (req,res)=>{
  try{
    const id = clientId(req);
    if (!allowEvent(id)) return res.status(429).json({ok:false,error:'rate_limited'});
    const b = req.body || {};
    const event = String(b.event || '');
    if (!EVENT_NAMES.has(event)) return res.status(400).json({ok:false,error:'invalid_event'});
    const visitor = cleanToken(b.vid,120);
    const source = cleanToken(b.source,80);
    const campaign = cleanToken(b.campaign,100);
    const device = ['mobile','tablet','desktop'].includes(b.device) ? b.device : 'other';
    const lang = b.lang === 'KG' ? 'KG' : 'RU';
    const day = dayKey();
    await ensureRedis();
    const multi = redis.multi()
      .hIncrBy('praktikum:analytics:totals', event, 1)
      .hIncrBy(`praktikum:analytics:day:${day}`, event, 1)
      .pfAdd('praktikum:analytics:visitors', visitor)
      .pfAdd(`praktikum:analytics:visitors:${day}`, visitor)
      .expire(`praktikum:analytics:day:${day}`, 400*24*3600)
      .expire(`praktikum:analytics:visitors:${day}`, 400*24*3600);
    if (event === 'page_view') {
      multi
        .hIncrBy(`praktikum:analytics:sources:${day}`, source, 1)
        .hIncrBy(`praktikum:analytics:devices:${day}`, device, 1)
        .hIncrBy(`praktikum:analytics:langs:${day}`, lang, 1)
        .expire(`praktikum:analytics:sources:${day}`, 400*24*3600)
        .expire(`praktikum:analytics:devices:${day}`, 400*24*3600)
        .expire(`praktikum:analytics:langs:${day}`, 400*24*3600);
      if (campaign && campaign !== 'direct') {
        multi
          .hIncrBy(`praktikum:analytics:campaigns:${day}`, campaign, 1)
          .expire(`praktikum:analytics:campaigns:${day}`, 400*24*3600);
      }
    }
    await multi.exec();
    res.status(204).end();
  }catch(e){
    console.error('Analytics event error',e);
    res.status(500).json({ok:false,error:'analytics_failed'});
  }
});

app.get('/stats', requireEditor, async (req,res)=>{
  try{
    await ensureRedis();
    const days = Math.min(Math.max(parseInt(req.query.days || '30',10) || 30,7),90);
    const dates=[];
    for(let i=days-1;i>=0;i--){ const d=new Date(); d.setUTCDate(d.getUTCDate()-i); dates.push(dayKey(d)); }
    const daily=[];
    const totals={};
    const sourcesRaw={};
    const campaignsRaw={};
    const devicesRaw={};
    const langsRaw={};
    const addMap = (target, obj) => { for (const [k,v] of Object.entries(obj||{})) target[k]=(target[k]||0)+Number(v||0); };
    for(const date of dates){
      const [row,unique,sources,campaigns,devices,langs] = await Promise.all([
        redis.hGetAll(`praktikum:analytics:day:${date}`),
        redis.pfCount(`praktikum:analytics:visitors:${date}`),
        redis.hGetAll(`praktikum:analytics:sources:${date}`),
        redis.hGetAll(`praktikum:analytics:campaigns:${date}`),
        redis.hGetAll(`praktikum:analytics:devices:${date}`),
        redis.hGetAll(`praktikum:analytics:langs:${date}`)
      ]);
      addMap(totals,row); addMap(sourcesRaw,sources); addMap(campaignsRaw,campaigns); addMap(devicesRaw,devices); addMap(langsRaw,langs);
      daily.push({date,uniqueVisitors:Number(unique||0),...Object.fromEntries(Object.entries(row).map(([k,v])=>[k,Number(v)]))});
    }
    const visitorKeys = dates.map(date=>`praktikum:analytics:visitors:${date}`);
    const tempVisitors = `praktikum:analytics:range:${Date.now()}:${Math.random().toString(36).slice(2)}`;
    let uniqueVisitors = 0;
    if (visitorKeys.length) {
      await redis.sendCommand(['PFMERGE', tempVisitors, ...visitorKeys]);
      uniqueVisitors = Number(await redis.sendCommand(['PFCOUNT', tempVisitors])) || 0;
      await redis.del(tempVisitors);
    }
    const top = o => Object.entries(o||{}).map(([name,value])=>({name,value:Number(value)})).sort((a,b)=>b.value-a.value).slice(0,12);
    res.setHeader('Cache-Control','no-store');
    res.json({
      ok:true,
      rangeDays:days,
      totals,
      uniqueVisitors:Number(uniqueVisitors||0),
      daily,
      sources:top(sourcesRaw),
      campaigns:top(campaignsRaw),
      devices:top(devicesRaw),
      langs:top(langsRaw)
    });
  }catch(e){
    console.error('Stats error',e);
    res.status(500).json({ok:false,error:'stats_failed'});
  }
});

let backupExportInProgress=false;
// Disabled by default. This route is *read-only* for Redis and must NEVER be
// activated in production without independent approval and a rollback plan.
// Requires both admin and independent backup keys; archive encrypted before sending.
let lastBackupExportAt=0;
app.post('/backup/export', express.json({limit:'4kb',inflate:false}), async (req,res)=>{
  if(!backupExportEnabled) return res.status(404).json({ok:false,error:'not_found'});
  if(!statsAuth(req,res))return;
  if(!safeEqual(req.get('X-Backup-Key'),backupKey)){
    const blocked=registerFailure(clientId(req));
    if(blocked)res.setHeader('Retry-After',String(Math.ceil(BLOCK_MS/1000)));
    return res.status(blocked?429:401).json({ok:false,error:'unauthorized'});
  }
  const phrase=req.body?.passphrase;
  if(typeof phrase!=='string'||phrase.length<20||phrase.length>512)
    return res.status(400).json({ok:false,error:'passphrase_must_have_20_to_512_characters'});
  const now=Date.now();
  if(now-lastBackupExportAt<120000)
    return res.status(429).json({ok:false,error:'export_cooldown'});
  // Single process guard, plus a delay between downloads.
  if(backupExportInProgress)
    return res.status(429).json({ok:false,error:'export_in_progress'});
  backupExportInProgress=true;
  try{
    await ensureRedis();
    const data=await exportEncryptedReadonly(redis,phrase);
    lastBackupExportAt=Date.now();
    res.setHeader('Cache-Control','private, no-store, max-age=0');
    res.setHeader('Pragma','no-cache');
    res.setHeader('Content-Disposition','attachment; filename="praktikum-encrypted-backup.json"');
    return res.status(200).type('application/json').send(JSON.stringify(data));
  }catch(e){
    console.error('Encrypted backup export failed:',e.message);
    return res.status(500).json({ok:false,error:'backup_export_failed'});
  }finally{backupExportInProgress=false}
});


app.post('/publish', requireEditor, express.json({limit:'15mb',inflate:false}), async (req,res)=>{
  try{
    const id = clientId(req);
    if (!allowPublish(id)) return res.status(429).json({ok:false,error:'publish_rate_limited'});

    let html = req.body && req.body.html;
    if (typeof html !== 'string' || html.length < 1000 || !/<html[\s>]/i.test(html) || !/id=["']site-data["']/i.test(html)) {
      return res.status(400).json({ok:false,error:'invalid_html'});
    }
    if (!isCurrentLayout(html)) {
      return res.status(409).json({ok:false,error:'outdated_site_template'});
    }
    if (Buffer.byteLength(html,'utf8') > 12*1024*1024) {
      return res.status(413).json({ok:false,error:'html_too_large'});
    }
if(!validContent(html))return res.status(400).json({ok:false,error:'invalid_content'});
    html=normalizePublicHtml(html);
    await ensureRedis();
    const [current,version]=await redis.multi().get(contentKey).get(versionKey).exec();
    const conflict=()=>res.status(409).json({ok:false,error:'changed'});
    if(req.body.version!==(version||''))return conflict();
    const prior=isCurrentLayout(current)?current:await fallbackHtml();
    const backup=(await compress(prior)).toString('base64');
    const now=new Date(Math.max(Date.now(),(Date.parse(version)||0)+1)).toISOString();
    // Compare again at commit time. Store the previous source and new revision together.
    const saved=await redis.eval(`
      if (redis.call('GET',KEYS[2]) or '') ~= ARGV[1] then return 0 end
      redis.call('MSET',KEYS[1],ARGV[2],KEYS[2],ARGV[3],KEYS[3],ARGV[4])
      return 1`,{keys:[contentKey,versionKey,previousKey],arguments:[version||'',html,now,backup]});
    if(saved!==1)return conflict();
    res.json({ok:true,updatedAt:now});

  }catch(e){
    console.error('CMS request failed',e.code || 'unknown');
    res.status(500).json({ok:false,error:'publish_failed'});
  }
});

app.use((err,req,res,next)=>{
  if(res.headersSent)return next(err);
  const code=[400,413,415].includes(err.status)?err.status:500;
  res.status(code).json({ok:false,error:code===413?'too_large':'request_failed'});
});

(async()=>{
  try{
    await ensureRedis();
    console.log('Praktikum CMS storage connected');
  }catch(e){
    console.error('Praktikum CMS storage connection failed', e);
  }
  app.listen(port, '0.0.0.0', ()=>console.log(`Praktikum CMS API on ${port}`));
})();

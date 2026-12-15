'use strict';
// ONLY disposable localhost Redis under GitHub Actions; never connect to production.
const assert=require('node:assert/strict');
const {spawn}=require('node:child_process');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {createClient}=require('redis');
const {decryptBackup}=require('../backup/backup-export.cjs');
const {inspect}=require('../backup/download-encrypted.cjs');
const {TARGET,confirmation,assertArchive,restoreToEmptyLocal}=require('../backup/restore-isolated.cjs');
assert.equal(process.env.GITHUB_ACTIONS,'true','Refusing to run outside isolated GitHub Actions');
assert.equal(process.env.INTEGRATION_REDIS_BASE,'redis://127.0.0.1:6379','Refusing external Redis');
const redisBase='redis://127.0.0.1:6379',url='http://127.0.0.1:19194';
const admin='SYNTHETIC_ADMIN_CREDENTIAL_DO_NOT_USE_IN_PRODUCTION';
const backupKey='SYNTHETIC_BACKUP_2ND_FACTOR_ONLY_73_c9a3e3cbf9';
const passphrase='Synthetic encryption test phrase is sufficiently long 1009!';
const fakeHtml='<!doctype html><html lang="ru"><head><meta name="praktikum-layout" content="2026-11"><title>EXAMPLE</title></head><body>'
 +'<script id="site-data" type="application/json">{"synthetic":true,"schemaVersion":1,"settings":{"whatsapp":"996000000000","phone":"+996000000000","threads":"https://www.threads.net/@example","instagram":"https://instagram.com/example"},"questions":[{"id":"test"}],"groups":[],"resources":[],"videos":[]}</script>'
 +'<main>'+'Synthetic published training only! '.repeat(70)+'</main></body></html>';
const report={checks:[],scope:'isolated-localhost-only',realClientData:false,originWrites:false};
let app=null,clientA=null,clientB=null;
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
function check(name,cond){assert.ok(cond,'FAILED '+name);report.checks.push(name);console.log('PASS '+name)}
async function startApp(enabled,db=14){
  assert.ok([14,15].includes(db),'CMS integration may only connect to synthetic databases 14 or 15');
  assert.equal(app,null);
  app=spawn(process.execPath,['server.js'],{
    cwd:require('node:path').resolve(__dirname,'..'),
    env:{
      PATH:process.env.PATH,HOME:process.env.HOME,PORT:'19194',
      REDIS_URL:redisBase+'/'+db,
      ADMIN_KEY:admin,
      ENABLE_BACKUP_EXPORT:enabled?'true':'false',
      BACKUP_EXPORT_KEY:enabled?backupKey:'',
      NODE_ENV:'test'
    },
    stdio:['ignore','pipe','pipe']
  });
  app.stdout.on('data',d=>process.stdout.write('[isolated CMS] '+d));
  app.stderr.on('data',d=>process.stderr.write('[isolated CMS error] '+d));
  for(let n=0;n<100;n++){
    if(app.exitCode!==null)throw Error('Test CMS terminated '+app.exitCode);
    try{const r=await request('/health');if(r.status===200)return;}catch{}
    await sleep(80);
  }
  throw Error('Isolated test CMS failed to start');
}
async function stopApp(){
  if(!app)return;
  const old=app;app=null;
  const ended=new Promise(resolve=>old.once('exit',resolve));
  old.kill('SIGTERM');
  await Promise.race([ended,sleep(4000).then(()=>{throw Error('App termination timeout')})]);
}
async function request(route,{method='GET',adminCredential,backupCredential,body,origin}={}){
  const headers={};
  if(adminCredential!==undefined){
    if(route==='/publish'||route.startsWith('/stats')||route.startsWith('/admin/content')){
      const session=await request('/admin/session',{method:'POST',adminCredential});
      assert.equal(session.status,200);
      headers.Authorization='Bearer '+session.json.token;
    }else headers['X-Admin-Key']=adminCredential;
  }
  if(backupCredential!==undefined)headers['X-Backup-Key']=backupCredential;
  if(origin)headers.Origin=origin;
  if(body!==undefined)headers['Content-Type']='application/json';
  const ctl=new AbortController(),timer=setTimeout(()=>ctl.abort(),15000);
  try{
    const r=await fetch(url+route,{method,headers,body:body===undefined?undefined:JSON.stringify(body),signal:ctl.signal});
    let parsed=null;
    const raw=await r.text();
    try{parsed=JSON.parse(raw)}catch{}
    return {status:r.status,json:parsed,raw,headers:r.headers};
  }finally{clearTimeout(timer)}
}
async function run(){
  clientA=createClient({url:redisBase+'/14'});
  clientB=createClient({url:redisBase+'/15'});
  for(const c of [clientA,clientB]){c.on('error',e=>console.error('Local redis error',e));await c.connect()}
  await clientA.flushDb();await clientB.flushDb(); // Only on disposable runner, DB14/DB15
  await startApp(false);
  let response=await request('/backup/export',{method:'POST',adminCredential:admin,backupCredential:backupKey,body:{passphrase}});
  check('backup endpoint is invisible by default (404)',response.status===404);
  await stopApp();

  await startApp(true);
  response=await request('/backup/export',{method:'POST',backupCredential:backupKey,body:{passphrase}});
  check('missing administrative credential denied',response.status===401);
  response=await request('/backup/export',{method:'POST',adminCredential:admin,backupCredential:'not-correct',body:{passphrase}});
  check('second backup credential is mandatory',response.status===401);
  response=await request('/backup/export',{method:'POST',adminCredential:admin,backupCredential:backupKey,body:{passphrase:'short'}});
  check('weak backup passphrase rejected',response.status===400);
  response=await request('/backup/export',{method:'POST',adminCredential:admin,backupCredential:backupKey,origin:'https://attacker.example',body:{passphrase}});
  check('unknown Origin blocked',response.status===403);

  check('editor content requires a session',(await request('/admin/content')).status===401);
  check('publishing requires a session',(await request('/publish',{method:'POST',body:{}})).status===401);
  check('oversized events rejected',(await request('/event',{method:'POST',body:{text:'x'.repeat(5000)}})).status===413);
  const initial=fakeHtml.replace('EXAMPLE','INITIAL');
  await clientA.set('praktikum:published:html',initial);
  const p=await request('/publish',{method:'POST',adminCredential:admin,body:{html:fakeHtml,version:''}});
  check('previous version preserved',(await request('/admin/content?previous=1',{adminCredential:admin})).json.html===initial);
  check('stale edit rejected',(await request('/publish',{method:'POST',adminCredential:admin,body:{html:initial,version:''}})).status===409);
  check('synthetic published HTML stored',p.status===200&&p.json?.ok===true);
  const event=await request('/event',{method:'POST',body:{event:'page_view',vid:'synthetic_visitor',source:'fixture',device:'mobile',lang:'RU'}});
  check('synthetic visit stored',event.status===204);
  await clientA.set('praktikum:backup:expires','temporary',{PX:120000});
  // Exercise multi-page SCAN and thousands of Redis DUMP calls, not only a tiny fixture.
  const batch=clientA.multi();
  for(let i=0;i<1200;i++)batch.set('praktikum:backup:bulk:'+String(i).padStart(4,'0'),'synthetic-'+i);
  await batch.exec();
  await clientA.set('not-praktikum:secret','NEVER_INCLUDED_IN_EXPORT');
  const beforeSite=(await request('/site')).raw;
  const beforeStats=(await request('/stats?days=7',{adminCredential:admin})).json;
  response=await request('/backup/export',{method:'POST',adminCredential:admin,backupCredential:backupKey,body:{passphrase}});
  check('authorized encrypted export succeeded',response.status===200&&response.json?.format==='praktikum-redis-encrypted-v1');
  let encrypted=response.json;
  check('ciphertext does not contain plaintext HTML, Redis key names or other-app value',
    !response.raw.includes('SYNTHETIC_DATA') && !response.raw.includes('praktikum:published:html') && !response.raw.includes('NEVER_INCLUDED_IN_EXPORT'));
  check('response disables caching',response.headers.get('cache-control')?.includes('no-store'));
  // Test the actual encrypted file representation, not only an in-memory object.
  const tmpDir=fs.mkdtempSync(path.join(os.tmpdir(),'praktikum-encrypted-'));
  const backupFile=path.join(tmpDir,'test-ONLY-encrypted.json');
  try{
    fs.writeFileSync(backupFile,JSON.stringify(encrypted)+'\n',{mode:0o600,flag:'wx'});
    const raw=fs.readFileSync(backupFile,'utf8');
    check('encrypted archive saved and reloaded as JSON without plaintext',
      !raw.includes('praktikum:published:html')&&!raw.includes('Synthetic published training'));
    encrypted=JSON.parse(raw);
  }finally{fs.rmSync(tmpDir,{recursive:true,force:true})}
  const snapshot=decryptBackup(encrypted,passphrase);
  const inspection=inspect(snapshot);
  check('download verifier confirms encrypted app-only snapshot',inspection.keys===snapshot.keys);
  check('backup includes published site HTML and revision timestamp',
    inspection.hasPublishedHtml===true && inspection.hasPublishedMetadata===true);
  check('tampered completeness metadata rejected before saving',(()=>{
    try {inspect({...snapshot,hasPublishedHtml:false});return false}
    catch{return true}
  })());
  check('read-only snapshot covers 1200 extra synthetic keys across SCAN pages',snapshot.keys>=1206&&snapshot.records.some(r=>r.key==='praktikum:published:html')&&snapshot.records.some(r=>r.type==='hash'));
  check('namespace filter excludes unrelated keys',snapshot.records.every(r=>r.key.startsWith('praktikum:'))&&!snapshot.records.some(r=>r.key==='not-praktikum:secret'));
  check('snapshot is explicitly labeled non-atomic',snapshot.atomic===false);
  check('encrypted archive rejects wrong password',(()=>{try{decryptBackup(encrypted,'completely wrong but sufficiently long password');return false}catch{return true}})());
  const changed={...encrypted,ciphertext:encrypted.ciphertext.slice(0,-4)+'AAAA'};
  check('encrypted archive detects tampering',(()=>{try{decryptBackup(changed,passphrase);return false}catch{return true}})());
  check('restore CLI rejects a non-local destination',
    (()=>{try{assertArchive(snapshot);return true}catch{return false}})());
  await assert.rejects(restoreToEmptyLocal(clientB,snapshot,{target:'redis://remote.invalid:6379/15',confirmation}),/only redis:\/\/127\.0\.0\.1/);
  check('restore CLI refuses external target',true);
  await assert.rejects(restoreToEmptyLocal(clientB,snapshot,{target:TARGET,confirmation:'NOT_CONFIRMED'}),/confirmation required/);
  check('restore CLI requires explicit isolated-target confirmation',true);
  await clientB.set('praktikum:unsafe:sentinel','no-overwrite');
  await assert.rejects(restoreToEmptyLocal(clientB,snapshot,{target:TARGET,confirmation}),/non-empty isolated database/);
  check('restore CLI refuses a non-empty local DB15',true);
  assert.equal(await clientB.get('praktikum:unsafe:sentinel'),'no-overwrite');
  await clientB.del('praktikum:unsafe:sentinel'); // only isolated DB15 cleanup in test
  const restoredReport=await restoreToEmptyLocal(clientB,snapshot,{target:TARGET,confirmation});
  const restored=restoredReport.restored;
  check('encrypted-file restore recovered captured keys into isolated DB15',
    restored===snapshot.records.length&&restoredReport.hasPublishedHtml&&restoredReport.hasPublishedMetadata);
  check('published page matches across isolated Redis instances',
    (await clientA.get('praktikum:published:html'))===(await clientB.get('praktikum:published:html')));
  const keysA=await clientA.hGetAll('praktikum:analytics:totals'),keysB=await clientB.hGetAll('praktikum:analytics:totals');
  check('analytics totals match in restored DB',JSON.stringify(keysA)===JSON.stringify(keysB));
  const vA=await clientA.pfCount('praktikum:analytics:visitors'),vB=await clientB.pfCount('praktikum:analytics:visitors');
  check('visitor HLL matches',vA===1&&vB===1);
  const afterSite=(await request('/site')).raw;
  const afterStats=(await request('/stats?days=7',{adminCredential:admin})).json;
  check('readonly export did not alter production-like test CMS content or statistics',
    beforeSite===afterSite&&JSON.stringify(beforeStats.totals)===JSON.stringify(afterStats.totals));
  response=await request('/backup/export',{method:'POST',adminCredential:admin,backupCredential:backupKey,body:{passphrase}});
  check('export cooldown prevents rapid repeated downloads',response.status===429);
  await stopApp();
  await startApp(false,15);
  const restoredPage=await request('/site');
  const restoredMeta=await request('/meta');
  const restoredStats=await request('/stats?days=7',{adminCredential:admin});
  const disabledRoute=await request('/backup/export',{method:'POST',adminCredential:admin,backupCredential:backupKey,body:{passphrase}});
  check('restored CMS serves exactly the original published HTML',
    restoredPage.status===200&&restoredPage.raw===beforeSite);
  check('restored CMS metadata matches source publication',
    restoredMeta.status===200&&restoredMeta.json?.updatedAt===p.json.updatedAt);
  check('restored CMS reports identical page counts and unique visitors',
    restoredStats.status===200 &&
    JSON.stringify(restoredStats.json.totals)===JSON.stringify(beforeStats.totals) &&
    restoredStats.json.uniqueVisitors===beforeStats.uniqueVisitors);
  check('restored CMS keeps backup endpoint disabled',
    disabledRoute.status===404);
  report.exportedKeys=snapshot.keys;report.restoredKeys=restored;
  console.log('BACKUP_EXPORT_TEST_RESULT '+JSON.stringify(report));
}
run().catch(err=>{console.error('BACKUP_EXPORT_INTEGRATION_FAILED',err);process.exitCode=1}).finally(async()=>{
  try{await stopApp()}catch{}
  for(const c of [clientA,clientB])if(c?.isOpen)try{await c.quit()}catch{}
});

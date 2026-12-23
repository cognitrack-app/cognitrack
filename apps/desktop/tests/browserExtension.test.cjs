const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const ext=path.resolve(__dirname,'../../browser-extension');
const origin='chrome-extension://'+'a'.repeat(32);
const {BrowserBridge}=require('../dist-electron/electron/main/browserBridge');
async function fixture(t) {
  const {createBrowserClient}=await import(path.join(ext,'client.mjs'));
  let state={},focused=1,selected=7,calls=[],signals=[];
  const api={storage:{session:{get:async k=>({[k]:state[k]}),set:async values=>Object.assign(state,values),remove:async k=>delete state[k]}},
    windows:{WINDOW_ID_NONE:-1,get:async id=>({id,focused:id===focused,type:'normal',incognito:false}),getLastFocused:async()=>({id:focused,focused:focused!==-1,type:'normal',incognito:false})},
    tabs:{query:async()=>[{id:selected,get title(){throw Error('title accessed')},get url(){throw Error('url accessed')}}]}};
  const bridge=new BrowserBridge(()=>true,async(event,authorized)=>{if(authorized())signals.push(event)},()=>{});await bridge.start();t.after(()=>bridge.close());
  let fail=false;
  const transport=async(url,options)=>{calls.push(JSON.parse(options.body));if(fail) throw Error('offline');return fetch(url,{...options,headers:{...options.headers,Origin:origin}})};
  let client=createBrowserClient(api,transport);
  return{api,bridge,calls,signals,getClient:()=>client,restart:()=>{client=createBrowserClient(api,transport)},focus:id=>{focused=id},select:id=>{selected=id},fail:v=>{fail=v}};
}
test('extension requests only the required permissions and excludes private windows/page contents',()=>{
  const manifest=JSON.parse(fs.readFileSync(path.join(ext,'manifest.json'),'utf8'));
  assert.equal(manifest.manifest_version,3);assert.equal(manifest.incognito,'not_allowed');
  assert.deepEqual(manifest.host_permissions,['http://127.0.0.1/*']);
  assert.deepEqual([...manifest.permissions].sort(),['alarms','storage']);assert.equal(manifest.content_scripts,undefined);assert.equal(manifest.externally_connectable,undefined);
});
test('extension pairs with real bridge, ignores background activations and sends only identifiers',async t=>{
  const f=await fixture(t);const c=f.getClient();await c.connect(f.bridge.createPairingCode(),'chrome');
  assert.equal((await c.status()).paired,true);assert.equal(f.signals[0].observation.kind,'snapshot');
  await c.activation({windowId:2,tabId:8});assert.equal(f.signals.length,1);
  await c.activation({windowId:1,tabId:9});assert.equal(f.signals.at(-1).observation.tabId,9);
  assert.deepEqual(Object.keys(f.calls.at(-1)).sort(),['at','kind','seq','tabId','windowId']);
  f.focus(-1);await c.focus(-1);assert.equal(f.signals.at(-1).observation.kind,'blur');
  await c.disconnect();assert.equal((await c.status()).paired,false);
});
test('worker restart keeps sequence and a failed send is never replayed as a stale switch',async t=>{
  const f=await fixture(t);await f.getClient().connect(f.bridge.createPairingCode(),'chrome');
  f.fail(true);await f.getClient().activation({windowId:1,tabId:8});f.fail(false);
  f.restart();await f.getClient().activation({windowId:1,tabId:9});
  assert.deepEqual(f.signals.map(s=>s.observation.tabId),[7,9]);assert.deepEqual(f.signals.map(s=>s.continuous),[false,false]);
  await f.getClient().activation({windowId:1,tabId:10});assert.equal(f.signals.at(-1).continuous,true);
  f.bridge.disconnectAll();await f.getClient().snapshot();assert.equal((await f.getClient().status()).paired,false);
});

test('an overloaded worker drops the ambiguous burst and resets continuity before counting again',async t=>{
  const f=await fixture(t);const c=f.getClient();await c.connect(f.bridge.createPairingCode(),'chrome');
  const original=f.api.windows.get;let release,entered;const started=new Promise(r=>{entered=r});
  f.api.windows.get=async id=>{if(!release)await new Promise(r=>{release=r;entered()});return original(id)};
  const first=c.activation({windowId:1,tabId:8});await started;
  const burst=Array.from({length:50},(_,i)=>c.activation({windowId:1,tabId:i+10}));
  release();await Promise.all([first,...burst]);
  const tail=f.signals.slice(1).map(s=>s.observation);
  assert.equal(tail.at(-1).kind,'blur');assert.ok(tail.filter(e=>e.kind==='activate').length<=1);
  await c.activation({windowId:1,tabId:100});assert.equal(f.signals.at(-1).observation.tabId,100);
});

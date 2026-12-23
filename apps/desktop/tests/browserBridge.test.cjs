const {test}=require('node:test');
const assert=require('node:assert/strict');
const {BrowserBridge}=require('../dist-electron/electron/main/browserBridge');
const origin='chrome-extension://'+'a'.repeat(32), otherOrigin='chrome-extension://'+'b'.repeat(32);
const fixture=async(t)=>{
  let current=true,now=Date.now(),events=[];const bridge=new BrowserBridge(()=>current,async(event,authorized)=>{if(authorized())events.push(event)},()=>{},()=>now);
  await bridge.start();t.after(()=>bridge.close());
  function code(){const code=bridge.createPairingCode();assert.match(code,/^ct1:\d+:[a-f0-9]{64}$/);const [,port,key]=code.split(':');return {port,key};}
  const post=async(port,path,key,body,src=origin,headers={})=>fetch(`http://127.0.0.1:${port}/v1/${path}`,{method:'POST',headers:{Origin:src,Authorization:`Bearer ${key}`,'Content-Type':'application/json',...headers},body:JSON.stringify(body)});
  const pair=async(c=code(),browser='chrome',src=origin)=>{const r=await post(c.port,'pair',c.key,{browser},src);assert.equal(r.status,200);return {...c,token:(await r.json()).token}};
  const event=(seq,tabId=seq,kind='activate')=>({seq,kind,at:now,windowId:1,tabId});
  return{bridge,code,post,pair,event,events,advance:ms=>{now+=ms},setCurrent:v=>{current=v}};
};
test('one-time expiring pairing code and scoped capability reject wrong origin or replay',async t=>{
  const f=await fixture(t);const c=f.code();assert.equal((await f.post(c.port,'pair',c.key,{browser:'chrome'},'https://example.test')).status,403);
  const p=await f.pair(c);assert.equal((await f.post(c.port,'pair',c.key,{browser:'chrome'})).status,401);
  assert.equal((await f.post(c.port,'observe',p.token,f.event(1),otherOrigin)).status,401);
  assert.equal((await f.post(c.port,'observe','0'.repeat(64),f.event(1))).status,401);
  assert.equal((await f.post(c.port,'observe',p.token,f.event(1))).status,204);assert.equal(f.events.length,1);
  const expired=f.code();f.advance(121000);assert.equal((await f.post(expired.port,'pair',expired.key,{browser:'edge'})).status,401);
});
test('strict protocol rejects raw URLs/titles, stale data and excessive bodies; gaps cannot count as continuity',async t=>{
  const f=await fixture(t);const p=await f.pair();
  assert.equal((await f.post(p.port,'observe',p.token,{...f.event(1),url:'https://example.test'})).status,400);
  assert.equal((await f.post(p.port,'observe',p.token,{...f.event(1),title:'x'.repeat(1000)})).status,413);
  assert.equal((await f.post(p.port,'observe',p.token,{...f.event(1),at:0})).status,400);
  assert.equal((await f.post(p.port,'observe',p.token,f.event(1))).status,204);
  assert.equal((await f.post(p.port,'observe',p.token,f.event(1))).status,204);
  assert.equal((await f.post(p.port,'observe',p.token,f.event(3))).status,204);
  assert.deepEqual(f.events.map(e=>e.continuous),[false,false]);
  assert.equal((await f.post(p.port,'observe',p.token,f.event(4))).status,204);assert.equal(f.events.at(-1).continuous,true);
});
test('replacing one browser pairing, disconnecting, and account retirement revoke capabilities',async t=>{
  const f=await fixture(t);const p=await f.pair(),replacement=await f.pair();
  assert.equal((await f.post(p.port,'observe',p.token,f.event(1))).status,401);
  assert.equal((await f.post(replacement.port,'observe',replacement.token,f.event(1))).status,204);
  f.bridge.disconnectAll();assert.equal((await f.post(replacement.port,'observe',replacement.token,f.event(2))).status,401);
  const next=await f.pair();f.setCurrent(false);assert.equal((await f.post(next.port,'observe',next.token,f.event(1))).status,403);assert.equal(f.events.length,1);
});

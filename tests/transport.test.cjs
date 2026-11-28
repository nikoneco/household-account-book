const {test}=require('node:test');
const assert=require('node:assert/strict');
let api;
const apiReady=import('../web/transport.js').then(value=>api=value);
function harness(timeoutMs=1000, standalone=false) {
 const listeners=new Set(), sent=[], frames=[];
 const win={navigator:{standalone},addEventListener(_,fn){listeners.add(fn)},removeEventListener(_,fn){listeners.delete(fn)}};
 const source={postMessage(message,origin){sent.push({message,origin}); if (h.onSend) h.onSend(message)}};
 const document={createElement(){return {remove(){this.removed=true},setAttribute(){},addEventListener(name,fn){this[name]=fn},contentWindow:{length:0}}},body:{append(frame){frames.push(frame)}}};
 const h={sent,frames,source,win,document,emit(data,origin='https://example-script.googleusercontent.com',sender=source){for(const fn of listeners)fn({data,origin,source:sender})},listeners};
 h.transport=api.createTransport({bridgeUrl:'https://script.google.com/macros/s/example/exec'},{window:win,document,crypto:globalThis.crypto,timeoutMs});
 h.channel=new URL(frames[0].src).searchParams.get('channel');
 h.ready=()=>h.emit({type:'household:ready',channel:h.channel});
 h.respond=(message,result)=>h.emit({type:'household:response',channel:h.channel,id:message.id,ok:true,result});
 return h;
}
test('Google origin handshake pins source; forged ready and response cannot resolve',async()=>{
 await apiReady; const h=harness();
 const preparation=h.transport.prepareLogin();
 h.emit({type:'household:ready',channel:h.channel},'https://evil.example');
 await new Promise(resolve=>setImmediate(resolve)); assert.equal(h.sent.length,0);
 h.ready(); await new Promise(resolve=>setImmediate(resolve));
 assert.equal(h.sent.length,1); const request=h.sent[0].message;
 h.emit({type:'household:response',channel:h.channel,id:request.id,ok:true,result:{state:'forged'}},'https://evil.example');
 h.emit({type:'household:response',channel:h.channel,id:request.id,ok:true,result:{state:'forged'}},'https://example-script.googleusercontent.com',{});
 h.emit({type:'household:response',channel:'wrong',id:request.id,ok:true,result:{state:'forged'}});
 h.respond(request,{state:'trusted'}); assert.equal((await preparation).state,'trusted'); h.transport.close();
});
test('standalone bridge distinguishes an incomplete load from a rejected ready event',async()=>{
 await apiReady;
 const h=harness(1000,true);
 try {
  const frame=h.frames[0];
  assert.equal(frame.className,'standalone-bridge');
  assert.equal(frame.tabIndex,-1);
  assert.deepEqual(h.transport.connectionDetails(),{frameLoad:'なし',nestedFrame:'なし',ready:'応答なし'});
  frame.contentWindow.length=1;
  frame.load();
  const preparation=h.transport.prepareLogin();
  h.emit({type:'household:ready',channel:h.channel},'https://example-script.googleusercontent.com',null);
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(h.sent.length,0);
  assert.deepEqual(h.transport.connectionDetails(),{frameLoad:'あり',nestedFrame:'あり',ready:'送信元の画面を確認できない'});
  h.onSend=message=>h.respond(message,{state:'trusted'});
  h.ready();
  assert.deepEqual(await preparation,{state:'trusted'});
 } finally { h.transport.close(); }
});
test('anonymous data operations reject locally; session never enters iframe URL',async()=>{
 await apiReady;const h=harness();h.ready();
 await assert.rejects(h.transport.load(),{code:'UNAUTHENTICATED'});
 h.onSend=message=>h.respond(message,{session:'private-session',expiresAt:1});
 await h.transport.login('one-use-code','state');
 assert.ok(!h.frames[0].src.includes('private-session'));
 assert.ok(!h.frames[0].src.includes('one-use-code'));
 await h.transport.logout();await assert.rejects(h.transport.load(),{code:'UNAUTHENTICATED'});
 h.transport.close();assert.equal(h.listeners.size,0);assert.equal(h.frames[0].removed,true);
});
test('ambiguous timeout retry uses same operation ID, revision and payload',async()=>{
 await apiReady;const h=harness(20);h.ready();let mutationCount=0;
 h.onSend=message=>{if(message.method==='authLogin')h.respond(message,{session:'session'});else if(++mutationCount===2)h.respond(message,{state:{revision:2},result:{id:'stable'}})};
 await h.transport.login('code','state');
 const command={type:'saveIncome',operationId:'same-op',expectedRevision:1,payload:{month:'2026-10',amount:250000}};
 const promise=h.transport.mutate(command); command.payload.amount=1;
 const result=await promise;assert.equal(result.result.id,'stable');
 const payloads=h.sent.filter(x=>x.message.method==='rpc').map(x=>x.message.payload.payload);
 assert.equal(payloads.length,2);assert.deepEqual(payloads[0],payloads[1]);assert.equal(payloads[0].payload.amount,250000);h.transport.close();
});
test('server authentication rejection discards session',async()=>{
 await apiReady;const h=harness();h.ready();
 h.onSend=message=>{if(message.method==='authLogin')h.respond(message,{session:'session'});else h.emit({type:'household:response',channel:h.channel,id:message.id,ok:false,error:{code:'UNAUTHENTICATED',message:'expired'}})};
 await h.transport.login('code','state');await assert.rejects(h.transport.load(),{code:'UNAUTHENTICATED'});const count=h.sent.length;
 await assert.rejects(h.transport.load(),{code:'UNAUTHENTICATED'});assert.equal(h.sent.length,count);h.transport.close();
});
test('connection rejects invalid endpoint and close cancels pending work',async()=>{
 await apiReady;assert.throws(()=>api.createTransport({bridgeUrl:'https://evil.example/exec'},{window:{},document:{},crypto:globalThis.crypto}),{code:'CONFIGURATION'});
 const h=harness();const waiting=h.transport.prepareLogin();h.transport.close();await assert.rejects(waiting,{code:'CLOSED'});
});

test('restore validates session on server before allowing ledger requests',async()=>{
 await apiReady;const h=harness();h.ready();const saved={session:'a'.repeat(64),expiresAt:Date.now()+3600000};
 const restored=h.transport.restore(saved);
 await assert.rejects(h.transport.load(),{code:'UNAUTHENTICATED'});
 await new Promise(resolve=>setImmediate(resolve));
 const request=h.sent.at(-1).message;
 assert.equal(request.method,'rpc');assert.equal(request.payload.operation,'sessionInfo');assert.equal(request.payload.session,saved.session);
 h.respond(request,{role:'viewer',expiresAt:saved.expiresAt});
 assert.deepEqual(await restored,{...saved,role:'viewer'});
 h.onSend=message=>h.respond(message,{revision:0});await h.transport.load();
 assert.equal(h.sent.at(-1).message.payload.operation,'load');h.transport.close();
});

test('bootstrap restore installs session only after role, expiry and state validation in one RPC',async()=>{
 await apiReady;const saved={session:'a'.repeat(64),expiresAt:Date.now()+30*86400000};
 const h=harness();h.ready();h.onSend=message=>h.respond(message,{role:'editor',expiresAt:saved.expiresAt,state:{schemaVersion:1,revision:4,expenses:[]}});
 const result=await h.transport.restore(saved,{load:true});
 assert.equal(result.state.revision,4);assert.equal(h.sent.length,1);assert.equal(h.sent[0].message.payload.operation,'bootstrap');
 h.transport.close();
 for(const bad of [{role:'bad'}, {expiresAt:1}, {expiresAt:Date.now()+31*86400000}, {state:null}, {state:{schemaVersion:1,revision:-1}}]){
  const client=harness();client.ready();client.onSend=message=>client.respond(message,{role:'editor',expiresAt:saved.expiresAt,state:{schemaVersion:1,revision:0},...bad});
  await assert.rejects(client.transport.restore(saved,{load:true}));
  await assert.rejects(client.transport.load(),{code:'UNAUTHENTICATED'});client.transport.close();
 }
});

test('transient bootstrap failure can retry without deleting saved token, logout wins during bootstrap',async()=>{
 await apiReady;const h=harness();h.ready();const saved={session:'a'.repeat(64),expiresAt:Date.now()+30*86400000};
 h.onSend=message=>h.emit({type:'household:response',channel:h.channel,id:message.id,ok:false,error:{code:'BUSY',message:'retry'}});
 await assert.rejects(h.transport.restore(saved,{load:true}),{code:'BUSY'});assert.equal(saved.session,'a'.repeat(64));
 h.onSend=message=>h.respond(message,{role:'editor',expiresAt:saved.expiresAt,state:{schemaVersion:1,revision:0}});
 await h.transport.restore(saved,{load:true});
 h.onSend=null;
 const pending=h.transport.restore(saved,{load:true}),rejected=assert.rejects(pending,{code:'CLOSED'});
 await new Promise(resolve=>setImmediate(resolve));const request=h.sent.at(-1).message;
 h.onSend=message=>h.respond(message,{loggedOut:true});await h.transport.logout();
 h.respond(request,{role:'editor',expiresAt:saved.expiresAt,state:{schemaVersion:1,revision:0}});await rejected;
 await assert.rejects(h.transport.load(),{code:'UNAUTHENTICATED'});h.transport.close();
});

test('logout after failed bootstrap revokes known token without authorizing ledger access',async()=>{
 await apiReady;
 for(const failure of ['BUSY','TIMEOUT']){
  const h=harness(20);h.ready();const saved={session:'a'.repeat(64),expiresAt:Date.now()+30*86400000};
  const serverSessions=new Set([saved.session]);
  h.onSend=message=>{
   if(failure==='BUSY')h.emit({type:'household:response',channel:h.channel,id:message.id,ok:false,error:{code:'BUSY',message:'retry'}});
  };
  await assert.rejects(h.transport.restore(saved,{load:true}),{code:failure});
  await assert.rejects(h.transport.load(),{code:'UNAUTHENTICATED'});
  h.onSend=message=>{
   assert.equal(message.method,'authLogout');serverSessions.delete(message.payload.session);h.respond(message,{loggedOut:true});
  };
  await h.transport.logout();assert.equal(serverSessions.size,0);
  assert.equal(h.sent.filter(item=>item.message.method==='authLogout').length,1);
  await h.transport.logout();assert.equal(h.sent.filter(item=>item.message.method==='authLogout').length,1);
  h.transport.close();
  const fresh=harness();fresh.ready();fresh.onSend=message=>{
   assert.equal(serverSessions.has(message.payload.session),false);
   fresh.emit({type:'household:response',channel:fresh.channel,id:message.id,ok:false,error:{code:'AUTH_REQUIRED',message:'revoked'}});
  };
  await assert.rejects(fresh.transport.restore(saved,{load:true}),{code:'AUTH_REQUIRED'});fresh.transport.close();
 }
});

test('stale restore failure cannot discard newer failed restoration revocation candidate',async()=>{
 await apiReady;const h=harness();h.ready();
 const older=h.transport.restore({session:'a'.repeat(64)},{load:true}),olderRejected=assert.rejects(older,{code:'AUTH_REQUIRED'});
 await new Promise(resolve=>setImmediate(resolve));const old=h.sent.at(-1).message;
 const newer=h.transport.restore({session:'b'.repeat(64)},{load:true}),newerRejected=assert.rejects(newer,{code:'BUSY'});
 await new Promise(resolve=>setImmediate(resolve));const current=h.sent.at(-1).message;
 h.emit({type:'household:response',channel:h.channel,id:current.id,ok:false,error:{code:'BUSY',message:'retry'}});await newerRejected;
 h.emit({type:'household:response',channel:h.channel,id:old.id,ok:false,error:{code:'AUTH_REQUIRED',message:'stale'}});await olderRejected;
 h.onSend=message=>h.respond(message,{loggedOut:true});await h.transport.logout();
 assert.deepEqual(h.sent.filter(item=>item.message.method==='authLogout').map(item=>item.message.payload.session),['a'.repeat(64),'b'.repeat(64)]);
 await assert.rejects(h.transport.load(),{code:'UNAUTHENTICATED'});h.transport.close();
});

test('logout prevents pending login and restore responses from reauthenticating',async()=>{
 await apiReady;
 for(const action of ['login','restore']){
  const h=harness();h.ready();
  const pending=action==='login'?h.transport.login('code','state'):h.transport.restore({session:'a'.repeat(64)});
  await new Promise(resolve=>setImmediate(resolve));const request=h.sent.at(-1).message;
  h.onSend=message=>h.respond(message,{loggedOut:true});
  await h.transport.logout();
  h.respond(request,{session:'a'.repeat(64),role:'editor',expiresAt:Date.now()+3600000});
  await assert.rejects(pending,{code:'CLOSED'});await assert.rejects(h.transport.load(),{code:'UNAUTHENTICATED'});
  h.transport.close();
 }
});

test('logout during restore revokes the saved token before close; a fresh transport cannot restore it',async()=>{
 await apiReady;const h=harness();h.ready();
 const saved={session:'a'.repeat(64),expiresAt:Date.now()+3500000};
 const serverSessions=new Set([saved.session]);
 const serve=client=>message=>{
  if(message.method==='authLogout'){
   assert.equal(message.payload.session,saved.session);serverSessions.delete(message.payload.session);
   client.respond(message,{loggedOut:true});
  }else if(!serverSessions.has(message.payload.session)){
   client.emit({type:'household:response',channel:client.channel,id:message.id,ok:false,error:{code:'AUTH_REQUIRED',message:'revoked'}});
  }else client.respond(message,{role:'editor',expiresAt:saved.expiresAt});
 };
 const restoring=h.transport.restore(saved);
 const rejected=assert.rejects(restoring,{code:'CLOSED'});
 await new Promise(resolve=>setImmediate(resolve));const validation=h.sent.at(-1).message;
 await assert.rejects(h.transport.load(),{code:'UNAUTHENTICATED'});
 h.onSend=serve(h);await h.transport.logout();
 assert.equal(h.sent.at(-1).message.method,'authLogout');assert.equal(serverSessions.size,0);
 // Even a previously valid, late validation result cannot repopulate the client.
 h.respond(validation,{role:'editor',expiresAt:saved.expiresAt});await rejected;
 h.transport.close();
 const fresh=harness();fresh.ready();fresh.onSend=serve(fresh);
 await assert.rejects(fresh.transport.restore(saved),{code:'AUTH_REQUIRED'});
 await assert.rejects(fresh.transport.load(),{code:'UNAUTHENTICATED'});fresh.transport.close();
});

test('an older restore rejection cannot clear a newer login or its pending restore token',async()=>{
 await apiReady;const h=harness();h.ready();
 const stale=h.transport.restore({session:'a'.repeat(64)});
 const staleRejected=assert.rejects(stale,{code:'AUTH_REQUIRED'});
 await new Promise(resolve=>setImmediate(resolve));const old=h.sent.at(-1).message;
 h.onSend=message=>h.respond(message,{session:'b'.repeat(64),role:'editor',expiresAt:Date.now()+3500000});
 await h.transport.login('code','state');
 h.emit({type:'household:response',channel:h.channel,id:old.id,ok:false,error:{code:'AUTH_REQUIRED',message:'old rejection'}});
 await staleRejected;
 h.onSend=message=>h.respond(message,{revision:0});await h.transport.load();
 assert.equal(h.sent.at(-1).message.payload.session,'b'.repeat(64));h.transport.close();
 const fresh=harness();fresh.ready();
 const first=fresh.transport.restore({session:'a'.repeat(64)});const firstRejected=assert.rejects(first,{code:'AUTH_REQUIRED'});
 await new Promise(resolve=>setImmediate(resolve));const firstRequest=fresh.sent.at(-1).message;
 const second=fresh.transport.restore({session:'b'.repeat(64)});const secondRejected=assert.rejects(second,{code:'CLOSED'});
 await new Promise(resolve=>setImmediate(resolve));const secondRequest=fresh.sent.at(-1).message;
 fresh.emit({type:'household:response',channel:fresh.channel,id:firstRequest.id,ok:false,error:{code:'AUTH_REQUIRED',message:'old rejection'}});await firstRejected;
 fresh.onSend=message=>fresh.respond(message,{loggedOut:true});await fresh.transport.logout();
 assert.equal(fresh.sent.at(-1).message.payload.session,'b'.repeat(64));
 fresh.respond(secondRequest,{role:'editor',expiresAt:Date.now()+3500000});await secondRejected;fresh.transport.close();
});

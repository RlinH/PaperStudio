import test from 'node:test';
import assert from 'node:assert/strict';
import {studio,workspace,stop,agentToken} from './fixtures.mjs';

test('iPad sharing is off by default and restricted to the desktop session',async()=>{
  const app=await studio(await workspace('ipad-'));
  try{
    assert.equal((await app.request('/ipad')).share,undefined);
    const response=await fetch(app.origin+'/api/v1/ipad',{headers:{Authorization:'Bearer '+agentToken}});
    assert.equal(response.status,403);
    const a='/ipad/notes/'+'a'.repeat(24);
    await app.request(a,{method:'POST',body:{text:'test note'}});
    assert.equal((await app.request(a))[0].text,'test note');
    assert.deepEqual(await app.request('/ipad/notes/'+'b'.repeat(24)),[]);
  }finally{await stop(app.server);}
});
import assert from 'node:assert/strict';
import { parseTwilioCallback } from './callback-validation.ts';

const sid='SM0123456789abcdef0123456789abcdef';
Deno.test('callback validation accepts canceled as a terminal provider status',()=>{
  assert.deepEqual(parseTwilioCallback({MessageSid:sid,MessageStatus:'canceled',ErrorCode:''}),{
    messageSid:sid,messageStatus:'canceled',errorCode:null,
  });
});

Deno.test('callback validation rejects unsupported status and malformed message SID',()=>{
  assert.throws(()=>parseTwilioCallback({MessageSid:sid,MessageStatus:'mystery'}));
  assert.throws(()=>parseTwilioCallback({MessageSid:'bad',MessageStatus:'sent'}));
});

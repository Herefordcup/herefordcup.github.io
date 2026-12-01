const MESSAGE_SID_PATTERN=/^SM[0-9a-f]{32}$/i;
export const TWILIO_MESSAGE_STATUSES=new Set(['accepted','queued','sending','sent','delivered','undelivered','failed','canceled']);

export function parseTwilioCallback(parameters:Record<string,string>){
  const messageSid=parameters.MessageSid??'';
  const messageStatus=parameters.MessageStatus??'';
  const errorCode=parameters.ErrorCode||null;
  if(!MESSAGE_SID_PATTERN.test(messageSid))throw new Error('Invalid callback message SID');
  if(!TWILIO_MESSAGE_STATUSES.has(messageStatus))throw new Error('Unsupported callback status');
  return{messageSid,messageStatus,errorCode};
}

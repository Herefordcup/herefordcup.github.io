const UUID_PATTERN=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const ISO_TIMESTAMP_PATTERN=/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:Z|([+-])(\d{2}):(\d{2}))$/;

export type Environment=Record<string,string|undefined>;
export type SmsRollout={allowAll:boolean;allowedUserIds:Set<string>;notBefore:Date};

export function canonicalTwilioCallbackUrl(supabaseUrl:string,callbackUrl:string){
  let base:URL;
  try{base=new URL(supabaseUrl);}catch{throw new Error('SUPABASE_URL must be a valid URL');}
  if(base.protocol!=='https:'||base.username||base.password||base.origin!==supabaseUrl){
    throw new Error('SUPABASE_URL must be an exact HTTPS origin without delimiters or paths');
  }
  const expected=`${supabaseUrl}/functions/v1/twilio-webhooks`;
  if(callbackUrl!==expected)throw new Error('TWILIO_STATUS_CALLBACK_URL must exactly match the canonical webhook URL');
  return expected;
}

function validIsoTimestamp(value:string){
  const match=ISO_TIMESTAMP_PATTERN.exec(value);
  if(!match)return false;
  const [,yearText,monthText,dayText,hourText,minuteText,secondText,,offsetHourText='0',offsetMinuteText='0']=match;
  const year=Number(yearText),month=Number(monthText),day=Number(dayText);
  const hour=Number(hourText),minute=Number(minuteText),second=Number(secondText);
  const offsetHour=Number(offsetHourText),offsetMinute=Number(offsetMinuteText);
  const daysInMonth=new Date(Date.UTC(year,month,0)).getUTCDate();
  return month>=1&&month<=12&&day>=1&&day<=daysInMonth&&hour<=23&&minute<=59&&second<=59
    &&offsetHour<=23&&offsetMinute<=59&&Number.isFinite(Date.parse(value));
}

export function parseSmsRollout(allowlistValue:string,notBeforeValue:string):SmsRollout{
  const entries=allowlistValue.split(',').map(value=>value.trim()).filter(Boolean);
  if(!entries.length)throw new Error('NOTIFICATION_SMS_ALLOWED_USER_IDS must not be empty');
  if(entries.includes('*')&&!(entries.length===1&&entries[0]==='*'))throw new Error('SMS rollout wildcard must be the only allowlist entry');
  if(entries[0]!=='*'&&entries.some(value=>!UUID_PATTERN.test(value)))throw new Error('SMS rollout allowlist contains an invalid UUID');
  if(!validIsoTimestamp(notBeforeValue))throw new Error('NOTIFICATION_SMS_NOT_BEFORE must be a valid ISO timestamp');
  return{allowAll:entries[0]==='*',allowedUserIds:new Set(entries.map(value=>value.toLowerCase())),notBefore:new Date(notBeforeValue)};
}

export function smsDeliveryEligibility(rollout:SmsRollout,userId:string,createdAt:string):{allowed:boolean;reason?:string}{
  if(!rollout.allowAll&&!rollout.allowedUserIds.has(userId.toLowerCase()))return{allowed:false,reason:'Recipient is outside the controlled SMS allowlist'};
  const created=Date.parse(createdAt);
  if(!Number.isFinite(created)||created<rollout.notBefore.getTime())return{allowed:false,reason:'SMS delivery predates the controlled rollout cutover'};
  return{allowed:true};
}

export function evaluateHealth(env:Environment){
  const emailReady=Boolean(env.NOTIFICATION_WORKER_SECRET&&env.SUPABASE_URL&&env.SUPABASE_SERVICE_ROLE_KEY);
  const smsEnabled=(env.NOTIFICATION_SMS_ENABLED??'false').toLowerCase()==='true';
  let callbackReady=false;
  try{canonicalTwilioCallbackUrl(env.SUPABASE_URL??'',env.TWILIO_STATUS_CALLBACK_URL??'');callbackReady=true;}catch{/* fail closed */}
  const smsConfigured=Boolean(env.TWILIO_ACCOUNT_SID&&env.TWILIO_API_KEY_SID&&env.TWILIO_API_KEY_SECRET
    &&env.TWILIO_MESSAGING_SERVICE_SID&&env.TWILIO_AUTH_TOKEN&&callbackReady);
  let rolloutReady=false;
  try{parseSmsRollout(env.NOTIFICATION_SMS_ALLOWED_USER_IDS??'',env.NOTIFICATION_SMS_NOT_BEFORE??'');rolloutReady=true;}catch{/* fail closed */}
  const smsReady=smsConfigured&&rolloutReady&&Boolean(env.SUPABASE_URL&&env.SUPABASE_SERVICE_ROLE_KEY);
  return{ready:emailReady&&(!smsEnabled||smsReady),emailReady,smsEnabled,smsConfigured,smsReady};
}

export function environmentSnapshot():Environment{
  const keys=['NOTIFICATION_WORKER_SECRET','SUPABASE_URL','SUPABASE_SERVICE_ROLE_KEY','NOTIFICATION_SMS_ENABLED',
    'TWILIO_ACCOUNT_SID','TWILIO_API_KEY_SID','TWILIO_API_KEY_SECRET','TWILIO_MESSAGING_SERVICE_SID','TWILIO_AUTH_TOKEN',
    'TWILIO_STATUS_CALLBACK_URL','NOTIFICATION_SMS_ALLOWED_USER_IDS','NOTIFICATION_SMS_NOT_BEFORE'];
  return Object.fromEntries(keys.map(key=>[key,Deno.env.get(key)]));
}

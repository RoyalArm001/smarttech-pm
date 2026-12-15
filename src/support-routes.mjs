import { randomUUID } from 'node:crypto';
import { HttpError, rejectUnknownFields, str } from './validation.mjs';
import { isMailConfigured, sendMail } from './mail.mjs';

export const SUPPORT_MAX_IMAGE_BYTES = 1024 * 1024;
export function validateSupportReport(body) {
  rejectUnknownFields(body, ['subject','description','category','urgency','steps','expected','context','attachments','language']);
  const out = {};
  for (const [key,max] of Object.entries({subject:120,description:4000,steps:2000,expected:1000,context:1000})) {
    out[key] = str(body[key], key, {max,required:['subject','description'].includes(key)});
  }
  if (!['bug','question','access','other'].includes(body.category) || !['normal','high','urgent'].includes(body.urgency)) {
    throw new HttpError(400,'Invalid report options','SUPPORT_INVALID');
  }
  out.category=body.category; out.urgency=body.urgency;
  out.language=['am','ru','en'].includes(body.language)?body.language:'ru';
  if (!Array.isArray(body.attachments) || body.attachments.length>3) throw new HttpError(400,'Invalid attachments','SUPPORT_IMAGES');
  out.attachments=body.attachments.map(a=>{
    rejectUnknownFields(a,['name','type','base64']);
    if (typeof a.base64!=='string' || a.base64.length>Math.ceil(SUPPORT_MAX_IMAGE_BYTES/3)*4
        || !/^[A-Za-z0-9+/]+={0,2}$/.test(a.base64)) throw new HttpError(400,'Invalid image','SUPPORT_IMAGES');
    const content=Buffer.from(a.base64,'base64');
    const png=content.length>=24 && content.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10]));
    const jpeg=content.length>=4 && content[0]===255 && content[1]===216 && content[2]===255;
    const webp=content.length>=12 && content.toString('ascii',0,4)==='RIFF' && content.toString('ascii',8,12)==='WEBP';
    if (!content.length || content.length>SUPPORT_MAX_IMAGE_BYTES || content.toString('base64')!==a.base64
        || !((a.type==='image/png'&&png)||(a.type==='image/jpeg'&&jpeg)||(a.type==='image/webp'&&webp))) {
      throw new HttpError(400,'Invalid image','SUPPORT_IMAGES');
    }
    return {filename:str(a.name,'name',{required:true,max:150}),contentType:a.type,content};
  });
  return out;
}

// Reuse the existing shared MySQL rate buckets, isolated from login keys by namespace.
function claimAttempt(db, userId) {
  const now=Date.now(), key=`support:${userId}`, windowMs=10*60*1000;
  db.tx(()=>{
    db.run('INSERT IGNORE INTO login_rate_limits (bucket_key, attempts, first_attempt_at, updated_at) VALUES (?, 0, ?, ?)',key,now,now);
    const row=db.get('SELECT attempts, first_attempt_at FROM login_rate_limits WHERE bucket_key = ? FOR UPDATE',key);
    const reset=now-Number(row.first_attempt_at)>=windowMs;
    if (!reset && Number(row.attempts)>=3) throw new HttpError(429,'Please retry later','SUPPORT_RATE_LIMIT');
    db.run('UPDATE login_rate_limits SET attempts = ?, first_attempt_at = ?, updated_at = ? WHERE bucket_key = ?',reset?1:Number(row.attempts)+1,reset?now:row.first_attempt_at,now,key);
  });
}

export function registerSupportRoutes(route, {db,cfg,deliver=sendMail,mailReady=isMailConfigured}) {
  route('POST','/api/support/report',{maxBodyBytes:5*1024*1024},async({user,body})=>{
    if (!user || !user.id) throw new HttpError(401,'Authentication required');
    const report=validateSupportReport(body);
    if (!mailReady(cfg)) throw new HttpError(503,'Support mail is unavailable','SUPPORT_UNAVAILABLE');
    const recipients=db.all("SELECT id, email FROM users WHERE access = 'super_admin' AND active = 1 AND COALESCE(account_status, 'active') = 'active' AND deleted_at IS NULL ORDER BY id");
    if (!recipients.length) throw new HttpError(503,'Support mail is unavailable','SUPPORT_UNAVAILABLE');
    claimAttempt(db,user.id);
    const reportId=randomUUID();
    const labels={
      am:['Օգնություն','Ուղարկող','Տեսակ','Հրատապություն','Թեմա','Նկարագրություն','Խնդիրը կրկնելու քայլերը','Սպասվող արդյունք','Երբ և որտեղ նկատվեց / համատեքստ','Նկարներ','Ուղարկման ժամանակ'],
      ru:['Поддержка','Отправитель','Тип','Срочность','Тема','Описание','Шаги воспроизведения','Ожидаемый результат','Когда и где замечено / контекст','Изображения','Время отправки'],
      en:['Support','From','Category','Priority','Subject','Description','Steps to reproduce','Expected result','When and where noticed / context','Images','Submitted'],
    }[report.language];
    const values={am:{bug:'Սխալ',question:'Հարց',access:'Հասանելիության խնդիր',other:'Այլ',normal:'Սովորական',high:'Բարձր',urgent:'Հրատապ'},ru:{bug:'Ошибка',question:'Вопрос',access:'Доступ',other:'Другое',normal:'Обычная',high:'Высокая',urgent:'Срочно'},en:{bug:'Bug',question:'Question',access:'Access issue',other:'Other',normal:'Normal',high:'High',urgent:'Urgent'}}[report.language];
    const text=[`SmartTech PM ${labels[0]} #${reportId}`,`${labels[1]}: ${user.name || ''} <${user.email || ''}> (ID ${user.id})`,
      `${labels[2]}: ${values[report.category]}`,`${labels[3]}: ${values[report.urgency]}`,`${labels[4]}: ${report.subject}`,
      `${labels[5]}:\n${report.description}`,`${labels[6]}:\n${report.steps || '-'}`,
      `${labels[7]}:\n${report.expected || '-'}`,`${labels[8]}:\n${report.context || '-'}`,
      `${labels[9]}: ${report.attachments.length}`,`${labels[10]}: ${new Date().toISOString()}`].join('\n\n');
    let accepted=0;
    for (const recipient of recipients) {
      try {
        await deliver(cfg,{to:recipient.email,subject:`[${labels[0]} / ${values[report.urgency]}] ${report.subject}`,text,attachments:report.attachments});
        accepted++;
      } catch { /* Never return SMTP credentials, server errors or recipient addresses. */ }
    }
    if (!accepted) throw new HttpError(502,'Support mail was not accepted','SUPPORT_DELIVERY_FAILED');
    return {ok:true,reportId,delivery:accepted===recipients.length?'accepted':'partial'};
  });
}

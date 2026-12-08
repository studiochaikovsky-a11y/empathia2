import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {deliverPending} from '../services/sales-mail/worker.mjs';

function fixture(send, includeRussian = false) {
  const local = new DatabaseSync(':memory:');
  local.exec(`CREATE TABLE leads(id INTEGER PRIMARY KEY, source, name, email, phone, message, interest, page, utm_campaign);
    CREATE TABLE lead_delivery(lead_id INTEGER,channel,state,code,http_status,updated_at,PRIMARY KEY(lead_id,channel));
    INSERT INTO leads(id,source,email) VALUES(51,'empathia-seychelles.com','client@example.org'),(52,'empathiavillage.ru','another@example.org');
    INSERT INTO lead_delivery VALUES(51,'email','pending','sales_mail_0',NULL,'2026-01-01'),(52,'email','pending','sales_mail_0',NULL,'2026-01-01');`);
  if (!includeRussian) local.exec('DELETE FROM lead_delivery WHERE lead_id=52');
  const env = {MAIL:{send},DB:{prepare(sql) {return {bind(...args) {
    return {all:async()=>({results:local.prepare(sql).all(...args)}),run:async()=>({meta:local.prepare(sql).run(...args)})};
  }};}}};
  return {env,state:id=>local.prepare("SELECT state,code FROM lead_delivery WHERE lead_id=?").get(id)};
}
test('concurrent queue runs deliver exactly one notice per Russian and English receipt to sales', async () => {
  const messages=[];
  const {env,state}=fixture(async message=>{messages.push(message);return {messageId:'provider-receipt'};},true);
  await Promise.all([deliverPending(env),deliverPending(env)]);
  await deliverPending(env);
  assert.equal(messages.length,2);
  assert.equal(messages[1].to,'sales@empathia-seychelles.com');
  assert.match(messages[1].subject,/русский сайт/);
  assert.match(messages[1].text,/UACC-REF: site:empathia-ru:52/);
  assert.ok(messages[1].text.includes('https://empathiavillage.ru/'));
  assert.equal(messages[0].to,'sales@empathia-seychelles.com');
  assert.match(messages[0].text,/UACC-REF: site:empathia-en:51/);
  assert.equal(state(51).state,'accepted');
  assert.equal(state(52).state,'accepted');
});
test('a confirmed rate limit retries later; a lost receipt never resends blindly',async()=>{
  let sends=0;
  const {env,state}=fixture(async()=>{sends++; if(sends===1)throw Object.assign(Error(),{code:'E_RATE_LIMIT_EXCEEDED'});if(sends===2)throw Error('response lost');});
  const now=new Date('2026-12-08T17:00:00Z');
  await deliverPending(env,now);await deliverPending(env,now);
  assert.equal(state(51).code,'sales_mail_1');assert.equal(sends,1);
  await deliverPending(env,new Date(now.getTime()+121000));await deliverPending(env,new Date(now.getTime()+180000));
  assert.equal(state(51).state,'uncertain');assert.equal(sends,2);
});

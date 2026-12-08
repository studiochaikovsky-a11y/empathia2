const sales = 'sales@empathia-seychelles.com';
const sender = 'enquiries@forms.empathia-seychelles.com';
const english = 'empathia-seychelles.com';
const russian = 'empathiavillage.ru';
const retryMinutes = [2, 10, 30, 120, 360];
const transient = new Set(['E_EMAIL_SENDING_NOT_READY','E_RATE_LIMIT_EXCEEDED','E_DAILY_LIMIT_EXCEEDED']);
const rejected = new Set(['E_RECIPIENT_NOT_ALLOWED','E_RECIPIENT_PLAN_RESTRICTED','E_SENDER_NOT_VERIFIED',
  'E_SENDER_DOMAIN_NOT_CONFIGURED','E_SENDER_DOMAIN_NOT_AVAILABLE','E_RECIPIENT_SUPPRESSED',
  'E_VALIDATION_ERROR','E_ACCOUNT_SUSPENDED','E_DELIVERY_FAILED']);

export function notice(lead) {
  const clean = value => String(value || '').replace(/[\r\n\u0000-\u001f]+/g, ' ').trim().slice(0, 500);
  const fields = [['Имя',lead.name], ['Телефон',lead.phone], ['Email',lead.email],
    ['Интерес',lead.interest], ['Сообщение',lead.message], ['Страница',lead.page], ['Кампания',lead.utm_campaign]];
  const replyTo = String(lead.email || '');
  const ru = lead.source === russian;
  if (!ru && lead.source !== english) throw new Error('Unsupported sales website');
  return {
    from: {name:'Empathia Village',email:sender}, to:sales,
    subject: 'Новая заявка №' + lead.id + ' — Empathia Village · ' + (ru ? 'русский сайт' : 'английский сайт'),
    text: ['UACC-REF: site:empathia-' + (ru ? 'ru' : 'en') + ':' + lead.id,'Сайт: https://' + lead.source + '/', '',
      ...fields.filter(([,v])=>clean(v)).map(([key,v])=>key+': '+clean(v))].join('\n'),
    ...(/^[^\s<>,;:@]+@[^\s<>,;:@]+\.[^\s<>,;:@]+$/.test(replyTo) && replyTo.length <= 254 ? {replyTo} : {}),
  };
}

export async function deliverPending(env, now = new Date()) {
  const stamp = now.toISOString();
  const jobs = await env.DB.prepare(`SELECT l.id,l.source,l.name,l.email,l.phone,l.message,l.interest,l.page,l.utm_campaign,d.code
    FROM lead_delivery d JOIN leads l ON l.id=d.lead_id
    WHERE d.channel='email' AND d.state='pending' AND d.code GLOB 'sales_mail_[0-5]'
      AND d.updated_at<=? AND l.source IN (?,?) ORDER BY d.updated_at,l.id LIMIT 10`).bind(stamp, english, russian).all();
  for (const job of jobs.results) {
    // Reserve delivery before contacting the provider. An ambiguous send must never be replayed automatically.
    const claimed = await env.DB.prepare(`UPDATE lead_delivery SET state='sending',updated_at=?
      WHERE lead_id=? AND channel='email' AND state='pending' AND code=? AND updated_at<=?`)
      .bind(stamp, job.id, job.code, stamp).run();
    if (!claimed.meta.changes) continue;
    let state = 'accepted', code = 'sales_mail_accepted', when = stamp;
    try {
      const result = await env.MAIL.send(notice(job));
      if (!result?.messageId) throw new Error('missing_receipt');
    } catch (error) {
      const reason = error?.code || String(error?.message || '').match(/\bE_[A-Z_]+\b/)?.[0];
      const attempt = Number(job.code.slice(-1));
      if (transient.has(reason) && attempt < retryMinutes.length) {
        state = 'pending'; code = 'sales_mail_' + (attempt + 1);
        when = new Date(now.getTime() + retryMinutes[attempt]*60000).toISOString();
      } else {
        const certain = transient.has(reason) || rejected.has(reason);
        state = certain ? 'failed' : 'uncertain';
        code = certain ? reason : 'sales_mail_uncertain';
      }
    }
    await env.DB.prepare(`UPDATE lead_delivery SET state=?,code=?,http_status=NULL,updated_at=?
      WHERE lead_id=? AND channel='email' AND state='sending' AND updated_at=?`)
      .bind(state, code, when, job.id, stamp).run();
  }
  await env.DB.prepare(`UPDATE lead_delivery SET state='uncertain',code='sales_mail_uncertain'
    WHERE channel='email' AND state='sending' AND code GLOB 'sales_mail_[0-5]' AND updated_at<?`)
    .bind(new Date(now.getTime()-15*60000).toISOString()).run();
}

export default { scheduled(_event, env, ctx) { ctx.waitUntil(deliverPending(env)); } };

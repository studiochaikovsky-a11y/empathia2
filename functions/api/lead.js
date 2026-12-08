// Cloudflare Pages Function: receives form submissions from the site
// and forwards them to Telegram and email (Web3Forms).
// Secrets are configured in Cloudflare Pages → Settings → Environment variables:
//   TELEGRAM_BOT_TOKEN  — token from @BotFather
//   TELEGRAM_CHAT_ID    — chat id that should receive the lead
//   WEB3FORMS_KEY       — access key from web3forms.com (sends email)
import {deliveryResult} from '../_lib/delivery-result.js';
import {leadAttribution} from '../_lib/lead-attribution.js';
import {leadSource} from '../_lib/lead-source.js';
import {deliverWebsiteReply, websiteReplyMode} from '../_lib/website-autoreply.js';

// Preflight for cross-origin form posts from approved campaign or language pages.
export function onRequestOptions() {
  return new Response(null, { status: 204, headers: CORS });
}

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
};

export async function onRequestPost({ request, env }) {
  let data;
  try {
    data = await request.json();
  } catch {
    return json({ ok: false, error: 'bad request' }, 400);
  }

  const clean = (v) => String(v || '').slice(0, 500).trim();
  const lead = {
    name: clean(data.name),
    phone: clean(data.phone),
    email: clean(data.email),
    interest: clean(data.interest),
    message: clean(data.message),
    page: clean(data.page),
    utm_source: clean(data.utm_source),
    utm_medium: clean(data.utm_medium),
    utm_campaign: clean(data.utm_campaign),
  };

  const attribution=leadAttribution(data);
  for(const key of ['utm_source','utm_medium','utm_campaign'])if(attribution[key])lead[key]=attribution[key];
  const phoneDigits = lead.phone.replace(/\D/g, '');
  if (phoneDigits.length < 7) {
    return json({ ok: false, error: 'phone_required' }, 400);
  }

  const status = { telegram: 'not configured', email: 'not configured', crm: 'not configured' };
  const site=leadSource(request,data);
  const replyMode = websiteReplyMode(request, lead, site, env);
  if (replyMode === 'test') {
    if (!env.WEBSITE_REPLY_URL || !env.WEBSITE_REPLY_KEY) {
      return json({ok: false, test: true, autoreply: 'not_configured'}, 503);
    }
    const reference = site.refPrefix + Date.now();
    const reply = await deliverWebsiteReply({lead, site, reference, mode: 'test', env})
      .catch(() => ({ok: false, code: 'network_uncertain'}));
    // An internal test ends here before CRM, alerts or conversion tracking.
    return json({ok: false, test: true, autoreply: reply.code, lead_reference: reference});
  }
  const diagnostics={};
  let leadReference='';
  const englishSalesMail = site.domain === 'empathia-seychelles.com';
  // Save first so all delivery channels carry the same durable receipt number.
  let dbPromise = Promise.resolve();
  if (env.DB) {
    const src = site.domain;
    const interest = lead.interest;
    const type = interest.toLowerCase().includes('agent') || lead.page.includes('agent')
      ? 'agent' : 'client';
    dbPromise = Promise.resolve().then(async () => {
      const insert = env.DB.prepare(
      `INSERT INTO leads (source, name, phone, email, interest, message, page, type, utm_source, utm_medium, utm_campaign, attribution_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).bind(src, lead.name, lead.phone, lead.email, interest, lead.message, lead.page, type,
        lead.utm_source, lead.utm_medium, lead.utm_campaign, JSON.stringify(attribution));
      if (!englishSalesMail) return insert.run();
      // Both records commit together. last_insert_rowid() belongs to this D1 batch.
      const enqueue = env.DB.prepare(`INSERT INTO lead_delivery(lead_id,channel,state,code,updated_at)
        VALUES(last_insert_rowid(),'email','pending','sales_mail_0',?)`).bind(new Date().toISOString());
      const [saved] = await env.DB.batch([insert, enqueue]);
      status.email = 'queued';
      return saved;
    }).then((result) => { status.crm = 'ok'; const id=Number(result?.meta?.last_row_id); if(Number.isSafeInteger(id)&&id>0) leadReference=site.refPrefix+id; })
      .catch(e => { console.error('CRM D1 insert failed:', e); status.crm = 'failed'; });
  }

  await dbPromise;

  const replyPromise = leadReference && replyMode
    ? deliverWebsiteReply({lead, site, reference: leadReference, mode: replyMode, env})
        .catch(() => ({ok: false, httpStatus: null, code: 'network_uncertain'}))
    : Promise.resolve(null);

  const lines = [
    `🌴 Новая заявка — ${site.label}`,
    '',
    leadReference && `UACC-REF: ${leadReference}`,
    `Сайт: ${site.url}`,
    lead.name && `Имя: ${lead.name}`,
    lead.phone && `Телефон: ${lead.phone}`,
    lead.email && `Email: ${lead.email}`,
    (attribution.gclid||attribution.gbraid||attribution.wbraid)&&'Реклама: Google Ads · есть метка перехода',
    attribution.utm_campaign&&`Кампания: ${attribution.utm_campaign}`,
    lead.interest && `Интерес: ${lead.interest}`,
    lead.message && `Сообщение: ${lead.message}`,
    '',
    lead.page && `Страница: ${lead.page}`,
  ].filter(Boolean);
  const text = lines.join('\n');

  const tasks = [];

  if (env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_CHAT_ID) {
    tasks.push(
      fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN.trim()}/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chat_id: env.TELEGRAM_CHAT_ID.trim(), text }),
      })
        .then(async (r) => {
          const result=await deliveryResult(r,'telegram');diagnostics.telegram=result;
          const ok=result.ok;
          status.telegram = ok ? 'ok' : 'failed';
          return ok;
        })
        .catch(() => { diagnostics.telegram={ok:false,httpStatus:null,code:'network_uncertain'};status.telegram = 'failed'; return false; })
    );
  }

  if (status.email !== 'queued' && env.WEB3FORMS_KEY) {
    tasks.push(
      fetch('https://api.web3forms.com/submit', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          access_key: env.WEB3FORMS_KEY.trim(),
          subject: `Новая заявка — Empathia Village · ${site.domain==='empathiavillage.ru'?'русский сайт':'английский сайт'}`,
          from_name: 'Empathia Village Website',
          name: lead.name || 'Website visitor',
          phone: lead.phone,
          ...(lead.email ? { email: lead.email } : {}),
          message: text,
        }),
      })
        .then(async (r) => {
          const result=await deliveryResult(r,'email');diagnostics.email=result;
          const ok=result.ok;
          status.email = ok ? 'ok' : 'failed';
          return ok;
        })
        .catch(() => { diagnostics.email={ok:false,httpStatus:null,code:'network_uncertain'};status.email = 'failed'; return false; })
    );
  }


  if (tasks.length === 0 && status.email !== 'queued') {
    await dbPromise;
    return json({ ok: false, error: 'not configured' }, 503);
  }

  const [results, reply] = await Promise.all([Promise.allSettled(tasks), replyPromise]);
  if (reply) diagnostics.autoreply = reply;
  const delivered = status.email === 'queued' || results.some((r) => r.status === 'fulfilled' && r.value === true);
  if(leadReference&&env.DB){
    try{await env.DB.batch(Object.entries(diagnostics).map(([channel,d])=>env.DB.prepare('INSERT INTO lead_delivery(lead_id,channel,state,http_status,code,updated_at) VALUES(?,?,?,?,?,?) ON CONFLICT(lead_id,channel) DO UPDATE SET state=excluded.state,http_status=excluded.http_status,code=excluded.code,updated_at=excluded.updated_at').bind(Number(leadReference.split(':').at(-1)),channel,d.ok?'accepted':['network_uncertain','uncertain'].includes(d.code)?'uncertain':'failed',d.httpStatus,d.code,new Date().toISOString())));}
    catch{console.error('Lead delivery audit unavailable');}
  }

  if (Object.values(status).some(value => value !== 'ok' && value !== 'queued')) {
    const warning = [
      `⚠️ ${site.label}: заявка доставлена не во все каналы`,
      `Сайт: ${site.url}`,
      `Telegram: ${status.telegram}; email: ${status.email}; CRM: ${status.crm}`,
      `Страница: ${lead.page || 'не указана'}; телефон оканчивается на ${lead.phone.slice(-4)}`,
      'Проверьте заявку в доступном канале и восстановите сбойный.'
    ].join('\n');
    try {
      if (status.telegram === 'ok') {
        const response = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN.trim()}/sendMessage`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ chat_id: env.TELEGRAM_CHAT_ID.trim(), text: warning }),
        });
        if (!response.ok || (await response.json().catch(() => ({}))).ok === false) {
          throw new Error('Telegram warning delivery failed');
        }
      } else if (status.email === 'ok') {
        const response = await fetch('https://api.web3forms.com/submit', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            access_key: env.WEB3FORMS_KEY.trim(),
            subject: 'Проверьте доставку заявки — Empathia Village',
            from_name: 'Empathia Village Website',
            message: warning,
          }),
        });
        if (!response.ok || (await response.json().catch(() => ({}))).success === false) {
          throw new Error('Email warning delivery failed');
        }
      } else {
        console.error('Lead delivery failed with no working warning channel:', status);
      }
    } catch (error) {
      console.error('Lead warning delivery failed:', error);
    }
  }

  // Always 200 so Cloudflare doesn't replace the JSON body with its
  // generic 5xx error page; the client checks the `ok` field.
  return json({ ok: delivered, status, lead_reference:leadReference||null });
}

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { 'Content-Type': 'application/json', ...CORS },
  });
}

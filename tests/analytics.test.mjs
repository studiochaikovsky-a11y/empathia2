import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
const tracking=readFileSync(new URL('../marketing-events.js',import.meta.url),'utf8');
const contact=readFileSync(new URL('../contact.html',import.meta.url),'utf8');
const formScript=[...contact.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/g)].map(m=>m[1]).find(s=>s.includes("enquiryForm.addEventListener('submit'"));
function setup({ok=true,httpOk=true,hostname='empathia-seychelles.com',storage}={}){
  const events=[],internal=[],requests=[];const button={disabled:false,textContent:''};
  const fields=Object.fromEntries(['fn','fe','fp','fv','contact-status'].map(id=>[id,{value:'',validity:{valid:true},focus(){},hidden:true,textContent:'',className:''}]));fields.fn.value='Private name';fields.fe.value='private@example.test';fields.fp.value='+2481234567';
  let onSubmit;
  fields['contact-submit'] = button;
  fields['contact-enquiry'] = {
    addEventListener(type, listener) { assert.equal(type, 'submit'); onSubmit = listener; },
    reset() { for (const id of ['fn', 'fe', 'fp', 'fv']) fields[id].value = ''; },
  };
  async function submit() {
    let prevented = false;
    await onSubmit({ preventDefault() { prevented = true; } });
    assert(prevented, 'stay on the contact page');
  }
  const context={location:{hostname,pathname:'/contact',search:''},document:{title:'Contact',addEventListener(){},getElementById:id=>fields[id],querySelector:()=>button},navigator:{sendBeacon:(url,blob)=>{internal.push(url);return true;}},URLSearchParams,Blob,sessionStorage:{setItem(){},getItem(){return null;}},fetch:async(url,options)=>{requests.push(url);return {ok:httpOk,json:async()=>({ok,lead_reference:'site:empathia-en:123'})};}};
  if(storage)context.localStorage=storage;context._utm=()=>({});context.window=context;context.addEventListener=()=>{};context.gtag=(...args)=>events.push(args);runInNewContext(tracking,context);runInNewContext(formScript,context);return {context,events,internal,requests,fields,button,submit};
}
test('the price list button belongs to one native form, with WhatsApp outside it', () => {
  const forms = [...contact.matchAll(/<form\b[^>]*id="contact-enquiry"[^>]*>([\s\S]*?)<\/form>/g)];
  assert.equal(forms.length, 1);
  assert.match(forms[0][1], /<button[^>]*type="submit"[^>]*>Send Price List<\/button>/);
  assert.doesNotMatch(forms[0][1], /wa\.me|onclick=/);
});
test('a delivered contact form records exactly one GA4 lead, separately from Ads',async()=>{
  const t=setup();await t.submit();assert.equal(t.requests.length,1);assert.equal(t.events.filter(e=>e[1]==='generate_lead').length,1);assert.equal(t.events.filter(e=>e[1]==='conversion').length,1);
  const lead=t.events.find(e=>e[1]==='generate_lead');assert.equal(lead[2].send_to,'G-3G2W4S48YP');assert.equal(lead[2].form_id,'contact');assert(!JSON.stringify(lead).includes('Private'));assert(!JSON.stringify(lead).includes('private@example'));assert(!JSON.stringify(lead).includes('+248'));
  await t.submit();assert.equal(t.events.filter(e=>e[1]==='generate_lead').length,1,'cleared form cannot generate another lead');
});
test('invalid fields, failed delivery and HTTP errors never count as leads',async()=>{
  for(const config of [{ok:false},{httpOk:false}]){const t=setup(config);await t.submit();assert.equal(t.events.length,0);}
  const t=setup();t.fields.fp.value='12';await t.submit();assert.equal(t.requests.length,0);assert.equal(t.events.length,0);
});
test('double clicks while delivery is pending send one request and one event',async()=>{
  const t=setup();let release;t.context.fetch=()=>new Promise(resolve=>{t.requests.push('/api/lead');release=()=>resolve({ok:true,json:async()=>({ok:true,lead_reference:'site:empathia-en:123'})});});const first=t.submit();await t.submit();assert.equal(t.requests.length,1);release();await first;assert.equal(t.events.filter(e=>e[1]==='generate_lead').length,1);
});
test('preview domains do not record GA4 leads; internal logging failure does not hide GA4 success',async()=>{
  const preview=setup({hostname:'preview.empathivillage.pages.dev'});await preview.submit();assert.equal(preview.events.filter(e=>e[1]==='generate_lead').length,0);
  const t=setup();t.context.evTrack=()=>{throw Error('blocked logger');};await t.submit();assert.equal(t.events.filter(e=>e[1]==='generate_lead').length,1);
});
test('built pages initialize GA4 once on the public domain and exclude preview traffic',()=>{
  const html=readFileSync(new URL('../dist/contact.html',import.meta.url),'utf8');assert(html.includes('marketing-events.js?v=20261030-ads'));assert.equal((html.match(/gtag\('config', 'G-3G2W4S48YP'\)/g)||[]).length,1);
  const script=[...html.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/g)].map(m=>m[1]).find(s=>s.includes("gtag('config', 'G-3G2W4S48YP')"));
  for(const hostname of ['empathia-seychelles.com','www.empathia-seychelles.com','preview.empathivillage.pages.dev','localhost']){const c={location:{hostname},window:{}};c.window=c;runInNewContext(script,c);const count=c.dataLayer.filter(a=>a[0]==='config'&&a[1]==='G-3G2W4S48YP').length;assert.equal(count,hostname.endsWith('empathia-seychelles.com')?1:0);}
});


test('receipt transaction ID deduplicates repeated success callbacks without contact data',()=>{const t=setup();t.context.evTrackLeadSuccess({lead_reference:'site:empathia-en:123'});t.context.evTrackLeadSuccess({lead_reference:'site:empathia-en:123'});assert.equal(t.events.length,2);assert.equal(t.events.find(e=>e[1]==='conversion')[2].transaction_id,'site:empathia-en:123');assert(!JSON.stringify(t.events).includes('private@example'));});
test('success without a durable receipt never invents a Google conversion',()=>{const t=setup();t.context.evTrackLeadSuccess({});assert.equal(t.events.length,0);});
test('campaign attribution survives navigation, expires, and a new non-Google campaign drops old click IDs',()=>{
 const t=setup(),store=new Map();t.context.localStorage={getItem:k=>store.get(k)||null,setItem:(k,v)=>store.set(k,v)};
 t.context.location.search='?gclid=valid_click_123&utm_campaign=Villas';let a=t.context.evLeadAttribution();assert.equal(a.gclid,'valid_click_123');
 t.context.location.search='';a=t.context.evLeadAttribution();assert.equal(a.gclid,'valid_click_123');
 t.context.location.search='?utm_source=facebook&utm_medium=paid_social';a=t.context.evLeadAttribution();assert.equal(a.gclid,undefined);assert.equal(a.utm_source,'facebook');
});
test('blocked browser storage still preserves the current click parameter',()=>{const t=setup();t.context.localStorage={getItem(){throw Error('blocked')},setItem(){throw Error('blocked')}};t.context.location.search='?wbraid=valid_braid_123';assert.equal(t.context.evLeadAttribution().wbraid,'valid_braid_123');});

test('an old click snapshot expires and a fresh navigation can read a valid persisted snapshot',()=>{const make=(when)=>({getItem:()=>JSON.stringify({gclid:'persisted_click_123',captured_at:when,landing_page:'/'}),setItem(){}});const recent=setup({storage:make(new Date().toISOString())});assert.equal(recent.context.evLeadAttribution().gclid,'persisted_click_123');const old=setup({storage:make(new Date(Date.now()-31*86400000).toISOString())});assert.equal(old.context.evLeadAttribution().gclid,undefined);});

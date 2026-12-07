/* The contact form's back end: a Cloudflare Worker on armable.ai/api/contact.
   It takes the form's fields, checks them, and emails them to the inbox the deploy names.
   Nothing is stored. The recipient and the sender are deploy-time settings, not in this file:
     MAIL        send_email binding, its destination_address set to the recipient
     CONTACT_TO  the same recipient address (plain-text variable)
     CONTACT_FROM  an address on a domain with Cloudflare Email Routing turned on
     LIMIT       optional rate-limit binding, 5 messages a minute per address */
import { EmailMessage } from 'cloudflare:email';

const SITE = 'https://armable.ai';
const ORIGINS = new Set([SITE, 'https://www.armable.ai']);

const clean = (v, max) => String(v ?? '').replace(/\r\n?/g, '\n').trim().slice(0, max);
const oneLine = (s) => s.replace(/[\r\n\t]+/g, ' ').trim();
const EMAIL = /^[^\s@<>"(),;:\\[\]]+@[^\s@<>"(),;:\\[\]]+\.[A-Za-z]{2,}$/;

function b64(str) {
  let bin = '';
  for (const b of new TextEncoder().encode(str)) bin += String.fromCharCode(b);
  return btoa(bin);
}
const header = (s) => (/^[\x20-\x7e]*$/.test(s) ? s : `=?UTF-8?B?${b64(s)}?=`);

function reply(asForm, ok, error, headers) {
  if (asForm) return Response.redirect(`${SITE}/?sent=${ok ? 1 : 0}#contact`, 303);
  return new Response(JSON.stringify(ok ? { ok } : { ok, error }), {
    status: ok ? 200 : error === 'busy' ? 429 : error === 'send' ? 502 : 400,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers },
  });
}

export default {
  async fetch(req, env) {
    const origin = req.headers.get('Origin') || '';
    const cors = ORIGINS.has(origin) ? { 'Access-Control-Allow-Origin': origin, Vary: 'Origin' } : {};
    if (req.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: { ...cors, 'Access-Control-Allow-Methods': 'POST',
        'Access-Control-Allow-Headers': 'Content-Type', 'Access-Control-Max-Age': '86400' } });
    }
    if (req.method !== 'POST') return new Response('Method not allowed', { status: 405, headers: { Allow: 'POST' } });
    if (origin && !ORIGINS.has(origin)) return new Response('Forbidden', { status: 403 });
    if (Number(req.headers.get('Content-Length') || 0) > 32768) return new Response('Too large', { status: 413 });

    const asForm = !(req.headers.get('Content-Type') || '').includes('application/json');
    let data;
    try { data = asForm ? Object.fromEntries(await req.formData()) : await req.json(); }
    catch { return reply(asForm, false, 'bad', cors); }

    /* A field people never see. Anything that fills it in is a bot: tell it all went well. */
    if (clean(data.website, 200)) return reply(asForm, true, null, cors);

    const ip = req.headers.get('CF-Connecting-IP') || 'unknown';
    if (env.LIMIT) {
      const { success } = await env.LIMIT.limit({ key: ip });
      if (!success) return reply(asForm, false, 'busy', cors);
    }

    const name = oneLine(clean(data.name, 100));
    const email = oneLine(clean(data.email, 200));
    const message = clean(data.message, 5000);
    if (!EMAIL.test(email)) return reply(asForm, false, 'email', cors);
    if (message.length < 2) return reply(asForm, false, 'message', cors);

    const when = new Date();
    const body = [
      message,
      '',
      '--',
      `From: ${name ? `${name} ` : ''}<${email}>`,
      `Country: ${req.cf?.country || 'unknown'}`,
      `Sent: ${when.toUTCString()}`,
      'Reply to this email to answer them.',
    ].join('\r\n');
    const raw = [
      `From: ${header('Armable contact form')} <${env.CONTACT_FROM}>`,
      `To: <${env.CONTACT_TO}>`,
      `Reply-To: <${email}>`,
      `Subject: ${header(`Armable contact: ${name || email}`)}`,
      `Date: ${when.toUTCString()}`,
      `Message-ID: <${crypto.randomUUID()}@armable.ai>`,
      'MIME-Version: 1.0',
      'Content-Type: text/plain; charset=UTF-8',
      'Content-Transfer-Encoding: base64',
      '',
      b64(body).replace(/.{1,76}/g, '$&\r\n'),
    ].join('\r\n');

    try {
      await env.MAIL.send(new EmailMessage(env.CONTACT_FROM, env.CONTACT_TO, raw));
    } catch (e) {
      console.error('send failed', e && e.message);
      return reply(asForm, false, 'send', cors);
    }
    return reply(asForm, true, null, cors);
  },
};

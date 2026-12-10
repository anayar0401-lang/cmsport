// Outbound integrations. Each one works in "simulated" mode when its keys are not set,
// so the prototype can be demoed to venues without any accounts.
import crypto from 'node:crypto';

// ---------- Payments (Razorpay Payment Links) ----------

export function razorpayEnabled() {
  return Boolean(process.env.RAZORPAY_KEY_ID && process.env.RAZORPAY_KEY_SECRET);
}

/** Create a Razorpay payment link. Returns { id, url }. */
export async function createRazorpayLink({ amount, description, name, phone, referenceId }) {
  const auth = Buffer.from(`${process.env.RAZORPAY_KEY_ID}:${process.env.RAZORPAY_KEY_SECRET}`).toString('base64');
  const res = await fetch('https://api.razorpay.com/v1/payment_links', {
    method: 'POST',
    headers: { Authorization: `Basic ${auth}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      amount: Math.round(amount * 100),
      currency: 'INR',
      description,
      reference_id: referenceId,
      customer: { name: name || 'Player', contact: phone ? `+${phone}` : undefined },
      notify: { sms: false, email: false },
      reminder_enable: false,
    }),
  });
  const body = await res.json();
  if (!res.ok) throw new Error(body?.error?.description || `Razorpay error ${res.status}`);
  return { id: body.id, url: body.short_url };
}

/** Verify a Razorpay webhook signature against the raw request body. */
export function verifyRazorpaySignature(rawBody, signature, secret = process.env.RAZORPAY_WEBHOOK_SECRET) {
  if (!secret || !signature) return false;
  const expected = crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
  const a = Buffer.from(expected);
  const b = Buffer.from(String(signature));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// ---------- WhatsApp (Meta Cloud API) ----------

export function whatsappEnabled() {
  return Boolean(process.env.WA_TOKEN && process.env.WA_PHONE_NUMBER_ID);
}

/**
 * Send a WhatsApp message. Business-initiated messages need a Meta-approved template:
 * set WA_TEMPLATE_<KIND> (e.g. WA_TEMPLATE_REMINDER=slot_reminder) and the template's body
 * variables are filled from `params`. Without a template the message goes as plain text,
 * which Meta only delivers inside a 24-hour customer service window.
 */
export async function sendWhatsApp({ to, kind, body, params = [] }) {
  if (!whatsappEnabled()) return { status: 'simulated' };
  const template = process.env[`WA_TEMPLATE_${kind.toUpperCase()}`];
  const payload = template
    ? {
        messaging_product: 'whatsapp',
        to,
        type: 'template',
        template: {
          name: template,
          language: { code: process.env.WA_TEMPLATE_LANG || 'en' },
          components: params.length ? [{ type: 'body', parameters: params.map((text) => ({ type: 'text', text: String(text) })) }] : [],
        },
      }
    : { messaging_product: 'whatsapp', to, type: 'text', text: { body } };
  const version = process.env.WA_API_VERSION || 'v21.0';
  const res = await fetch(`https://graph.facebook.com/${version}/${process.env.WA_PHONE_NUMBER_ID}/messages`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${process.env.WA_TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) return { status: 'failed', error: json?.error?.message || `WhatsApp error ${res.status}` };
  return { status: 'sent' };
}

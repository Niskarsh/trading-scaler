import { log } from './te';

/**
 * A push to his phone through ntfy (https://ntfy.sh, free; the ntfy app subscribed to the same topic). Only when
 * NTFY_TOPIC is set on this server; otherwise it is only in the log. Never throws, never blocks an order.
 * The topic name is the only lock on an ntfy.sh topic: make it long and random.
 */
export function notify(title: string, message: string, urgent = false): void {
  const topic = process.env.NTFY_TOPIC?.trim();
  if (!topic) return;
  const base = (process.env.NTFY_URL ?? 'https://ntfy.sh').replace(/\/+$/, '');
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), 5000);
  // header values must be plain ASCII (the ₹ sign and the like stay in the body)
  const ascii = (s: string) => s.replace(/[^\x20-\x7E]/g, '').slice(0, 120);
  fetch(`${base}/${encodeURIComponent(topic)}`, {
    method: 'POST', body: message, signal: ctl.signal,
    headers: { Title: ascii(title), Priority: urgent ? '5' : '4', Tags: urgent ? 'rotating_light' : 'warning' },
  }).catch((e) => log(`ntfy: ${(e as Error).message}`)).finally(() => clearTimeout(t));
}

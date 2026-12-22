/**
 * Dhan order statuses that mean the order is still live (can still fill). One list for the whole server.
 * (22 Dec 2026) A stop he dragged on the chart was missing from the chart lines, from the no-stop warning and from
 * Flatten's cancels: only PENDING / TRANSIT / PART_TRADED / TRIGGERED counted here. tradereye has long treated these too
 * as open (lib/copilot/pending.ts): an untriggered stop can come back as TRIGGER_PENDING. Upper-cased before comparing.
 */
const LIVE = new Set(['PENDING', 'TRANSIT', 'PART_TRADED', 'TRIGGERED', 'TRIGGER_PENDING', 'OPEN', 'MODIFIED', 'CONFIRM']);
export const isLive = (status: string | undefined | null) => LIVE.has(String(status ?? '').toUpperCase());

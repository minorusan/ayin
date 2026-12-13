/**
 * WHEN EACH USER MESSAGE WAS SENT, IN THE MESSAGE ITSELF.
 *
 * The model has no clock. Without it, a session the operator returns to hours later reads as one
 * continuous moment ("you did that five minutes ago"), "next Friday" needs a `date` popup, and "when did
 * you check" gets a made-up time. A stamp rides on every user message — history, not the system prompt,
 * so the cached prefix never moves — and a gap since the previous message is said in words, because a
 * pair of timestamps is arithmetic the model gets wrong.
 */
const GAP_NOTE_MS = 10 * 60_000;
let lastUserAt = 0;

function pad(n: number): string { return String(n).padStart(2, '0'); }

/** `Sun 2026-12-13 14:41 +02:00`, in the machine's own time zone. */
export function localStamp(d: Date): string {
  const off = -d.getTimezoneOffset();
  const sign = off >= 0 ? '+' : '-';
  const tz = `${sign}${pad(Math.floor(Math.abs(off) / 60))}:${pad(Math.abs(off) % 60)}`;
  const day = d.toLocaleDateString('en-US', { weekday: 'short' });
  return `${day} ${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())} ${tz}`;
}

function gapWords(ms: number): string {
  const min = Math.round(ms / 60_000);
  if (min < 60) return `${min} min`;
  const h = Math.floor(min / 60);
  if (h < 48) return `${h} h ${min % 60} min`;
  return `${Math.round(h / 24)} days`;
}

/** The stamp for a user message sent now; remembers it, so the next one can say how long it has been. */
export function userMessageStamp(now: Date = new Date()): string {
  const gap = lastUserAt ? now.getTime() - lastUserAt : 0;
  lastUserAt = now.getTime();
  return gap >= GAP_NOTE_MS
    ? `[sent ${localStamp(now)} · ${gapWords(gap)} after the previous message]`
    : `[sent ${localStamp(now)}]`;
}

/** Test seam: forget the previous message. */
export function resetUserClock(): void { lastUserAt = 0; }

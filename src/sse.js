// Minimal Server-Sent Events parser and writer.
// LLM providers all stream over SSE: OpenAI and Gemini send `data:` lines only,
// Anthropic and the OpenAI Responses API also name each event with `event:`.

/**
 * Create an incremental SSE parser. Feed it text with push(), it calls onEvent
 * once per complete event. Call flush() at end of stream for a trailing event.
 * @param {(ev: {event: string|null, data: string, raw: string}) => void} onEvent
 */
export function createSseParser(onEvent) {
  let buf = '';
  return {
    push(text) {
      buf += text;
      buf = buf.replace(/\r\n/g, '\n');
      let idx;
      while ((idx = buf.indexOf('\n\n')) !== -1) {
        const raw = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        if (raw.trim() === '') continue;
        onEvent(parseEvent(raw));
      }
    },
    flush() {
      const rest = buf;
      buf = '';
      if (rest.trim() !== '') onEvent(parseEvent(rest));
    },
  };
}

/** @param {string} raw */
export function parseEvent(raw) {
  let event = null;
  const data = [];
  for (const line of raw.split('\n')) {
    if (line.startsWith(':')) continue;
    const colon = line.indexOf(':');
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? '' : line.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'event') event = value;
    else if (field === 'data') data.push(value);
  }
  return { event, data: data.join('\n'), raw };
}

/**
 * Serialize one event. `data` may be an object (JSON encoded) or a string.
 * @param {{event?: string|null, data: unknown}} ev
 */
export function formatEvent(ev) {
  const data = typeof ev.data === 'string' ? ev.data : JSON.stringify(ev.data);
  let out = '';
  if (ev.event) out += `event: ${ev.event}\n`;
  for (const line of data.split('\n')) out += `data: ${line}\n`;
  return out + '\n';
}

/** True when the event carries data (keep-alive comments do not count). */
export function hasData(ev) {
  return ev.data !== '';
}

/** Parse event data as JSON, or return null. */
export function jsonOf(ev) {
  if (!ev.data || ev.data === '[DONE]') return null;
  try {
    return JSON.parse(ev.data);
  } catch {
    return null;
  }
}

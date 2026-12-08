// The same chat call, hardened against what llm-chaos-proxy found:
//   1. a stream that ends without finish_reason is an error, not an answer
//   2. an idle timeout between stream events, so a stalled stream cannot hang
//   3. one retry, then fall back to a second provider
//
//   npx llm-chaos-proxy --mock --preset bad-streams --seed 7 -- node chat-fixed.mjs
//
import OpenAI from 'openai';
import Anthropic from '@anthropic-ai/sdk';

const openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY || 'mock', timeout: 20_000 }); // reads OPENAI_BASE_URL
const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY || 'mock', timeout: 20_000 }); // reads ANTHROPIC_BASE_URL
const IDLE_MS = 5_000;

async function* withIdleTimeout(iterable, ms) {
  const it = iterable[Symbol.asyncIterator]();
  while (true) {
    let timer;
    const idle = new Promise((_, reject) => (timer = setTimeout(() => reject(new Error(`no data for ${ms}ms`)), ms)));
    try {
      const next = await Promise.race([it.next(), idle]);
      if (next.done) return;
      yield next.value;
    } finally {
      clearTimeout(timer);
    }
  }
}

async function askOpenAI(question) {
  const ac = new AbortController();
  const stream = await openai.chat.completions.create({ model: 'gpt-4.1-mini', stream: true, messages: [{ role: 'user', content: question }] }, { signal: ac.signal });
  let answer = '';
  let finish = null;
  try {
    for await (const chunk of withIdleTimeout(stream, IDLE_MS)) {
      answer += chunk.choices[0]?.delta?.content || '';
      finish = chunk.choices[0]?.finish_reason || finish;
    }
  } finally {
    ac.abort(); // free the connection if we stopped early
  }
  if (!finish) throw new Error('stream ended without finish_reason (truncated)');
  return answer;
}

async function askAnthropic(question) {
  // finalMessage() throws if message_stop never arrives.
  const msg = await anthropic.messages.stream({ model: 'claude-haiku-4-5', max_tokens: 500, messages: [{ role: 'user', content: question }] }).finalMessage();
  return msg.content.map((c) => c.text || '').join('');
}

async function ask(question) {
  for (const [name, fn] of [['openai', askOpenAI], ['openai', askOpenAI], ['anthropic', askAnthropic]]) {
    try {
      return await fn(question);
    } catch (err) {
      console.log(`  ${name} failed: ${err.message}`);
    }
  }
  throw new Error('all providers failed');
}

for (const question of ['What is a vector database?', 'Explain retries with backoff.', 'What is RAG?', 'Why do streams fail?', 'What is an LLM proxy?']) {
  try {
    console.log(`saved answer: "${await ask(question)}"`);
  } catch (err) {
    console.log(`error shown to user: ${err.message}`);
  }
}

// A typical streaming chat call. It looks fine, and it works against a healthy API.
// Run it through the proxy to see what happens on a bad day:
//
//   npx llm-chaos-proxy --mock --preset bad-streams --seed 7 -- node chat.mjs
//
import OpenAI from 'openai';

const client = new OpenAI({ apiKey: process.env.OPENAI_API_KEY || 'mock' }); // reads OPENAI_BASE_URL

for (const question of ['What is a vector database?', 'Explain retries with backoff.', 'What is RAG?', 'Why do streams fail?', 'What is an LLM proxy?']) {
  let answer = '';
  try {
    const stream = await client.chat.completions.create({ model: 'gpt-4.1-mini', stream: true, messages: [{ role: 'user', content: question }] });
    for await (const chunk of stream) answer += chunk.choices[0]?.delta?.content || '';
    console.log(`saved answer: "${answer}"`);
  } catch (err) {
    console.log(`error: ${err.message}`);
  }
}

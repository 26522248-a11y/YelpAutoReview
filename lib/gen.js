'use strict';
// Sinh review bằng DeepSeek V4.1 Flash (Venice). Không dùng mẫu.
const DEFAULT = {
  baseUrl: 'https://opencode.ai/inference/go/openai/v1/chat/completions',
  model: 'deepseek-v4.1-flash',
  temperature: 1.0,
  maxTokens: 1400,
};

const SESSION = require('crypto').randomUUID();
const SYS = `You write Yelp reviews that sound like a real customer, not a marketer.
Rules:
- 5 to 7 sentences, first person, past tense, casual American English.
- At least three concrete details: time/day, wait, staff action, tool/product, price, parking, or after-effect.
- Include one small neutral note or minor downside (never fake enthusiasm).
- Vary the opening; never start with "I recently", "I had the pleasure", "Amazing", or the business name.
- No emoji, no exclamation marks, no bullet lists, no headings.
- Do not repeat the business name more than once.
- Keep it 90-170 words.
Return strict JSON: {"reviews":["...","..."]} and nothing else.`;

// Trùng văn bản: Jaccard trigram (bắt cả cấu trúc mở bài giống nhau).
function grams(t) {
  const s = ' ' + String(t || '').toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim() + ' ';
  const g = new Set();
  for (let i = 0; i + 3 <= s.length; i++) g.add(s.slice(i, i + 3));
  return g;
}
function similarity(a, b) {
  const A = grams(a), B = grams(b);
  if (!A.size || !B.size) return 0;
  let inter = 0;
  for (const x of A) if (B.has(x)) inter++;
  return inter / (A.size + B.size - inter);
}

const BANNED_OPEN = [
  /^stopped (in|by)\b/i, /^i (recently|had the pleasure)\b/i, /^amazing\b/i,
  /^so+ (happy|glad)\b/i, /^highly recommend\b/i, /^came in for\b/i,
];
const hasDetail = t => /\b(mon|tues|wednes|thurs|fri|satur|sun)day\b|\b\d{1,2}(:\d{2})?\s*(am|pm|a\.m\.|p\.m\.)\b|\b\d+\s*(min|minutes|hour|hours|days|weeks)\b|\$\d+/i.test(t);

function clean(s) {
  let t = String(s || '').replace(/\s+/g, ' ').trim();
  t = t.replace(/^["'`]+|["'`]+$/g, '').trim();
  t = t.replace(/^Review:\s*/i, '');
  t = t.replace(/!+/g, '.');
  if (t && !/[.!?]$/.test(t)) t += '.';
  return t;
}
const sentences = t => (t.match(/[.!?](\s|$)/g) || []).length;

async function call(cfg, prompt, n) {
  const llm = { ...DEFAULT, ...(cfg.llm || {}) };
  const key = llm.apiKey || process.env.VENICE_API_KEY;
  if (!key) throw new Error('thiếu llm.apiKey (config.json) hoặc VENICE_API_KEY');
  const r = await fetch(llm.baseUrl, {
    method: 'POST',
    headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json', 'x-opencode-session': SESSION },
    body: JSON.stringify({
      model: llm.model,
      temperature: Number(llm.temperature ?? 1),
      top_p: 0.95,
      max_tokens: Math.min(3000, Number(llm.maxTokens || 1400) + n * 120),
      messages: [{ role: 'system', content: SYS }, { role: 'user', content: prompt }],
    }),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error('llm ' + r.status + ': ' + JSON.stringify(j).slice(0, 200));
  let txt = j.choices?.[0]?.message?.content || '';
  txt = txt.replace(/^```(?:json)?\s*|\s*```$/g, '').trim();
  let arr = [];
  try { arr = JSON.parse(txt).reviews || []; } catch (e) { arr = [txt]; }
  return arr.map(clean).filter(Boolean);
}

async function generate(cfg, { name, alias, rating, need, avoid = [], hint = '' }) {
  const prompt = [
    `Business: ${name || alias} (${alias.replace(/-/g, ' ')}).`,
    `Rating: ${rating || 5}/5. Write ${need} different reviews.`,
    hint ? `Notes: ${hint}.` : '',
    avoid.length ? `Do not reuse these existing reviews or their opening words:\n- ` + avoid.slice(-12).map(x => x.slice(0, 180)).join('\n- ') : '',
  ].filter(Boolean).join('\n');
  const out = [];
  for (let pass = 0; pass < 2 && out.length < need; pass++) {
    const got = await call(cfg, pass ? prompt + '\nWrite fresh angles, different opening.' : prompt, need - out.length);
    for (const t of got) {
      if (t.length < 120) continue;
      if (sentences(t) < 4) continue;
      if (BANNED_OPEN.some(re => re.test(t))) continue;
      if (!hasDetail(t)) continue;
      if (out.some(x => x.slice(0, 60) === t.slice(0, 60))) continue;
      // Chặn gần trùng (>=0.5 trigram) với text đã dùng — kể cả mở bài na ná.
      if (avoid.some(x => similarity(x, t) >= 0.5)) continue;
      if (out.some(x => similarity(x, t) >= 0.5)) continue;
      out.push(t);
      if (out.length >= need) break;
    }
  }
  if (!out.length) throw new Error('LLM không trả được review hợp lệ');
  return out.slice(0, need);
}

module.exports = { generate };

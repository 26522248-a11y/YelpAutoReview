'use strict';
// Sinh review bằng DeepSeek V4.1 Flash (Venice). Không dùng mẫu.
const DEFAULT = {
  baseUrl: 'https://opencode.ai/inference/go/openai/v1/chat/completions',
  model: 'deepseek-v4.1-flash',
  temperature: 1.05,
  maxTokens: 1400,
};

const SESSION = require('crypto').randomUUID();
const { retry } = require('./retry');
const SYS = `You write Yelp reviews that sound like a real customer, not a marketer.
Rules:
- 5 to 7 sentences, first person, past tense, casual American English.
- At least three concrete details: time/day, wait, staff action, tool/product, price, parking, or after-effect.
- Include one small neutral note or minor downside (never fake enthusiasm).
- Vary the opening; never start with "I recently", "I had the pleasure", "Amazing", "Stopped in", "Stopped by", or the business name.
- No emoji, no exclamation marks, no bullet lists, no headings.
- Do not repeat the business name more than once.
- Keep it 90-170 words.
- Never reuse sentences, openings, or the same sequence of details from the existing reviews provided.
Return strict JSON: {"reviews":["...","..."]} and nothing else.`;

// Trùng văn bản: Jaccard trigram (bắt cấu trúc) + 5-gram (bắt cụm từ).
function grams(t, n = 3) {
  const s = ' ' + String(t || '').toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim() + ' ';
  const g = new Set();
  for (let i = 0; i + n <= s.length; i++) g.add(s.slice(i, i + n));
  return g;
}
function jaccard(a, b, n = 3) {
  const A = grams(a, n), B = grams(b, n);
  if (!A.size || !B.size) return 0;
  let inter = 0;
  for (const x of A) if (B.has(x)) inter++;
  return inter / (A.size + B.size - inter);
}
const similarity = (a, b) => Math.max(jaccard(a, b, 3) * 0.6, jaccard(a, b, 5));

const BANNED_OPEN = [
  /^stopped (in|by)\b/i, /^i (recently|had the pleasure)\b/i, /^amazing\b/i,
  /^so+ (happy|glad)\b/i, /^highly recommend\b/i, /^came in for\b/i,
  /^woke up\b/i, /^walked in\b/i, /^booked\b/i, /^dragged myself\b/i, /^headed (over|to)\b/i,
  /^snuck\b/i, /^drove (over|in)\b/i, /^took a chance\b/i, /^wandered in\b/i,
];
const CLICHE = [/friendly staff/i, /highly recommend/i, /amazing/i, /great service/i, /best i'?ve (ever )?had/i, /so+ happy/i, /10\/10/i, /perfect/i, /parking lot/i, /circled (once|twice)/i, /dusty rose/i, /picked over/i, /no wait at all/i, /held up (great|well|through)/i];
const hasDetail = t => /\b(mon|tues|wednes|thurs|fri|satur|sun)day\b|\b\d{1,2}(:\d{2})?\s*(am|pm|a\.m\.|p\.m\.)\b|\b\d+\s*(min|minutes|hour|hours|days|weeks)\b|\$\d+/i.test(t);
const words = t => String(t || '').trim().split(/\s+/).filter(Boolean);
const firstWords = (t, n = 6) => words(t).slice(0, n).join(' ').toLowerCase();

const ANGLES = [
  'first visit after seeing the place from the street',
  'returning after a bad experience elsewhere',
  'prepping for a trip or event',
  'walk-in on a busy evening',
  'squeezing it into a lunch break',
  'bringing a family member along',
  'needing a quick repair before work',
  'comparing it with the place you used for years',
];
const DETAILS = [
  'the exact wait time', 'the price before tip', 'how the technician shaped or prepped',
  'clean tools or a fresh liner', 'parking and getting inside', 'how the booking or phone call went',
  'drying time and aftercare', 'color matching or shade selection',
];

function clean(s) {
  let t = String(s || '').replace(/\s+/g, ' ').trim();
  t = t.replace(/^["'`]+|["'`]+$/g, '').trim();
  t = t.replace(/^Review:\s*/i, '');
  t = t.replace(/!+/g, '.');
  if (t && !/[.!?]$/.test(t)) t += '.';
  return t;
}
const sentences = t => (t.match(/[.!?](\s|$)/g) || []).length;
const pick = a => a[Math.floor(Math.random() * a.length)];

async function call(cfg, prompt, n) {
  const llm = { ...DEFAULT, ...(cfg.llm || {}) };
  const key = llm.apiKey || process.env.VENICE_API_KEY;
  if (!key) throw new Error('thiếu llm.apiKey (config.json) hoặc VENICE_API_KEY');
  const r = await retry(async () => {
    const res = await fetch(llm.baseUrl, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json', 'x-opencode-session': SESSION },
      body: JSON.stringify({
        model: llm.model,
        temperature: Number(llm.temperature ?? 1),
        top_p: 0.95,
        max_tokens: Math.min(8000, Number(llm.maxTokens || 4000) + n * 400),
        messages: [{ role: 'system', content: SYS }, { role: 'user', content: prompt }],
      }),
    });
    if ([408, 429, 500, 502, 503, 504].includes(res.status)) { const e = new Error('llm ' + res.status); e.status = res.status; throw e; }
    return res;
  }, { retries: 2, baseMs: 800, label: 'llm' });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error('llm ' + r.status + ': ' + JSON.stringify(j).slice(0, 200));
  let txt = j.choices?.[0]?.message?.content || '';
  txt = txt.replace(/^```(?:json)?\s*|\s*```$/g, '').trim();
  let arr = [];
  const tryObj = s => { try { return JSON.parse(s); } catch (e) { return null; } };
  let obj = tryObj(txt);
  if (!obj) {
    const a = txt.indexOf('{'), b = txt.lastIndexOf('}');
    if (a >= 0 && b > a) obj = tryObj(txt.slice(a, b + 1));
  }
  if (obj && Array.isArray(obj.reviews)) arr = obj.reviews;
  else {
    // Fallback: bóc từng chuỗi trong mảng "reviews" (JSON hỏng/newline thô vẫn cứu được).
    const m = txt.match(/"reviews"\s*:\s*\[([\s\S]*)\]/);
    if (m) {
      const parts = m[1].match(/"((?:[^"\\]|\\.)*)"/g) || [];
      arr = parts.map(p => { try { return JSON.parse(p); } catch (e) { return p.slice(1, -1); } }).filter(Boolean);
    } else arr = [txt];
  }
  return arr.map(clean).filter(Boolean);
}

function accept(t, avoid) {
  if (t.length < 120) return false;
  const wc = words(t).length;
  if (wc < 80 || wc > 200) return false;
  const sc = sentences(t);
  if (sc < 5 || sc > 8) return false;
  if (BANNED_OPEN.some(re => re.test(t))) return false;
  if (!hasDetail(t)) return false;
  const cl = CLICHE.filter(re => re.test(t)).length;
  if (cl >= 2) return false;
  if (avoid.some(x => firstWords(x, 6) === firstWords(t, 6))) return false;
  // Chặn cluster: cấu trúc giống (trigram) hoặc cụm từ giống (5-gram).
  if (avoid.some(x => similarity(x, t) >= 0.40)) return false;
  return true;
}

async function generate(cfg, { name, alias, rating, need, avoid = [], hint = '' }) {
  const out = [];
  for (let pass = 0; pass < 3 && out.length < need; pass++) {
    const angle = pick(ANGLES), detail = pick(DETAILS);
    const prompt = [
      `Business: ${name || alias} (${alias.replace(/-/g, ' ')}).`,
      `Rating: ${rating || 5}/5. Write ${need} different reviews.`,
      `Angle: ${angle}. Make sure each review includes a concrete detail about ${detail}.`,
      hint ? `Notes: ${hint}.` : '',
      avoid.length ? `Do not reuse these existing reviews, their opening words, or their sequence of details:\n- ` + avoid.slice(-8).map(x => x.slice(0, 200)).join('\n- ') : '',
      pass ? 'Write fresh angles and completely different opening sentences.' : '',
    ].filter(Boolean).join('\n');
    const got = await call(cfg, prompt, need - out.length);
    for (const t of got) {
      if (!accept(t, [...avoid, ...out])) continue;
      out.push(t);
      if (out.length >= need) break;
    }
  }
  if (!out.length) throw new Error('LLM không trả được review hợp lệ');
  return out.slice(0, need);
}

module.exports = { generate, accept };

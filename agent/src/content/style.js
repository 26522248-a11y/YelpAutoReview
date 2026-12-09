'use strict';
// Stylometry and content guard. Yelp clusters reviews by writing style even when
// the words differ, and its human reviewers look for the same thing from the
// other direction: a review that lists every possible compliment in order and
// never mentions a single annoyance reads like a checklist, not like a visit.
//
// This module measures, without any model download:
//   * pairwise cosine over 3-gram shingles (same-account style reuse)
//   * burstiness  = stdev(sentence length) / mean  (humans are uneven)
//   * lexical diversity = unique / total tokens
//   * checklist density  = number of stock service phrases
//   * friction markers   = concrete, mildly negative detail
//   * specificity        = numbers, times, prices, names
//
// Verdicts are advisory until `content.enforce` is on; the audit row is always
// written so a batch can be reviewed after the fact.

const crypto = require('crypto');
const { now } = require('../core/util');

const STOP = new Set(('a an the and or but if then than that this these those i we you they he she it is was were be been being ' +
  'to of in on at for with from by as not no so very really just also too much many more most some any all can could would should ' +
  'do does did have has had my our your their its me us them him her what when where which who whom how why there here about into over ' +
  'after before again once out up down off than while because while both each few other such own same only own').split(' '));

const CHECKLIST = [
  /\b(great|amazing|excellent|awesome|perfect|fantastic|wonderful)\s+(food|service|staff|place|experience|atmosphere)\b/,
  /\b(food|service|staff|place|experience|atmosphere)\s+(was|is|were)\s+(great|amazing|excellent|perfect|fantastic|wonderful)\b/,
  /\bfriendly\s+(staff|service|people)\b/,
  /\b(clean|spotless)\s+(and|&)?\s*(tidy|organized|nice)?\b/,
  /\b(reasonable|affordable|great)\s+(price|prices|value)\b/,
  /\bhighly\s+recommend\b/,
  /\bwill\s+definitely\s+(come|be)\s+back\b/,
  /\b5\s*stars?\b/,
  /\bbest\s+(ever|in\s+town)\b/,
  /\bcouldn'?t\s+be\s+happier\b/,
  /\bfrom\s+start\s+to\s+finish\b/,
  /\beverything\s+was\s+(perfect|great|amazing)\b/,
];

const FRICTION = [
  /\b(wait(ed|ing)?|slow|delay(ed)?)\b/,
  /\b(park(ing)?|lot)\b.*\b(tight|small|full|hard|limited)\b/,
  /\b(noisy|loud|music)\b/,
  /\b(crowd(ed)?|busy|packed|line)\b/,
  /\b(small|tight|cramped|cozy)\b.*\b(space|room|table|seating)\b/,
  /\b(pricey|expensive|overpriced|a\s+bit\s+steep)\b/,
  /\b(run\s+out|sold\s+out|not\s+available|off\s+the\s+menu)\b/,
  /\b(could\s+be\s+better|wish|only\s+complaint|minor)\b/,
  /\b(reservation|booked|walk-?in)\b/,
  /\b(parking|street|entrance|door)\b/,
];

const EMOJI = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u;

function normalize(text) {
  return String(text || '')
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/\s+/g, ' ')
    .trim();
}

function sentences(text) {
  return normalize(text).split(/(?<=[.!?])\s+/).map(s => s.trim()).filter(Boolean);
}

function tokens(text) {
  return normalize(text).toLowerCase().replace(/[^a-z0-9'\s]/g, ' ').split(/\s+/).filter(Boolean);
}

function shingles(toks, n = 3) {
  const set = new Set();
  const list = toks.filter(t => !STOP.has(t));
  for (let i = 0; i + n <= list.length; i++) set.add(list.slice(i, i + n).join(' '));
  if (!set.size && list.length) set.add(list.join(' '));
  return set;
}
function cosine(a, b) {
  if (!a.size || !b.size) return 0;
  let inter = 0;
  const [small, big] = a.size <= b.size ? [a, b] : [b, a];
  for (const x of small) if (big.has(x)) inter++;
  return inter / Math.sqrt(a.size * b.size);
}

function mean(list) {
  return list.length ? list.reduce((a, b) => a + b, 0) / list.length : 0;
}

function stdev(list) {
  if (list.length < 2) return 0;
  const m = mean(list);
  return Math.sqrt(list.reduce((a, b) => a + (b - m) ** 2, 0) / list.length);
}

function metricsOf(text) {
  const norm = normalize(text);
  const sents = sentences(norm);
  const toks = tokens(norm);
  const lens = sents.map(s => tokens(s).length).filter(n => n > 0);
  const unique = new Set(toks).size;
  const checklist = CHECKLIST.filter(re => re.test(norm)).length;
  const friction = FRICTION.filter(re => re.test(norm)).length;
  const numbers = (norm.match(/\b\d+([.,]\d+)?\b/g) || []).length;
  const money = /\$\s?\d+/.test(norm) ? 1 : 0;
  const properMid = (norm.match(/(?:^|[.!?]\s+)\w+[^.!?]*?\s([A-Z][a-z]{2,})/g) || []).length;
  return {
    chars: norm.length,
    words: toks.length,
    sentences: sents.length,
    avgSentence: Math.round(mean(lens) * 10) / 10,
    burstiness: Math.round((lens.length > 1 ? stdev(lens) / Math.max(1, mean(lens)) : 0) * 100) / 100,
    diversity: toks.length ? Math.round((unique / toks.length) * 100) / 100 : 0,
    checklist,
    friction,
    numbers,
    money,
    properMid,
    exclamations: (norm.match(/!/g) || []).length,
    emoji: EMOJI.test(norm) ? 1 : 0,
    paragraphs: norm.split(/\n{2,}/).length,
  };
}

function fingerprint(text) {
  return crypto.createHash('sha1').update(tokens(text).join(' ')).digest('hex').slice(0, 16);
}

class ContentAuditor {
  constructor(opts = {}) {
    this.cfg = opts.cfg || {};
    this.bridge = opts.bridge || null;
    const c = (this.cfg && this.cfg.content) || {};
    this.enforce = !!c.enforce;
    this.maxCosine = Number(c.maxCosine || 0.78);
    this.minWords = Number(c.minWords || 40);
    this.maxWords = Number(c.maxWords || 320);
    this.minBurstiness = Number(c.minBurstiness || 0.22);
    this.minDiversity = Number(c.minDiversity || 0.42);
    this.maxChecklist = Number(c.maxChecklist || 2);
    this.requireFriction = c.requireFriction !== false;
    this.minScore = Number(c.minScore || 70);
  }

  history(account, limit = 25, opts = {}) {
    if (!this.bridge) return [];
    const excl = opts.excludeId ? String(opts.excludeId) : null;
    const rows = this.bridge.db.prepare(
      "SELECT id, payload_json FROM items WHERE account=? AND payload_json IS NOT NULL ORDER BY updated_at DESC LIMIT ?",
    ).all(String(account), Math.max(1, Number(limit) || 25));
    const out = [];
    for (const r of rows) {
      if (excl && String(r.id) === excl) continue; // never compare a draft with itself
      try {
        const p = JSON.parse(r.payload_json);
        if (p && p.text) out.push(String(p.text));
      } catch (e) { /* ignore malformed rows */ }
    }
    return out;
  }

  // Similarity against the account's own history plus every other text in the
  // campaign (passed explicitly by the seeder). Two independent gates, because
  // style reuse shows up both ways: an account repeating itself, and a batch
  // written by one prompt.
  similarity(text, history = []) {
    const mine = shingles(tokens(text));
    let max = 0;
    let sum = 0;
    let n = 0;
    for (const h of history) {
      if (!h) continue;
      const c = cosine(mine, shingles(tokens(h)));
      max = Math.max(max, c);
      sum += c;
      n++;
    }
    return {
      max: Math.round(max * 1000) / 1000,
      avg: n ? Math.round((sum / n) * 1000) / 1000 : 0,
      compared: n,
    };
  }

  audit(input = {}) {
    const text = normalize(input.text);
    const rating = Number(input.rating || 5);
    const m = metricsOf(text);
    const sim = this.similarity(text, input.history || []);
    const reasons = [];
    const blockers = [];

    if (m.words < this.minWords) blockers.push(`too_short:${m.words}<${this.minWords}`);
    if (m.words > this.maxWords) blockers.push(`too_long:${m.words}>${this.maxWords}`);
    if (sim.max >= this.maxCosine) blockers.push(`style_reuse:${sim.max}>=${this.maxCosine}`);
    if (this.requireFriction && m.friction === 0 && rating >= 5) blockers.push('no_friction');
    if (m.checklist > this.maxChecklist) blockers.push(`checklist:${m.checklist}>${this.maxChecklist}`);
    if (m.burstiness < this.minBurstiness && m.words > 80) reasons.push(`flat_rhythm:${m.burstiness}`);
    if (m.diversity < this.minDiversity && m.words > 60) reasons.push(`low_diversity:${m.diversity}`);
    if (m.exclamations > 2) reasons.push(`too_many_exclamations:${m.exclamations}`);
    if (m.numbers === 0 && m.money === 0 && m.properMid === 0) reasons.push('no_specifics');
    if (m.emoji > 0) reasons.push('emoji_present');
    if (m.words > 150 && m.paragraphs < 2) reasons.push('single_block');

    // Score: start at 100, subtract weighted penalties. Blockers cap the score
    // so a text can never pass while a hard rule is violated.
    let score = 100;
    score -= Math.min(30, m.checklist * 8);
    if (m.friction === 0) score -= 18;
    if (m.burstiness < this.minBurstiness) score -= 10;
    if (m.diversity < this.minDiversity) score -= 8;
    if (sim.max >= this.maxCosine) score -= 30;
    else if (sim.max > 0.6) score -= 10;
    if (m.numbers === 0 && m.money === 0 && m.properMid === 0) score -= 8;
    if (m.exclamations > 2) score -= 5;
    if (m.emoji > 0) score -= 4;
    if (m.words < this.minWords) score -= 20;
    score = Math.max(0, Math.min(100, Math.round(score)));

    const hard = blockers.length > 0;
    const verdict = hard || score < 50 ? 'block' : score < this.minScore ? 'revise' : 'pass';
    const ok = verdict === 'pass';
    return {
      verdict,
      ok: this.enforce ? ok : true,
      wouldBlock: !ok,
      enforced: this.enforce,
      score,
      fingerprint: fingerprint(text),
      similarity: sim,
      metrics: m,
      blockers,
      reasons,
    };
  }

  record(item = {}, result = {}) {
    if (!this.bridge) return null;
    try {
      this.bridge.db.prepare(`INSERT INTO content_audit(ts,item_id,account,target,verdict,score,cosine,reasons)
        VALUES (?,?,?,?,?,?,?,?)`).run(
        now(), item.id || null, item.account || null, item.target || null,
        result.verdict || 'unknown', Number(result.score || 0), Number((result.similarity && result.similarity.max) || 0),
        JSON.stringify((result.blockers || []).concat(result.reasons || [])).slice(0, 1000),
      );
      return true;
    } catch (e) { return false; }
  }

  summary(limit = 20) {
    if (!this.bridge) return { total: 0 };
    const rows = this.bridge.db.prepare('SELECT verdict, COUNT(*) n FROM content_audit GROUP BY verdict').all();
    const byVerdict = { pass: 0, revise: 0, block: 0, unknown: 0 };
    for (const r of rows) byVerdict[r.verdict] = Number(r.n);
    const total = Object.values(byVerdict).reduce((a, b) => a + b, 0);
    const recent = this.bridge.db.prepare('SELECT ts,item_id,account,verdict,score,cosine FROM content_audit ORDER BY id DESC LIMIT ?')
      .all(Math.max(1, Number(limit) || 20));
    return {
      total, byVerdict,
      passRate: total ? Math.round((byVerdict.pass / total) * 1000) / 10 : null,
      enforce: this.enforce,
      recent,
    };
  }
}

function auditText(text, opts = {}) {
  const a = new ContentAuditor(opts);
  return a.audit({ text, rating: opts.rating, history: opts.history });
}

module.exports = { ContentAuditor, auditText, metricsOf, cosine, shingles, tokens, CHECKLIST, FRICTION };

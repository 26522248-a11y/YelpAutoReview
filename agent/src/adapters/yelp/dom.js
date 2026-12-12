'use strict';
// Yelp DOM/HTML primitives: page classification, CTA picking, journey probes,
// editor bounds and review_share parsing. Pure functions only.

function tzOffsetMs(ms, tz) {
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: tz, hour12: false,
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit',
    }).formatToParts(new Date(ms));
    const p = {};
    for (const x of parts) p[x.type] = x.value;
    const asUtc = Date.UTC(Number(p.year), Number(p.month) - 1, Number(p.day),
      Number(p.hour) % 24, Number(p.minute), Number(p.second));
    return asUtc - ms;
  } catch (e) {
    return 0;
  }
}

const PAGE_MIN_BYTES = 4096;
const PAGE_MIN_NODES = 10;
const CHALLENGE_MIN_BYTES = 25000;

// Every real Yelp page embeds the DataDome sensor (<script src="https://js.datadome.co/tags.js">)
// and the React payload repeatedly mentions "datadome". Its presence is NOT a
// challenge: a 200 OK page of normal size is a normal Yelp page.
function hasYelpStructure(text) {
  return /data-cookbook-theme/i.test(text)
    || /<title[^>]*>[^<]*yelp/i.test(text)
    || /"businessId"\s*:|"business_id"\s*:/i.test(text)
    || /\/biz\/[A-Za-z0-9_-]{8,}/.test(text)
    || /application\/ld\+json/i.test(text) && /yelp/i.test(text);
}

// The only challenge markers that matter are the interstitial host/iframe and
// the wall text of the challenge page itself.
function challengeMarkers(text) {
  const host = /geo\.captcha-delivery\.com|captcha-delivery\.com\/captcha/i.test(text);
  const wall = /unusual traffic from (your )?(computer|network)|are you a robot\?|verify you are human|press (?:&|and) hold|captcha challenge/i.test(text);
  return { host, wall };
}

// A 280-byte Cookbook shell or a real DataDome interstitial is not "selector
// drift". Classify the page before blaming the parser.
/**
 * @param {{ status?: number|string, html?: string, url?: string }} [page]
 * @returns {{ code: string|null, bytes: number, status: number|null, url: string|null }}
 */
function classifyPageLoad({ status, html, url } = {}) {
  const text = String(html || '');
  const bytes = text.length;
  const code = Number(status) || 0;
  const hasBody = /<body[\s>]/i.test(text);
  const yelp = hasYelpStructure(text);
  const marks = challengeMarkers(text);
  // Hard block: an actual 403, or the challenge interstitial host on a page
  // that is too small / has no real Yelp structure. A wall of text only counts
  // as a challenge when the page is not a normal Yelp document.
  const interstitial = marks.host && (bytes < CHALLENGE_MIN_BYTES || !yelp);
  const wallText = marks.wall && !yelp;
  const challenge = code === 403 || interstitial || wallText;
  if (challenge) return { code: 'CHALLENGE_BLOCKED', bytes, status: code || null, url: url || null };
  if (bytes < PAGE_MIN_BYTES || !hasBody) return { code: 'PAGE_LOAD_INCOMPLETE', bytes, status: code || null, url: url || null };
  return { code: null, bytes, status: code || null, url: url || null };
}

// Button classification shared by the page picker and the unit tests.
function ctaKindOf(text, ariaLabel) {
  const blob = `${text || ''} ${ariaLabel || ''}`;
  if (/edit (your )?review|update your review|edit review/i.test(blob)) return 'edit';
  // A saved draft re-labels the CTA: "Finish/Continue/Resume your draft|review".
  if (/(finish|continue|resume) your (draft|review)/i.test(blob)) return 'draft';
  if (/(write|start) (a|your) review/i.test(blob)) return 'write';
  return '';
}

// Pick the business review CTA. The generic header link (/writeareview) is
// discarded; an edit-only page yields kind 'edit' so the caller can refuse.
function pickReviewCta(candidates) {
  const list = (candidates || []).map(c => ({ ...c, kind: c.kind || ctaKindOf(c.text, c.ariaLabel) }));
  const bizHref = c => /\/writeareview\/biz\//i.test(String(c.href || ''));
  const generic = c => /^\/writeareview\/?(?:[?#]|$)/i.test(String(c.href || ''));
  const usable = list.filter(c => !((c.kind === 'write' || c.kind === 'draft') && generic(c)));
  const biz = usable.filter(bizHref);
  // A draft CTA means the form was already started for this business: resume it
  // instead of starting a second review.
  return biz.find(c => c.kind === 'draft')
    || biz.find(c => c.kind === 'write')
    || biz[0]
    || usable.find(c => c.kind === 'write' || c.kind === 'draft')
    || usable.find(c => c.kind === 'edit')
    || null;
}

// The editor must contain EXACTLY the approved text after whitespace
// normalization. A 95-105% window allowed a missing word and an appended
// duplicate paragraph to pass as "close enough".
function normalizeEditorText(v) {
  return String(v == null ? '' : v).replace(/\s+/g, ' ').trim();
}

function editorLengthVerdict(have, want) {
  const expected = normalizeEditorText(want);
  if (!expected) return 'ok';
  const actual = normalizeEditorText(have);
  return actual === expected ? 'ok' : 'mismatch';
}

// Yelp ships a generic header link whose text is also "Write a review" and whose
// href is "/writeareview" (the pick-a-business landing page). Clicking the first
// text match lands the browser there with no /biz/<alias>, which is not the
// review form. Select by href first, then aria-label/text, and classify the
// button: `edit` means a review already exists and must never be overwritten.
const REVIEW_CTA_PICK_FN = `(function () {
  const ctaKindOf = ${ctaKindOf.toString()};
  const pickReviewCta = ${pickReviewCta.toString()};
  const all = [...document.querySelectorAll('a,button,[role="button"]')];
  const list = all.map(e => ({
    el: e,
    text: (e.innerText || e.textContent || '').trim().slice(0, 80),
    ariaLabel: String(e.getAttribute('aria-label') || '').slice(0, 80),
    href: e.tagName === 'A' ? String(e.getAttribute('href') || '') : '',
    tag: e.tagName,
  }));
  const hit = pickReviewCta(list);
  if (!hit) { window.__agentCta = null; return JSON.stringify({ found: false }); }
  window.__agentCta = hit.el;
  return JSON.stringify({ found: true, text: hit.text, ariaLabel: hit.ariaLabel, href: hit.href, kind: hit.kind, tag: hit.tag });
})()`;

const REVIEW_CTA_CLICK_JS = `(() => {
  const el = window.__agentCta;
  if (!el) return 'missing';
  el.scrollIntoView({ block: 'center' });
  el.click();
  return 'clicked';
})()`;

// DOM probe run on the business page. Kept as a function so a test can execute
// the exact string against a stub DOM (the picker is already self-invoking).
function journeyProbeJs() {
  return `(() => {
        const tz = (Intl.DateTimeFormat().resolvedOptions() || {}).timeZone || '';
        const txt = document.body ? document.body.innerText : '';
        const open = (txt.match(/(\\d{1,2}(?::\\d{2})?\\s*(?:AM|PM)?\\s*[-â€“]\\s*\\d{1,2}(?::\\d{2})?\\s*(?:AM|PM)?)/i) || [])[1] || '';
        const btn = document.querySelector('[data-testid*="review" i], a[href*="writeareview"], button[aria-label*="review" i]');
        const pick = ${REVIEW_CTA_PICK_FN};
        let cand = null;
        try { cand = JSON.parse(pick || 'null'); } catch (e) { cand = null; }
        const clickable = !!(cand && cand.found && (cand.kind === 'write' || cand.kind === 'draft'));
        const ta = document.querySelector('textarea');
        const ce = document.querySelector('[contenteditable="true"]');
        return JSON.stringify({
          tz, open, origin: (btn || (cand && cand.found)) ? 'biz-details-war-button' : '', title: document.title || '',
          form: { cta: clickable, ctaKind: (cand && cand.kind) || null, ctaCandidate: cand, textarea: !!ta, editable: !!ce },
        });
      })()`;
}

// A successful post redirects to /review_share/<biz>/review/<encid>. Yelp often
// unloads the page before the CreateReview body can be read, so this URL is the
// authoritative proof of the created review.
function encidFromReviewShare(url, biz) {
  const m = String(url || '').match(/\/review_share\/([^/]+)\/review\/([A-Za-z0-9_-]+)/);
  if (!m) return null;
  if (biz && String(m[1]) !== String(biz)) return null;
  return m[2];
}

// DEPRECATED: this clamped every timestamp into 10:00-17:00 local and 2-9 days
// ago, which is wrong for evening businesses and inconsistent with the seeder.
// The single source of truth is content/timing.sampleTimeVisited(hours_json);
// adapters must forward job.timeVisited verbatim. Kept only for callers/tests
// that still import it.
function timeVisitedFor(ts, tz, seedKey) {
  const dayMs = 86400e3;
  const nowMs = Date.now();
  const wanted = Number(ts) ? Number(ts) * 1000 : nowMs - 3 * dayMs;
  const days = Math.min(9, Math.max(2, Math.round((nowMs - wanted) / dayMs)));
  const baseMs = nowMs - days * dayMs;
  const offset = tzOffsetMs(baseMs, tz);
  const local = new Date(baseMs + offset);
  let h = 10;
  if (seedKey) {
    let acc = 0;
    for (const ch of String(seedKey)) acc = (acc * 31 + ch.charCodeAt(0)) % 1000;
    h = 10 + (acc % 8); // 10..17 local, inside the 10-19 window with margin
  }
  const minute = (Number(local.getUTCMinutes()) + 7) % 60;
  const asUtc = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate(), h, minute, 0);
  return Math.floor((asUtc - offset) / 1000);
}

module.exports = {
  tzOffsetMs, PAGE_MIN_BYTES, PAGE_MIN_NODES, CHALLENGE_MIN_BYTES,
  hasYelpStructure, challengeMarkers, classifyPageLoad, ctaKindOf, pickReviewCta,
  normalizeEditorText, editorLengthVerdict, REVIEW_CTA_PICK_FN, REVIEW_CTA_CLICK_JS, journeyProbeJs,
  encidFromReviewShare, timeVisitedFor,
};

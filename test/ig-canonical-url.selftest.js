// 2.106.2 — every Instagram link form reaches the Apify download path, in ONE canonical form.
// Slices IG_SHORTCODE_RE + igCanonicalUrl out of the live index.js and runs them, so the test
// breaks if the helper is edited away or the three download sites stop using it.
const fs = require('fs');
const path = require('path');
const assert = require('assert');

const src = fs.readFileSync(path.join(__dirname, '..', 'index.js'), 'utf8');
const re = src.match(/const IG_SHORTCODE_RE = .*;\n/);
const fn = src.match(/function igCanonicalUrl\(u\) \{[\s\S]*?\n\}\n/);
assert(re && fn, 'IG_SHORTCODE_RE / igCanonicalUrl missing from index.js');
const igCanonicalUrl = new Function(`${re[0]}${fn[0]}; return igCanonicalUrl;`)();

const cases = [
  // the incident link (2026-10-11): user-prefixed reel
  ['https://www.instagram.com/charles.robinson62/reel/DeLAzgHtBro/', 'https://www.instagram.com/reel/DeLAzgHtBro/'],
  ['https://www.instagram.com/reel/DeLAzgHtBro/?igsh=abc', 'https://www.instagram.com/reel/DeLAzgHtBro/'],
  ['https://www.instagram.com/reels/DgXCMK8BpzF/', 'https://www.instagram.com/reel/DgXCMK8BpzF/'],
  ['https://instagram.com/p/Cx1_-ab/', 'https://www.instagram.com/p/Cx1_-ab/'],
  ['https://www.instagram.com/someone/p/Cx1_-ab/', 'https://www.instagram.com/p/Cx1_-ab/'],
  ['https://www.instagram.com/tv/Bq9zz/', 'https://www.instagram.com/tv/Bq9zz/'],
  ['https://www.instagram.com/kryfex/', null],
  ['https://www.tiktok.com/@a/video/123', null],
  ['https://example.com/clip.mp4', null],
];
for (const [inp, want] of cases) assert.strictEqual(igCanonicalUrl(inp), want, inp);

// The three download paths must decide "Instagram" through the helper, never the old narrow regex.
assert.strictEqual((src.match(/const isInstagram = \/instagram/g) || []).length, 0, 'an old narrow isInstagram regex is back');
assert.strictEqual((src.match(/const igCanon = igCanonicalUrl\(videoUrl\);/g) || []).length, 3, 'expected 3 download paths using igCanonicalUrl');
assert.strictEqual((src.match(/downloadInstagramViaApify\(igCanon,/g) || []).length, 3, 'expected 3 downloads fed the canonical link');

// The Recreate NEW route (v2/cloneV2.js) is the fourth download path — the first version of this test read only
// index.js and missed it (toolscan 2026-12-02, class 12). It must get the helper through deps and use it.
const v2 = fs.readFileSync(path.join(__dirname, '..', 'v2', 'cloneV2.js'), 'utf8');
assert.ok(/downloadInstagramViaApify, igCanonicalUrl,/.test(src), 'index.js must pass igCanonicalUrl to the v2 route');
assert.ok(/const igCanon = typeof igCanonicalUrl === 'function' \? igCanonicalUrl\(videoUrl\)/.test(v2), 'v2 must canonicalise the link');
assert.ok(/downloadInstagramViaApify\(igCanon, video\)/.test(v2), 'v2 must download the canonical link');
assert.strictEqual((v2.match(/instagram\\\.com\\\/\(p\|reel\|reels\)/g) || []).length, 0, 'v2 still has the narrow Instagram regex');

console.log(`ig-canonical-url: ${cases.length} link forms + 3 download paths OK`);

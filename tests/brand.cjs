// Run from any directory with Node.js. No network or writes.
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const read = name => fs.readFileSync(path.join(__dirname, '..', name), 'utf8');
const main = read('index.html');
const quick = read('go.html');
const svg = read('af1-mark.svg');
const version = html => html.match(/name="af1-version" content="([^"]+)"/)?.[1];
assert.ok(version(main));
assert.equal(version(main), version(quick));
for (const html of [main,quick]) {
  assert.match(html, /<title>[^<]*AeroFlevon One[^<]*<\/title>/);
  assert.ok(html.includes('href="./af1-mark.svg"'));
  assert.match(html, /AeroFlevon <(?:span|strong)>One</);
  assert.doesNotMatch(html.split('</header>')[0], /aerial\s*formula\s*1/i);
}
const logo = main.split('id="brandHomeBtn"')[1].split('</button>')[0];
assert.ok(logo.includes('空中方程式') && logo.includes('AeroFlevon One'));
assert.ok(svg.includes(logo.match(/<path [^>]* d="([^"]+)"/)[1]));
assert.match(main, /<footer[^>]*>[\s\S]*?空中方程式 · AeroFlevon One[\s\S]*?<\/footer>/);
for (const doc of ['README.md','AF1_MASTER.md','TECHNICAL.md','CHANGELOG.md']) {
  assert.ok(read(doc).includes('AeroFlevon One'),doc);
}
const news = JSON.parse(read('data/news.json'));
const mall = JSON.parse(read('data/mall_products.json'));
for (const [rows,total] of [[news.articles,news.meta.totalArticles],[mall.products,mall.meta.totalProducts]]) {
  assert.equal(rows.length,total);
  assert.ok(rows.every(row => row.id));
  assert.equal(new Set(rows.map(row=>row.id)).size,total);
}
const archive = read('data/news_archive.js').match(/^\s*window\.(?:AF1_NEWS_ARCHIVE|__AF1_NEWS_ARCHIVE__)\s*=\s*([\s\S]+?)\s*;?\s*$/);
assert.deepEqual(JSON.parse(archive[1]),news);
function embedded(marker) {
  const segments = main.split(marker);
  assert.equal(segments.length,2,marker);
  // Match the terminating semicolon after the outermost JSON array/object.
  const raw = segments[1].trimStart();
  let depth=0, quoted=false;
  for (let i=0;i<raw.length;i++) {
    const ch=raw[i];
    if (quoted && ch==='\\') { i++; continue; }
    if (ch==='"') quoted=!quoted;
    if (quoted) continue;
    if ('[{'.includes(ch)) depth++;
    if (']}'.includes(ch) && --depth===0) return JSON.parse(raw.slice(0,i+1));
  }
  assert.fail(marker);
}
assert.deepEqual(embedded('const INITIAL_NEWS_META ='),news.meta);
assert.deepEqual(embedded('const INITIAL_ARTICLES ='),news.articles.slice(0,15));
assert.deepEqual(embedded('let MALL_PRODUCTS ='),mall.products);
assert.ok(main.includes('最新更新：'+news.meta.lastUpdatedDate));
console.log('PASS',version(main),'brand, docs, news',news.articles.length,'mall',mall.products.length);

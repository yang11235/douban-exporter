'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');

const SCRIPT = path.join(__dirname, '..', 'douban-exporter.user.js');
const SOURCE = fs.readFileSync(SCRIPT, 'utf8');
const PKG = require('../package.json');

const ex = require('../douban-exporter.user.js');

// 所有用例共用模块级 state，统一在每条之前归零
test.beforeEach(function () {
    ex.resetState();
    ex.clearDetailCache();
});

function makeDoc(html) {
    return new JSDOM('<!DOCTYPE html><html><body>' + html + '</body></html>', {
        url: 'https://book.douban.com/people/someone/collect'
    }).window.document;
}

/* ---------------------------- 元数据 ---------------------------- */

test('用户脚本头部声明完整，@match 覆盖读书读过页与电影看过页', () => {
    assert.match(SOURCE, /^\/\/ ==UserScript==/m);
    assert.match(SOURCE, /^\/\/ @match\s+https:\/\/book\.douban\.com\/people\/\*\/collect\*/m);
    assert.match(SOURCE, /^\/\/ @match\s+https:\/\/movie\.douban\.com\/people\/\*\/collect\*/m);
    assert.match(SOURCE, /^\/\/ @grant\s+none/m);
});

test('脚本 @version 与 package.json 版本一致', () => {
    const m = SOURCE.match(/^\/\/ @version\s+(\S+)/m);
    assert.ok(m, '缺少 @version');
    assert.ok(
        PKG.version.startsWith(m[1]),
        'package.json 版本 ' + PKG.version + ' 与脚本 @version ' + m[1] + ' 不一致'
    );
});

test('面板标题里的 VERSION 常量与 @version 一致', () => {
    const head = SOURCE.match(/^\/\/ @version\s+(\S+)/m);
    const body = SOURCE.match(/var VERSION = '([^']+)'/);
    assert.ok(body, '缺少 VERSION 常量');
    assert.equal(body[1], head[1], '面板上显示的版本与 @version 不一致，排查时会误导');
});

/* ---------------------------- parsePub ---------------------------- */

// 豆瓣 .pub 的典型形态是「作者 / 译者 / 出版社 / 出版年 / 页数 / 定价 / 装帧」，
// 不同条目译者可能带「译」也可能不带，两种都在下面的用例里覆盖。
test('parsePub：取第一段作者，取出版年前一段为出版社', () => {
    const r = ex.parsePub('[美] 特德·姜 / 李克勤 / 译林出版社 / 2019-12 / 288页 / 42.00元 / 平装');
    assert.equal(r.author, '[美] 特德·姜');
    assert.equal(r.publisher, '译林出版社');
});

test('parsePub：译者带「译」标记时也不影响切分', () => {
    const r = ex.parsePub('[美] 特德·姜 / 李克勤 译 / 译林出版社 / 2019-12');
    assert.equal(r.author, '[美] 特德·姜');
    assert.equal(r.publisher, '译林出版社');
});

test('parsePub：多人合著用「、」连接，整段保留', () => {
    const r = ex.parsePub('张三、李四 / 王五 / 人民文学出版社 / 2011-1-1');
    assert.equal(r.author, '张三、李四');
    assert.equal(r.publisher, '人民文学出版社');
});

test('parsePub：没有译者时出版社仍取出版年前一段', () => {
    const r = ex.parsePub('特德·姜 / 译林出版社 / 2019-12');
    assert.equal(r.author, '特德·姜');
    assert.equal(r.publisher, '译林出版社');
});

test('parsePub：出版年支持 2011.1 / 2011年1月 等写法', () => {
    assert.equal(ex.parsePub('某人 / 某社 / 2011.1').publisher, '某社');
    assert.equal(ex.parsePub('某人 / 某社 / 2011年1月').publisher, '某社');
});

test('parsePub：没有出版年时按机构特征识别出版社', () => {
    assert.equal(ex.parsePub('某人 / 王五 / 中信出版社').publisher, '中信出版社');
    assert.equal(ex.parsePub('某人 / 王五 译 / 中信出版社').publisher, '中信出版社');
});

test('parsePub：认不出出版社时留空，宁可缺也不猜', () => {
    const r = ex.parsePub('某人 / 王五');
    assert.equal(r.author, '某人');
    assert.equal(r.publisher, '');
});

test('parsePub：定价不会被当成出版年', () => {
    const r = ex.parsePub('某人 / 某社 / 288页 / 2000.00元');
    assert.notEqual(r.publisher, '288页');
});

test('parsePub：空串与多余斜杠不炸', () => {
    assert.deepEqual(ex.parsePub(''), { author: '', publisher: '' });
    assert.deepEqual(ex.parsePub(' / /  '), { author: '', publisher: '' });
    assert.equal(ex.parsePub('只有作者').author, '只有作者');
});

/* -------------------------- parseMyRating -------------------------- */

function itemWithRating(inner) {
    return makeDoc('<li class="subject-item"><div class="info"><h2><a href="/subject/1/">书</a></h2>' +
        (inner || '') + '</div></li>').querySelector('.subject-item');
}

test('parseMyRating：解析 rating1-t ~ rating5-t', () => {
    for (let n = 1; n <= 5; n++) {
        assert.equal(ex.parseMyRating(itemWithRating('<span class="rating' + n + '-t"></span>')), String(n));
    }
});

test('parseMyRating：class 中夹带其它类名也能取到', () => {
    assert.equal(ex.parseMyRating(itemWithRating('<span class="rating5-t rating"></span>')), '5');
});

test('parseMyRating：均分与我的评分并存时只取我的评分', () => {
    const el = itemWithRating('<span class="allstar40 rating" title="豆瓣评分"></span>' +
        '<span class="rating5-t"></span>');
    assert.equal(ex.parseMyRating(el), '5');
});

test('parseMyRating：只有豆瓣均分时留空', () => {
    assert.equal(ex.parseMyRating(itemWithRating('<span class="allstar40 rating"></span>')), '');
});

test('parseMyRating：没有评分元素时返回空串', () => {
    assert.equal(ex.parseMyRating(itemWithRating('')), '');
});

/* ---------------------------- parseItem ---------------------------- */

const ITEM_HTML = `
<li class="subject-item">
  <div class="pic"><a class="nbg" href="https://book.douban.com/subject/35546737/"><img src="x.jpg"></a></div>
  <div class="info">
    <h2><a href="https://book.douban.com/subject/35546737/" title="你一生的故事">你一生的故事</a></h2>
    <div class="pub">[美] 特德·姜 / 李克勤 / 译林出版社 / 2019-12 / 288页 / 42.00元 / 平装</div>
    <span class="rating5-t"></span>
    <p class="comment">把语言学写成了一场关于宿命的推演<a class="expand" href="javascript:;">(展开)</a></p>
  </div>
</li>`;

test('parseItem：抽取标题、subject id、评分、作者、出版社、短评', () => {
    const r = ex.parseItem(makeDoc(ITEM_HTML).querySelector('.subject-item'));
    assert.equal(r.id, '35546737');
    assert.equal(r.title, '你一生的故事');
    assert.equal(r.myRating, '5');
    assert.equal(r.author, '[美] 特德·姜');
    assert.equal(r.publisher, '译林出版社');
    assert.equal(r.comment, '把语言学写成了一场关于宿命的推演');
});

test('parseItem：短评里的「展开」链接和 .hidden 节点被剔除', () => {
    const doc = makeDoc('<li class="subject-item"><div class="info">' +
        '<h2><a href="/subject/42/">书</a></h2>' +
        '<p class="comment">前半句<span class="hidden">后半句</span><a href="javascript:;">展开</a></p>' +
        '</div></li>');
    assert.equal(ex.parseItem(doc.querySelector('.subject-item')).comment, '前半句');
});

test('parseItem：没有短评时留空', () => {
    const doc = makeDoc('<li class="subject-item"><div class="info"><h2><a href="/subject/7/">书</a></h2></div></li>');
    assert.equal(ex.parseItem(doc.querySelector('.subject-item')).comment, '');
});

test('parseItem：没有 subject 链接时用标题兜底当 id', () => {
    const doc = makeDoc('<li class="subject-item"><div class="info"><h2><a>无名书</a></h2></div></li>');
    const r = ex.parseItem(doc.querySelector('.subject-item'));
    assert.equal(r.id, '无名书');
    assert.equal(r.title, '无名书');
});

/* ------------------------ collectFromDoc ------------------------ */

test('collectFromDoc：按 subject id 去重，并统计重复条数', () => {
    const doc = makeDoc(ITEM_HTML + ITEM_HTML.replace('你一生的故事', '你一生的故事（重复）'));
    const r = ex.collectFromDoc(doc);
    assert.equal(r.added, 1);
    assert.equal(r.total, 2);
    assert.equal(ex.state.rows.length, 1);
    assert.equal(ex.state.dupes, 1);
});

test('collectFromDoc：达到 limit 后停止收集', () => {
    ex.state.limit = 1;
    const doc = makeDoc(ITEM_HTML + ITEM_HTML.replace('/35546737/', '/999/'));
    ex.collectFromDoc(doc);
    assert.equal(ex.state.rows.length, 1);
});

test('collectFromDoc：跳过没有标题的条目', () => {
    const doc = makeDoc('<li class="subject-item"><div class="info"><h2><a href="/subject/1/"></a></h2></div></li>' +
        ITEM_HTML);
    assert.equal(ex.collectFromDoc(doc).added, 1);
});

/* ---------------------------- summarize ---------------------------- */

test('summarize：正常抓完到最后一页时自动下载', () => {
    const s = ex.summarize({ aborted: false, error: false, rows: [1, 2, 3], limit: Infinity, dupes: 0, cause: '' });
    assert.equal(s.autodownload, true);
    assert.equal(s.unsaved, false);
    assert.match(s.msg, /完成：3 本（已到最后一页）/);
});

test('summarize：达到设定数量时自动下载', () => {
    const s = ex.summarize({ aborted: false, error: false, rows: [1, 2], limit: 2, dupes: 0, cause: '' });
    assert.equal(s.autodownload, true);
    assert.match(s.msg, /达到设定数量/);
});

test('summarize：中止时不自动下载，已抓数据标为待保存', () => {
    const s = ex.summarize({ aborted: true, error: false, rows: [1, 2], limit: Infinity, dupes: 0, cause: '' });
    assert.equal(s.autodownload, false);
    assert.equal(s.unsaved, true);
    assert.match(s.msg, /已中止，当前 2 本/);
});

test('summarize：出错时不自动下载，并说明原因', () => {
    const s = ex.summarize({ aborted: false, error: true, rows: [1], limit: Infinity, dupes: 0, cause: '第 3 页 HTTP 403' });
    assert.equal(s.autodownload, false);
    assert.equal(s.unsaved, true);
    assert.match(s.msg, /已停止：第 3 页 HTTP 403/);
});

test('summarize：一本都没抓到时既不下载也不提示保存', () => {
    const s = ex.summarize({ aborted: false, error: false, rows: [], limit: Infinity, dupes: 0, cause: '' });
    assert.equal(s.autodownload, false);
    assert.equal(s.unsaved, false);
    assert.match(s.msg, /完成：0 本/);
});

test('summarize：重复条数写进文案', () => {
    const s = ex.summarize({ aborted: false, error: false, rows: [1], limit: Infinity, dupes: 3, cause: '' });
    assert.match(s.msg, /跳过重复 3 条/);
});

/* ------------------------------ CSV ------------------------------ */

test('toCSV：表头、BOM、CRLF、列顺序', () => {
    const csv = ex.toCSV([{ title: '书', myRating: '4', author: '甲', publisher: '乙出版社', comment: '短评' }]);
    assert.equal(csv.charCodeAt(0), 0xFEFF);
    const lines = csv.slice(1).split('\r\n');
    assert.equal(lines[0], '"书名","我的评分","作者","出版社","我的短评"');
    assert.equal(lines[1], '"书","4","甲","乙出版社","短评"');
    assert.equal(lines[lines.length - 1], '');
});

test('toCSV：逗号、引号、换行都被正确转义', () => {
    const csv = ex.toCSV([{ title: '书名,带逗号', myRating: '', author: 'A"B', publisher: 'x', comment: '第一行\n第二行' }]);
    assert.ok(csv.includes('"书名,带逗号"'));
    assert.ok(csv.includes('"A""B"'));
    assert.ok(csv.includes('"第一行\n第二行"'));
});

test('toCSV：null / undefined 写成空串而不是 "null"', () => {
    assert.equal(ex.toCSV([{ title: null, myRating: undefined }]).split('\r\n')[1], '"","","","",""');
});

test('toCSV：没有数据时只有表头', () => {
    const lines = ex.toCSV([]).slice(1).split('\r\n');
    assert.equal(lines.filter(Boolean).length, 1);
});

/* --------------------------- getNextUrl --------------------------- */

test('getNextUrl：解析下一页的相对链接', () => {
    const doc = makeDoc('<div class="paginator"><span class="next"><a href="?start=25&filter=all">后页</a></span></div>');
    assert.equal(
        ex.getNextUrl(doc, 'https://book.douban.com/people/someone/collect'),
        'https://book.douban.com/people/someone/collect?start=25&filter=all'
    );
});

test('getNextUrl：第 2 页之后以当前页 URL 为基准解析', () => {
    const doc = makeDoc('<div class="paginator"><span class="next"><a href="?start=50&filter=all">后页</a></span></div>');
    assert.equal(
        ex.getNextUrl(doc, 'https://book.douban.com/people/someone/collect?start=25&filter=all'),
        'https://book.douban.com/people/someone/collect?start=50&filter=all'
    );
});

test('getNextUrl：没有下一页时返回 null', () => {
    assert.equal(ex.getNextUrl(makeDoc('<div class="paginator"><span class="next">后页</span></div>')), null);
    assert.equal(ex.getNextUrl(makeDoc('')), null);
});

/* ------------------------- 浏览器环境冒烟 ------------------------- */

// 在 jsdom 里以「页面全局」执行脚本：没有 module 的普通页面和有 module 的页面都走一遍
function inPage(check, setup) {
    const dom = new JSDOM('<!DOCTYPE html><html><body></body></html>', {
        url: 'https://book.douban.com/people/someone/collect',
        runScripts: 'outside-only'
    });
    try {
        if (setup) setup(dom.window);
        dom.window.eval(SOURCE);
        check(dom.window.document);
    } finally {
        dom.window.close();
    }
}

test('浏览器全局下执行会注入面板，读书页按钮初始为「开始导出」且没有原名勾选框', () => {
    inPage(function (document) {
        const btn = document.querySelector('button');
        assert.ok(btn, '没有注入按钮');
        assert.equal(btn.textContent, '开始导出');
        assert.match(document.body.textContent, /豆瓣书影导出器/);
        assert.match(document.body.textContent, /抓完自动下载/);
        assert.equal(document.querySelector('input[type="checkbox"]'), null, '读书页不应出现电影原名勾选框');
        const num = document.querySelector('input[type="number"]');
        assert.ok(num, '读书页缺少导出数量输入框');
        assert.equal(num.value, '', '数量默认留空 = 全部');
        assert.equal(num.placeholder, '留空 = 全部');
        assert.match(document.body.textContent, /导出数量/);
    });
});

test('页面里已经存在 module 时仍然注入面板（@grant none 运行在页面上下文）', () => {
    // Tampermonkey 的 @grant none 会把脚本注入页面上下文，此时页面自己的 module 是可见的，
    // 不能据此判断「在 Node 里运行」。
    inPage(function (document) {
        assert.ok(document.querySelector('button'), '页面里有 module 时 UI 没注入');
    }, function (win) {
        win.module = { exports: {} };
    });
});

/* ============================ 电影：工具函数 ============================ */

test('kindFromHost：按域名区分电影页与读书页', () => {
    assert.equal(ex.kindFromHost('movie.douban.com'), 'movie');
    assert.equal(ex.kindFromHost('book.douban.com'), 'book');
    assert.equal(ex.kindFromHost('www.douban.com'), 'book');
    assert.equal(ex.kindFromHost(''), 'book');
    assert.equal(ex.kindFromHost(undefined), 'book');
});

test('getUserFromPath：从看过页地址提取用户 ID', () => {
    assert.equal(ex.getUserFromPath('/people/ahbei/collect'), 'ahbei');
    assert.equal(ex.getUserFromPath('/people/1000001/collect'), '1000001');
    assert.equal(ex.getUserFromPath('/people/ahbei/collect/'), 'ahbei');
    assert.equal(ex.getUserFromPath('/people/%E6%9F%90%E4%BA%BA/collect'), '某人');
    assert.equal(ex.getUserFromPath('/people/ahbei/'), '');
    assert.equal(ex.getUserFromPath(''), '');
    assert.equal(ex.getUserFromPath(undefined), '');
});

test('interestsUrl / reviewsUrl / detailUrl：路径、参数、条目类型都对', () => {
    const iu = ex.interestsUrl('ahbei', 50, 50);
    assert.match(iu, /^https:\/\/m\.douban\.com\/rexxar\/api\/v2\/user\/ahbei\/interests\?/);
    assert.match(iu, /[?&]type=movie(&|$)/);
    assert.match(iu, /[?&]status=done(&|$)/);
    assert.match(iu, /[?&]start=50(&|$)/);
    assert.match(iu, /[?&]count=50(&|$)/);

    const ru = ex.reviewsUrl('ahbei', 20);
    assert.match(ru, /\/user\/ahbei\/reviews\?type=movie&start=20&count=20/);

    assert.match(ex.detailUrl('tv', '26235354'), /\/rexxar\/api\/v2\/tv\/26235354\?for_mobile=1$/);
    assert.match(ex.detailUrl('movie', '26752088'), /\/rexxar\/api\/v2\/movie\/26752088\?for_mobile=1$/);
    assert.match(ex.detailUrl('', '26752088'), /\/rexxar\/api\/v2\/movie\/26752088\?for_mobile=1$/);
    assert.match(ex.detailUrl(undefined, '1'), /\/rexxar\/api\/v2\/movie\/1\?/);
});

/* ============================ 电影：列表映射 ============================ */

// 以下样例按 rexxar 接口的真实返回裁剪而来，字段名与嵌套保持不变
function makeInterest(over) {
    const it = {
        comment: '好电影',
        create_time: '2018-07-16 11:54:44',
        id: 1407115053,
        is_private: false,
        rating: { count: 1, max: 5, star_count: 5, value: 5 },
        status: 'done',
        tags: ['国产', '现实'],
        vote_count: 969,
        subject: {
            actors: [{ name: '徐峥' }, { name: '王传君' }],
            card_subtitle: '2018 / 中国大陆 / 剧情 喜剧 / 文牧野 / 徐峥 王传君',
            cover_url: 'https://img3.doubanio.com/view/photo/m_ratio_poster/public/p2527119568.jpg',
            directors: [{ name: '文牧野' }],
            genres: ['剧情', '喜剧'],
            honor_infos: [{ kind: 'movie', rank: 33, title: '豆瓣电影Top250' }],
            id: '26752088',
            pubdate: ['2018-06-30(大规模点映)', '2018-07-05(中国大陆)'],
            rating: { count: 2396884, max: 10, star_count: 4.5, value: 9.0 },
            subtype: 'movie',
            title: '我不是药神',
            type: 'movie',
            url: 'https://movie.douban.com/subject/26752088/',
            year: '2018'
        }
    };
    const o = over || {};
    const out = Object.assign({}, it, o);
    out.subject = Object.assign({}, it.subject, o.subject || {});
    return out;
}

test('mapInterest：个人记录字段（评分/短评/标签/时间/有用数/私密）全部映射', () => {
    const r = ex.mapInterest(makeInterest());
    assert.equal(r.id, '26752088');
    assert.equal(r.title, '我不是药神');
    assert.equal(r.year, '2018');
    assert.equal(r.subtype, 'movie');
    assert.equal(r.originalTitle, '');
    assert.equal(r.myRating, '5');
    assert.equal(r.comment, '好电影');
    assert.equal(r.tags, '国产、现实');
    assert.equal(r.markedDate, '2018-07-16');
    assert.equal(r.markedAt, '2018-07-16 11:54:44');
    assert.equal(r.isPrivate, '否');
    assert.equal(r.voteCount, '969');
    assert.equal(r.doubanUrl, 'https://movie.douban.com/subject/26752088/');
    assert.equal(r.detailState, '未抓取');
    // 影片信息只保留片名/原名/年份，其余字段不再抓取也不落列
    for (const k of ['aka', 'directors', 'actors', 'genres', 'countries', 'languages', 'pubdate',
        'durations', 'episodes', 'doubanRating', 'doubanVotes', 'honors', 'intro', 'cover', 'typeLabel']) {
        assert.equal(r[k], undefined, '不应再导出 ' + k);
    }
});

test('mapInterest：没打分、没短评、没标签、私密记录都按空/是处理', () => {
    const r = ex.mapInterest(makeInterest({
        rating: null, comment: '', tags: [], is_private: true, vote_count: 0
    }));
    assert.equal(r.myRating, '');
    assert.equal(r.comment, '');
    assert.equal(r.tags, '');
    assert.equal(r.isPrivate, '是');
    assert.equal(r.voteCount, '0');
    assert.equal(r.year, '2018');
});

test('mapInterest：缺字段不炸，链接可由条目 ID 拼出', () => {
    const r = ex.mapInterest(makeInterest({ subject: { subtype: 'tv', title: '火花', id: '26635329', url: '' } }));
    assert.equal(r.subtype, 'tv');
    assert.equal(r.doubanUrl, 'https://movie.douban.com/subject/26635329/');
    assert.equal(ex.mapInterest(null).title, '');
    assert.equal(ex.mapInterest({}).detailState, '未抓取');
});

test('mapInterest：时间缺失时日期与时间都为空', () => {
    const r = ex.mapInterest(makeInterest({ create_time: '' }));
    assert.equal(r.markedDate, '');
    assert.equal(r.markedAt, '');
});

/* ============================ 电影：去重与 limit ============================ */

test('addInterests：按条目 ID 去重并统计重复条数', () => {
    const a = makeInterest();
    const b = makeInterest({ id: 2, subject: { id: '26635329', title: '火花', subtype: 'tv' } });
    const r = ex.addInterests([a, a, b]);
    assert.equal(r, 2);
    assert.equal(ex.state.rows.length, 2);
    assert.equal(ex.state.dupes, 1);
});

test('addInterests：达到 limit 后停止收集', () => {
    ex.state.limit = 1;
    ex.addInterests([makeInterest(), makeInterest({ id: 2, subject: { id: '26635329', title: '火花' } })]);
    assert.equal(ex.state.rows.length, 1);
    assert.equal(ex.state.rows[0].id, '26752088');
});

test('addInterests：跳过空记录与空列表', () => {
    assert.equal(ex.addInterests([]), 0);
    assert.equal(ex.addInterests(null), 0);
    assert.equal(ex.addInterests([{ subject: {} }, {}]), 0);
});

/* ============================ 电影：详情与影评合并 ============================ */

const DETAIL_MOVIE = {
    id: '26752088',
    title: '我不是药神',
    original_title: '',
    year: '2018',
    subtype: 'movie',
    countries: ['中国大陆'],
    intro: '普通中年男子程勇经营着一家保健品店。',
    rating: { count: 2396884, max: 10, value: 9.0 }
};

test('mergeDetail：只补原名，年份只在列表缺失时兜底', () => {
    const row = ex.mapInterest(makeInterest({ subject: { year: '2018' } }));
    const out = ex.mergeDetail(row, {
        id: '26635329', title: '火花', subtype: 'tv', original_title: 'Sparks', year: '2016',
        aka: ['Hibana'], countries: ['日本'], intro: '漫才师徒的故事', rating: { value: 9.2, count: 56651 }
    });
    assert.equal(out, row, '应原地修改并返回同一行');
    assert.equal(row.originalTitle, 'Sparks');
    assert.equal(row.year, '2018', '列表里已有年份就不覆盖');
    // 详情接口返回的其他字段一律不写进行里
    assert.equal(row.aka, undefined);
    assert.equal(row.countries, undefined);
    assert.equal(row.intro, undefined);
    assert.equal(row.doubanRating, undefined);
    assert.equal(row.detailState, '未抓取', 'mergeDetail 不负责改状态');
});

test('mergeDetail：列表缺年份时用详情年份，原名空值不覆盖', () => {
    const row = ex.mapInterest(makeInterest({ subject: { year: '' } }));
    ex.mergeDetail(row, { original_title: '', year: 2018 });
    assert.equal(row.year, '2018');
    assert.equal(row.originalTitle, '');
    ex.mergeDetail(row, DETAIL_MOVIE);
    assert.equal(row.originalTitle, '', '原名为空时保持空');
    assert.equal(ex.mergeDetail(row, null), row);
    assert.equal(ex.mergeDetail(row, {}), row);
});

test('mergeReviews：按条目 ID 合并影评，无影评的条目不挂', () => {
    const a = ex.mapInterest(makeInterest());
    const b = ex.mapInterest(makeInterest({ id: 2, subject: { id: '26635329', title: '火花', subtype: 'tv' } }));
    const matched = ex.mergeReviews([a, b], [
        { title: '星战回归', url: 'https://movie.douban.com/review/1000449/', create_time: '2005-05-20 19:03:15',
          useful_count: 187, abstract: '第一段', subject: { id: '26752088' } },
        { title: '另一篇', url: 'https://movie.douban.com/review/2/', create_time: '2006-01-01 10:00:00',
          useful_count: 0, abstract: '第二段', subject: { id: '26752088' } },
        { title: '不相干的', url: 'https://movie.douban.com/review/3/', create_time: '2007-01-01 10:00:00',
          useful_count: 5, abstract: 'x', subject: { id: '99999999' } }
    ]);
    assert.equal(matched, 2);
    assert.equal(a.reviewTitles, '星战回归 / 另一篇');
    assert.equal(a.reviewUrls, 'https://movie.douban.com/review/1000449/ / https://movie.douban.com/review/2/');
    assert.equal(a.reviewTimes, '2005-05-20 19:03:15 / 2006-01-01 10:00:00');
    assert.equal(a.reviewUseful, '187 / 0');
    assert.equal(a.reviewAbstracts, '第一段\n\n第二段');
    assert.equal(b.reviewTitles, '');
    assert.equal(ex.mergeReviews([a], null), 0);
    assert.equal(ex.mergeReviews([a], [{ title: '无 subject' }]), 0);
});

/* ============================ 电影：CSV ============================ */

test('toMoviesCSV：表头 18 列、BOM、CRLF，每行列数与表头一致', () => {
    assert.equal(ex.MOVIE_COLUMNS.length, 18);
    assert.deepEqual(ex.MOVIE_COLUMNS.map(c => c[0]), [
        '片名', '原名', '年份',
        '我的评分', '我的短评', '我的标签', '标记日期', '标记时间', '是否私密', '短评有用数',
        '影评标题', '影评链接', '影评发布时间', '影评有用数', '影评摘要',
        '豆瓣链接', '条目ID', '原名状态'
    ]);
    const row = ex.mapInterest(makeInterest());
    row.originalTitle = 'Dying to Survive';
    row.detailState = '已查询';
    const csv = ex.toMoviesCSV([row]);
    assert.equal(csv.charCodeAt(0), 0xFEFF);
    const lines = csv.slice(1).split('\r\n');
    assert.equal(lines.length, 3);
    assert.equal(lines[2], '');
    assert.equal(lines[0], ex.MOVIE_COLUMNS.map(c => '"' + c[0] + '"').join(','));

    const cells = lines[1].match(/"(?:[^"]|"")*"/g);
    assert.equal(cells.length, ex.MOVIE_COLUMNS.length);
    const idx = name => ex.MOVIE_COLUMNS.findIndex(c => c[0] === name);
    assert.equal(cells[idx('片名')], '"我不是药神"');
    assert.equal(cells[idx('原名')], '"Dying to Survive"');
    assert.equal(cells[idx('年份')], '"2018"');
    assert.equal(cells[idx('我的评分')], '"5"');
    assert.equal(cells[idx('我的短评')], '"好电影"');
    assert.equal(cells[idx('我的标签')], '"国产、现实"');
    assert.equal(cells[idx('标记日期')], '"2018-07-16"');
    assert.equal(cells[idx('标记时间')], '"2018-07-16 11:54:44"');
    assert.equal(cells[idx('是否私密')], '"否"');
    assert.equal(cells[idx('短评有用数')], '"969"');
    assert.equal(cells[idx('豆瓣链接')], '"https://movie.douban.com/subject/26752088/"');
    assert.equal(cells[idx('条目ID')], '"26752088"');
    assert.equal(cells[idx('原名状态')], '"已查询"');
});

test('toMoviesCSV：引号、逗号、换行正确转义，null/undefined 写成空串', () => {
    const row = { title: '片名,带逗号', comment: '第一行\n第二行', reviewTitles: '他说"好"', tags: null, originalTitle: undefined };
    const csv = ex.toMoviesCSV([row]);
    const line = csv.slice(1).split('\r\n')[1];
    assert.ok(line.includes('"片名,带逗号"'));
    assert.ok(line.includes('"第一行\n第二行"'));
    assert.ok(line.includes('""'));
    assert.ok(line.includes('"他说""好"""'));
    assert.ok(!line.includes('null') && !line.includes('undefined'));
    const cells = line.match(/"(?:[^"]|"")*"/g);
    assert.equal(cells.length, ex.MOVIE_COLUMNS.length);
});

test('toMoviesCSV：没有数据时只有表头', () => {
    const lines = ex.toMoviesCSV([]).slice(1).split('\r\n');
    assert.equal(lines.filter(Boolean).length, 1);
    assert.equal(ex.toMoviesCSV(null).slice(1).split('\r\n').filter(Boolean).length, 1);
});

/* ============================ 电影：收尾判断 ============================ */

function movieState(over) {
    return Object.assign({
        aborted: false, error: false, cause: '', detailStopped: '', detailFailed: 0,
        rows: [1, 2, 3], limit: Infinity, dupes: 0, reviews: 0, reviewError: ''
    }, over || {});
}

test('summarizeMovie：正常抓完到列表末尾时自动下载', () => {
    const s = ex.summarizeMovie(movieState());
    assert.equal(s.autodownload, true);
    assert.equal(s.unsaved, false);
    assert.match(s.msg, /完成：3 部（已到列表末尾）/);
});

test('summarizeMovie：达到设定数量时自动下载', () => {
    const s = ex.summarizeMovie(movieState({ rows: [1, 2], limit: 2 }));
    assert.equal(s.autodownload, true);
    assert.match(s.msg, /完成：2 部（达到设定数量）/);
});

test('summarizeMovie：中止时不自动下载，已抓数据标为待保存', () => {
    const s = ex.summarizeMovie(movieState({ aborted: true }));
    assert.equal(s.autodownload, false);
    assert.equal(s.unsaved, true);
    assert.match(s.msg, /已中止，当前 3 部/);
});

test('summarizeMovie：列表接口出错时不自动下载，并说明原因', () => {
    const s = ex.summarizeMovie(movieState({ rows: [1], error: true, cause: '获取看过列表失败：HTTP 403' }));
    assert.equal(s.autodownload, false);
    assert.equal(s.unsaved, true);
    assert.match(s.msg, /已停止：获取看过列表失败：HTTP 403（已抓 1 部）/);
});

test('summarizeMovie：原名连续失败而中断时不自动下载，并写明失败数', () => {
    const s = ex.summarizeMovie(movieState({ detailStopped: 'HTTP 403', detailFailed: 5 }));
    assert.equal(s.autodownload, false);
    assert.equal(s.unsaved, true);
    assert.match(s.msg, /已停止补全原名：HTTP 403（已抓 3 部，原名失败 5 部）/);
});

test('summarizeMovie：一条都没抓到时既不下载也不提示保存', () => {
    const s = ex.summarizeMovie(movieState({ rows: [] }));
    assert.equal(s.autodownload, false);
    assert.equal(s.unsaved, false);
    assert.match(s.msg, /完成：没有抓到任何记录/);
});

test('summarizeMovie：重复、影评、影评失败、少量原名失败写进文案', () => {
    let s = ex.summarizeMovie(movieState({ dupes: 2, reviews: 1, detailFailed: 1 }));
    assert.match(s.msg, /跳过重复 2 条/);
    assert.match(s.msg, /含影评 1 篇/);
    assert.match(s.msg, /原名失败 1 部/);
    assert.equal(s.autodownload, true, '零星原名失败不应阻止自动下载，每行有「原名状态」可查');

    s = ex.summarizeMovie(movieState({ reviewError: 'HTTP 404' }));
    assert.match(s.msg, /已抓 3 部（已到列表末尾），影评获取失败（HTTP 404）/);
    assert.doesNotMatch(s.msg, /完成/);
    assert.equal(s.autodownload, false, '影评没拿到就不能算完整结果，转为待保存');
    assert.equal(s.unsaved, true);
});

/* ============================ 电影：抓取流程（假 fetch） ============================ */

function fakeJson(data, url) {
    return { ok: true, status: 200, url: url || 'https://m.douban.com/rexxar/api/v2/ok', json: async () => data };
}

function fakeError(status, url, body) {
    return { ok: false, status: status, url: url || 'https://m.douban.com/rexxar/api/v2/x', json: async () => (body || {}) };
}

// 按真实接口的分页语义模拟：interests 从 start 开始切片，detail 按条目 ID 返回或失败
function makeFakeApi(spec) {
    const calls = [];
    async function fakeFetch(url) {
        calls.push(url);
        if (url.includes('/interests?')) {
            if (spec.interestsError) return fakeError(spec.interestsError, url);
            const start = Number((url.match(/[?&]start=(\d+)/) || [])[1] || 0);
            const total = spec.pages.reduce((n, p) => n + p.length, 0);
            // 按页边界返回：每页只给该页的条目（模拟「每页返回条数可能少于 count」）
            let idx = 0;
            let acc = 0;
            while (idx < spec.pages.length && start >= acc + spec.pages[idx].length) {
                acc += spec.pages[idx].length;
                idx++;
            }
            const list = idx < spec.pages.length ? spec.pages[idx].slice(start - acc) : [];
            return fakeJson({ start: start, count: 50, total: total, interests: list }, url);
        }
        if (url.includes('/reviews?')) {
            if (spec.reviewsError) return fakeError(spec.reviewsError, url);
            if (spec.reviewsRedirect) return { ok: true, status: 200, url: 'https://sec.douban.com/c?r=x', json: async () => ({}) };
            const pages = spec.reviewPages || [spec.reviews || []];
            const start = Number((url.match(/[?&]start=(\d+)/) || [])[1] || 0);
            const total = pages.reduce((n, p) => n + p.length, 0);
            let idx = 0;
            let acc = 0;
            while (idx < pages.length && start >= acc + pages[idx].length) {
                acc += pages[idx].length;
                idx++;
            }
            const list = idx < pages.length ? pages[idx].slice(start - acc) : [];
            return fakeJson({ start: start, count: 20, total: total, reviews: list }, url);
        }
        const m = url.match(/\/(movie|tv)\/(\d+)\?/);
        if (m) {
            const id = m[2];
            if (spec.failDetailBody && spec.failDetailBody[id]) {
                return fakeError(400, url, spec.failDetailBody[id]);
            }
            if (spec.failDetail && spec.failDetail[id]) return fakeError(spec.failDetail[id], url);
            if (spec.details && spec.details[id]) return fakeJson(spec.details[id], url);
            return fakeError(404, url);
        }
        throw new Error('未预期的请求：' + url);
    }
    return { fetch: fakeFetch, calls: calls };
}

const ITEMS = [
    makeInterest(),                                                                   // 26752088
    makeInterest({ id: 2, comment: '', rating: null, tags: [], vote_count: 0, create_time: '2017-11-05 15:03:15',
        subject: { id: '26635329', title: '火花', subtype: 'tv', type: 'tv', genres: ['剧情'], year: '2016',
            actors: [{ name: '林遣都' }], directors: [{ name: '广木隆一' }], honor_infos: [] } }),
    makeInterest({ id: 3, subject: { id: '1292052', title: '肖申克的救赎', directors: [{ name: '弗兰克·德拉邦特' }] } }),
    makeInterest({ id: 4, subject: { id: '1291546', title: '霸王别姬' } }),
    makeInterest({ id: 5, subject: { id: '1292063', title: '美丽人生' } })
];

const REVIEWS_ONE = [
    { title: '星战回归', url: 'https://movie.douban.com/review/1000449/', create_time: '2018-07-20 19:03:15',
      useful_count: 187, abstract: '摘要一段', subject: { id: '26752088' } }
];

function fastConfig() {
    ex.CONFIG.minDelay = 0;
    ex.CONFIG.maxDelay = 1;
    ex.CONFIG.detailMinDelay = 0;
    ex.CONFIG.detailMaxDelay = 1;
    ex.CONFIG.detailRetryDelay = 0;
}

test('runMovies：按实际返回条数翻页（每页 2/2/1 条）也能拿全，合并影评并逐条补原名', async () => {
    const before = Object.assign({}, ex.CONFIG);
    try {
        fastConfig();
        const api = makeFakeApi({
            pages: [[ITEMS[0], ITEMS[1]], [ITEMS[2], ITEMS[3]], [ITEMS[4]]],
            reviews: REVIEWS_ONE,
            details: {
                '26752088': DETAIL_MOVIE,
                '26635329': { id: '26635329', title: '火花', subtype: 'tv', original_title: 'Sparks', year: '2016', countries: ['日本'], intro: '火花简介' },
                '1292052': { id: '1292052', title: '肖申克的救赎', subtype: 'movie', original_title: 'The Shawshank Redemption', year: '1994', intro: '肖申克简介' },
                '1291546': { id: '1291546', title: '霸王别姬', subtype: 'movie', original_title: '', year: '1993', intro: '霸王别姬简介' }
            },
            failDetail: { '1292063': 404 }
        });
        const s = await ex.runMovies('ahbei', Infinity, { detail: true, fetch: api.fetch });

        assert.equal(ex.state.rows.length, 5);
        assert.equal(ex.state.detailFailed, 1);
        assert.equal(ex.state.reviews, 1);
        assert.equal(ex.state.detailStopped, '');

        // 3 次列表 + 1 次影评 + 4 条成功原名 + 1 条 404（不重试）= 9
        assert.equal(api.calls.length, 9);
        assert.match(api.calls[0], /start=0&count=50/);
        assert.match(api.calls[1], /start=2&count=50/);
        assert.match(api.calls[2], /start=4&count=50/);
        assert.match(api.calls[3], /\/reviews\?type=movie&start=0/);

        const rows = ex.state.rows;
        assert.equal(rows[0].originalTitle, '');
        assert.equal(rows[0].detailState, '已查询');
        assert.equal(rows[0].reviewTitles, '星战回归');
        assert.equal(rows[0].reviewAbstracts, '摘要一段');
        assert.equal(rows[1].originalTitle, 'Sparks');
        assert.equal(rows[1].year, '2016');
        assert.equal(rows[1].myRating, '');
        assert.equal(rows[1].markedDate, '2017-11-05');
        // 详情接口返回的简介、地区等不再写进行里
        assert.equal(rows[1].intro, undefined);
        assert.equal(rows[1].countries, undefined);
        assert.equal(rows[2].originalTitle, 'The Shawshank Redemption');
        assert.equal(rows[4].detailState, '失败：HTTP 404');
        assert.equal(rows[4].originalTitle, '');
        assert.equal(api.calls.filter(u => u.includes('/1292063')).length, 1, '404 是确定性失败，不重试');

        assert.equal(s.autodownload, true);
        assert.match(s.msg, /完成：5 部（已到列表末尾）/);
        assert.match(s.msg, /含影评 1 篇/);
        assert.match(s.msg, /原名失败 1 部/);
        assert.match(s.msg, /CSV 已开始下载/);
    } finally {
        Object.assign(ex.CONFIG, before);
    }
});

test('runMovies：关闭原名只请求列表与影评，不逐条请求', async () => {
    const before = Object.assign({}, ex.CONFIG);
    try {
        fastConfig();
        const api = makeFakeApi({ pages: [[ITEMS[0], ITEMS[1]]], reviews: [] });
        const s = await ex.runMovies('ahbei', Infinity, { detail: false, fetch: api.fetch });
        assert.equal(ex.state.rows.length, 2);
        assert.equal(api.calls.length, 2);
        assert.ok(api.calls.every(u => !/\/(movie|tv)\/\d+\?/.test(u)));
        assert.equal(ex.state.rows[0].detailState, '未抓取');
        assert.equal(ex.state.rows[0].originalTitle, '');
        assert.equal(s.autodownload, true);
        assert.doesNotMatch(s.msg, /原名失败/);
    } finally {
        Object.assign(ex.CONFIG, before);
    }
});

test('runMovies：limit 生效，只保留前 N 条，仍补原名与影评', async () => {
    const before = Object.assign({}, ex.CONFIG);
    try {
        fastConfig();
        const api = makeFakeApi({
            pages: [ITEMS.slice()], reviews: REVIEWS_ONE,
            details: {
                '26752088': DETAIL_MOVIE,
                '26635329': { id: '26635329', title: '火花', subtype: 'tv', original_title: 'Sparks', year: '2016' }
            }
        });
        const s = await ex.runMovies('ahbei', 2, { detail: true, fetch: api.fetch });
        assert.equal(ex.state.rows.length, 2);
        assert.equal(ex.state.rows[0].detailState, '已查询');
        assert.equal(ex.state.rows[1].detailState, '已查询');
        assert.equal(ex.state.rows[1].originalTitle, 'Sparks');
        assert.equal(ex.state.rows[1].year, '2016');
        assert.equal(api.calls.filter(u => u.includes('/interests?')).length, 1);
        assert.equal(s.autodownload, true);
        assert.match(s.msg, /完成：2 部（达到设定数量）/);
    } finally {
        Object.assign(ex.CONFIG, before);
    }
});

test('runMovies：列表接口失败时停下并说明原因，不自动下载、不留待保存数据', async () => {
    const before = Object.assign({}, ex.CONFIG);
    try {
        fastConfig();
        const api = makeFakeApi({ pages: [ITEMS], interestsError: 403 });
        const s = await ex.runMovies('ahbei', Infinity, { detail: true, fetch: api.fetch });
        assert.equal(ex.state.error, true);
        assert.equal(ex.state.rows.length, 0);
        assert.equal(s.autodownload, false);
        assert.equal(s.unsaved, false);
        assert.match(s.msg, /已停止：获取看过列表失败：HTTP 403（已抓 0 部）/);
        assert.equal(api.calls.length, 1);
        assert.equal(ex.state.unsaved, false);
    } finally {
        Object.assign(ex.CONFIG, before);
    }
});

test('runMovies：被重定向到验证页 / 网络异常都归为失败原因', async () => {
    const redirected = async () => ({ ok: true, status: 200, url: 'https://sec.douban.com/c?r=x', json: async () => ({}) });
    let s = await ex.runMovies('ahbei', Infinity, { detail: false, fetch: redirected });
    assert.match(s.msg, /被重定向到登录页或验证页/);

    const boom = async () => { throw new Error('offline'); };
    s = await ex.runMovies('ahbei', Infinity, { detail: false, fetch: boom });
    assert.match(s.msg, /获取看过列表失败：网络请求失败：offline/);
    assert.equal(s.autodownload, false);

    const notJson = async () => ({ ok: true, status: 200, url: 'https://m.douban.com/x', json: async () => { throw new SyntaxError('bad'); } });
    s = await ex.runMovies('ahbei', Infinity, { detail: false, fetch: notJson });
    assert.match(s.msg, /返回内容不是 JSON/);

    s = await ex.runMovies('', Infinity, { detail: false, fetch: redirected });
    assert.match(s.msg, /无法从当前地址识别豆瓣用户 ID/);
});

test('runMovies：影评接口 HTTP 500 时继续补详情，但结果转待保存并在文案里注明', async () => {
    const before = Object.assign({}, ex.CONFIG);
    try {
        fastConfig();
        const api = makeFakeApi({ pages: [[ITEMS[0]]], reviewsError: 500, details: { '26752088': DETAIL_MOVIE } });
        const s = await ex.runMovies('ahbei', Infinity, { detail: true, fetch: api.fetch });
        assert.equal(ex.state.rows.length, 1);
        assert.equal(ex.state.reviewError, 'HTTP 500');
        assert.equal(ex.state.reviewFatal, false);
        assert.equal(ex.state.rows[0].detailState, '已查询', '非致命的影评失败不应拦着详情补充');
        assert.equal(s.autodownload, false);
        assert.equal(s.unsaved, true);
        assert.match(s.msg, /已抓 1 部（已到列表末尾），影评获取失败（HTTP 500）/);
        assert.doesNotMatch(s.msg, /完成/);
    } finally {
        Object.assign(ex.CONFIG, before);
    }
});

test('runMovies：影评阶段撞上验证页/断网属于致命错误，立刻停下且不再请求详情', async () => {
    const before = Object.assign({}, ex.CONFIG);
    try {
        fastConfig();
        const api = makeFakeApi({
            pages: [[ITEMS[0], ITEMS[1]]], reviewsRedirect: true,
            details: { '26752088': DETAIL_MOVIE, '26635329': DETAIL_MOVIE }
        });
        const s = await ex.runMovies('ahbei', Infinity, { detail: true, fetch: api.fetch });
        assert.equal(ex.state.rows.length, 2, '已抓到的列表数据要保留');
        assert.equal(ex.state.reviewFatal, true);
        assert.equal(ex.state.error, true);
        assert.equal(ex.state.rows[0].detailState, '未抓取');
        assert.equal(api.calls.filter(u => /\/(movie|tv)\/\d+\?/.test(u)).length, 0, '撞验证页后不应再打详情接口');
        assert.equal(s.autodownload, false);
        assert.equal(s.unsaved, true);
        assert.match(s.msg, /已停止：获取影评失败：被重定向到登录页或验证页.*（已抓 2 部）/);
        assert.match(s.msg, /点按钮保存已抓部分/);
        assert.doesNotMatch(s.msg, /CSV 已开始下载/);
    } finally {
        Object.assign(ex.CONFIG, before);
    }
});

test('runMovies：原名接口回 200 但响应体是空对象/错误 JSON 时不算成功，也不进缓存', async () => {
    const before = Object.assign({}, ex.CONFIG);
    try {
        fastConfig();
        // 第 1 条正常（中文片原名空），第 2 条回 {}，第 3 条回 HTTP 200 的 {"code":1309,...}（风控）
        const api = makeFakeApi({
            pages: [[ITEMS[0], ITEMS[1], ITEMS[2]]], reviews: [],
            details: { '26752088': DETAIL_MOVIE, '26635329': {}, '1292052': { code: 1309, msg: 'subject_ip_rate_limit', localized_message: '您所在的网络存在异常，请登录后重试。' } }
        });
        const s = await ex.runMovies('ahbei', Infinity, { detail: true, fetch: api.fetch });
        assert.equal(ex.state.rows[0].detailState, '已查询');
        assert.equal(ex.state.rows[1].detailState, '失败：返回内容不是影片详情');
        assert.equal(ex.state.rows[2].detailState, '失败：返回内容不是影片详情：您所在的网络存在异常，请登录后重试。');
        assert.equal(ex.state.detailStopped, '豆瓣接口频率限制（您所在的网络存在异常，请登录后重试。）');
        assert.equal(ex.state.detailFailed, 2);
        assert.equal(s.autodownload, false);
        assert.equal(s.unsaved, true);

        // 没有被投毒的缓存：再跑一次，失败的条目会重新请求，而不是被当成「已查询」
        const api2 = makeFakeApi({
            pages: [[ITEMS[0], ITEMS[1], ITEMS[2]]], reviews: [],
            details: {
                '26752088': DETAIL_MOVIE,
                '26635329': { id: '26635329', title: '火花', subtype: 'tv', original_title: 'Sparks' },
                '1292052': { id: '1292052', title: '肖申克的救赎', subtype: 'movie', original_title: 'The Shawshank Redemption' }
            }
        });
        const s2 = await ex.runMovies('ahbei', Infinity, { detail: true, fetch: api2.fetch });
        assert.equal(api2.calls.filter(u => u.includes('/26752088')).length, 0, '真正成功的条目才复用缓存');
        assert.equal(api2.calls.filter(u => u.includes('/26635329')).length, 1);
        assert.equal(api2.calls.filter(u => u.includes('/1292052')).length, 1);
        assert.equal(ex.state.rows[1].originalTitle, 'Sparks');
        assert.equal(ex.state.rows[2].detailState, '已查询');
        assert.equal(ex.state.rows[2].originalTitle, 'The Shawshank Redemption');
        assert.equal(s2.autodownload, true);
    } finally {
        Object.assign(ex.CONFIG, before);
    }
});

test('runMovies：原名连续失败达到阈值后停止补全，结果改为待保存', async () => {
    const before = Object.assign({}, ex.CONFIG);
    try {
        fastConfig();
        ex.CONFIG.maxDetailFailStreak = 2;
        const failDetail = { '26752088': 403, '26635329': 403, '1292052': 403 };
        const api = makeFakeApi({ pages: [[ITEMS[0], ITEMS[1], ITEMS[2]]], reviews: [], failDetail: failDetail });
        const s = await ex.runMovies('ahbei', Infinity, { detail: true, fetch: api.fetch });
        assert.equal(ex.state.detailStopped, 'HTTP 403');
        assert.equal(ex.state.detailFailed, 2);
        assert.equal(ex.state.rows[2].detailState, '未抓取', '第三条不应再请求');
        assert.equal(ex.state.rows[0].detailState, '失败：HTTP 403');
        assert.equal(api.calls.filter(u => u.includes('/1292052')).length, 0);
        assert.equal(s.autodownload, false);
        assert.equal(s.unsaved, true);
        assert.match(s.msg, /已停止补全原名：HTTP 403（已抓 3 部，原名失败 2 部）/);
    } finally {
        Object.assign(ex.CONFIG, before);
    }
});

test('runMovies：原名遇到豆瓣频率限制（code 1309）时立即停手，不重试不硬撞', async () => {
    const before = Object.assign({}, ex.CONFIG);
    try {
        fastConfig();
        const body = { request: 'GET /v2/movie/26635329', msg: 'subject_ip_rate_limit', code: 1309, localized_message: '您所在的网络存在异常，请登录后重试。' };
        const api = makeFakeApi({
            pages: [[ITEMS[0], ITEMS[1], ITEMS[2]]], reviews: [],
            details: { '26752088': DETAIL_MOVIE },
            failDetailBody: { '26635329': body, '1292052': body }
        });
        const s = await ex.runMovies('ahbei', Infinity, { detail: true, fetch: api.fetch });
        assert.equal(ex.state.rows[0].detailState, '已查询');
        assert.equal(ex.state.rows[1].detailState, '失败：HTTP 400：您所在的网络存在异常，请登录后重试。');
        assert.equal(ex.state.detailFailed, 1);
        assert.equal(ex.state.detailStopped, '豆瓣接口频率限制（您所在的网络存在异常，请登录后重试。）');
        assert.equal(ex.state.rows[2].detailState, '未抓取');
        assert.equal(api.calls.filter(u => u.includes('/26635329')).length, 1, '频率限制不应重试');
        assert.equal(api.calls.filter(u => u.includes('/1292052')).length, 0, '停手后不应再请求后面的条目');
        assert.equal(s.autodownload, false);
        assert.equal(s.unsaved, true);
        assert.match(s.msg, /已停止补全原名：豆瓣接口频率限制（您所在的网络存在异常，请登录后重试。）（已抓 3 部，原名失败 1 部）/);
    } finally {
        Object.assign(ex.CONFIG, before);
    }
});

test('runMovies：同页面再次导出会复用已补好的原名（内存缓存），从断点继续', async () => {
    const before = Object.assign({}, ex.CONFIG);
    try {
        fastConfig();
        const body = { msg: 'subject_ip_rate_limit', code: 1309, localized_message: '您所在的网络存在异常，请登录后重试。' };
        // 第一次：第 1 条成功，第 2 条撞上频率限制
        const api1 = makeFakeApi({
            pages: [[ITEMS[0], ITEMS[1], ITEMS[2]]], reviews: [],
            details: { '26752088': { id: '26752088', title: '我不是药神', subtype: 'movie', original_title: '' } },
            failDetailBody: { '26635329': body }
        });
        const s1 = await ex.runMovies('ahbei', Infinity, { detail: true, fetch: api1.fetch });
        assert.equal(ex.state.rows[0].detailState, '已查询');
        assert.equal(s1.autodownload, false);

        // 第二次（限流解除后）：不再请求已补好的 26752088，从 26635329 接着补
        const api2 = makeFakeApi({
            pages: [[ITEMS[0], ITEMS[1], ITEMS[2]]], reviews: [],
            details: {
                '26752088': { id: '26752088', title: '我不是药神', subtype: 'movie', original_title: '' },
                '26635329': { id: '26635329', title: '火花', subtype: 'tv', original_title: 'Sparks' },
                '1292052': { id: '1292052', title: '肖申克的救赎', subtype: 'movie', original_title: 'The Shawshank Redemption' }
            }
        });
        const s2 = await ex.runMovies('ahbei', Infinity, { detail: true, fetch: api2.fetch });
        assert.equal(api2.calls.filter(u => u.includes('/26752088')).length, 0, '已缓存的原名不应重复请求');
        assert.equal(api2.calls.filter(u => /\/(movie|tv)\/\d+\?/.test(u)).length, 2);
        assert.equal(ex.state.rows[0].detailState, '已查询');
        assert.equal(ex.state.rows[1].originalTitle, 'Sparks');
        assert.equal(ex.state.rows[2].originalTitle, 'The Shawshank Redemption');
        assert.equal(s2.autodownload, true);
        assert.match(s2.msg, /完成：3 部（已到列表末尾）/);
        assert.doesNotMatch(s2.msg, /原名失败|已停止/);
    } finally {
        Object.assign(ex.CONFIG, before);
    }
});

test('runMovies：列表阶段中止，保留已抓页、不自动下载、标为待保存', async () => {
    const before = Object.assign({}, ex.CONFIG);
    try {
        fastConfig();
        const api = makeFakeApi({ pages: [[ITEMS[0], ITEMS[1]], [ITEMS[2], ITEMS[3]]], reviews: [], details: {} });
        const fetchImpl = async (url, o) => {
            const res = await api.fetch(url, o);
            if (url.includes('/interests?')) ex.state.aborted = true; // 模拟第一页返回后用户点了「中止」
            return res;
        };
        const s = await ex.runMovies('ahbei', Infinity, { detail: true, fetch: fetchImpl });
        assert.equal(ex.state.rows.length, 2);
        assert.equal(api.calls.length, 1, '中止后不应再请求第 2 页、影评或详情');
        assert.equal(s.autodownload, false);
        assert.equal(s.unsaved, true);
        assert.match(s.msg, /已中止，当前 2 部/);
    } finally {
        Object.assign(ex.CONFIG, before);
    }
});

test('runMovies：原名阶段中止，已补的保留、未轮到的标未抓取、不自动下载', async () => {
    const before = Object.assign({}, ex.CONFIG);
    try {
        fastConfig();
        const api = makeFakeApi({
            pages: [[ITEMS[0], ITEMS[1], ITEMS[2]]], reviews: [],
            details: { '26752088': DETAIL_MOVIE, '26635329': { id: '26635329', title: '火花', subtype: 'tv' }, '1292052': { id: '1292052', title: '肖申克的救赎', subtype: 'movie' } }
        });
        const fetchImpl = async (url, o) => {
            const res = await api.fetch(url, o);
            if (/\/movie\/26752088\?/.test(url)) ex.state.aborted = true; // 第一条详情返回后用户点了「中止」
            return res;
        };
        const s = await ex.runMovies('ahbei', Infinity, { detail: true, fetch: fetchImpl });
        assert.equal(ex.state.rows[0].detailState, '已查询');
        assert.equal(ex.state.rows[1].detailState, '未抓取');
        assert.equal(ex.state.rows[2].detailState, '未抓取');
        assert.equal(api.calls.filter(u => /\/(movie|tv)\/\d+\?/.test(u)).length, 1);
        assert.equal(s.autodownload, false);
        assert.equal(s.unsaved, true);
        assert.match(s.msg, /已中止，当前 3 部/);
    } finally {
        Object.assign(ex.CONFIG, before);
    }
});

test('runMovies：影评分页拉取，翻页重叠的同一篇影评只算一次', async () => {
    const before = Object.assign({}, ex.CONFIG);
    try {
        fastConfig();
        const r1 = { id: '1001', title: '第一篇', url: 'https://movie.douban.com/review/1001/', create_time: '2018-07-20 19:03:15', useful_count: 10, abstract: 'A', subject: { id: '26752088' } };
        const r2 = { id: '1002', title: '第二篇', url: 'https://movie.douban.com/review/1002/', create_time: '2018-08-01 10:00:00', useful_count: 0, abstract: 'B', subject: { id: '26635329' } };
        const api = makeFakeApi({
            pages: [[ITEMS[0], ITEMS[1]]],
            reviewPages: [[r1], [r1, r2]],     // 第 2 页与第 1 页重叠了 r1
            details: { '26752088': DETAIL_MOVIE, '26635329': { id: '26635329', title: '火花', subtype: 'tv' } }
        });
        const s = await ex.runMovies('ahbei', Infinity, { detail: false, fetch: api.fetch });
        const reviewCalls = api.calls.filter(u => u.includes('/reviews?'));
        assert.equal(reviewCalls.length, 2);
        assert.match(reviewCalls[1], /[?&]start=1(&|$)/);
        assert.equal(ex.state.reviews, 2, '重叠的影评不应重复计数');
        assert.equal(ex.state.rows[0].reviewTitles, '第一篇');
        assert.equal(ex.state.rows[1].reviewTitles, '第二篇');
        assert.equal(ex.state.rows[1].reviewUseful, '0');
        assert.equal(s.autodownload, true);
        assert.match(s.msg, /含影评 2 篇/);
    } finally {
        Object.assign(ex.CONFIG, before);
    }
});

test('runMovies：同一部片多篇影评，某篇缺字段时各列仍按下标对齐', async () => {
    const before = Object.assign({}, ex.CONFIG);
    try {
        fastConfig();
        const mk = (id, over) => Object.assign({
            id: id, title: '标题' + id, url: 'https://movie.douban.com/review/' + id + '/',
            create_time: '2018-07-2' + id + ' 10:00:00', useful_count: 1, abstract: '摘要' + id, subject: { id: '26752088' }
        }, over);
        const api = makeFakeApi({
            pages: [[ITEMS[0]]],
            reviews: [mk('1'), mk('2', { title: '', useful_count: null, url: '' }), mk('3', { useful_count: 7 })],
            details: { '26752088': DETAIL_MOVIE }
        });
        await ex.runMovies('ahbei', Infinity, { detail: true, fetch: api.fetch });
        const r = ex.state.rows[0];
        assert.equal(r.reviewTitles, '标题1 /  / 标题3');
        assert.equal(r.reviewUrls, 'https://movie.douban.com/review/1/ /  / https://movie.douban.com/review/3/');
        assert.equal(r.reviewTimes, '2018-07-21 10:00:00 / 2018-07-22 10:00:00 / 2018-07-23 10:00:00');
        assert.equal(r.reviewUseful, '1 /  / 7');
    } finally {
        Object.assign(ex.CONFIG, before);
    }
});

test('joinList 收到字符串时原样返回，不会逐字符拆开', () => {
    const r = ex.mapInterest(makeInterest({ tags: '动作 黑色' }));
    assert.equal(r.tags, '动作 黑色');
});

test('runMovies：接口回 200 但缺 interests / reviews 列表时按失败处理，不假报完成', async () => {
    // 列表缺 interests
    const noInterests = async (url) => ({ ok: true, status: 200, url: url, json: async () => ({ code: 1309, msg: 'x' }) });
    let s = await ex.runMovies('ahbei', Infinity, { detail: false, fetch: noInterests });
    assert.equal(ex.state.error, true);
    assert.equal(s.autodownload, false);
    assert.match(s.msg, /已停止：获取看过列表失败：返回内容缺少 interests 列表（已抓 0 部）/);

    // 影评缺 reviews
    const before = Object.assign({}, ex.CONFIG);
    try {
        fastConfig();
        const missingReviews = async (url) => {
            if (url.includes('/interests?')) {
                return { ok: true, status: 200, url: url, json: async () => ({ start: 0, total: 1, interests: [ITEMS[0]] }) };
            }
            return { ok: true, status: 200, url: url, json: async () => ({ start: 0, total: 0 }) };
        };
        s = await ex.runMovies('ahbei', Infinity, { detail: false, fetch: missingReviews });
        assert.equal(ex.state.rows.length, 1);
        assert.equal(ex.state.reviewError, '返回内容缺少 reviews 列表');
        assert.equal(s.autodownload, false);
        assert.equal(s.unsaved, true);
        assert.match(s.msg, /已抓 1 部（已到列表末尾），影评获取失败（返回内容缺少 reviews 列表）/);
    } finally {
        Object.assign(ex.CONFIG, before);
    }
});

test('summarizeMovie：原名中断与影评失败同时发生时，文案两条都提', () => {
    const s = ex.summarizeMovie(movieState({ detailStopped: 'HTTP 403', detailFailed: 2, reviewError: 'HTTP 500' }));
    assert.match(s.msg, /已停止补全原名：HTTP 403（已抓 3 部，原名失败 2 部）/);
    assert.match(s.msg, /影评获取失败（HTTP 500）/);
    assert.doesNotMatch(s.msg, /原名失败 2 部，原名失败/);
    assert.equal(s.autodownload, false);
    assert.equal(s.unsaved, true);
});

test('runMovies：列表接口提前返回空页但 total 还没到，按中断处理、不假报完成', async () => {
    const fetchImpl = async (url) => {
        if (url.includes('/interests?')) {
            const start = Number((url.match(/[?&]start=(\d+)/) || [])[1] || 0);
            if (start === 0) {
                return { ok: true, status: 200, url: url, json: async () => ({ start: 0, total: 5, interests: [ITEMS[0]] }) };
            }
            return { ok: true, status: 200, url: url, json: async () => ({ start: start, total: 5, interests: [] }) };
        }
        throw new Error('不该继续请求：' + url);
    };
    const s = await ex.runMovies('ahbei', Infinity, { detail: false, fetch: fetchImpl });
    assert.equal(ex.state.rows.length, 1);
    assert.equal(ex.state.error, true);
    assert.match(s.msg, /已停止：获取看过列表中断：接口返回空页（已到 1 \/ 5）（已抓 1 部）/);
    assert.equal(s.autodownload, false);
    assert.equal(s.unsaved, true);
});

test('runMovies：影评接口提前返回空页但 total 还没到，记为影评获取失败、转待保存', async () => {
    const before = Object.assign({}, ex.CONFIG);
    try {
        fastConfig();
        const fetchImpl = async (url) => {
            if (url.includes('/interests?')) {
                return { ok: true, status: 200, url: url, json: async () => ({ start: 0, total: 1, interests: [ITEMS[0]] }) };
            }
            if (url.includes('/reviews?')) {
                return { ok: true, status: 200, url: url, json: async () => ({ start: 0, total: 2, reviews: [] }) };
            }
            throw new Error('不该请求：' + url);
        };
        const s = await ex.runMovies('ahbei', Infinity, { detail: false, fetch: fetchImpl });
        assert.equal(ex.state.reviewError, '影评接口返回空页（已到 0 / 2）');
        assert.equal(s.autodownload, false);
        assert.equal(s.unsaved, true);
        assert.match(s.msg, /影评获取失败（影评接口返回空页（已到 0 \/ 2））/);
    } finally {
        Object.assign(ex.CONFIG, before);
    }
});

test('runMovies：原名阶段撞上验证页/断网属于致命错误，立即停手且不重试', async () => {
    const before = Object.assign({}, ex.CONFIG);
    try {
        fastConfig();
        const api = makeFakeApi({ pages: [[ITEMS[0], ITEMS[1], ITEMS[2]]], reviews: [] });
        const fetchImpl = async (url, o) => {
            if (/\/(movie|tv)\/\d+\?/.test(url)) {
                return { ok: true, status: 200, url: 'https://sec.douban.com/c?r=x', json: async () => ({}) };
            }
            return api.fetch(url, o);
        };
        const s = await ex.runMovies('ahbei', Infinity, { detail: true, fetch: fetchImpl });
        const detailCalls = api.calls.filter(u => /\/(movie|tv)\/\d+\?/.test(u));
        assert.equal(detailCalls.length, 0, '所有原名请求都应被拦截，不实际发出');
        assert.equal(ex.state.detailFailed, 1);
        assert.match(ex.state.detailStopped, /被重定向到登录页或验证页/);
        assert.equal(ex.state.rows[0].detailState, '失败：被重定向到登录页或验证页，请先在浏览器里通过验证');
        assert.equal(ex.state.rows[1].detailState, '未抓取');
        assert.equal(s.autodownload, false);
        assert.equal(s.unsaved, true);
        assert.match(s.msg, /已停止补全原名：被重定向到登录页或验证页/);
    } finally {
        Object.assign(ex.CONFIG, before);
    }
});

test('runMovies：个别条目详情 404 不计入连续失败熔断，后面的条目照常补原名', async () => {
    const before = Object.assign({}, ex.CONFIG);
    try {
        fastConfig();
        ex.CONFIG.maxDetailFailStreak = 1;
        const api = makeFakeApi({
            pages: [[ITEMS[0], ITEMS[1]]], reviews: [],
            details: { '26635329': { id: '26635329', title: '火花', subtype: 'tv', original_title: 'Sparks' } },
            failDetail: { '26752088': 404 }
        });
        const s = await ex.runMovies('ahbei', Infinity, { detail: true, fetch: api.fetch });
        assert.equal(ex.state.detailFailed, 1);
        assert.equal(ex.state.detailStopped, '', '404 不应触发熔断');
        assert.equal(ex.state.rows[0].detailState, '失败：HTTP 404');
        assert.equal(ex.state.rows[1].detailState, '已查询');
        assert.equal(ex.state.rows[1].originalTitle, 'Sparks');
        assert.equal(api.calls.filter(u => u.includes('/26752088')).length, 1, '404 不重试');
        assert.equal(s.autodownload, true);
        assert.match(s.msg, /原名失败 1 部/);
    } finally {
        Object.assign(ex.CONFIG, before);
    }
});

test('runMovies：列表为空时正常结束、不下载', async () => {
    const before = Object.assign({}, ex.CONFIG);
    try {
        fastConfig();
        const api = makeFakeApi({ pages: [[]], reviews: [] });
        const s = await ex.runMovies('nobody', Infinity, { detail: true, fetch: api.fetch });
        assert.equal(s.autodownload, false);
        assert.equal(s.unsaved, false);
        assert.match(s.msg, /完成：没有抓到任何记录/);
    } finally {
        Object.assign(ex.CONFIG, before);
    }
});

/* ============================ 电影：浏览器面板 ============================ */

function inMoviePage(check, setup) {
    const dom = new JSDOM('<!DOCTYPE html><html><body></body></html>', {
        url: 'https://movie.douban.com/people/someone/collect',
        runScripts: 'outside-only'
    });
    try {
        if (setup) setup(dom.window);
        dom.window.eval(SOURCE);
        check(dom.window.document, dom.window);
    } finally {
        dom.window.close();
    }
}

test('电影页面：注入面板、显示原名勾选框（默认勾选）与电影提示', () => {
    inMoviePage(function (document) {
        const btn = document.querySelector('button');
        assert.ok(btn, '没有注入按钮');
        assert.equal(btn.textContent, '开始导出');
        const box = document.querySelector('input[type="checkbox"]');
        assert.ok(box, '电影页缺少原名勾选框');
        assert.equal(box.checked, true);
        assert.match(document.body.textContent, /补全原名/);
        assert.match(document.body.textContent, /豆瓣书影导出器/);
        assert.match(document.body.textContent, /电影「看过」/);
        const num = document.querySelector('input[type="number"]');
        assert.ok(num, '电影页缺少导出数量输入框');
        assert.equal(num.value, '');
        assert.equal(num.placeholder, '留空 = 全部');
    });
});

test('电影页面：数量填正整数时只导出前 N 条（jsdom 端到端）', async () => {
    const dom = new JSDOM('<!DOCTYPE html><html><body></body></html>', {
        url: 'https://movie.douban.com/people/ahbei/collect',
        runScripts: 'outside-only'
    });
    const win = dom.window;
    const calls = [];
    let fileName = '';
    win.Blob = function (parts, opts) { this.parts = parts; this.type = opts && opts.type; };
    win.URL.createObjectURL = () => 'blob:test';
    win.URL.revokeObjectURL = () => {};
    win.HTMLAnchorElement.prototype.click = function () { fileName = this.download; };
    win.fetch = async function (url) {
        calls.push(url);
        if (url.includes('/interests?')) {
            return { ok: true, status: 200, url: url, json: async () => ({ start: 0, total: 3, interests: [ITEMS[0], ITEMS[1], ITEMS[2]] }) };
        }
        if (url.includes('/reviews?')) {
            return { ok: true, status: 200, url: url, json: async () => ({ start: 0, total: 0, reviews: [] }) };
        }
        throw new Error('不该请求：' + url);
    };
    try {
        win.eval(SOURCE);
        const panel = win.document.body.lastElementChild;
        const status = panel.children[1];
        const num = panel.querySelector('input[type="number"]');
        panel.querySelector('input[type="checkbox"]').checked = false;
        num.value = '2';
        panel.querySelector('button').click();

        const deadline = Date.now() + 3000;
        while (!/完成/.test(status.textContent) && Date.now() < deadline) {
            await new Promise(r => setTimeout(r, 10));
        }
        assert.match(status.textContent, /完成：2 部（达到设定数量）/);
        assert.match(fileName, /^豆瓣看过_2部_\d{8}\.csv$/, '下载文件名里的数量应为 2');
        assert.equal(calls.filter(u => u.includes('/interests?')).length, 1, '拿够数量后不再翻页');
        assert.equal(num.disabled, false, '结束后输入框应恢复可用');
    } finally {
        win.close();
    }
});

test('电影页面：数量填 0 或非整数时提示并拒绝开始，不发请求', () => {
    const dom = new JSDOM('<!DOCTYPE html><html><body></body></html>', {
        url: 'https://movie.douban.com/people/ahbei/collect',
        runScripts: 'outside-only'
    });
    const win = dom.window;
    let alerted = [];
    let fetched = 0;
    win.alert = (m) => alerted.push(m);
    win.fetch = async () => { fetched++; throw new Error('不应发起请求'); };
    try {
        win.eval(SOURCE);
        const panel = win.document.body.lastElementChild;
        const num = panel.querySelector('input[type="number"]');
        const btn = panel.querySelector('button');
        for (const bad of ['0', '-3', '2.5']) {
            num.value = bad;
            btn.click();
        }
        assert.equal(alerted.length, 3, '每个非法值都应提示一次');
        assert.ok(alerted.every(m => /请输入正整数，或留空导出全部/.test(m)));
        assert.equal(fetched, 0, '非法数量不应发起请求');
        assert.equal(btn.textContent, '开始导出');
        assert.equal(num.disabled, false);
    } finally {
        win.close();
    }
});

test('电影页面：点击「开始导出」走接口，完成后下载 18 列 CSV（jsdom 端到端）', async () => {
    const dom = new JSDOM('<!DOCTYPE html><html><body></body></html>', {
        url: 'https://movie.douban.com/people/ahbei/collect',
        runScripts: 'outside-only'
    });
    const win = dom.window;
    const calls = [];
    let blob = null;
    let blobText = '';
    let fileName = '';
    win.prompt = () => '';
    // jsdom 的 Blob 没有 text()，直接截获传给 Blob 构造器的文本
    win.Blob = function (parts, opts) { blobText = parts.join(''); this.parts = parts; this.type = opts && opts.type; };
    win.URL.createObjectURL = (b) => { blob = b; return 'blob:test'; };
    win.URL.revokeObjectURL = () => {};
    win.HTMLAnchorElement.prototype.click = function () { fileName = this.download; };
    win.fetch = async function (url) {
        calls.push(url);
        if (url.includes('/interests?')) {
            return { ok: true, status: 200, url: url, json: async () => ({ start: 0, total: 2, interests: [ITEMS[0], ITEMS[1]] }) };
        }
        if (url.includes('/reviews?')) {
            return { ok: true, status: 200, url: url, json: async () => ({ start: 0, total: 0, reviews: [] }) };
        }
        throw new Error('不该请求详情：' + url);
    };
    try {
        win.eval(SOURCE);
        const panel = win.document.body.lastElementChild;
        const status = panel.children[1];
        const box = panel.querySelector('input[type="checkbox"]');
        box.checked = false; // 关掉原名补全，端到端测试不需要等逐条间隔
        panel.querySelector('button').click();

        const deadline = Date.now() + 3000;
        while (!/完成/.test(status.textContent) && Date.now() < deadline) {
            await new Promise(r => setTimeout(r, 10));
        }
        assert.match(status.textContent, /完成：2 部（已到列表末尾）/);
        assert.match(status.textContent, /CSV 已开始下载/);
        assert.equal(panel.querySelector('button').textContent, '开始导出');
        assert.equal(calls.filter(u => u.includes('/interests?')).length, 1);
        assert.equal(calls.filter(u => u.includes('/reviews?')).length, 1);
        assert.equal(calls.filter(u => /\/(movie|tv)\/\d+\?/.test(u)).length, 0, '取消勾选后不应请求原名');

        // 下载下来的确实是一份电影 CSV：文件名、BOM、18 列表头、两行数据
        assert.ok(blob, '没有触发下载');
        assert.match(blob.type, /text\/csv/);
        assert.match(fileName, /^豆瓣看过_2部_\d{8}\.csv$/);
        const text = blobText;
        assert.equal(text.charCodeAt(0), 0xFEFF);
        const lines = text.slice(1).split('\r\n');
        assert.equal(lines[0], ex.MOVIE_COLUMNS.map(c => '"' + c[0] + '"').join(','));
        assert.equal(lines.filter(Boolean).length, 3);
        const cells1 = lines[1].match(/"(?:[^"]|"")*"/g);
        assert.equal(cells1.length, 18);
        assert.deepEqual(cells1.slice(0, 11), [
            '"我不是药神"', '""', '"2018"', '"5"', '"好电影"', '"国产、现实"',
            '"2018-07-16"', '"2018-07-16 11:54:44"', '"否"', '"969"', '""'
        ]);
        assert.equal(cells1[15], '"https://movie.douban.com/subject/26752088/"');
        assert.equal(cells1[16], '"26752088"');
        assert.equal(cells1[17], '"未抓取"');
        const cells2 = lines[2].match(/"(?:[^"]|"")*"/g);
        assert.equal(cells2.length, 18);
        assert.deepEqual(cells2.slice(0, 3), ['"火花"', '""', '"2016"']);
        assert.equal(cells2[16], '"26635329"');
    } finally {
        win.close();
    }
});

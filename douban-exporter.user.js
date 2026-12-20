// ==UserScript==
// @name         豆瓣书影导出器 v9
// @namespace    https://github.com/yang11235
// @version      9.1
// @description  导出豆瓣「读过」与「看过」记录为 CSV：读书含书名/评分/作者/出版社/短评；电影含我的评分/短评/标签/标记时间/影评，以及片名/原名/年份。页面内抓取、自动去重、抓完自动下载
// @author       yang11235
// @match        https://book.douban.com/people/*/collect*
// @match        https://movie.douban.com/people/*/collect*
// @grant        none
// @run-at       document-idle
// ==/UserScript==

/*
 * v9 与 v8 的主要差别：
 * 1. 新增电影「看过」导出：movie.douban.com/people/{id}/collect 页面自动识别为电影模式。
 * 2. 电影不再解析列表 HTML，改走豆瓣自己的 JSON 接口（m.douban.com 的 rexxar 接口，带当前登录态）：
 *    - 列表接口一次返回评分、短评、我的标签、精确到秒的标记时间、短评有用数、是否私密；
 *    - 影评接口返回我写过的长评（标题/链接/时间/有用数/摘要），按条目合并进同一行；
 *    - 详情接口只为补「原名」逐条请求（列表接口不返回原名），其余影片信息不导出。
 * 3. 读书（book.douban.com）的流程与 CSV 列与 v8 完全一致，未做改动。
 * 4. 电影导出面板多一个「补全原名」勾选框，默认勾选；取消后只请求列表与影评接口，几秒完成。
 * 5. 遇到登录失效、验证页、HTTP 错误会明确停下并说明原因；中止或中途出错不自动下载，按钮就地变成「保存已抓 N 部」。
 * 6. 详情接口有 IP 频率限制（HTTP 400 / code 1309 subject_ip_rate_limit，提示「请登录后重试」）：
 *    一旦撞上就立刻停止补全原名、不再重试，已补好的数据和个人记录照常保留，原名状态列写明失败原因。
 */

(function () {
    'use strict';

    var CONFIG = {
        minDelay: 1500,          // 翻页 / 影评接口间隔下限（毫秒）
        maxDelay: 3000,          // 间隔上限
        detailMinDelay: 800,     // 逐条补全原名时的间隔下限
        detailMaxDelay: 1400,    // 逐条补全原名时的间隔上限
        detailRetryDelay: 1500,  // 原名请求失败后重试前的等待
        maxDetailFailStreak: 5,  // 原名连续失败达到这个数就停止补全，避免硬撞验证码
        maxPages: 200,           // 安全上限，防止死循环
        interestsCount: 50,      // 列表接口单页条数（接口上限约 50）
        reviewsCount: 20,        // 影评接口单页条数
        debug: false             // true 时在控制台打印第一条书籍的 outerHTML，用来核对选择器
    };

    var state = {
        kind: 'book',        // 'book' | 'movie'
        rows: [],
        seen: Object.create(null),
        dupes: 0,
        limit: Infinity,
        running: false,
        aborted: false,
        error: false,
        cause: '',
        unsaved: false,      // 已抓但还没落盘的数据
        // 以下仅电影模式使用
        reviews: 0,          // 合并到行里的影评篇数
        reviewError: '',     // 影评接口失败原因
        reviewFatal: false,  // 影评接口是否撞上登录/验证/网络异常（是则整个导出停下）
        detailFailed: 0,     // 原名补全失败的条数
        detailStopped: ''    // 原名连续失败后停止的原因
    };

    // 开始新一轮抓取前把状态归零。run() / runMovies() 和测试都走这一份，避免几处各写一套字段。
    function resetState() {
        state.kind = 'book';
        state.rows = [];
        state.seen = Object.create(null);
        state.dupes = 0;
        state.limit = Infinity;
        state.running = false;
        state.aborted = false;
        state.error = false;
        state.cause = '';
        state.unsaved = false;
        state.reviews = 0;
        state.reviewError = '';
        state.reviewFatal = false;
        state.detailFailed = 0;
        state.detailStopped = '';
    }

    function txt(el) {
        if (!el) return '';
        return (el.textContent || '').replace(/\s+/g, ' ').trim();
    }

    function esc(v) {
        return '"' + String(v === undefined || v === null ? '' : v).replace(/"/g, '""') + '"';
    }

    function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
    function rand(a, b) { return Math.floor(a + Math.random() * (b - a)); }

    function str(v) {
        return v === undefined || v === null ? '' : String(v);
    }

    /* =========================== 读书（v8 原逻辑） =========================== */

    // 豆瓣用 rating1-t ~ rating5-t 这个 sprite class 表示"我的评分"
    // 注意 class 里可能还带别的类名，所以用正则取数字，不能直接 replace('-t','')
    function parseMyRating(item) {
        var el = item.querySelector('[class*="rating"][class*="-t"]');
        if (!el) return '';
        var m = (el.className || '').match(/rating([0-5])-t/);
        return m ? m[1] : '';
    }

    // 豆瓣的 pub 结构固定为：作者块 / 译者块 / 出版社 / 出版年 / 页数 / 定价 / 装帧
    // 同一角色多人时用「、」连接，不同角色之间才用「 / 」分隔。
    // 所以：作者 = 第一段（只取第一段，不能把后面的译者块并进来），出版社 = 出版年前一段。
    function parsePub(raw) {
        var parts = raw.split('/').map(function (s) { return s.trim(); }).filter(Boolean);
        var out = { author: '', publisher: '' };
        if (!parts.length) return out;

        out.author = parts[0];

        // 出版年宽松匹配：2011、2011-1、2011-1-1、2011.1、2011年1月 都算
        // 定价 "2000.00元" 也会被这个正则命中，用「元」结尾排除掉
        var YEAR = /^\d{4}(\s*$|[-./年])/;
        var yearIdx = -1;
        for (var i = 1; i < parts.length; i++) {
            if (YEAR.test(parts[i]) && !/元\s*$/.test(parts[i])) { yearIdx = i; break; }
        }

        if (yearIdx > 1) {
            out.publisher = parts[yearIdx - 1];
        } else {
            // 找不到出版年时不做位置猜测，只认带机构特征的片段；
            // 认不出来就留空——宁可缺，也不要把译者写进出版社
            var PUB_KEY = /(出版社|出版公司|出版集团|出版|书局|书店|Press|Books|Publishing|Verlag|大学|文艺|译文|译林|人民|中信|三联|商务|KADOKAWA)/i;
            for (var j = 1; j < parts.length; j++) {
                if (PUB_KEY.test(parts[j])) { out.publisher = parts[j]; break; }
            }
        }
        return out;
    }

    function parseItem(item) {
        var link = item.querySelector('h2 a') || item.querySelector('a.nbg');
        var href = link ? (link.getAttribute('href') || '') : '';
        var idMatch = href.match(/\/subject\/(\d+)/);

        // 短评可能带"展开"链接，textContent 会把"展开"两个字一起带出来，先删掉
        var comment = '';
        var commentEl = item.querySelector('.comment');
        if (commentEl) {
            var clone = commentEl.cloneNode(true);
            clone.querySelectorAll('.expand, .hidden, a[href^="javascript"]').forEach(function (n) {
                n.remove();
            });
            comment = txt(clone);
        }

        var title = txt(item.querySelector('h2 a'));
        var pub = parsePub(txt(item.querySelector('.pub')));

        return {
            id: idMatch ? idMatch[1] : (href || title),
            title: title,
            myRating: parseMyRating(item),
            author: pub.author,
            publisher: pub.publisher,
            comment: comment
        };
    }

    function collectFromDoc(doc) {
        var items = doc.querySelectorAll('.subject-item');
        var added = 0;
        for (var i = 0; i < items.length; i++) {
            if (state.rows.length >= state.limit) break;
            var row = parseItem(items[i]);
            if (!row.title) continue;
            if (state.seen[row.id]) { state.dupes++; continue; }
            state.seen[row.id] = true;
            state.rows.push(row);
            added++;
        }
        return { added: added, total: items.length };
    }

    function getNextUrl(doc, base) {
        var a = doc.querySelector('.paginator .next a') || doc.querySelector('.next a');
        if (!a) return null;
        var href = a.getAttribute('href');
        if (!href) return null;
        var b = base || (typeof location !== 'undefined' ? location.href : '');
        try { return new URL(href, b).href; } catch (e) { return null; }
    }

    async function run(limit) {
        resetState();
        state.kind = 'book';
        state.running = true;
        state.limit = limit;
        setStatus('已抓 0 本' + (limit === Infinity ? '' : ' / ' + limit));
        render();

        // 第 1 页直接用当前文档，不用再请求一次
        collectFromDoc(document);

        var nextUrl = getNextUrl(document);
        var lastUrl = location.href;
        var page = 1;

        if (CONFIG.debug && state.rows.length) {
            console.log('[豆瓣导出器] 第一条原始 HTML：', document.querySelector('.subject-item').outerHTML);
        }

        while (!state.aborted && state.rows.length < state.limit && nextUrl) {
            if (nextUrl === lastUrl) break;                 // 翻页链接指向自己，停
            if (page >= CONFIG.maxPages) {
                state.error = true;
                state.cause = '达到页数安全上限 ' + CONFIG.maxPages + ' 页';
                break;
            }

            setStatus('已抓 ' + state.rows.length + ' 本，等待翻页…');
            render();
            await sleep(rand(CONFIG.minDelay, CONFIG.maxDelay));
            if (state.aborted) break;

            var res;
            try {
                res = await fetch(nextUrl, { credentials: 'same-origin' });
            } catch (e) {
                state.error = true;
                state.cause = '网络请求失败：' + e.message;
                break;
            }

            if (/accounts\.douban\.com/.test(res.url)) {
                state.error = true;
                state.cause = '被重定向到登录页，请先登录豆瓣';
                break;
            }
            if (!res.ok) {
                state.error = true;
                state.cause = '第 ' + (page + 1) + ' 页 HTTP ' + res.status;
                break;
            }

            var doc = new DOMParser().parseFromString(await res.text(), 'text/html');
            var r = collectFromDoc(doc);

            if (r.total === 0) {
                state.error = true;
                state.cause = '第 ' + (page + 1) + ' 页解析到 0 本（大概是验证码页）';
                break;
            }

            lastUrl = nextUrl;
            nextUrl = getNextUrl(doc, lastUrl);
            page++;
            setStatus('已抓 ' + state.rows.length + ' 本' + (state.limit === Infinity ? '' : ' / ' + state.limit));
            render();
        }

        state.running = false;

        var s = summarize(state);

        // 正常抓完就直接下载，不再要求用户点第二次。
        // 中止或中途出错时不自动下载——避免把残缺数据当成完整结果，改为把按钮切成「保存已抓 N 本」。
        if (s.autodownload) {
            download();
            state.unsaved = false;
            s.msg += '；CSV 已开始下载';
        } else if (s.unsaved) {
            state.unsaved = true;
            s.msg += '；点按钮保存已抓部分';
        }

        setStatus(s.msg);
        render();
    }

    // 读书抓取结束后的收尾判断：文案 + 是否自动下载 + 是否留下未保存数据。
    // 抽成纯函数，这样「中止/出错不自动下载」这条规则能脱离浏览器单独测。
    function summarize(st) {
        var msg;
        if (st.aborted) {
            msg = '已中止，当前 ' + st.rows.length + ' 本';
        } else if (st.error) {
            msg = '已停止：' + st.cause + '（已抓 ' + st.rows.length + ' 本）';
        } else if (st.rows.length >= st.limit) {
            msg = '完成：' + st.rows.length + ' 本（达到设定数量）';
        } else {
            msg = '完成：' + st.rows.length + ' 本（已到最后一页）';
        }
        if (st.dupes) msg += '，跳过重复 ' + st.dupes + ' 条';

        var auto = !st.aborted && !st.error && st.rows.length > 0;
        return { msg: msg, autodownload: auto, unsaved: !auto && st.rows.length > 0 };
    }

    function toCSV(rows) {
        var head = ['书名', '我的评分', '作者', '出版社', '我的短评'];
        var lines = [head.map(esc).join(',')];
        rows.forEach(function (r) {
            lines.push([r.title, r.myRating, r.author, r.publisher, r.comment].map(esc).join(','));
        });
        return '\uFEFF' + lines.join('\r\n') + '\r\n';
    }

    /* =========================== 电影（JSON 接口） =========================== */

    var REX = 'https://m.douban.com/rexxar/api/v2';

    // 当前站点：movie.douban.com -> 'movie'，其余（book.douban.com）-> 'book'
    function kindFromHost(host) {
        return /(^|\.)movie\.douban\.com$/i.test(String(host || '')) ? 'movie' : 'book';
    }

    // 从 /people/{id}/collect 里取出用户 ID（数字 ID 或个性域名都行，接口两者都认）
    function getUserFromPath(pathname) {
        var m = String(pathname || '').match(/\/people\/([^\/]+)\/collect/);
        if (!m) return '';
        try { return decodeURIComponent(m[1]); } catch (e) { return m[1]; }
    }

    function interestsUrl(user, start, count) {
        return REX + '/user/' + encodeURIComponent(user) + '/interests?type=movie&status=done&start=' +
            (start || 0) + '&count=' + (count || CONFIG.interestsCount) + '&for_mobile=1';
    }

    function reviewsUrl(user, start, count) {
        return REX + '/user/' + encodeURIComponent(user) + '/reviews?type=movie&start=' +
            (start || 0) + '&count=' + (count || CONFIG.reviewsCount) + '&for_mobile=1';
    }

    // 详情接口按条目类型分路径：剧集走 /tv/，电影走 /movie/
    function detailUrl(subtype, id) {
        var type = subtype === 'tv' ? 'tv' : 'movie';
        return REX + '/' + type + '/' + encodeURIComponent(id) + '?for_mobile=1';
    }

    function joinList(arr, sep) {
        if (typeof arr === 'string') return arr.trim();
        if (!arr || !arr.length) return '';
        var out = [];
        for (var i = 0; i < arr.length; i++) {
            var v = arr[i];
            if (v === undefined || v === null) continue;
            v = String(v).trim();
            if (v) out.push(v);
        }
        return out.join(sep || ' / ');
    }

    // 列表接口的一条 interest -> 导出行。只做字段搬运和拼接，不做猜测。
    // 影片信息只保留片名、年份（原名由详情接口补），其余以个人记录为主。
    function mapInterest(it) {
        it = it || {};
        var s = it.subject || {};
        var r = it.rating || {};
        var created = str(it.create_time);
        var subtype = str(s.subtype || s.type);
        return {
            id: str(s.id),
            title: str(s.title),
            originalTitle: '',
            year: str(s.year),
            subtype: subtype,
            myRating: r.value === undefined || r.value === null ? '' : String(r.value),
            comment: str(it.comment),
            tags: joinList(it.tags, '、'),
            markedDate: created.slice(0, 10),
            markedAt: created,
            isPrivate: it.is_private ? '是' : '否',
            voteCount: it.vote_count === undefined || it.vote_count === null ? '' : String(it.vote_count),
            reviewTitles: '',
            reviewUrls: '',
            reviewTimes: '',
            reviewUseful: '',
            reviewAbstracts: '',
            doubanUrl: str(s.url) || (s.id ? 'https://movie.douban.com/subject/' + s.id + '/' : ''),
            detailState: '未抓取'
        };
    }

    // 原名缓存：只放在页面内存里（不写 localStorage）。同一次打开页面期间，
    // 如果因为频率限制/中止没补完原名，歇一会儿再点一次「开始导出」，已补好的条目直接复用，不重复请求。
    var detailCache = Object.create(null);

    // 把一页 interest 塞进 state，按条目 ID 去重，尊重 limit
    function addInterests(list) {
        var added = 0;
        if (!list || !list.length) return added;
        for (var i = 0; i < list.length; i++) {
            if (state.rows.length >= state.limit) break;
            var row = mapInterest(list[i]);
            if (!row.id && !row.title) continue;
            var key = row.id || row.title;
            if (state.seen[key]) { state.dupes++; continue; }
            state.seen[key] = true;
            if (row.id && detailCache[row.id]) {
                mergeDetail(row, detailCache[row.id]);
                row.detailState = '已查询';
            }
            state.rows.push(row);
            added++;
        }
        return added;
    }

    // 详情接口只用来补原名（年份列表里已有，缺失时才用详情的兜底）。
    // 只认有值的字段，空值不覆盖列表里已有的信息。
    function mergeDetail(row, d) {
        if (!row || !d || typeof d !== 'object') return row;
        if (d.original_title) row.originalTitle = str(d.original_title).trim();
        if (!row.year && d.year) row.year = str(d.year);
        return row;
    }

    // 把影评挂到对应影片的行上。同一部片写过多篇影评时用分隔符拼起来。返回合并的篇数。
    function mergeReviews(rows, reviews) {
        var bySubject = Object.create(null);
        var groups = Object.create(null);
        var matched = 0;
        (rows || []).forEach(function (r) { if (r && r.id) bySubject[r.id] = r; });

        (reviews || []).forEach(function (rv) {
            rv = rv || {};
            var sid = rv.subject && rv.subject.id !== undefined && rv.subject.id !== null ? String(rv.subject.id) : '';
            if (!sid || !bySubject[sid]) return;
            (groups[sid] = groups[sid] || []).push(rv);
        });

        Object.keys(groups).forEach(function (sid) {
            var row = bySubject[sid];
            var g = groups[sid];
            matched += g.length;
            // 各列都逐篇保留位置：某篇缺某个字段时留空占位，保证同名列之间能一一对上
            row.reviewTitles = g.map(function (x) { return str(x.title).trim(); }).join(' / ');
            row.reviewUrls = g.map(function (x) { return str(x.url).trim(); }).join(' / ');
            row.reviewTimes = g.map(function (x) { return str(x.create_time).trim(); }).join(' / ');
            row.reviewUseful = g.map(function (x) {
                return x.useful_count === undefined || x.useful_count === null ? '' : String(x.useful_count).trim();
            }).join(' / ');
            row.reviewAbstracts = g.map(function (x) { return str(x.abstract).trim(); }).join('\n\n');
        });
        return matched;
    }

    var MOVIE_COLUMNS = [
        ['片名', 'title'],
        ['原名', 'originalTitle'],
        ['年份', 'year'],
        ['我的评分', 'myRating'],
        ['我的短评', 'comment'],
        ['我的标签', 'tags'],
        ['标记日期', 'markedDate'],
        ['标记时间', 'markedAt'],
        ['是否私密', 'isPrivate'],
        ['短评有用数', 'voteCount'],
        ['影评标题', 'reviewTitles'],
        ['影评链接', 'reviewUrls'],
        ['影评发布时间', 'reviewTimes'],
        ['影评有用数', 'reviewUseful'],
        ['影评摘要', 'reviewAbstracts'],
        ['豆瓣链接', 'doubanUrl'],
        ['条目ID', 'id'],
        ['原名状态', 'detailState']
    ];

    function toMoviesCSV(rows) {
        var lines = [MOVIE_COLUMNS.map(function (c) { return esc(c[0]); }).join(',')];
        (rows || []).forEach(function (r) {
            r = r || {};
            lines.push(MOVIE_COLUMNS.map(function (c) { return esc(r[c[1]]); }).join(','));
        });
        return '\uFEFF' + lines.join('\r\n') + '\r\n';
    }

    // 抓 JSON：统一把 HTTP 错误、登录/验证跳转、非 JSON 响应、网络异常收成 {ok:false, reason}
    // HTTP 错误时顺带解析响应体：豆瓣的限流/风控响应是 {"msg":"subject_ip_rate_limit","code":1309,"localized_message":"…"}，
    // 把 code 和可读提示带出来，上层才能识别「频率限制」并立刻停手。
    // fatal:true 表示撞上了登录页/验证页/验证码/断网——这类问题后续请求也会失败，调用方应直接停手。
    function fetchJson(url, fetchImpl) {
        var f = fetchImpl || (typeof fetch === 'function' ? fetch : null);
        if (!f) return Promise.resolve({ ok: false, fatal: true, reason: '当前环境不支持 fetch' });
        return Promise.resolve()
            .then(function () { return f(url, { credentials: 'include' }); })
            .then(function (res) {
                if (!res) return { ok: false, fatal: true, reason: '没有响应' };
                if (/accounts\.douban\.com|sec\.douban\.com/.test(res.url || '')) {
                    return { ok: false, status: res.status, fatal: true, reason: '被重定向到登录页或验证页，请先在浏览器里通过验证' };
                }
                if (!res.ok) {
                    return Promise.resolve()
                        .then(function () { return res.json(); })
                        .then(function (body) {
                            var m = body && (body.localized_message || body.msg);
                            return {
                                ok: false, status: res.status, code: body && body.code, apiMessage: m ? String(m) : '',
                                reason: 'HTTP ' + res.status + (m ? '：' + m : '')
                            };
                        }, function () {
                            return { ok: false, status: res.status, reason: 'HTTP ' + res.status };
                        });
                }
                return Promise.resolve().then(function () { return res.json(); }).then(function (data) {
                    if (!data || typeof data !== 'object') return { ok: false, fatal: true, reason: '返回内容不是 JSON 对象' };
                    return { ok: true, data: data };
                }, function () {
                    return { ok: false, status: res.status, fatal: true, reason: '返回内容不是 JSON（可能触发了验证码）' };
                });
            }, function (e) {
                return { ok: false, fatal: true, reason: '网络请求失败：' + (e && e.message ? e.message : e) };
            });
    }

    // 分页拉影评，合并到已抓的行里。
    // - 撞上登录/验证/断网（fatal）：置 reviewFatal，由 runMovies 整体停下，不再继续请求原名；
    // - 其他失败（如 HTTP 500）：只记原因，主数据照常，收尾时会转成待保存而不是「完成」。
    async function fetchAllReviews(user, fetchImpl) {
        var start = 0, page = 0, all = [], seen = Object.create(null), total = NaN;
        while (!state.aborted && page < CONFIG.maxPages) {
            if (page > 0) {
                await sleep(rand(CONFIG.minDelay, CONFIG.maxDelay));
                if (state.aborted) break;
            }
            var res = await fetchJson(reviewsUrl(user, start), fetchImpl);
            if (!res.ok) {
                state.reviewError = res.reason;
                if (res.fatal) state.reviewFatal = true;
                break;
            }
            var list = Array.isArray(res.data.reviews) ? res.data.reviews : null;
            if (!list) { state.reviewError = '返回内容缺少 reviews 列表'; break; }
            total = parseInt(res.data.total, 10);
            if (!list.length) {
                if (isFinite(total) && start < total) {
                    state.reviewError = '影评接口返回空页（已到 ' + start + ' / ' + total + '）';
                }
                break;
            }
            for (var i = 0; i < list.length; i++) {
                var rv = list[i];
                if (rv && rv.id !== undefined && rv.id !== null) {
                    if (seen[rv.id]) continue;       // 翻页重叠时同一篇影评只算一次
                    seen[rv.id] = true;
                }
                all.push(rv);
            }
            page++;
            start += list.length;
            if (isFinite(total) && start >= total) break;
        }
        // 翻完 maxPages 还没取完：别当成「完成」，留作待保存并说明原因
        if (!state.aborted && !state.reviewError && page >= CONFIG.maxPages && isFinite(total) && start < total) {
            state.reviewError = '达到页数安全上限 ' + CONFIG.maxPages + ' 页';
        }
        if (all.length) state.reviews = mergeReviews(state.rows, all);
    }

    // 详情接口偶尔会回 200 但响应体是空对象 / 错误 JSON；这种不能当成功，更不能写进缓存
    function checkDetail(res) {
        if (!res || !res.ok) return res;
        var d = res.data;
        if (d && d.id && (d.title || d.subtype)) return res;
        var m = d && (d.localized_message || d.msg);
        return {
            ok: false, status: res.status || 200, code: d && d.code, apiMessage: m ? String(m) : '',
            reason: '返回内容不是影片详情' + (m ? '：' + m : '')
        };
    }

    // 逐条补全原名。单条失败重试一次；连续失败达到阈值就停，把原因留给收尾判断。
    // 遇到豆瓣的 subject_ip_rate_limit（code 1309）不重试、直接停手——这种限流等一两秒没用，继续请求只会更糟。
    async function enrichDetails(fetchImpl) {
        var streak = 0;
        for (var i = 0; i < state.rows.length; i++) {
            if (state.aborted) break;
            var row = state.rows[i];
            if (row.detailState === '已查询') continue;
            if (i > 0) {
                await sleep(rand(CONFIG.detailMinDelay, CONFIG.detailMaxDelay));
                if (state.aborted) break;
            }
            setStatus('已抓 ' + state.rows.length + ' 部，正在补全原名 ' + (i + 1) + ' / ' + state.rows.length + '…');
            var res = checkDetail(await fetchJson(detailUrl(row.subtype, row.id), fetchImpl));
            // 登录/验证页、断网、非 JSON 这类致命错误重试也不会好，直接停；
            // 404 是条目被删/受限的确定性失败，重试和计入熔断都没意义。
            if (!res.ok && !res.fatal && res.code !== 1309 && res.status !== 404) {
                await sleep(CONFIG.detailRetryDelay);
                if (state.aborted) break;
                res = checkDetail(await fetchJson(detailUrl(row.subtype, row.id), fetchImpl));
            }
            if (res.ok) {
                mergeDetail(row, res.data);
                row.detailState = '已查询';
                if (row.id) {
                    detailCache[row.id] = {
                        original_title: res.data.original_title || '',
                        year: res.data.year || ''
                    };
                }
                streak = 0;
            } else {
                row.detailState = '失败：' + res.reason;
                state.detailFailed++;
                if (res.fatal) {
                    state.detailStopped = res.reason;
                    break;
                }
                if (res.code === 1309) {
                    state.detailStopped = '豆瓣接口频率限制（' + (res.apiMessage || '请登录后重试') + '）';
                    break;
                }
                if (res.status !== 404) streak++;
                if (streak >= CONFIG.maxDetailFailStreak) {
                    state.detailStopped = res.reason;
                    break;
                }
            }
        }
    }

    // 电影抓取收尾判断，规则与读书一致：正常抓完才自动下载；中止/出错/原名中断/影评失败都留待用户点按钮保存。
    function summarizeMovie(st) {
        var msg;
        var prefix = st.reviewError ? '已抓 ' : '完成：';
        if (st.aborted) {
            msg = '已中止，当前 ' + st.rows.length + ' 部';
        } else if (st.error) {
            msg = '已停止：' + st.cause + '（已抓 ' + st.rows.length + ' 部）';
        } else if (st.detailStopped) {
            msg = '已停止补全原名：' + st.detailStopped + '（已抓 ' + st.rows.length + ' 部，原名失败 ' + st.detailFailed + ' 部）';
        } else if (!st.rows.length) {
            msg = '完成：没有抓到任何记录（列表为空）';
        } else if (st.rows.length >= st.limit) {
            msg = prefix + st.rows.length + ' 部（达到设定数量）';
        } else {
            msg = prefix + st.rows.length + ' 部（已到列表末尾）';
        }
        if (st.dupes) msg += '，跳过重复 ' + st.dupes + ' 条';
        if (st.reviews) msg += '，含影评 ' + st.reviews + ' 篇';
        // 影评 fatal 失败时原因已经写进「已停止：获取影评失败：…」，不重复写
        if (st.reviewError && !(st.error && st.cause.indexOf('获取影评失败') === 0)) {
            msg += '，影评获取失败（' + st.reviewError + '）';
        }
        if (st.detailFailed && !st.detailStopped) msg += '，原名失败 ' + st.detailFailed + ' 部';

        var auto = !st.aborted && !st.error && !st.detailStopped && !st.reviewError && st.rows.length > 0;
        return { msg: msg, autodownload: auto, unsaved: !auto && st.rows.length > 0 };
    }

    async function runMovies(user, limit, opts) {
        resetState();
        state.kind = 'movie';
        state.running = true;
        state.limit = limit === undefined ? Infinity : limit;
        opts = opts || {};
        var withDetail = opts.detail !== false;   // 是否逐条请求详情补原名
        var fetchImpl = opts.fetch || null;

        if (!user) {
            state.running = false;
            state.error = true;
            state.cause = '无法从当前地址识别豆瓣用户 ID';
            var fail = summarizeMovie(state);
            setStatus(fail.msg);
            render();
            return fail;
        }

        setStatus('正在获取看过列表…');
        render();

        try {
            // 1) 标记列表：start 按「实际返回条数」推进。接口每页可能少于 count，按 count 推进会漏条。
            var start = 0, page = 0;
            while (!state.aborted && state.rows.length < state.limit) {
                if (page >= CONFIG.maxPages) {
                    state.error = true;
                    state.cause = '达到页数安全上限 ' + CONFIG.maxPages + ' 页';
                    break;
                }
                if (page > 0) {
                    await sleep(rand(CONFIG.minDelay, CONFIG.maxDelay));
                    if (state.aborted) break;
                }
                var res = await fetchJson(interestsUrl(user, start), fetchImpl);
                if (!res.ok) {
                    state.error = true;
                    state.cause = '获取看过列表失败：' + res.reason;
                    break;
                }
                if (!Array.isArray(res.data.interests)) {
                    state.error = true;
                    state.cause = '获取看过列表失败：返回内容缺少 interests 列表';
                    break;
                }
                var list = res.data.interests;
                var total = parseInt(res.data.total, 10);
                if (!list.length) {
                    // 接口说还有，却返回空页：不能当成「已到列表末尾」自动下载
                    if (state.rows.length < state.limit && isFinite(total) && start < total) {
                        state.error = true;
                        state.cause = '获取看过列表中断：接口返回空页（已到 ' + start + ' / ' + total + '）';
                    }
                    break;
                }
                addInterests(list);
                page++;
                start += list.length;
                if (state.aborted) break;          // 返回的这一页照收，但不再改状态、不再翻下一页
                if (isFinite(total) && start >= total) break;
                setStatus('已抓 ' + state.rows.length + ' 部，继续翻页…');
                render();
            }

            // 2) 影评（个人数据，始终尝试）。撞上登录/验证/断网就整体停下；其他失败只记原因，收尾转待保存。
            if (!state.aborted && !state.error && state.rows.length) {
                setStatus('已抓 ' + state.rows.length + ' 部，正在获取影评…');
                render();
                await fetchAllReviews(user, fetchImpl);
                if (state.reviewFatal) {
                    state.error = true;
                    state.cause = '获取影评失败：' + state.reviewError;
                }
            }

            // 3) 逐条补全原名（可关闭）
            if (withDetail && !state.aborted && !state.error && state.rows.length) {
                await enrichDetails(fetchImpl);
            }
        } catch (e) {
            state.error = true;
            state.cause = '内部错误：' + (e && e.message ? e.message : e);
        }

        state.running = false;

        var s = summarizeMovie(state);
        if (s.autodownload) {
            download();
            state.unsaved = false;
            s.msg += '；CSV 已开始下载';
        } else if (s.unsaved) {
            state.unsaved = true;
            s.msg += '；点按钮保存已抓部分';
        }
        setStatus(s.msg);
        render();
        return s;
    }

    /* ------------------------- 导出下载 ------------------------- */

    function stampNow() {
        var d = new Date();
        return d.getFullYear() + String(d.getMonth() + 1).padStart(2, '0') + String(d.getDate()).padStart(2, '0');
    }

    function download() {
        if (typeof document === 'undefined' || !state.rows.length) return;
        var movie = state.kind === 'movie';
        var csv = movie ? toMoviesCSV(state.rows) : toCSV(state.rows);
        var blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
        var url = URL.createObjectURL(blob);
        var a = document.createElement('a');
        a.href = url;
        a.download = (movie ? '豆瓣看过_' + state.rows.length + '部_' : '豆瓣读过_' + state.rows.length + '本_') + stampNow() + '.csv';
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(function () { URL.revokeObjectURL(url); }, 10000);
    }

    /* ---------------------- 出口（仅 Node 测试用） ---------------------- */

    // 只有 Node 里 require 时走这条路：导出内部函数供测试，然后立刻返回，不执行下面的 DOM 代码。
    // 浏览器里 window 一定存在，这里恒为 false。
    if (typeof window === 'undefined' &&
        typeof process !== 'undefined' && process.versions && process.versions.node) {
        module.exports = {
            CONFIG: CONFIG,
            state: state,
            resetState: resetState,
            // 读书
            parsePub: parsePub,
            parseMyRating: parseMyRating,
            parseItem: parseItem,
            collectFromDoc: collectFromDoc,
            getNextUrl: getNextUrl,
            toCSV: toCSV,
            esc: esc,
            summarize: summarize,
            // 电影
            kindFromHost: kindFromHost,
            getUserFromPath: getUserFromPath,
            interestsUrl: interestsUrl,
            reviewsUrl: reviewsUrl,
            detailUrl: detailUrl,
            mapInterest: mapInterest,
            addInterests: addInterests,
            mergeDetail: mergeDetail,
            mergeReviews: mergeReviews,
            MOVIE_COLUMNS: MOVIE_COLUMNS,
            toMoviesCSV: toMoviesCSV,
            summarizeMovie: summarizeMovie,
            runMovies: runMovies,
            checkDetail: checkDetail,
            clearDetailCache: function () { detailCache = Object.create(null); }
        };
        return;
    }

    /* ------------------------- UI ------------------------- */

    // 这一段刻意留在顶层直接执行，不包进函数。
    // v8.4 就是这样，实测可用；包成 initUI() 再调用会改变执行路径，
    // 出现过「面板不注入且无报错」的情况，不要再改回函数。

    var VERSION = '9.1';
    if (typeof console !== 'undefined') console.log('[豆瓣导出器] v' + VERSION + ' 已加载');

    var KIND = kindFromHost(location.hostname);

    var panel = document.createElement('div');
    panel.style.cssText = 'position:fixed;right:20px;top:80px;z-index:2147483647;width:224px;padding:12px 14px;' +
        'border-radius:10px;background:#fff;box-shadow:0 6px 24px rgba(0,0,0,.18);' +
        'font:13px/1.6 -apple-system,"Segoe UI","Microsoft YaHei",sans-serif;color:#2b2b2b;';

    var titleEl = document.createElement('div');
    titleEl.textContent = '豆瓣书影导出器 v' + VERSION;
    titleEl.style.cssText = 'font-weight:600;margin-bottom:6px;';

    var statusEl = document.createElement('div');
    statusEl.style.cssText = 'color:#555;font-size:12px;min-height:34px;margin-bottom:8px;';

    var detailBox = null;
    if (KIND === 'movie') {
        var detailLabel = document.createElement('label');
        detailLabel.style.cssText = 'display:flex;align-items:center;gap:6px;font-size:12px;color:#555;margin-bottom:8px;cursor:pointer;user-select:none;';
        detailBox = document.createElement('input');
        detailBox.type = 'checkbox';
        detailBox.checked = true;
        detailBox.id = 'douban-exporter-detail';
        detailBox.title = '原名不在看过列表接口里，需逐条查询；取消则只导出片名、年份与个人记录';
        detailBox.style.cssText = 'margin:0;cursor:pointer;';
        var detailText = document.createElement('span');
        detailText.textContent = '补全原名（逐条请求，较慢）';
        detailLabel.appendChild(detailBox);
        detailLabel.appendChild(detailText);
        panel.appendChild(titleEl);
        panel.appendChild(statusEl);
        panel.appendChild(detailLabel);
    } else {
        panel.appendChild(titleEl);
        panel.appendChild(statusEl);
    }

    // 数量直接放在面板上，不再弹 prompt（部分浏览器/环境会拦截弹窗，导致点了没反应）。
    var limitRow = document.createElement('div');
    limitRow.style.cssText = 'display:flex;align-items:center;gap:6px;font-size:12px;color:#555;margin-bottom:8px;';
    var limitLabel = document.createElement('span');
    limitLabel.textContent = '导出数量';
    limitLabel.style.cssText = 'flex:none;';
    var limitInput = document.createElement('input');
    limitInput.type = 'number';
    limitInput.min = '1';
    limitInput.step = '1';
    limitInput.placeholder = '留空 = 全部';
    limitInput.id = 'douban-exporter-limit';
    limitInput.style.cssText = 'flex:1;min-width:0;padding:4px 6px;border:1px solid #cfd6d0;border-radius:4px;' +
        'font-size:12px;color:#2b2b2b;background:#fff;box-sizing:border-box;';
    limitRow.appendChild(limitLabel);
    limitRow.appendChild(limitInput);
    panel.appendChild(limitRow);

    var runBtn = document.createElement('button');
    runBtn.style.cssText = 'width:100%;padding:8px 0;border:none;border-radius:6px;background:#2f6f4f;' +
        'color:#fff;font-size:13px;cursor:pointer;';
    panel.appendChild(runBtn);
    document.body.appendChild(panel);

    function setStatus(msg) { if (statusEl) statusEl.textContent = msg; }

    // 按钮只有一个：正常抓完自动下载；中止/出错时就地变成「保存已抓 N 本/部」，存完再变回「开始导出」。
    function render() {
        if (!runBtn) return;
        var unit = state.kind === 'movie' ? ' 部' : ' 本';
        if (state.running) {
            runBtn.textContent = '中止';
        } else if (state.unsaved && state.rows.length) {
            runBtn.textContent = '保存已抓 ' + state.rows.length + unit;
        } else {
            runBtn.textContent = '开始导出';
        }
        limitInput.disabled = !!state.running;
    }

    // 兜底：run()/runMovies() 内部已经兜了异常；万一还有漏网的（比如下载那一步抛错），
    // 也要把按钮从「中止」恢复过来，并保住已抓到的数据，不能让界面卡死在抓取中。
    function onRunError(e) {
        state.running = false;
        if (state.rows.length) state.unsaved = true;
        setStatus('已停止：内部错误：' + (e && e.message ? e.message : e) + (state.rows.length ? '（已抓 ' + state.rows.length + ' 条，点按钮保存）' : ''));
        render();
    }

    runBtn.onclick = function () {
        if (state.running) { state.aborted = true; setStatus('正在中止…'); return; }

        // 没存盘的中途数据：点一下就落盘
        if (state.unsaved && state.rows.length) {
            download();
            state.unsaved = false;
            setStatus('已保存 ' + state.rows.length + (state.kind === 'movie' ? ' 部' : ' 本'));
            render();
            return;
        }

        var movie = KIND === 'movie';
        var input = String(limitInput.value || '').trim();
        var limit = Infinity;
        if (input !== '') {
            if (!/^\d+$/.test(input) || parseInt(input, 10) <= 0) {
                alert('请输入正整数，或留空导出全部');
                limitInput.focus();
                return;
            }
            limit = parseInt(input, 10);
        }
        if (movie) {
            runMovies(getUserFromPath(location.pathname), limit, { detail: !!(detailBox && detailBox.checked) }).catch(onRunError);
        } else {
            run(limit).catch(onRunError);
        }
    };

    // 顺手清掉 v7 留下的三个 key（v7 的 localStorage.clear() 可能已把它们抹掉，这里只是兜底）
    ['isScraping', 'scrapeLimit', 'douban_export_data'].forEach(function (k) {
        try { localStorage.removeItem(k); } catch (e) {}
    });

    setStatus(KIND === 'movie'
        ? '当前：电影「看过」。上面填导出数量（留空 = 全部），点「开始导出」，抓完自动下载'
        : '上面填导出数量（留空 = 全部），点「开始导出」，抓完自动下载');
    render();
})();

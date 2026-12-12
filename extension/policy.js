// Sites whose anti-bot defenses warrant the human-paced input profile: pointer
// paths, key bursts and IME-style segment commits at human speed - not slower
// than a human, which is its own signature.
// A host also covers its subdomains; edit this list to add or remove sites.
export const highRiskHosts = [
  // 招聘
  'zhipin.com',       // BOSS直聘
  'kanzhun.com',      // 看准网
  'liepin.com',       // 猎聘
  '51job.com',        // 前程无忧
  'zhaopin.com',      // 智联招聘
  'lagou.com',        // 拉勾
  'maimai.cn',        // 脉脉
  'nowcoder.com',     // 牛客
  'shixiseng.com',    // 实习僧
  // 社区与内容
  'xiaohongshu.com',  // 小红书
  'xhslink.com',      // 小红书分享链接
  'douyin.com',       // 抖音
  'kuaishou.com',     // 快手
  'weibo.com',        // 微博
  'zhihu.com',        // 知乎
  'douban.com',       // 豆瓣
  'bilibili.com',     // 哔哩哔哩
  'hupu.com',         // 虎扑
  'toutiao.com',      // 今日头条
  'baidu.com',        // 百度（搜索、贴吧、知道、地图）
  'weixin.qq.com',    // 微信公众号文章
  // 电商与二手
  'taobao.com',       // 淘宝
  'tmall.com',        // 天猫
  'jd.com',           // 京东
  '1688.com',         // 阿里巴巴
  'pinduoduo.com',    // 拼多多
  'yangkeduo.com',    // 拼多多旧域名
  'suning.com',       // 苏宁
  'vip.com',          // 唯品会
  'dewu.com',         // 得物
  'zhuanzhuan.com',   // 转转
  'smzdm.com',        // 什么值得买
  'aliexpress.com',   // 速卖通
  // 房产
  'lianjia.com',      // 链家
  'ke.com',           // 贝壳找房
  'anjuke.com',       // 安居客
  'fang.com',         // 房天下
  '58.com',           // 58同城
  'ganji.com',        // 赶集网
  'ziroom.com',       // 自如
  '5i5j.com',         // 我爱我家
  // 本地生活与出行
  'dianping.com',     // 大众点评
  'meituan.com',      // 美团
  'ele.me',           // 饿了么
  'amap.com',         // 高德地图
  'ctrip.com',        // 携程
  'trip.com',         // Trip.com
  'qunar.com',        // 去哪儿
  'ly.com',           // 同程旅行
  '12306.cn',         // 铁路 12306
  'didichuxing.com',  // 滴滴出行
  'didiglobal.com',
  // 汽车
  'autohome.com.cn',  // 汽车之家
  'pcauto.com.cn',    // 太平洋汽车
  'dongchedi.com',    // 懂车帝
  'guazi.com',        // 瓜子二手车
  'renrenche.com',    // 人人车
  'yiche.com',        // 易车
  // 财经
  'eastmoney.com',    // 东方财富
  'xueqiu.com',       // 雪球
  '10jqka.com.cn',    // 同花顺
  // 医疗与票务
  'dxy.com',          // 丁香园
  'haodf.com',        // 好大夫在线
  'damai.cn',         // 大麦
  'maoyan.com',       // 猫眼
  'taptap.cn'         // TapTap
];

export function hostOf(origin) {
  try {
    return new URL(String(origin)).hostname.toLowerCase();
  } catch {
    return '';
  }
}

// Exact host or a subdomain of a listed host. A lookalike such as
// `zhipin.com.example` or `evil-zhipin.com` must not match.
export function isHighRisk(origin) {
  const host = hostOf(origin);
  return Boolean(host) && highRiskHosts.some(item => host === item || host.endsWith(`.${item}`));
}

// Tiered challenge classification (§2.4 of the auth design). Pure and dependency-free: the
// page helpers only collect visible signals, and both the extension and the tests classify
// them here so one table decides what stops automation and how far.
//
// Signals are best-effort strings already narrowed by the caller: `url`, `title`, visible
// `text` (first 4000 characters), `elements` tokens from challenge nodes that are actually
// visible, the HTTP `status` when one was observed, `dom` booleans for nodes whose shape
// matters more than their words, and `repeats` for the host's same-URL-no-change streak.
// `unrecognized` marks "something tripped the detector but no kind matched"; the decision is
// to treat it as tier 2, never to let an unknown bot-check through.

const tier3Rules = [
  { kind: 'account_locked',
    pattern: /(?:账号已锁定|账户已锁定|账号被锁定|账户已被冻结|account\s+(?:has\s+been\s+)?(?:locked|suspended|restricted)|your account is locked)/i },
  { kind: 'ip_blocked',
    pattern: /(?:ip\s*(?:地址)?\s*(?:已被)?(?:封禁|限制)|您的\s*ip|当前\s*ip|ip\s+(?:address\s+)?(?:has been\s+)?(?:blocked|banned)|access (?:is )?(?:blocked|denied) (?:from|for) your (?:network|ip)|网络环境异常|检测到异常网络)/i },
  { kind: 'legal_block',
    pattern: /(?:法律|法规|合规)(?:要求|原因|限制)|legal (?:reasons|requirements)|due to legal|not available in your (?:country|region)|geo-?blocked|unavailable for legal reasons/i }
];

const tier2Rules = [
  { kind: 'slider', dom: 'slider',
    pattern: /(?:请按住滑块|拖动滑块完成|按住滑块|滑动验证|press\s*(?:and|&)\s*hold|slide\s+to\s+verify)/i },
  // reCAPTCHA v3 badges and captcha FAQ copy are passive decoration, not a check the agent
  // must hand over. The wording below only counts together with a visible widget (or in the
  // active URL/title); a bare `captcha`/`recaptcha` word in body text is never enough.
  { kind: 'captcha', dom: 'captcha', interactive: true,
    pattern: /(?:人机验证|安全验证|图形验证码|verify you are human|unusual traffic|not a robot)/i },
  { kind: 'otp', interactive: true,
    pattern: /(?:one[-_ ]?time[-_ ]?code|短信验证码|邮箱验证码|语音验证码|verification code|verification pin|one[-_ ]?time (?:code|password)|\botp\b|动态码|校验码)/i },
  { kind: '2fa',
    pattern: /(?:two[-_ ]?factor|2fa|mfa|authenticator|two[-_ ]?step|两步验证|双重验证|二次验证|身份验证器)/i },
  { kind: 'phone_verify',
    pattern: /(?:手机(?:号)?(?:码)?验证|短信验证|phone (?:number )?verif|verify your (?:phone|mobile)|mobile verif)/i }
];

const tier1Rules = [
  { kind: 'rate_limit', status: 429,
    pattern: /(?:操作过于频繁|请求过于频繁|访问过于频繁|访问太频繁|请稍后再试|too many requests|rate[-_ ]?limit|slow down|request limit|429)/i }
];

const statusKinds = status => status === 429 ? ['rate_limit'] : status === 451 ? ['legal_block'] : [];

// A `dom` rule matches a visible widget; a status rule matches the observed HTTP status; a
// plain pattern matches the active page context (URL/title). An `interactive` rule also needs
// a visible widget before body text can count, so a help page that merely explains CAPTCHA or
// verification codes stays clean.
const matchRules = (rules, haystack, dom, interactive) => rules.filter(rule =>
  (rule.status && rule.status === Number(haystack.status)) ||
  (rule.dom && dom[rule.dom] === true) ||
  (rule.pattern.test(haystack.context) ||
    (rule.pattern.test(haystack.text) && (!rule.interactive || interactive)))
).map(rule => rule.kind);

export function classifyChallenge(signals = {}) {
  const url = String(signals.url ?? '');
  const title = String(signals.title ?? '').trim();
  const text = String(signals.text ?? '').slice(0, 4000);
  const elements = Array.isArray(signals.elements)
    ? signals.elements.map(item => String(item)).join(' ').toLowerCase()
    : '';
  const status = Number(signals.status) || 0;
  const dom = signals.dom && typeof signals.dom === 'object' ? signals.dom : {};
  const haystack = {
    context: [url, title].join('\n'),
    text: [url, title, text, elements].join('\n'), status
  };
  // Visible interactive widgets: the only evidence that lets passive captcha/OTP wording count.
  const interactive = Boolean(dom.slider || dom.captcha || dom.otp || elements);
  const kinds = [];
  const add = list => { for (const kind of list) if (!kinds.includes(kind)) kinds.push(kind); };

  add(matchRules(tier3Rules, haystack, dom, interactive));
  add(matchRules(tier2Rules, haystack, dom, interactive));
  add(matchRules(tier1Rules, haystack, dom, interactive));
  add(statusKinds(status));

  let tier = kinds.length === 0 ? 0
    : kinds.some(kind => tier3Rules.some(rule => rule.kind === kind)) ? 3
      : kinds.some(kind => tier2Rules.some(rule => rule.kind === kind)) ? 2 : 1;
  // An unknown challenge is never allowed through: it is handled like a tier 2 handoff.
  if (!tier && signals.unrecognized === true) {
    kinds.push('challenge');
    tier = 2;
  }
  // Three consecutive observations of the same challenge page mean retrying will not get the
  // agent past it: escalate a tier-1 rate limit to a handoff. The caller only counts
  // challenge verdicts, so a working page can never reach this branch.
  if (tier < 2 && Number(signals.repeats) >= 3) {
    if (!tier) kinds.push('repeated');
    tier = 2;
  }
  const strong = Boolean(dom.slider || dom.captcha || status === 429 || status === 451 ||
    tier3Rules.some(rule => rule.pattern.test(haystack.text)));
  // A clean page is a confident "no"; an unnamed challenge is a low-confidence tier 2.
  const confidence = tier === 0 ? 'high'
    : kinds.includes('challenge') || kinds.includes('repeated') ? 'low'
      : strong ? 'high' : 'medium';
  return { tier, kinds, confidence };
}

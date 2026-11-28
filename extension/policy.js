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

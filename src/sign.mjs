import { createHash, createHmac } from 'node:crypto';

/**
 * 淘宝开放平台（TOP）签名
 * 规则：取全部请求参数（剔除 sign / 空值），按参数名 ASCII 升序，
 *      拼成 key1value1key2value2...，首尾各拼一次 appSecret，MD5 后转大写。
 *      sign_method=hmac 时改用 HMAC-MD5，appSecret 作 key，同样转大写。
 */
export function taobaoSign(params, appSecret, method = 'md5') {
  const keys = Object.keys(params)
    .filter((k) => k !== 'sign' && params[k] !== undefined && params[k] !== null && params[k] !== '')
    .sort();
  const raw = keys.map((k) => `${k}${params[k]}`).join('');

  if (method === 'hmac') {
    return createHmac('md5', appSecret).update(raw, 'utf8').digest('hex').toUpperCase();
  }
  return createHash('md5').update(`${appSecret}${raw}${appSecret}`, 'utf8').digest('hex').toUpperCase();
}

/** 京东 JOS 签名：与 TOP 同构（secret 首尾各拼一次 + MD5 大写） */
export function jdSign(params, appSecret) {
  const keys = Object.keys(params)
    .filter((k) => k !== 'sign' && params[k] !== undefined && params[k] !== null && params[k] !== '')
    .sort();
  const raw = keys.map((k) => `${k}${params[k]}`).join('');
  return createHash('md5').update(`${appSecret}${raw}${appSecret}`, 'utf8').digest('hex').toUpperCase();
}

/**
 * 淘宝公共参数
 * 文档：https://open.taobao.com/doc.htm?docId=102635
 */
export function taobaoCommonParams(appKey, session, method) {
  return {
    app_key: appKey,
    format: 'json',
    method,
    session: session ?? '',
    sign_method: 'md5',
    timestamp: beijingTimestamp(),
    v: '2.0',
  };
}

/**
 * 京东公共参数
 * 文档：https://jos.jd.com/apilist
 * 注意 timestamp 是 `yyyy-MM-dd HH:mm:ss`（北京时间），不是秒级时间戳，
 * 京东服务端允许 ±10 分钟误差。
 */
export function jdCommonParams(appKey, method, accessToken) {
  return {
    access_token: accessToken ?? '',
    app_key: appKey,
    format: 'json',
    method,
    sign_method: 'md5',
    timestamp: beijingTimestamp(),
    v: '2.0',
  };
}

/** `YYYY-MM-DD HH:mm:ss`，按 Asia/Shanghai（两家都要求北京时间） */
export function beijingTimestamp(date = new Date()) {
  const fmt = new Intl.DateTimeFormat('zh-CN', {
    day: '2-digit',
    hour: '2-digit',
    hour12: false,
    minute: '2-digit',
    month: '2-digit',
    second: '2-digit',
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
  });
  const p = Object.fromEntries(fmt.formatToParts(date).map((x) => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}:${p.second}`;
}

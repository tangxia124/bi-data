import { createCipheriv, createDecipheriv, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

/**
 * 凭证加解密 + 学生身份令牌
 * 对齐 lobework 的约定：AppSecret / access_token 只在服务端出现，落库前必须加密。
 */

const ENC_KEY = process.env.TOKEN_ENC_KEY
  ? Buffer.from(process.env.TOKEN_ENC_KEY, 'hex')
  : randomBytes(32);

if (!process.env.TOKEN_ENC_KEY) {
  console.warn('[warn] TOKEN_ENC_KEY 未配置，本次使用随机密钥（重启后已存凭证不可解）');
}

/** AES-256-GCM 封装：iv.tag.ciphertext（base64） */
export function seal(plain) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', ENC_KEY, iv);
  const body = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  return [iv.toString('base64'), cipher.getAuthTag().toString('base64'), body.toString('base64')].join(
    '.',
  );
}

export function open(sealed) {
  const [iv, tag, body] = String(sealed).split('.');
  const decipher = createDecipheriv('aes-256-gcm', ENC_KEY, Buffer.from(iv, 'base64'));
  decipher.setAuthTag(Buffer.from(tag, 'base64'));
  return Buffer.concat([decipher.update(Buffer.from(body, 'base64')), decipher.final()]).toString(
    'utf8',
  );
}

const SESSION_SECRET = process.env.SESSION_SECRET ?? 'dev-only-session-secret';

/**
 * 学生身份令牌：base64url(studentId).HMAC-SHA256
 * 生产换成真正的登录签发（JWT / session id），这里只保证「客户端不能伪造 studentId」。
 */
export function issueStudentToken(studentId) {
  const payload = Buffer.from(studentId, 'utf8').toString('base64url');
  const sig = createHmac('sha256', SESSION_SECRET).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}

/** 校验并取出 studentId；签名不匹配返回 null */
export function verifyStudentToken(token) {
  if (!token || typeof token !== 'string') return null;
  const [payload, sig] = token.split('.');
  if (!payload || !sig) return null;

  const expected = createHmac('sha256', SESSION_SECRET).update(payload).digest('base64url');
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;

  return Buffer.from(payload, 'base64url').toString('utf8');
}

/** 从 Authorization: Bearer xxx 头里取学生身份 */
export function studentFromAuthHeader(header) {
  const token = /^Bearer\s+(.+)$/i.exec(header ?? '')?.[1];
  return verifyStudentToken(token);
}

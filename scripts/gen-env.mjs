/**
 * 生成 .env：以 .env.example 为模板，填入随机密钥。
 * 用 Node 写文件而不是 PowerShell，避免 PS 5.1 的 UTF-8 BOM / 编码问题。
 *
 *   node scripts/gen-env.mjs           # 新建（已存在则跳过）
 *   node scripts/gen-env.mjs --force   # 覆盖
 */
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const examplePath = join(root, '.env.example');
const envPath = join(root, '.env');

const force = process.argv.includes('--force');

if (existsSync(envPath) && !force) {
  console.log('.env 已存在，跳过（用 --force 覆盖）');
  process.exit(0);
}

const hex32 = () => randomBytes(32).toString('hex');

const content = readFileSync(examplePath, 'utf8')
  .replace(/^TOKEN_ENC_KEY=.*$/m, `TOKEN_ENC_KEY=${hex32()}`)
  .replace(/^SESSION_SECRET=.*$/m, `SESSION_SECRET=${hex32()}`);

writeFileSync(envPath, content, 'utf8');

const lines = content
  .split(/\r?\n/)
  .filter((line) => /^[A-Z_]+=/.test(line))
  .map((line) => {
    const [key, value] = line.split('=');
    return value ? `${key}=<${value.length} 字符>` : `${key}=<空>`;
  });

console.log('✅ .env 已生成（UTF-8 无 BOM）\n' + lines.join('\n'));

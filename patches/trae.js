import { DatabaseSync } from 'node:sqlite';
import { statSync, unlinkSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createDecipheriv, createHmac, pbkdf2Sync, timingSafeEqual, randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { normalizeModel } from '../models.js';

/**
 * TRAE 采集器：`AppData/Roaming/Trae CN/ModularData/ai-agent/database.db`（Windows）
 * 等价路径见 traeDbPaths()。
 *
 * 三个坑，接入前必读：
 *
 *  1. **库是 SQLCipher 4 加密的**。文件头不是 "SQLite format 3"，`node:sqlite` 直接打开报
 *     `file is not a database`。TRAE 全平台共用一把应用级 raw key（4096 页 / AES-256-CBC /
 *     SHA-512 HMAC，reserved 80 字节），按页解密后才得到标准 SQLite 明文。
 *     key 可用 TOKENTRACKER_TRAE_SQLCIPHER_KEY（64 hex）覆盖，以备上游换 key。
 *
 *  2. **每轮扫描不能都解一遍**。本机库 204.6 MB，全量解密约 2.3 秒；扫描间隔 60 秒，
 *     不缓存就是每天烧 55 分钟 CPU。故按 (size, mtimeMs) 做短路：库没动就直接返回。
 *     若存在 -wal（TRAE 正在/刚写入），本轮仍读主库，未 checkpoint 的尾部会漏，
 *     等 TRAE 自己 checkpoint 后下一轮补齐 —— 因为 dedup 键是 chat_turn.id，补读是幂等的。
 *
 *  3. **用量埋在 JSON 列里**：`chat_turn.context->'$.token_usage'`。口径实测：
 *     `total_tokens == prompt_tokens + completion_tokens`，且 prompt_tokens **已含**
 *     cache_read_input_tokens（本机 394/394 行成立，合计 37,807,723 与 TokenTracker
 *     逐 token 相等）。所以 input 要先扣掉缓存再入库，否则四项相加会双计。
 */

const SQLITE_HEADER = Buffer.from('SQLite format 3\0');
const PAGE_SIZE = 4096;
const RESERVED = 80;
// TRAE 共享应用 key（来源：TokenTracker 的 trae-snapshot.js，同款 SQLCipher 参数）
const DEFAULT_SQLCIPHER_KEY = '3605f6691095a993f03d5009c918352ef5be31ae31e8f000212b81ff058da773';

const TOKEN_FIELDS = [
  'prompt_tokens', 'prompt_tokens_total', 'input_tokens',
  'completion_tokens', 'completion_tokens_total', 'output_tokens',
  'total_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens',
  'reasoning_tokens', 'reasoning_output_tokens',
];

/** 各平台的 TRAE 库候选路径。只返回真实存在的。 */
function traeDbPaths(home, env = process.env) {
  const explicit = String(env.TOKENTRACKER_TRAE_DB || '').trim();
  if (explicit) return [explicit];
  const customHome = String(env.TOKENTRACKER_TRAE_HOME || '').trim();
  let parent;
  if (process.platform === 'win32') parent = env.APPDATA || join(home, 'AppData', 'Roaming');
  else if (process.platform === 'darwin') parent = join(home, 'Library', 'Application Support');
  else parent = env.XDG_CONFIG_HOME || join(home, '.config');
  const roots = customHome
    ? [customHome]
    : ['Trae', 'TRAE SOLO', 'Trae CN', 'TRAE SOLO CN'].map((n) => join(parent, n));
  const out = [];
  for (const root of roots) {
    // ai-agent 是当前 schema，ai-chat 是老版本；命中一个即可
    for (const mod of ['ai-agent', 'ai-chat']) {
      const p = join(root, 'ModularData', mod, 'database.db');
      if (existsSync(p)) { out.push(p); break; }
    }
  }
  return out;
}

/** 建一个按页解密的 reader：decryptPage(buf, pageNo) 就地替换为明文页 */
function makePageDecryptor(firstPage, keyHex) {
  if (!/^[0-9a-f]{64}$/i.test(keyHex)) throw new Error('TRAE SQLCipher key 必须是 64 位 hex');
  const key = Buffer.from(keyHex, 'hex');
  // SQLCipher 4 raw-key：salt = 首页前 16 字节 XOR 0x3a，HMAC key 由它 PBKDF2 派生
  const salt = Buffer.from(firstPage.subarray(0, 16).map((b) => b ^ 0x3a));
  const hmacKey = pbkdf2Sync(key, salt, 2, 32, 'sha512');
  salt.fill(0);
  return {
    /** 就地解密 page（Buffer，恰好一页），pageNo 从 1 起 */
    decrypt(page, pageNo) {
      const start = pageNo === 1 ? 16 : 0;
      const ivOffset = PAGE_SIZE - RESERVED;
      const pageId = Buffer.alloc(4);
      pageId.writeUInt32LE(pageNo);
      const expected = createHmac('sha512', hmacKey)
        .update(page.subarray(start, ivOffset + 16)).update(pageId).digest();
      if (!timingSafeEqual(expected, page.subarray(ivOffset + 16))) {
        throw new Error('TRAE SQLCipher 认证失败（key 不对 / 格式不支持 / 库损坏）');
      }
      const decipher = createDecipheriv('aes-256-cbc', key, page.subarray(ivOffset, ivOffset + 16));
      decipher.setAutoPadding(false);
      const decoded = decipher.update(page.subarray(start, ivOffset));
      decipher.final();
      decoded.copy(page, start);
      decoded.fill(0);
      if (pageNo === 1) {
        SQLITE_HEADER.copy(page);
        if (page.readUInt16BE(16) !== PAGE_SIZE || page[20] !== RESERVED) {
          throw new Error('不支持的 SQLCipher 页格式');
        }
      }
      return page;
    },
    dispose() { key.fill(0); hmacKey.fill(0); },
  };
}

/**
 * 全量解密到临时明文库，返回临时文件路径。
 * 不直接在内存里注册 VFS（那需要 WASM），落盘一份瞬时副本最省事；
 * 调用方读完必须删掉 —— 明文库含完整聊天记录，不能留。
 */
function decryptToTemp(dbPath, keyHex) {
  const cipher = readFileSync(dbPath);
  if (cipher.length < PAGE_SIZE) throw new Error('TRAE 库文件过小');
  const pages = Math.floor(cipher.length / PAGE_SIZE);
  // 尾页可能不完整（写入中），只处理整页
  const plain = Buffer.alloc(pages * PAGE_SIZE);
  cipher.copy(plain, 0, 0, pages * PAGE_SIZE);
  const dec = makePageDecryptor(cipher.subarray(0, PAGE_SIZE), keyHex);
  try {
    for (let i = 1; i <= pages; i++) {
      const off = (i - 1) * PAGE_SIZE;
      dec.decrypt(plain.subarray(off, off + PAGE_SIZE), i);
    }
  } finally { dec.dispose(); }
  const tmp = join(tmpdir(), `tokenwatcher-trae-${process.pid}-${randomBytes(4).toString('hex')}.db`);
  writeFileSync(tmp, plain);
  plain.fill(0);
  return tmp;
}

/** 从一行的 context JSON 里取用量；无效返回 null */
function usageOf(contextText) {
  if (!contextText) return null;
  let c;
  try { c = JSON.parse(contextText); } catch { return null; }
  const u = c?.token_usage;
  if (!u || typeof u !== 'object') return null;
  const num = (v) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0);
  const prompt = num(u.prompt_tokens) || num(u.input_tokens);
  const completion = num(u.completion_tokens) || num(u.output_tokens);
  const cacheRead = num(u.cache_read_input_tokens);
  const cacheWrite = num(u.cache_creation_input_tokens);
  const total = num(u.total_tokens) || (prompt + completion);
  if (total <= 0) return null;
  // prompt 已含 cache_read，先扣掉，保证 total == input + cached + cacheWrite + output
  const input = Math.max(0, prompt - cacheRead - cacheWrite);
  return {
    input,
    cached: cacheRead,
    cacheWrite,
    output: completion,
    total,
  };
}

/** 模型名按 TT 的优先级链取，都取不到给 trae-unknown */
function modelOf(contextText) {
  if (!contextText) return 'trae-unknown';
  let c;
  try { c = JSON.parse(contextText); } catch { return 'trae-unknown'; }
  const mi = c?.persist_user_message_context?.model_info;
  for (const v of [
    mi?.display_model_name, mi?.model_name, mi?.config_name,
    c?.model_name, c?.model, c?.agent_model,
    c?.selected_model?.name, c?.selectedModel?.name,
  ]) {
    if (typeof v === 'string' && v.trim() && v.trim() !== '-') return v.trim();
  }
  return 'trae-unknown';
}

export async function collectTraeDb(store, { tool, path, state, version }) {
  const st = { _v: version, size: 0, mtimeMs: 0, ...(state ?? {}) };
  const empty = { inserted: 0, state: st, skip: true };

  let s;
  try { s = statSync(path); } catch { return empty; }
  // 库没动过 → 短路。这是 204MB 解密能不能挂在 60 秒扫描循环上的关键。
  if (st.size === s.size && st.mtimeMs === s.mtimeMs) return { inserted: 0, state: st };

  const keyHex = String(process.env.TOKENTRACKER_TRAE_SQLCIPHER_KEY || '').trim() || DEFAULT_SQLCIPHER_KEY;
  let plainPath;
  let inserted = 0;
  try {
    plainPath = decryptToTemp(path, keyHex);
    const db = new DatabaseSync(plainPath, { readOnly: true });
    try {
      // 老版本可能没有 chat_turn，直接跳过（不报错，用户只是没在用 TRAE）
      const has = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='chat_turn'").all();
      if (!has.length) return empty;
      const cols = new Set(db.prepare('PRAGMA table_info(chat_turn)').all().map((r) => r.name));
      if (!cols.has('context')) return empty;
      const dateCol = cols.has('created_at') && cols.has('updated_at')
        ? 'COALESCE(created_at, updated_at)' : (cols.has('created_at') ? 'created_at' : 'updated_at');
      const sessCol = cols.has('session_id') ? 'session_id' : 'NULL';
      // 只投影需要的列：context 之外一律不取，避免整段聊天记录进 JS 内存
      const rows = db.prepare(
        `SELECT CAST(${cols.has('id') ? 'id' : 'rowid'} AS TEXT) AS id, ${sessCol} AS session_id,
                ${dateCol} AS ts, context FROM chat_turn`
      ).all();

      const seen = new Set();
      for (const r of rows) {
        if (seen.has(r.id)) continue; // 同 id 只算一次（库内实测无重复，防御性去重）
        seen.add(r.id);
        const u = usageOf(r.context);
        if (!u) continue;
        const ts = Number(r.ts) > 0 ? Number(r.ts) * 1000 : 0; // 表里是 epoch 秒
        if (!ts) continue;
        inserted += store.insertEvent({
          ts,
          tool,
          model: normalizeModel(modelOf(r.context)),
          session_id: r.session_id ?? null,
          project: 'Trae',
          input_tokens: u.input,
          cached_input: u.cached,
          cache_write: u.cacheWrite,
          output_tokens: u.output,
          // reasoning 已含在 completion 内，只作信息列
          reasoning_tokens: 0,
          total_tokens: u.total,
          dedup_key: `trae:${r.id}`,
        });
      }
    } finally { db.close(); }
    st.size = s.size;
    st.mtimeMs = s.mtimeMs;
    return { inserted, state: st };
  } catch (err) {
    // 解密失败不阻断扫描（TRAE 可能是新版换了 key），错误进健康面板的 last_error
    throw err;
  } finally {
    if (plainPath) { try { unlinkSync(plainPath); } catch { /* 临时文件被占用则留下，下次启动清 */ } }
  }
}

export { traeDbPaths };

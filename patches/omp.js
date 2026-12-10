import { basename, dirname } from 'node:path';
import { readLinesFrom } from './lines.js';
import { normalizeModel } from '../models.js';

/**
 * OMP 采集器：`~/.omp/agent/sessions/<项目目录>/<ISO 时间戳>_<uuid>.jsonl`。
 *
 * OMP 与 MiniMax Code 底层同源（都沿用 opencode 风格的会话存储），
 * 每行 `{ type, id, parentId, timestamp, message: { role, model, usage, timestamp } }`，
 * `message.usage` 是扁平五字段：input / output / cacheRead / cacheWrite / totalTokens。
 *
 * 口径与 mcode 完全一致：`totalTokens = input + output + cacheRead + cacheWrite`
 * （本机实测 6/6 条成立，合计 66,999 与 TokenTracker 逐 token 相等），
 * 故 input **不含**缓存，四项直接相加即总量。
 *
 * 注意：OMP 有两条会话路径 —— `agent/sessions/`（本项目）与 `agent/custom-session-files/`
 * （单文件无后缀、非 jsonl 行格式）。后者不是逐行 JSON，不能当会话解析，只认 sessions/ 下的 *.jsonl。
 */

/** 会话目录名形如 `--E--Orca--` / `-.orca-bots-on-call-handoff`，去掉包裹的反斜线即项目路径 */
function projectFromDir(rel) {
  const s = basename(rel).replace(/^-+|-+$/g, '');
  return s || null;
}

/** 文件名形如 `2026-12-04T02-33-39-053Z_01a23ee6-6fed-7124-b4bc-6286af89a1dd.jsonl`，尾部为会话 id */
function sessionFromFile(name) {
  const stem = basename(name, '.jsonl');
  const i = stem.indexOf('_');
  return i > 0 ? stem.slice(i + 1) : stem;
}

export async function collectOmpFile(store, { tool, path, fileId, offset }) {
  let inserted = 0;
  const project = projectFromDir(dirname(path));
  const sessionKey = sessionFromFile(path);

  const { newOffset } = await readLinesFrom(path, offset, (line) => {
    // 廉价预过滤：reasoning / tool 行不含 usage，不必 JSON.parse
    if (!line.includes('"usage"')) return;
    let rec;
    try { rec = JSON.parse(line); } catch { return; }

    const msg = rec?.message;
    if (!msg || msg.role !== 'assistant') return;
    const u = msg.usage;
    if (!u) return;

    const input = u.input || 0;
    const cached = u.cacheRead || 0;
    const cacheWrite = u.cacheWrite || 0;
    const output = u.output || 0;
    const total = u.totalTokens || (input + cached + cacheWrite + output);
    if (total <= 0) return;

    // message.timestamp 是毫秒 epoch；缺失时退回行级 timestamp（ISO 字符串）
    let ts = Number(msg.timestamp) || 0;
    if (!ts && typeof rec.timestamp === 'string') ts = Date.parse(rec.timestamp) || 0;
    if (!ts) return;

    // 去重键优先用行级 id（OMP 每行都有稳定 id）；缺失时退回会话+时间戳
    const key = rec.id || `${sessionKey}:${ts}`;

    inserted += store.insertEvent({
      ts,
      tool,
      model: normalizeModel(msg.model || msg.provider),
      session_id: sessionKey,
      project,
      input_tokens: input,
      cached_input: cached,
      cache_write: cacheWrite,
      output_tokens: output,
      // OMP 的 reasoning 不单列（已含在 output 内），只作信息列，绝不加进 total
      reasoning_tokens: 0,
      total_tokens: total,
      dedup_key: `omp:${key}`,
    });
  });

  return { newOffset, inserted };
}

import { basename, dirname } from 'node:path';
import { readLinesFrom } from './lines.js';
import { normalizeModel } from '../models.js';

/**
 * MiniMax Code（mcode）采集器：`<home>/.minimax/v2/sessions/YYYY/MM/DD/<会话目录>/messages.jsonl`。
 *
 * mcode 是 MiniMax Agent 桌面端（Electron），底层沿用 opencode 风格的会话存储：
 * 每个会话一个目录，目录名形如 `HH-MM-SS-mmm-session_<base64>`，里面放 messages.jsonl。
 *
 * 每行结构：`{ message_id, turn_id, message: { role, model, usage, timestamp, ... } }`
 * - `message.usage` 是 OpenAI 风格扁平字段：input / output / cacheRead / cacheWrite / totalTokens
 * - `message.model` 是真实模型名（MiniMax-M3.1-Flash、glm-5.3-flash…）
 * - `message.timestamp` 是毫秒 epoch
 * - 只有 role=assistant 的行带 usage，user/tool 行为 0
 *
 * 口径：`totalTokens = input + output + cacheRead + cacheWrite`，实测 2124/2124 条成立，
 * 即 **input 不含缓存**（与 Pi / opencode 同构，与 WorkBuddy 的 input 含 cache 不同）。
 *
 * 关键差异：mcode 的数据根**不在 HOME**，而在启动时的工作区（`<ws>/.minimax`）。
 * 因此 roots 由 config.js 按候选根列表拼出，与 TokenTracker 的多根策略保持一致。
 */
function sessionFromDir(rel) {
  // 会话目录名尾部即 sessionId（`01-00-00-108-session_bXZz...` → `session_bXZz...`）
  const m = rel.match(/(session_[A-Za-z0-9]+)$/);
  return m ? m[1] : basename(rel);
}

export async function collectMinimaxFile(store, { tool, path, fileId, offset }) {
  let inserted = 0;

  // 会话目录 = messages.jsonl 的父目录；项目名取该会话目录名（后续可换 cwd）
  const sessionDir = dirname(path);
  const sessionKey = sessionFromDir(sessionDir);

  const { newOffset } = await readLinesFrom(path, offset, (line) => {
    // 廉价预过滤：绝大多数行是纯 content，不必 JSON.parse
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
    const total = input + cached + cacheWrite + output;
    if (total <= 0) return;

    const ts = Number(msg.timestamp) || 0;
    if (!ts) return;

    // 去重键优先用 message_id（跨文件唯一）；缺失时退回 turn_id + 时间戳
    const key = rec.message_id || `${rec.turn_id || fileId}:${ts}`;

    inserted += store.insertEvent({
      ts,
      tool,
      model: normalizeModel(msg.model),
      session_id: sessionKey,
      project: basename(sessionDir),
      input_tokens: input,
      cached_input: cached,
      cache_write: cacheWrite,
      output_tokens: output,
      // reasoning 已含在 output 内，只作信息列，绝不加进 total
      reasoning_tokens: 0,
      total_tokens: total,
      dedup_key: `mcode:${key}`,
    });
  });

  return { newOffset, inserted };
}

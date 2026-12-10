import { basename, dirname } from 'node:path';
import { readLinesFrom } from './lines.js';
import { normalizeModel } from '../models.js';

/**
 * CodeBuddy CLI 采集器：`~/.codebuddy/logs/**\/cli__*.log` 里的 `qua.end:` 行。
 *
 * 为什么不读 JSONL：`~/.codebuddy/projects/<cwd>/<sid>.jsonl` 在现代 CodeBuddy 里
 * 基本是空文件（本机 2 个会话文件 0 行），真实用量只出现在 CLI 日志的统计行上。
 *
 * 行格式（一行一个 JSON，前置 `[时间] [Info] [pid=..] [ModelProvider] [SseMonitor#xxx] qua.end:`）：
 *   { message_id, conversation_id, model, prompt_tokens, completion_tokens,
 *     total_tokens, text_total_tokens, think_total_tokens, ... }
 *
 * 口径实测：`total_tokens == prompt_tokens + completion_tokens`（本机 1/1 条成立，
 * 22,278 与 TokenTracker 相等），且 prompt_tokens **含**缓存 ——
 * 日志里没有 cached_tokens 明细，无法拆出缓存费用，故：
 *   input_tokens = prompt_tokens（不扣减，宁可高估 input 也不能造一个假缓存数）
 *   cached_input = 0
 * 这与 Anthropic 系（input 不含 cache）不同，是日志粒度决定的，不是 bug。
 *
 * 去重键用 message_id：同一轮会在不同 log 文件里重放（本机 2 个 log 文件里
 * 同一条 message_id 出现两次），不做去重就会双计。
 */

/** `custom-local:mimo-v2.6-flash` → 去掉 provider 前缀，保留真实模型名 */
function modelOf(raw) {
  if (typeof raw !== 'string') return null;
  const s = raw.trim();
  if (!s) return null;
  const i = s.indexOf(':');
  return i > 0 && i < s.length - 1 ? s.slice(i + 1) : s;
}

export async function collectCodebuddyLog(store, { tool, path, fileId, offset }) {
  let inserted = 0;
  // 会话取自 conversation_id（日志里每行都带），拿不到就用文件名
  const { newOffset } = await readLinesFrom(path, offset, (line) => {
    // 廉价预过滤：绝大多行是普通 info/debug，只有统计行有 qua.end
    if (!line.includes('qua.end:')) return;
    const start = line.indexOf('{', line.indexOf('qua.end:'));
    if (start < 0) return;
    let d;
    try { d = JSON.parse(line.slice(start)); } catch { return; }

    const mid = d.message_id;
    if (!mid) return; // 没有稳定 id 就无法防重复，跳过而不是冒双计风险
    const total = Number(d.total_tokens) || 0;
    if (total <= 0) return;

    const prompt = Number(d.prompt_tokens) || 0;
    const completion = Number(d.completion_tokens) || 0;
    // 时间只在行首的 `[2026/11/23 19:08:01.250]` 里，JSON 体内没有
    const m = line.match(/^\[(\d{4})\/(\d{2})\/(\d{2}) (\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?\]/);
    let ts = 0;
    if (m) {
      ts = new Date(
        Number(m[1]), Number(m[2]) - 1, Number(m[3]),
        Number(m[4]), Number(m[5]), Number(m[6]), Number((m[7] || '0').padEnd(3, '0'))
      ).getTime();
    }
    if (!ts) return;

    inserted += store.insertEvent({
      ts,
      tool,
      model: normalizeModel(modelOf(d.model)),
      session_id: d.conversation_id || basename(path, '.log'),
      project: 'CodeBuddy',
      input_tokens: prompt,
      // 日志不暴露缓存明细，不猜
      cached_input: 0,
      cache_write: 0,
      output_tokens: completion,
      reasoning_tokens: 0,
      total_tokens: total,
      dedup_key: `codebuddy:${mid}`,
    });
  });

  return { newOffset, inserted };
}

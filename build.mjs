#!/usr/bin/env node
/**
 * TokenWatcher 单文件 Windows exe 构建脚本
 *
 * 链路：token-watcher (ESM 源) → 打补丁 → esbuild CJS bundle → Node SEA → postject 注入 → 单 exe
 *
 * 用法：
 *   node build.mjs [源目录]
 *   node build.mjs E:/npm-global/node_modules/token-watcher
 *
 * 产物：dist/TokenWatcher.exe（内嵌 web/ + echarts + zstd.exe，无外部依赖）
 *
 * 设计要点（为什么这样改）：
 * 1. SEA 的 main 只吃 CommonJS（Node 22 实测），故 esbuild 必须 --format=cjs。
 * 2. bin/tokenwatcher.js 有顶层 await，CJS 不支持 → 整段 CLI 分发逻辑包进 async main()。
 * 3. import.meta.dirname 在 bundle+SEA 下失效 → 改用 process.execPath 推导。
 * 4. 静态资源不逐请求读 SEA asset（避免 MIME/流式复杂度），改为首次启动释放到
 *    %LOCALAPPDATA%\TokenWatcher\runtime\<version>\，WEB_DIR 指过去即可，服务端零改动。
 */
import { build as esbuildBuild } from 'esbuild';
import { inject } from 'postject';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync,
  rmSync, statSync, writeFileSync,
} from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { npmGlobalRoot, seaAssetPath } from './build-utils.mjs';

const ROOT = dirname(fileURLToPath(import.meta.url));
const BUILD = join(ROOT, '.build');
const DIST = join(ROOT, 'dist');
const EXE_NAME = process.platform === 'win32' ? 'TokenWatcher.exe' : 'token-watcher';
const FUSE = 'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2';

const log = (m) => console.log(m);

/* ------------------------------------------------------------------ 源定位 */

function findSource() {
  if (process.argv[2]) {
    const p = resolve(process.argv[2]);
    if (!existsSync(join(p, 'package.json'))) throw new Error(`源目录无效（缺 package.json）：${p}`);
    return p;
  }
  try {
    // 免 shell：参数数组传参，不经 cmd.exe 解析（避免命令注入面）。
    const globalRoot = npmGlobalRoot();
    const p = join(globalRoot, 'token-watcher');
    if (existsSync(join(p, 'package.json'))) return p;
  } catch { /* 落到抛错 */ }
  throw new Error('未找到 token-watcher：请把源目录作为第 1 个参数传入');
}

function findZstd() {
  // Linux（信创）: 常见系统路径 + PATH 探测；Windows: TW_ZSTD / 用户 bin
  if (process.platform !== 'win32') {
    const cands = [process.env.TW_ZSTD, '/usr/bin/zstd', '/bin/zstd', '/usr/local/bin/zstd'].filter(Boolean);
    return cands.find((p) => existsSync(p)) || null;
  }
  const cands = [
    process.env.TW_ZSTD,
    process.env.USERPROFILE ? join(process.env.USERPROFILE, '.workbuddy', 'bin', 'zstd.exe') : null,
  ].filter(Boolean);
  return cands.find((p) => existsSync(p)) || null;
}

function walk(dir, base = dir) {
  const out = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, e.name);
    if (e.isDirectory()) out.push(...walk(full, base));
    else out.push(relative(base, full).split('\\').join('/'));
  }
  return out.sort();
}

/* -------------------------------------------------------------- 补丁工具 */

function patch(file, pairs) {
  const p = join(BUILD, file);
  let s = readFileSync(p, 'utf8');
  for (const [from, to, label] of pairs) {
    if (!s.includes(from)) throw new Error(`[patch] 锚点缺失 → ${file} :: ${label || from.slice(0, 70)}`);
    s = s.split(from).join(to);
  }
  writeFileSync(p, s);
  log(`  ✓ ${file}`);
}

/* ------------------------------------------------------------- 主构建流程 */

const SRC = findSource();
// 分发版本以本仓 package.json 为权威源（本仓 = 打包与托盘封装层）；
// 上游 token-watcher 的版本只作为「引擎版本」另行打印，避免两者混淆。
const VERSION = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).version;
const ENGINE_VERSION = JSON.parse(readFileSync(join(SRC, 'package.json'), 'utf8')).version;
const ZSTD = findZstd();

log(`\n=== TokenWatcher 单文件构建 ===`);
log(`源      : ${SRC}`);
log(`版本    : v${VERSION}（本仓分发版本）`);
log(`引擎    : token-watcher v${ENGINE_VERSION}`);
log(`Node    : ${process.version} (${process.execPath})`);
log(`zstd    : ${ZSTD || '未找到 → dsh 源将降级'}`);
log(`输出    : ${join(DIST, EXE_NAME)}\n`);

// 0. 清理 + 复制源
rmSync(BUILD, { recursive: true, force: true });
mkdirSync(BUILD, { recursive: true });
mkdirSync(DIST, { recursive: true });
for (const d of ['src', 'bin', 'web']) {
  cpSync(join(SRC, d), join(BUILD, d), { recursive: true });
}
copyFileSync(join(SRC, 'package.json'), join(BUILD, 'package.json'));
log('[1/7] 复制源完成');

// 1. 组装 assets 目录（web + echarts + zstd）
const ASSETS = join(BUILD, 'assets');
cpSync(join(BUILD, 'web'), join(ASSETS, 'web'), { recursive: true });

// echarts：优先从源包的依赖树解析（全局安装时被提升到顶层 node_modules）
function findEcharts() {
  const cands = [
    join(dirname(SRC), 'echarts', 'dist', 'echarts.min.js'),
    join(SRC, 'node_modules', 'echarts', 'dist', 'echarts.min.js'),
  ];
  return cands.find((p) => existsSync(p)) || null;
}
const echartsPath = findEcharts();
if (!echartsPath) throw new Error('找不到 echarts.min.js，无法内嵌图表库');
mkdirSync(join(ASSETS, 'web', 'vendor'), { recursive: true });
copyFileSync(echartsPath, join(ASSETS, 'web', 'vendor', 'echarts.min.js'));

let zstdBundled = false;
if (ZSTD) {
  mkdirSync(join(ASSETS, 'bin'), { recursive: true });
  copyFileSync(ZSTD, join(ASSETS, 'bin', process.platform === 'win32' ? 'zstd.exe' : 'zstd'));
  zstdBundled = true;
}
const webFiles = walk(join(ASSETS, 'web'));
log(`[2/7] assets 就绪：web ${webFiles.length} 文件 + echarts${zstdBundled ? ' + zstd' : ''}`);

// 2. 打补丁
log('[3/7] 打补丁');

// 2.1 config.js 头部：注入运行时资源释放
const CONFIG_HEADER = `import __twSea from 'node:sea';
import { mkdirSync as __twMkdir, writeFileSync as __twWrite, existsSync as __twExists } from 'node:fs';
import { dirname as __twDirname, join as __twJoin } from 'node:path';

const __TW_VERSION = '${VERSION}';
const __TW_WEB_FILES = ${JSON.stringify(webFiles)};

function ensureRuntimeAssets() {
  try { if (!__twSea.isSea()) return null; } catch { return null; }
  const base = process.env.LOCALAPPDATA || process.env.XDG_DATA_HOME || process.env.HOME || '.';
  const root = __twJoin(base, 'TokenWatcher', 'runtime', __TW_VERSION);
  const zstdBin = __twJoin(root, 'bin', process.platform === 'win32' ? 'zstd.exe' : 'zstd');
  if (__twExists(__twJoin(root, '.ready'))) {
    if (__twExists(zstdBin)) process.env.TW_ZSTD_BIN = zstdBin;
    return root;
  }
  for (const rel of __TW_WEB_FILES) {
    const dest = __twJoin(root, 'web', rel);
    __twMkdir(__twDirname(dest), { recursive: true });
    __twWrite(dest, Buffer.from(__twSea.getAsset('assets/web/' + rel)));
  }
  try {
    __twMkdir(__twDirname(zstdBin), { recursive: true });
    // mode 只在 POSIX 有意义；Windows 上写 0o755 是无效位，去掉避免误导。
    __twWrite(zstdBin, Buffer.from(__twSea.getAsset('assets/bin/zstd')), process.platform === 'win32' ? undefined : { mode: 0o755 });
    process.env.TW_ZSTD_BIN = zstdBin;
  } catch { /* 未内嵌 zstd：dsh 源自动降级 */ }
  __twWrite(__twJoin(root, '.ready'), __TW_VERSION);
  return root;
}

const __TW_RUNTIME = ensureRuntimeAssets();

`;
const cfgPath = join(BUILD, 'src/config.js');
writeFileSync(cfgPath, CONFIG_HEADER + readFileSync(cfgPath, 'utf8'));

patch('src/config.js', [
  [
    `export const WEB_DIR = join(import.meta.dirname, '..', 'web');`,
    `export const WEB_DIR = __TW_RUNTIME ? join(__TW_RUNTIME, 'web') : join(import.meta.dirname, '..', 'web');`,
    'WEB_DIR',
  ],
  [
    `  try {\n    return createRequire(import.meta.url).resolve('echarts/dist/echarts.min.js');`,
    `  if (__TW_RUNTIME) return join(__TW_RUNTIME, 'web', 'vendor', 'echarts.min.js');\n  try {\n    return createRequire(import.meta.url).resolve('echarts/dist/echarts.min.js');`,
    'ECHARTS_PATH',
  ],
]);

// 2.2 zstd 查找路径：优先用内嵌释放出来的 zstd
//
// 上游 v1.9.8 把 ZSTD_BINS 从 collectors/dsh.js 挪到了 src/zstd.js，
// 老锚点（dsh.js）已失效。这里对两处都尝试，命中任一即可 —— 既兼容 v1.9.8
// 及以后（zstd.js），也兼容更早把常量放在 dsh.js 里的版本。
{
  const zstdOld = `const ZSTD_BINS = ['zstd', '/opt/homebrew/bin/zstd', '/usr/local/bin/zstd', '/usr/bin/zstd'];`;
  const zstdNew = `const ZSTD_BINS = [process.env.TW_ZSTD_BIN, 'zstd', '/opt/homebrew/bin/zstd', '/usr/local/bin/zstd', '/usr/bin/zstd'].filter(Boolean);`;
  const zstdTargets = ['src/zstd.js', 'src/collectors/dsh.js'];
  const hit = zstdTargets.find((f) => readFileSync(join(BUILD, f), 'utf8').includes(zstdOld));
  if (!hit) throw new Error(`[patch] 锚点缺失 → ZSTD_BINS（已查 ${zstdTargets.join(' / ')}）`);
  patch(hit, [[zstdOld, zstdNew, 'ZSTD_BINS']]);
}

// 2.3 macOS 菜单栏/自启：import.meta.dirname 失效，改由 execPath 推导
patch('src/agent.js', [
  [`join(import.meta.dirname, '..', 'bin', 'tokenwatcher.js')`, `join(process.execPath, '..', 'tokenwatcher.js')`, 'agent entryScript'],
]);
patch('src/bar.js', [
  [`join(import.meta.dirname, '..', 'bin', 'token-watcher.app')`, `join(process.execPath, '..', 'token-watcher.app')`, 'bar appPath'],
]);

// 2.3b MiniMax Code（mcode）采集器 —— 本仓增强，上游 v1.9.8 无此源
//
// mcode 是 MiniMax Agent 桌面端（Electron），opencode 风格的会话存储：
//   <ws>/.minimax/v2/sessions/YYYY/MM/DD/<HH-MM-SS-mmm-session_xxx>/messages.jsonl
// 数据根**不在 HOME**，而在启动时的工作区，故用多候选根 + TOKENTRACKER_MINIMAX_HOMES
// （与 TokenTracker 共用同一环境变量，避免两套约定）。
//
// 做法：collector 作为独立文件拷进来（不 patch 上游 collector），config/scanner/theme
// 用锚点插入。任一处锚点失配即整体报错退出 —— 宁可构建失败，不要静默漏采。
copyFileSync(join(ROOT, 'patches', 'minimax.js'), join(BUILD, 'src/collectors/minimax.js'));
log('  ✓ src/collectors/minimax.js（本仓新增）');

// config.js: import 补 path 工具 + 数据根解析函数
patch('src/config.js', [
  [
    `import { join } from 'node:path';`,
    `import { join, normalize, isAbsolute, delimiter } from 'node:path';`,
    'config path imports',
  ],
  [
    `export const HOME = homedir();`,
    `export const HOME = homedir();

/**
 * MiniMax Code 的数据根候选列表。
 *
 * 与 WorkBuddy 不同，mcode 把会话写在**启动时的工作区**下（\`<ws>/.minimax\`），
 * 而不是 HOME。\`~/.minimax\` 经常只是残骸（v2/sessions 不存在、sqlite 全是空表），
 * 真数据在 workspace 里。故给出「HOME + 常见工作区」多候选，不存在的根枚举时自然跳过。
 *
 * 额外根：TOKENTRACKER_MINIMAX_HOMES（与 TokenTracker 共用，path.delimiter 分隔）。
 * 归一化后再去重（Windows 上 \`C://a//b\` 与 \`C:/a/b\` 是同一个根）。
 */
function minimaxRoots(home) {
  const roots = [];
  const seen = new Set();
  const push = (raw) => {
    if (typeof raw !== 'string' || !raw.trim()) return;
    let p = raw.trim().replace(/^~(?=$|[\\/])/, home);
    p = p.replace(/\$\{?(\w+)\}?/g, (m, k) => process.env[k] ?? m);
    if (!p) return;
    p = normalize(p);
    if (!isAbsolute(p)) return;
    const key = process.platform === 'win32' ? p.toLowerCase() : p;
    if (seen.has(key)) return;
    seen.add(key);
    roots.push(join(p, 'v2', 'sessions'));
  };
  const fromEnv = process.env.TOKENTRACKER_MINIMAX_HOMES;
  if (fromEnv) for (const part of fromEnv.split(delimiter)) push(part);
  push(join(home, '.minimax'));
  push(join(home, 'MiniMax-workspace', '.minimax'));
  return roots;
}`,
    'minimaxRoots',
  ],
  [
    `    watchRecursive: false, // ~/.hermes 顶层含 venv/缓存等数 GB 内容，只监听直接子项（-wal 在内）
  },
];`,
    `    watchRecursive: false, // ~/.hermes 顶层含 venv/缓存等数 GB 内容，只监听直接子项（-wal 在内）
  },
  {
    tool: 'minimax-code',
    label: 'MiniMax Code',
    // 每行 { message_id, turn_id, message: { role, model, usage:{input,output,cacheRead,
    // cacheWrite,totalTokens}, timestamp } }，实测 totalTokens == 四项之和 2124/2124。
    roots: minimaxRoots(HOME),
    kind: 'jsonl',
    collector: 'minimax',
    version: 1,
    // 会话目录里还有 llm-call.json 与工具输出的 *.readable.v1.jsonl / *.txt，
    // 全量 *.jsonl 会把工具输出当会话解析 —— 只认 messages.jsonl
    match: (name) => name === 'messages.jsonl',
    subscription: false,
  },
];`,
    'SOURCES minimax-code',
  ],
]);

// scanner.js: 注册 collector
patch('src/scanner.js', [
  [
    `import { collectHermesDb } from './collectors/hermes.js';`,
    `import { collectHermesDb } from './collectors/hermes.js';
import { collectMinimaxFile } from './collectors/minimax.js';`,
    'scanner import',
  ],
  [
    `  hermes: collectHermesDb,`,
    `  minimax: async (store, args) => ({ ...(await collectMinimaxFile(store, args)), state: { _v: args.version } }), // 快照式：按 message_id 去重，无跨轮状态
  hermes: collectHermesDb,`,
    'COLLECTORS minimax',
  ],
]);

// theme.js: 品牌色与标签（面板上不能出现无色无名的堆叠段）
patch('web/lib/theme.js', [
  [
    `  'hermes': '#d946ef',`,
    `  'hermes': '#d946ef',
  // minimax-code(#d90429 深红)：MiniMax 品牌红系。对加入后全集 17 色复算 CIEDE2000
  // （含 protan/deutan 模拟）：正常视觉最差配对仍是 cursor/zcode ΔE 8.88（未拉低）；
  // 色盲最差配对仍是既有 doubao/hermes（protan 1.47，非本色引入）。
  // 本色最近邻 claude-code ΔE 19.17（色盲 7.15），辨识度余量充足。
  'minimax-code': '#d90429',`,
    'TOOL_COLORS minimax',
  ],
  [
    `  'hermes': 'Hermes',`,
    `  'hermes': 'Hermes',
  'minimax-code': 'MiniMax Code',`,
    'TOOL_LABEL minimax',
  ],
]);

// 2.3b2 补齐 TokenTracker 独有的三个渠道：trae / omp / codebuddy
//
// 背景：TW 与 TT 的渠道集不完全重合。TW 有 pi、TT 没有；TT 有 trae/omp/codebuddy/hermes，
// TW 原来只有 hermes 槽位（本机 ~/.hermes/state.db 不存在 → 长期 empty）。
// 本节把缺的三个补齐，使 TW 单面板覆盖全渠道。
//
// 三个源的数据形态差异很大，各自单独一个 collector 文件：
//   trae      — SQLCipher 加密的 SQLite，需按页解密才能读（见 patches/trae.js 注释）
//   omp       — 与 mcode 同构的 jsonl，直接复用读取逻辑
//   codebuddy — 数据在 CLI 日志的 `qua.end:` 行里，不是 jsonl
for (const f of ['trae.js', 'omp.js', 'codebuddy.js']) {
  copyFileSync(join(ROOT, 'patches', f), join(BUILD, 'src/collectors', f));
}
log('  ✓ src/collectors/{trae,omp,codebuddy}.js（本仓新增）');

patch('src/config.js', [
  // trae 的库路径要在 config 里解析（多平台候选），故把路径函数也搬进来
  [
    `import { join, normalize, isAbsolute, delimiter } from 'node:path';`,
    `import { join, normalize, isAbsolute, delimiter } from 'node:path';
import { traeDbPaths } from './collectors/trae.js';`,
    'config trae import',
  ],
  [
    `    subscription: false,
  },
];`,
    `    subscription: false,
  },
  {
    tool: 'trae',
    label: 'Trae',
    // 库是 SQLCipher 4 加密的 SQLite（204 MB / 解密约 2.3 s），用量埋在
    // chat_turn.context->'$.token_usage'。解密由 collector 负责，这里只给路径。
    roots: traeDbPaths(HOME),
    kind: 'sqlite',
    collector: 'trae',
    version: 1,
    subscription: false,
  },
  {
    tool: 'omp',
    label: 'OMP',
    // 与 mcode 同构：每行 message.usage{input,output,cacheRead,cacheWrite,totalTokens}。
    // 只认 agent/sessions 下的 *.jsonl —— agent/custom-session-files/ 是单文件无后缀，
    // 不是逐行 JSON，误当会话解析会产出一堆 null。
    roots: [join(HOME, '.omp', 'agent', 'sessions')],
    kind: 'jsonl',
    collector: 'omp',
    version: 1,
    subscription: false,
  },
  {
    tool: 'codebuddy',
    label: 'CodeBuddy',
    // 真实用量只在 CLI 日志的 \`qua.end:\` 统计行里（projects/*.jsonl 现代版本基本是空文件）
    roots: [join(HOME, '.codebuddy', 'logs')],
    kind: 'jsonl',
    collector: 'codebuddy',
    version: 1,
    // 目录下还有 memwatch/*.log 等噪音日志，只认 cli__ 前缀的会话日志
    match: (name) => name.startsWith('cli__') && name.endsWith('.log'),
    subscription: false,
  },
];`,
    'SOURCES trae/omp/codebuddy',
  ],
]);

patch('src/scanner.js', [
  [
    `import { collectMinimaxFile } from './collectors/minimax.js';`,
    `import { collectMinimaxFile } from './collectors/minimax.js';
import { collectTraeDb } from './collectors/trae.js';
import { collectOmpFile } from './collectors/omp.js';
import { collectCodebuddyLog } from './collectors/codebuddy.js';`,
    'scanner import 3',
  ],
  [
    `  minimax: async (store, args) => ({ ...(await collectMinimaxFile(store, args)), state: { _v: args.version } }),`,
    `  minimax: async (store, args) => ({ ...(await collectMinimaxFile(store, args)), state: { _v: args.version } }),
  // trae 自带 state：库 (size,mtimeMs) 缓存，204MB 解密不能每轮重跑
  trae: collectTraeDb,
  omp: async (store, args) => ({ ...(await collectOmpFile(store, args)), state: { _v: args.version } }),
  codebuddy: async (store, args) => ({ ...(await collectCodebuddyLog(store, args)), state: { _v: args.version } }),`,
    'COLLECTORS 3',
  ],
]);

patch('web/lib/theme.js', [
  [
    `  'minimax-code': '#d90429',`,
    `  'minimax-code': '#d90429',
  // trae(#0f0fbd) / omp(#893d8f) / codebuddy(#3d8f7e)：三色一起过 CIEDE2000 全集校验
  // （scripts/validate_palette.mjs，含 protan/deutan 模拟）。加入后 20 色的最差配对与
  // 加入前 17 色完全相同（normal zcode/cursor 8.88、protan doubao/hermes 1.47、
  // deutan ccmr/hermes 2.93），即三色未制造新的短板。各自最近邻 ΔE ≥19.1。
  'trae': '#0f0fbd',
  'omp': '#893d8f',
  'codebuddy': '#3d8f7e',`,
    'TOOL_COLORS 3',
  ],
  [
    `  'minimax-code': 'MiniMax Code',`,
    `  'minimax-code': 'MiniMax Code',
  'trae': 'Trae',
  'omp': 'OMP',
  'codebuddy': 'CodeBuddy',`,
    'TOOL_LABEL 3',
  ],
]);

// 2.3b3 修 hermes 库路径：Windows 上 state.db 在 %LOCALAPPDATA%\hermes，不在 ~/.hermes
patch('src/config.js', [
  [
    `  push(join(home, 'MiniMax-workspace', '.minimax'));
  return roots;
}`,
    `  push(join(home, 'MiniMax-workspace', '.minimax'));
  return roots;
}

/**
 * Hermes Agent 状态库候选路径。
 *
 * 上游（Nous Research）在 **Windows 上把 state.db 放在 %LOCALAPPDATA%\\hermes\\**，
 * 不是 ~/.hermes/state.db —— 后者通常只剩 mnemosyne/ 等子目录，没有库文件。
 * 旧版只认 ~/.hermes，导致本机 21MB 的真实用量库一直采不到（TT 同库采到 1742 万 token）。
 * 顺序：显式 env > 平台原生数据目录 > ~/.hermes（Linux/macOS 与旧版布局）。
 * 不存在的候选由 enumerate() 的 stat 自然跳过，无需预判。
 */
function hermesDbPaths(home, env = process.env) {
  const out = [];
  const seen = new Set();
  const push = (raw) => {
    if (typeof raw !== 'string' || !raw.trim()) return;
    const p = normalize(raw.trim().replace(/^~(?=$|[\\/])/, home));
    if (!isAbsolute(p)) return;
    const key = process.platform === 'win32' ? p.toLowerCase() : p;
    if (seen.has(key)) return;
    seen.add(key);
    out.push(p);
  };
  push(env.TOKENTRACKER_HERMES_DB);
  if (process.platform === 'win32') {
    push(join(env.LOCALAPPDATA || join(home, 'AppData', 'Local'), 'hermes', 'state.db'));
  } else if (process.platform === 'darwin') {
    push(join(home, 'Library', 'Application Support', 'hermes', 'state.db'));
  } else {
    push(join(env.XDG_STATE_HOME || join(home, '.local', 'state'), 'hermes', 'state.db'));
  }
  // 旧布局兜底；Windows 上前一条命中后此条多半不存在，stat 会跳过
  push(join(home, '.hermes', 'state.db'));
  return out;
}`,
    'hermesDbPaths',
  ],
  [
    `    roots: [join(HOME, '.hermes/state.db')],`,
    `    roots: hermesDbPaths(HOME),`,
    'hermes roots',
  ],
]);

// 2.3c 把 patch 过的 web 重新同步进 assets
//
// 时序坑：assets 在 [2/7] 就从 BUILD/web 拷好了，而 patch 在 [3/7] 才跑 ——
// 前端文件（theme.js 等）被 patch 后若不同步回去，SEA 内嵌的仍是 patch 前快照，
// 表现为「后端采了新渠道、面板上却没有」「品牌色不生效」。
// 只 patch 后端 JS 时不会暴露这个坑（后端不进 assets），第一次 patch 前端就踩到。
cpSync(join(BUILD, 'web'), join(ASSETS, 'web'), { recursive: true });
log('  ✓ assets/web 已同步 patch 后的前端文件');

// 2.4 CLI：版本硬编码 + 顶层 await 收进 async main
const binPath = join(BUILD, 'bin/tokenwatcher.js');let binSrc = readFileSync(binPath, 'utf8');
const verAnchor = `const VERSION = JSON.parse(readFileSync(join(import.meta.dirname, '..', 'package.json'), 'utf8')).version;`;
if (!binSrc.includes(verAnchor)) throw new Error('[patch] 锚点缺失 → bin VERSION');
binSrc = binSrc.replace(verAnchor, `const VERSION = '${VERSION}';`);

const mainAnchor = 'if (opts.version)';
if (!binSrc.includes(mainAnchor)) throw new Error('[patch] 锚点缺失 → bin main');
const lines = binSrc.split('\n');
const mainIdx = lines.findIndex((l) => l.startsWith(mainAnchor));
lines.splice(mainIdx, 0, 'async function main() {');
lines.push('}', 'main().catch((e) => { console.error(e?.stack ?? e); process.exit(1); });');
writeFileSync(binPath, lines.join('\n'));
log('  ✓ bin/tokenwatcher.js');

// 3. esbuild 打包（必须 CJS：SEA main 只支持 CommonJS）
log('[4/7] esbuild 打包');
const bundleOut = join(BUILD, 'app.cjs');
await esbuildBuild({
  entryPoints: [join(BUILD, 'bin/tokenwatcher.js')],
  outfile: bundleOut,
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node22',
  external: ['node:*'],
  logLevel: 'warning',
  banner: {
    // SEA 下 process.argv[0] 已是 exe 自身；CJS 顶层无 import.meta，保持干净
    js: '/* TokenWatcher standalone build — bundled from token-watcher (MIT, luwill) */',
  },
});
log(`  ✓ app.cjs ${(statSync(bundleOut).size / 1024).toFixed(0)} KB`);

// 4. SEA blob（含 assets）
log('[5/7] 生成 SEA blob');
const seaAssets = {};
// SEA asset 的 key 必须是正斜杠（Node SEA 约定），本地路径按平台规则拼接。
for (const rel of webFiles) seaAssets[`assets/web/${rel}`] = seaAssetPath(ASSETS, rel);
if (zstdBundled) seaAssets['assets/bin/zstd'] = join(ASSETS, 'bin', process.platform === 'win32' ? 'zstd.exe' : 'zstd');

const seaConfigPath = join(BUILD, 'sea-config.json');
const blobPath = join(BUILD, 'sea.blob');
writeFileSync(seaConfigPath, JSON.stringify({
  main: bundleOut,
  output: blobPath,
  disableExperimentalSEAWarning: true,
  assets: seaAssets,
}, null, 2));

execFileSync(process.execPath, ['--experimental-sea-config', seaConfigPath], { stdio: 'inherit' });
log(`  ✓ sea.blob ${(statSync(blobPath).size / 1048576).toFixed(1)} MB`);

// 5. 注入生成单 exe
log('[6/7] postject 注入');
const outExe = join(DIST, EXE_NAME);
copyFileSync(process.execPath, outExe);
await inject(outExe, 'NODE_SEA_BLOB', readFileSync(blobPath), { sentinelFuse: FUSE });
log('  ✓ 注入完成（原 Node 签名失效属正常，企业分发需自行重签）');

// 6. 编译托盘宿主（Rust，零第三方依赖）
log('[7/7] 编译托盘宿主');
const trayDir = join(ROOT, 'tray');
const trayBuilt = join(trayDir, 'target', 'release', process.platform === 'win32' ? 'TokenWatcherTray.exe' : 'TokenWatcherTray');
const traySkip = process.platform !== 'win32'; // Linux 托盘由 CI 单独 cargo build（守护模式无 icon 依赖）
let trayOk = false;
if (traySkip) {
  log('  ! Linux 平台跳过托盘编译（CI 独立构建守护模式托盘）');
} else if (existsSync(join(trayDir, 'Cargo.toml')) && existsSync(join(trayDir, 'icon.ico'))) {
  try {
    execFileSync('cargo', ['build', '--release', '--manifest-path', join(trayDir, 'Cargo.toml')], {
      stdio: 'inherit',
      cwd: trayDir,
    });
    copyFileSync(trayBuilt, join(DIST, process.platform === 'win32' ? 'TokenWatcherTray.exe' : 'TokenWatcherTray'));
    trayOk = true;
    log('  ✓ TokenWatcherTray');
  } catch (e) {
    log(`  ! 托盘编译失败，已跳过：${e.message.split('\n')[0]}`);
  }
} else {
  log('  ! 跳过托盘：缺 tray/Cargo.toml 或 tray/icon.ico');
}

// 7. 报告
const size = statSync(outExe).size;
const sha = createHash('sha256').update(readFileSync(outExe)).digest('hex');
const traySize = trayOk ? statSync(join(DIST, process.platform === 'win32' ? 'TokenWatcherTray.exe' : 'TokenWatcherTray')).size : 0;
log(`\n=== 产物 ===`);
log(`主程序  : ${outExe}`);
log(`大小    : ${(size / 1048576).toFixed(1)} MB (${size} B)`);
log(`sha256  : ${sha}`);
log(`内嵌    : web ${webFiles.length} 文件 / echarts / ${zstdBundled ? 'zstd' : '无 zstd'}`);
if (trayOk) {
  log(`托盘    : ${join(DIST, 'TokenWatcherTray.exe')} (${(traySize / 1024).toFixed(0)} KB)`);
}
log(`\n验证：`);
log(`  "${outExe}" --version`);
log(`  "${outExe}" today --light`);
log(`  "${join(DIST, 'TokenWatcherTray.exe')}"            # 静默起服务 + 托盘`);
log(`  "${join(DIST, 'TokenWatcherTray.exe')}" --set-autostart on`);

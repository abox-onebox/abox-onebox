/**
 * 通知呈现协议（NoticePayload）· L1 的基石
 *
 * ## 为什么要有这一层
 *
 * 企微里收到的消息「杂乱、LOW」不是文笔问题，是**没有协议**：
 * 现场通知用 `**加粗**` + `> 引用`、异常用 `> 标签：值`、助手回复用 `·` 连接，
 * 同一件事三种长相，改一处不管其余。本模块规定：**所有消息源只产出这个结构，
 * 不再自己拼字符串**；渲染层按通道把它降级成 markdown 或 textcard。
 *
 * ## 硬边界（决定了 L1 的天花板）
 *
 * - 应用卡片 `textcard.description` **不支持 markdown**，只能换行 → 渲染器输出纯文本；
 * - 群机器人通道**只支持 markdown**，不支持卡片 → 同结构降级为行内链接；
 * - 所以 L1 给的是「控制台式整齐清晰」（状态前置 + 字段对齐 + 单一动作），
 *   不是原生富卡片——那是 L3 的 `template_card`，本层不碰。
 *
 * ## 四条铁律
 *
 * 1. **状态前置**：第一行就让人知道成功 / 警告 / 异常（tone → 前缀符号）；
 * 2. **字段对齐**：`标签 · 值`，用 `·` 不用空格（markdown 客户端会折叠连续空格）；
 * 3. **单一动作**：操作指引收敛成一个 `action`，不写进正文；
 * 4. **白名单**：字段由调用方显式给，且 build 时过滤空值 + 按 UTF-8 字节裁剪，
 *    绝不把 `passwordHash` 这类原值 dump 出去。
 *
 * ⚠️ 本文件是**纯函数层**：零 I/O、零注入、不碰任何业务表、不发起网络请求。
 *    失败策略一律降级（非法 tone → info、超长字段 → 裁剪、空字段 → 省略），
 *    **绝不抛给调用方**——通知是次要事实，不能因为它把业务动作带崩。
 */

/** 状态：决定前缀符号与语义色（渲染层据此选符号，不靠颜色也要能分辨） */
export type NoticeTone = 'success' | 'info' | 'warning' | 'danger';

/** 一个对齐字段（值已由调用方格式化：金额/时间/份数，本层不再解释） */
export interface NoticeField {
  label: string;
  value: string;
}

/** 唯一的动作（收敛成一个按钮 / 群内行内链接），不再塞进正文 */
export interface NoticeAction {
  /** 完整动作文案，用于 markdown 行内链接（可 >4 字，如「复制团长群文案到客户群」） */
  label: string;
  /** 卡片按钮短文案（企微 btntxt ≤4 汉字）；省略则回落「去处理」 */
  btnLabel?: string;
  url: string;
}

/** 消息呈现协议的规范结构 */
export interface NoticePayload {
  /** 状态：决定前缀符号 */
  tone: NoticeTone;
  /** 机器标识（如 `delivery.arrived`），供 L2 注册模板；L1 只透传，不消费 */
  kind: string;
  /** 主标题，含对象标识（楼栋 / 场景） */
  title: string;
  /** 单号（可选），等宽展示；没有就省略该行，绝不补 0 */
  code?: string;
  /** 关键字段，已格式化；空值由 build 过滤 */
  fields: NoticeField[];
  /** 次要说明；**不再塞操作指引** */
  note?: string;
  /** 唯一动作 */
  action?: NoticeAction;
}

/** 渲染通道：应用 markdown / 应用 textcard / 群 markdown */
export type NoticeChannel = 'app-markdown' | 'app-card' | 'group-markdown';

/** 状态 → 前缀符号（不用 emoji：企微不同端字体渲染不一致，方括号最稳） */
const TONE_PREFIX: Record<NoticeTone, string> = {
  success: '[完成]',
  info: '[通知]',
  warning: '[注意]',
  danger: '[异常]',
};

/** 助手回复的语义前缀：查询 / 办妥。与推送共享「方括号 + 分隔线」视觉语言 */
const ASSISTANT_PREFIX: Record<'query' | 'done', string> = {
  query: '[查询]',
  done: '[完成]',
};

/** 分隔线：推送链与助手链共用同一条，保证两类消息看起来是「一家人」 */
const SECTION_DIVIDER = '──────────';

const VALID_TONES: NoticeTone[] = ['success', 'info', 'warning', 'danger'];

/** 字段值字节上限：textcard description 总共 512 字节，单字段留 100 足够 */
const FIELD_VALUE_MAX_BYTES = 100;
/** 标题字节上限（企微 textcard title 上限 128，留余量） */
const TITLE_MAX_BYTES = 120;

/**
 * 按 UTF-8 字节裁剪且不切碎汉字
 *
 * 与 `wecom-token.service.ts` 的 `clipUtf8` 同语义，这里**自带一份**是为了保持
 * 协议层零依赖、可被纯函数单测直接引用（不牵连 token 服务的加密依赖）。
 * `TextDecoder(..., {stream:true})` 遇到被截断的多字节序列不会吐 `U+FFFD`。
 */
export function clipNoticeUtf8(s: string, maxBytes: number): string {
  const buf = Buffer.from(s, 'utf8');
  if (buf.length <= maxBytes) return s;
  return new TextDecoder('utf-8', { fatal: false }).decode(buf.subarray(0, maxBytes), {
    stream: true,
  });
}

function cleanText(v: unknown, maxBytes: number): string {
  if (typeof v !== 'string') return '';
  const trimmed = v.trim();
  return trimmed ? clipNoticeUtf8(trimmed, maxBytes) : '';
}

/**
 * 规范化协议数据：非法降级、空字段省略、超长裁剪。**纯函数、永不抛错**。
 *
 * - 非法 / 缺失 tone → `info`（宁可中性，不误报异常）；
 * - 空标题 → `'通知'`（绝不发一张没标题的消息）；
 * - 空字段（label 或 value 任一为空）→ 省略，不补 `0` / `无` 造假；
 * - code / note / action 缺失 → 不带该行。
 */
export function buildNotice(raw: NoticePayload): NoticePayload {
  const tone: NoticeTone = VALID_TONES.includes(raw?.tone) ? raw.tone : 'info';
  const fields = Array.isArray(raw?.fields)
    ? raw.fields
        .map((f) => ({
          label: cleanText(f?.label, 40),
          value: cleanText(f?.value, FIELD_VALUE_MAX_BYTES),
        }))
        .filter((f) => f.label && f.value)
    : [];

  const out: NoticePayload = {
    tone,
    kind: cleanText(raw?.kind, 60) || 'notice',
    title: cleanText(raw?.title, TITLE_MAX_BYTES) || '通知',
    fields,
  };
  const code = cleanText(raw?.code, 60);
  if (code) out.code = code;
  const note = cleanText(raw?.note, FIELD_VALUE_MAX_BYTES * 2);
  if (note) out.note = note;
  if (raw?.action) {
    const label = cleanText(raw.action.label, 60);
    const url = cleanText(raw.action.url, 500);
    // 动作必须 label + url 齐全；缺一个就整条省略，不发点了没反应的按钮
    if (label && url) {
      const btnLabel = cleanText(raw.action.btnLabel, 12); // 企微 btntxt ≤4 汉字
      out.action = btnLabel ? { label, btnLabel, url } : { label, url };
    }
  }
  return out;
}

/** 字段 → `标签 · 值` 逐行（用 · 不用空格，markdown 客户端会折叠空格） */
function fieldLines(fields: NoticeField[]): string {
  return fields.map((f) => `${f.label} · ${f.value}`).join('\n');
}

/**
 * 渲染状态前缀行：`[完成] 送达 · A 座`
 *
 * 第一行就是状态 + 对象标识，扫一眼即知轻重缓急——这是「科技感」的关键一跳。
 */
export function renderTitleLine(p: NoticePayload): string {
  return `${TONE_PREFIX[p.tone]} ${p.title}`;
}

/**
 * 应用 markdown 通道：状态 + 字段 + 单一动作
 *
 * 结构固定为「标题行 → 分隔线 → 字段 → 说明 → 动作」，是可扫读的控制台质感。
 * 群通道复用它，再在末尾拼行内链接（见 renderGroupMarkdown）。
 */
export function renderAppMarkdown(p: NoticePayload): string {
  const lines: string[] = [renderTitleLine(p), SECTION_DIVIDER];
  if (p.code) lines.push(`单号 · ${p.code}`);
  lines.push(fieldLines(p.fields));
  if (p.note) lines.push(p.note);
  if (p.action) lines.push(`[👉 ${p.action.label}](${p.action.url})`);
  return lines.filter((l) => l.length > 0).join('\n');
}

/**
 * 应用 textcard 通道：标题 + 纯文本描述 + 按钮
 *
 * `description` 不支持 markdown，所以这里输出的是**去掉所有标记**的纯文本字段表；
 * 动作收敛成 `btntxt`（≤4 汉字，企微限制），url 落在可信域名由通道层保证。
 */
export function renderAppCard(
  p: NoticePayload,
  url: string,
): {
  title: string;
  description: string;
  url: string;
  btntxt: string;
} {
  const descLines: string[] = [];
  if (p.code) descLines.push(`单号 · ${p.code}`);
  descLines.push(fieldLines(p.fields));
  if (p.note) descLines.push(p.note);
  const description = descLines.filter((l) => l.length > 0).join('\n');
  return {
    title: clipNoticeUtf8(renderTitleLine(p), 120),
    description: clipNoticeUtf8(description || p.title, 480),
    url,
    // btntxt 最多 4 汉字：优先用调用方给的短文案，否则回落「去处理」
    // （clipUtf8 在 sendCard 里还有一道 12 字节兜底）
    btntxt: p.action?.btnLabel ? clipNoticeUtf8(p.action.btnLabel, 12) : '去处理',
  };
}

/**
 * 群 markdown 通道：字段表 + 行内链接
 *
 * 群机器人没有按钮，动作只能降级成末尾的行内 markdown 链接——这是三条通道里
 * 唯一的动作差异，字段区与另外两条通道完全一致。
 */
export function renderGroupMarkdown(p: NoticePayload): string {
  const body = renderAppMarkdown(p);
  // 应用 markdown 已含行内链接（群通道同样能点），无需再拼一次
  return body;
}

/**
 * 统一渲染入口：一份 Payload → 三种通道文本
 *
 * 通道层（`DeliveryNotifyService.emitNotice`）按可用性选一个通道，本函数只负责
 * 「同一结构、三种降级」，不做通道选择、不发网络请求。
 */
export function renderNotice(
  p: NoticePayload,
  channel: NoticeChannel,
  url = '',
): string | ReturnType<typeof renderAppCard> {
  switch (channel) {
    case 'app-markdown':
      return renderAppMarkdown(p);
    case 'app-card':
      return renderAppCard(p, url);
    case 'group-markdown':
      return renderGroupMarkdown(p);
  }
}

// ============================================================ 助手回复链

/**
 * 助手回复的统一头部（批次 B · 保留语义、只加呈现层）
 *
 * ## 为什么不复用 NoticePayload / renderAppMarkdown
 *
 * 助手链是「人问一句、机器答一句」的**查询对话**，与推送通知有两点本质不同：
 *
 * 1. **没有状态语义**：查询不存在「成功/警告/异常」，套 `[完成]` 是误导；
 * 2. **正文有硬约束**：`summarizeData()` 的输出被 20+ 条断言钉死（字段业务顺序、
 *    取不到不补 0、statusText 优先、passwordHash 绝不外泄），且会喂给 AI 复述——
 *    **一个字都不能改**。
 *
 * 所以本函数只产出「徽标 + 场景 + 分隔线」这层壳，正文由调用方把 `summarizeData()`
 * 的原样输出拼在后面。视觉语言（方括号徽标 + 同一条分隔线）与推送链共享，
 * 让用户看到的机器人消息是「一家人」，但每条消息的语义分毫不动。
 *
 * @param scene 场景名（如 `displayName(item.entry)` 得到的「订单列表」）
 * @param kind  查询（只读）/ 办妥（写操作成功）；默认 query
 * @returns `[查询] 订单列表\n──────────`
 */
export function renderAssistantHeader(scene: string, kind: 'query' | 'done' = 'query'): string {
  // 非法 kind 降级到 query（宁可中性，不误报「办妥」）；空场景回落「操作」
  const prefix = kind === 'done' ? ASSISTANT_PREFIX.done : ASSISTANT_PREFIX.query;
  const clean = cleanText(scene, TITLE_MAX_BYTES) || '操作';
  return `${prefix} ${clean}\n${SECTION_DIVIDER}`;
}

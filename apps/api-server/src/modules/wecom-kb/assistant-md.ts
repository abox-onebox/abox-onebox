/**
 * 企微操作助手回复 → markdown 呈现层（纯函数，零依赖，永不抛错）
 *
 * ## 为什么存在
 * 助手正文由 `chat.reply()` 产出，是**纯文本**：`[查询] xxx` + 分隔线 +
 * `共 N 条` / `1. a · b · c` / `回1执行`。过去走 `sendText`（msgtype=text），
 * 所有视觉层次都是纯字符，看起来「挤成一坨」。本模块把同一份正文转成
 * markdown（应用消息支持 `##` / `**` / `>` / `<font color>`），获得真正的层次。
 *
 * ## ⛔⛔ 硬约束（这条模块能存在的前提）
 * 1. **不改语义**：只加 markdown 标记与换行，正文的每一个业务字段值、
 *    每一句提示关键词（「回 1 执行」「还需要」「取消」）都**原样保留**。
 *    `chat.reply()` 及其下游 `result-summary/result-directed` 一个字不动 ——
 *    那里有 20+ 条业务断言，且文本会喂给 AI 复述。
 * 2. **纯函数**：无 I/O、无状态、永不抛错。任何异常输入都原样透传，
 *    绝不让「呈现优化」把一条正常回复吞掉。
 * 3. **不造假**：识别不了的行一律原样输出，不改写、不补字、不删字。
 *
 * 企微应用 markdown 支持：标题 `#`~`######`、`**粗体**`、`> 引用`、行内
 * `<font color="info|comment|warning">`；**不支持表格**（本模块不产出表格）。
 */

/** markdown 行内颜色（企微应用消息三色，取自官方支持列表） */
const COLOR = {
  /** 查询类标题 —— 蓝 */
  query: 'info',
  /** 办妥类标题 —— 绿 */
  done: 'info',
  /** 合计/关键数字 —— 醒目 */
  key: 'warning',
  /** 提示/引导 —— 次要 */
  hint: 'comment',
} as const;

const DIVIDER_PURE = '──────────';
const PREFIX_QUERY = '[查询]';
const PREFIX_DONE = '[完成]';

function inline(text: string, color: string): string {
  return `<font color="${color}">${text}</font>`;
}

/** 是否「纯分隔线」行（可能带首尾空白） */
function isDivider(line: string): boolean {
  return line.trim() === DIVIDER_PURE;
}

/**
 * 列表行 `1. a · b · c` 的视觉增强（**保持单行**）。
 *
 * ⛔ 刻意**不拆行**：企微应用 markdown 对行首空格/缩进的渲染不稳定，
 *    拆行会散成顶格的行、反而刷屏；这批用户此前已明确否决过
 *    「一条订单从 1 行变 7 行」。只做两件低风险的事：
 *      ① 序号 + 首字段加粗，建立视觉锚点；
 *      ② 金额字段上醒目色。
 *    其余字段值一律**原样保留**，不改写、不补字、不删字。
 */
function enhanceRow(line: string): string {
  const m = /^(\d+)\.\s*(.+)$/.exec(line);
  if (!m) return line;
  const parts = m[2]
    .split(' · ')
    .map((p) => p.trim())
    .filter(Boolean);
  if (parts.length === 0) return line;
  const head = `**${m[1]}. ${parts[0]}**`;
  const rest = parts
    .slice(1)
    .map((p) => (/^[¥￥]?[\d,]+\.\d{2}$/.test(p) ? inline(p, COLOR.key) : p));
  return [head, ...rest].join(' · ');
}

/**
 * 主入口：把助手纯文本回复转成 markdown。
 *
 * @param reply `chat.reply()` 的原始返回值（可能是空串 / 任意文本）
 * @returns markdown 文本；任何情况下都不抛错、不吞字
 */
export function toAssistantMarkdown(reply: string): string {
  if (typeof reply !== 'string' || reply.length === 0) return '';

  let text: string;
  try {
    text = reply;
    const lines = text.split('\n');
    const out: string[] = [];

    for (const raw of lines) {
      const line = raw.trimEnd();

      // 1) 纯分隔线 → markdown 水平线（视觉分隔，语义不变）
      if (isDivider(line)) {
        out.push('---');
        continue;
      }

      // 2) 语义标题行：[查询] / [完成] xxx → markdown 二级标题 + 颜色
      if (line.startsWith(PREFIX_QUERY) || line.startsWith(PREFIX_DONE)) {
        const done = line.startsWith(PREFIX_DONE);
        const prefix = done ? PREFIX_DONE : PREFIX_QUERY;
        const scene = line.slice(prefix.length).trim();
        out.push(
          `## ${inline(prefix, done ? COLOR.done : COLOR.query)}${scene ? ' ' + scene : ''}`,
        );
        continue;
      }

      // 3) 合计行 → 加粗提示色（关键数字更醒目）
      if (line.startsWith('合计：')) {
        out.push(inline(`**${line}**`, COLOR.key));
        continue;
      }

      // 4) 列表行 → 锚点加粗 + 金额上色（保持单行，字段值全保留）
      if (/^\d+\.\s/.test(line)) {
        out.push(enhanceRow(line));
        continue;
      }

      // 5) 订单次行 → 引用块弱化（结构标记 = 行首两个全角空格 U+3000）
      //    ⚠️ 与 result-summary.ts 的 ORDER_SUB_INDENT 是同一份判据，改一必改二。
      //    次行是客户/楼栋/状态/份数这些细节：转引用+次要色，视觉上退到主行之下，
      //    但字段值一字不删、顺序不变（「回 X」安全闸门读会话对象，不读这段文本）。
      if (line.startsWith('　　')) {
        out.push(`> ${inline(line.slice(2), COLOR.hint)}`);
        continue;
      }

      // 6) 交互提示行 → 引用块（关键词原样，只是弱化视觉重量）
      //    「回 1 执行」「回数字选一项」「还需要：」「要停就回」「直接回值」「只有 N 个」
      if (
        /^回\s*\d/.test(line) ||
        line.startsWith('回数字') ||
        line.includes('还需要：') ||
        line.includes('要停就回') ||
        line.startsWith('直接回值') ||
        /^只有 \d+ 个/.test(line)
      ) {
        out.push(`> ${inline(line, COLOR.hint)}`);
        continue;
      }

      // 7) 其余一律原样透传（含空行、警告、普通正文）
      out.push(line);
    }

    return out.join('\n');
  } catch {
    // 呈现失败绝不吞字：退回原文，通知照发
    return reply;
  }
}

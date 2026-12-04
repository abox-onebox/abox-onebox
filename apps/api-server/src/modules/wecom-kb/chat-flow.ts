import { parseMealDate } from './name-match';

/**
 * 把同事的一句话认成「他想干什么」（纯函数，零 IO）
 *
 * 设计取舍：**不做自由语义理解，只认业务动作词 + 实体词**。
 *   · 目标用户就几个人、句式高度重复（「给 X 上明天的 Y 套餐」「今天多少单」「退 X 单」）；
 *   · 确定性关键词判断没有延迟、不花钱、不会把「别退款」听成「退款」；
 *   · 真认不出来时走「菜单 + 回数字」，比硬猜安全 —— 后台一动就是真金白银。
 *
 * 否定的处理是硬要求：出现「别/不要/暂不/先别」时，**一律不执行写操作**，
 * 只说“我理解你在取消/否定，需要执行请去掉否定词重新说”。
 */

export type ChatIntent =
  | { kind: 'help' }
  | { kind: 'assign'; date: string | null; dateExplicit: boolean }
  | { kind: 'orders'; date: string | null }
  | { kind: 'myRequests' }
  | { kind: 'confirm' }
  | { kind: 'cancel' }
  | { kind: 'negated'; raw: string }
  | { kind: 'genCampaign'; brief: string }
  | { kind: 'genDailyReport' }
  | { kind: 'genMealProposal' }
  | { kind: 'genRecruitProposal' }
  | { kind: 'genCouponStrategy' }
  | { kind: 'genDemandForecast' }
  | { kind: 'genGrowthExperiment' }
  | { kind: 'genRiskRecon' }
  | { kind: 'genChurnRecall' }
  | { kind: 'genLeaderHealth' }
  | { kind: 'genHealthScore' }
  | { kind: 'genCommunityPlan' }
  | { kind: 'genRefundCluster' }
  | { kind: 'genLaunchDraft'; date: string | null }
  | { kind: 'confirmLaunchDraft'; picks: number[] | null }
  | { kind: 'genRecruitTaskCard' }
  | { kind: 'genCouponTaskCard' }
  | { kind: 'genLeaderTaskCard' }
  | { kind: 'genCommunityTaskCard' }
  | { kind: 'runOrchestrate' }
  | { kind: 'unknown'; raw: string };

const RE_CONFIRM = /^(1|好|好的|好嘞|确认|确定|执行|对|是|可以|行|干吧|办吧|就这样|ok|yes)$/i;
const RE_CANCEL = /^(2|不|不用|不要|取消|算了|先不|停|别|n|no)$/i;
const RE_NEGATION = /(别|不要|不用|暂不|先别|先不|无需|甭)/;

export function isConfirm(text: string): boolean {
  return RE_CONFIRM.test(text.trim());
}

export function isCancel(text: string): boolean {
  return RE_CANCEL.test(text.trim());
}

export function hasNegation(text: string): boolean {
  return RE_NEGATION.test(text);
}

/** 认意图。`now` 用于解析「明天」这类相对日期，传真实当前时刻。 */
export function parseIntent(raw: string, now: Date): ChatIntent {
  const t = (raw || '').trim();
  if (!t) return { kind: 'unknown', raw: t };

  if (isConfirm(t)) return { kind: 'confirm' };
  if (isCancel(t)) return { kind: 'cancel' };

  // AI 编排节点 R · 确认开团（企微 · #1 批 3）：**唯一会真写排期**的一句话。
  // 必须早于 genLaunchDraft（「确认开团」不含「草稿」，但早判一次更清楚），
  // 也必须早于 assign —— 否则会被当成「新排一条」而重新问日期/套餐。
  // 挑条：`确认开团 1,3` ⇒ picks=[1,3]；`确认开团` ⇒ picks=null（全排）。
  const confirmLaunch = /^确认开团\s*[:：]?\s*(.*)$/.exec(t);
  if (confirmLaunch) {
    const rest = confirmLaunch[1] || '';
    const nums = (rest.match(/\d+/g) || [])
      .map((s) => Number(s))
      .filter((n) => Number.isInteger(n) && n > 0);
    return { kind: 'confirmLaunchDraft', picks: nums.length ? nums : null };
  }

  // ── 结构化任务卡（G/H/N/P · 企微口语直出草稿）────────────────
  // 与「提案/策略/健康度」类自由文本节点的分工：这些词带「任务卡/处置卡/排期卡/策略卡」
  // 后缀，产出的是**结构化可执行草稿**（去后台逐卡确认），不是分析文本。
  // ⚠️ 都必须排在对应提案词表之前；后缀词「任务卡/处置卡/排期卡/策略卡」在提案词表里
  //    从不出现，故不会互相截走。确认动作仍只在后台页做，聊天里出卡=纯只读。
  if (/(生成|出|来一份|给我|做|要|来批)?\s*(团长)?\s*(招募任务卡|招募执行卡|发展任务卡)/.test(t))
    return { kind: 'genRecruitTaskCard' };
  if (
    /(生成|出|来一份|给我|做|要|来批)?\s*(运营|本周|下周)?\s*(发券任务卡|发券策略卡|发券执行卡|券任务卡)/.test(
      t,
    )
  )
    return { kind: 'genCouponTaskCard' };
  if (/(生成|出|来一份|给我|做|要|来批)?\s*(团长)?\s*(处置卡|处置任务卡|团长跟进卡)/.test(t))
    return { kind: 'genLeaderTaskCard' };
  if (
    /(生成|出|来一份|给我|做|要|排|来批)?\s*(本周|下周|一周)?\s*(社群排期卡|社群任务卡|排期卡|群排期卡)/.test(
      t,
    )
  )
    return { kind: 'genCommunityTaskCard' };

  // AI 编排节点 B · 文案与素材生成（企微触发）：认出「生成招募页/文案 + 需求」即走该节点。
  // ⚠️ 必须早于后面的 orders/assign 判定 —— 需求里若误带「套餐/订单」等词也不应被截走。
  const genCampaign =
    /^(?:生成招募页|生成文案|招募文案|招募页|写招募文案|生成海报|出招募页|campaign)\s*[:：]?\s*(.*)$/i.exec(
      t,
    );
  if (genCampaign) return { kind: 'genCampaign', brief: genCampaign[1].trim() };

  // AI 编排节点 E · 运营日报（企微触发）：认出「日报/每日简报」即走该节点。
  // ⚠️ 必须带「日报」二字（避免与统计问句「经营情况/经营数据」混淆）；「生成招募页」已在前置分支处理。
  if (
    /(生成|出|报一下|来一份|给我|看|要|今日|经营|运营|每日|daily)?\s*(今日|经营|运营|每日|daily)?\s*(日报|每日简报|运营日报|经营日报)/i.test(
      t,
    )
  )
    return { kind: 'genDailyReport' };

  // AI 编排节点 F · 选品提案（企微触发）：认出「选品/菜单 + 提案/建议/方案」即走该节点。
  // ⚠️ 必须带明确提案词（提案/建议/方案/下周菜单），避免与统计问句「菜品热度」混淆；
  //    「生成招募页」已在前置分支处理，「日报」已在上一个分支处理。
  if (
    /(生成|出|给|来一份|我要|做|写|报一下)?\s*(下周|本周|明日|今日|运营|每周)?\s*(选品提案|选品建议|选品方案|菜单提案|菜单建议|菜单方案|下周菜单|下周选品)/i.test(
      t,
    )
  )
    return { kind: 'genMealProposal' };

  // AI 编排节点 G · 团长智能招募赋能（企微触发）：认出「招募 + 提案/建议/缺口/分析」或「团长招募」即走该节点。
  // ⚠️ 必须带明确提案词（提案/建议/缺口/分析）或「团长招募/招团长」，避免与 B「生成招募页/文案」混淆
  //    （B 已在前置分支处理「招募页/文案/海报」）；「日报」「选品提案」已在前面分支处理。
  if (
    /(生成|出|给|来一份|我要|做|写|报一下|分析一下)?\s*(团长|本周|下周|运营)?\s*(招募提案|招募建议|招募缺口|招募分析|团长招募|招团长|招募策略)/i.test(
      t,
    )
  )
    return { kind: 'genRecruitProposal' };

  // AI 编排节点 H · 动态发券策略（企微触发）：认出「发券策略/动态发券/发券方案/券策略」即走该节点。
  // ⚠️ 必须带明确策略词（发券策略/动态发券/发券方案/券策略/发券提案/智能发券），避免与「代金券/优惠券/找 优惠券」
  //    混淆（后者是操作目录检索，非 AI 提案）；「日报」「选品提案」「招募提案」已在前面分支处理。
  if (
    /(生成|出|给我|来一份|我要|做|写|报一下|分析一下)?\s*(运营|本周|下周|动态|智能)?\s*(发券策略|动态发券|发券方案|券策略|发券提案|智能发券)/i.test(
      t,
    )
  )
    return { kind: 'genCouponStrategy' };

  // AI 编排节点 I · 需求预测与产能预警（企微触发）：认出「需求预测/产能预警/产销预测/备货预测」即走该节点。
  // ⚠️ 必须带明确预测词（需求预测/产能预警/产能预测/产销预测/备货预测/备货建议），避免与统计问句「经营情况」混淆
  //    （后者无这些词）；「日报」「选品提案」「招募提案」「发券策略」已在前面分支处理。
  if (
    /(生成|出|给我|来一份|我要|做|写|报一下|分析一下)?\s*(运营|本周|下周|每日|动态|智能)?\s*(需求预测|产能预警|产能预测|产销预测|备货预测|备货建议|产销建议)/i.test(
      t,
    )
  )
    return { kind: 'genDemandForecast' };

  // AI 编排节点 J · A/B 增长实验设计（企微触发）：认出「增长实验/A/B 实验/A/B 测试/增长方案/实验设计」即走该节点。
  // ⚠️ 必须带明确实验词（增长实验/A/B 实验/A/B 测试/增长方案/增长提案/实验设计/增长设计），
  //    避免与「日报/选品提案/招募提案/发券策略/需求预测/生成招募页」混淆（均已在前置分支处理）。
  if (
    /(生成|出|给我|来一份|我要|做|写|报一下|分析一下|设计一下)?\s*(运营|本周|下周|动态|智能|增长)?\s*(增长实验|A\/B实验|A\/B测试|增长方案|增长提案|实验设计|增长设计|ab实验|ab测试)/i.test(
      t,
    )
  )
    return { kind: 'genGrowthExperiment' };

  // AI 编排节点 K · 风控对账体检（企微触发）：认出「风控/对账/风险/资金 + 体检/报告/扫描/对账」即走该节点。
  // ⚠️ 必须带明确词（风控对账/对账体检/风险体检/风控报告/对账报告/风险扫描/资金对账/风控扫描/对账分析），
  //    避免与「经营情况/日报」混淆（均已在前置分支处理）；「生成招募页/选品提案/招募提案/发券策略/需求预测/增长实验」也已在前处理。
  if (
    /(生成|出|给我|来一份|我要|做|写|报一下|分析一下|跑一下|看|查)?\s*(今日|昨日|运营|每日|动态|智能|资金|财务)?\s*(风控对账|对账体检|风险体检|风控报告|对账报告|风险扫描|资金对账|风控扫描|对账分析)/i.test(
      t,
    )
  )
    return { kind: 'genRiskRecon' };

  // AI 编排节点 Q · 退款根因聚类（企微触发）：认出「退款根因/退款聚类/退款分析/为什么退款」即走该节点。
  // ⚠️ 与 K 的「风控对账」分工：K 回答「钱对不对得上」，Q 回答「为什么退」——
  //    K 要求风控/对账/风险字样，Q 要求退款 + 归因词；两条都不会互相截走。
  //    与「找 退款」（操作目录检索，在更后面的分支）也不冲突：那边要求「找」前缀。
  if (
    /(生成|出|给我|来一份|我要|做|写|报一下|分析一下|跑一下|看|查)?\s*(本月|近30天|最近|退款)?\s*(退款根因|退款聚类|退款分析|退款原因|退款复盘|退款归因|退款画像|为什么退款)/i.test(
      t,
    )
  )
    return { kind: 'genRefundCluster' };

  // AI 编排节点 N · 团长健康度与流失风险（企微触发）：认出「团长 + 健康/流失/掉队/活跃…」即走该节点。
  // ⚠️ 必须带「团长」二字，且 **必须排在 M 前面** —— M 收了「留存预警」，
  //    若不先判 N，「团长留存预警」会被 M 当成用户流失（是两码事：一个管人，一个管楼）。
  //    也必须排在 O 前面 —— 「团长健康度」也含「健康度」，O 是全局经营分，不是团长分。
  //    G 的「团长招募」不会被误收：那边要求「招募提案/招募缺口/招团长」等词，这里没有。
  if (
    /(生成|出|给我|来一份|我要|做|写|报一下|分析一下|跑一下|看|查|预警)?\s*(在职|团长|楼栋|本周|运营)?\s*(团长健康度|团长健康|团长流失|团长掉队|团长风险|团长留存|团长活跃|团长体检|团长状态|养团长)/i.test(
      t,
    )
  )
    return { kind: 'genLeaderHealth' };

  // AI 编排节点 M · 用户流失预警与智能召回（企微触发）：认出「流失/召回/沉默用户/复购预警/留存预警」即走该节点。
  // ⚠️ 必须带明确词（流失预警/用户流失/流失召回/召回方案/智能召回/沉默用户/复购预警/留存预警），
  //    避免与「经营情况/日报」混淆（均已在前置分支处理）；「风控对账」也已在前处理。
  if (
    /(生成|出|给我|来一份|我要|做|写|报一下|分析一下|跑一下|看|查|预警)?\s*(用户|会员|客户|私域|智能|运营|每日)?\s*(流失预警|用户流失|流失召回|召回方案|智能召回|沉默用户|复购预警|留存预警|召回策略)/i.test(
      t,
    )
  )
    return { kind: 'genChurnRecall' };

  // AI 编排节点 O · 经营健康度总分（企微触发）：认出「经营健康度/健康分/健康评分/经营体检」即走该节点。
  // ⚠️ 与 K 的「风控体检」区分：K 要求「风控/对账/风险」在前，这里要「经营/健康」；
  //    与 E 的「日报」也不冲突（E 必须有「日报」字样）。
  if (
    /(生成|出|给我|来一份|我要|做|写|报一下|分析一下|跑一下|看|查)?\s*(今日|昨日|本周|运营|经营)?\s*(经营健康度|健康度总分|健康分|健康评分|经营体检|体检报告|健康度报告|健康度)/i.test(
      t,
    )
  )
    return { kind: 'genHealthScore' };

  // AI 编排节点 P · 社群/私域运营助手（企微触发）：认出「社群运营/社群排期/群运营/朋友圈/私域」
  // 即走该节点。
  // ⚠️ 与 B 的「文案」分工：B 要的是**一条**素材（且必须以「生成文案/招募文案」开头），
  //    P 要的是**一周排期 + 分档话术**，故要求出现社群/群运营/朋友圈/私域等词。
  //    与 M 的「私域」也不冲突：M 必须带流失/召回等归因词，这里没有。
  if (
    /(生成|出|给我|来一份|我要|做|写|排一下|报一下|本周|下周)?\s*(社群|群运营|群发|私域|朋友圈|楼群)?\s*(社群运营|社群排期|社群内容|社群方案|社群话术|社群计划|群运营方案|群运营排期|群发话术|朋友圈文案|朋友圈素材|私域运营|私域排期|一周社群)/i.test(
      t,
    )
  )
    return { kind: 'genCommunityPlan' };

  // AI 编排节点 R · 开团草稿（企微触发 · #1 自动开团闭环批 2）
  // 认出「开团草稿 / 排餐草稿 / 上架草稿」即走该节点：AI 把选品结论落成「哪天哪个楼群用哪个套餐」
  // 的**结构化草稿**，带真实 ID、只出草稿不写库。
  // ⚠️ 必须早于后面的「套餐/排餐/上架 → assign」判定：那句是**真执行**语义（会问参数、回 1 才动手），
  //   而这里只要草稿。若不前置，「明天的开团草稿」会被 assign 截走当成排餐指令。
  if (
    /(生成|出|给我|来一份|我要|做|排一下)?\s*(今日|明日|明天|后天|本周)?\s*(开团草稿|排餐草稿|上架草稿|开团方案)/i.test(
      t,
    )
  ) {
    const ld = parseMealDate(t, now);
    return { kind: 'genLaunchDraft', date: ld.date };
  }

  if (/^(跑每日编排|一键编排|生成每日编排|每日编排|自动编排|跑编排|每日编排报告)$/.test(t))
    return { kind: 'runOrchestrate' };

  if (/^(帮助|help|\?|？|菜单|能干什么|会什么|怎么用|使用说明)$/.test(t)) return { kind: 'help' };

  const d = parseMealDate(t, now);

  // 否定：出现否定词就绝不进写操作（「别退款」「先不排套餐」）
  if (hasNegation(t) && /(套餐|上架|下架|退|改|排|分配)/.test(t)) {
    return { kind: 'negated', raw: t };
  }

  if (/(我的申请|我的审批|审批进度|申请进度|批到哪)/.test(t)) return { kind: 'myRequests' };

  if (/(订单|多少单|几单|查单|下单量|销量)/.test(t)) {
    return { kind: 'orders', date: d.date };
  }

  if (/(套餐|排餐|分配|上架|下架|换餐)/.test(t)) {
    return { kind: 'assign', date: d.date, dateExplicit: d.explicit };
  }

  return { kind: 'unknown', raw: t };
}

/**
 * 首次搭话 / 发「帮助」时回的东西：先说人话，再给例子
 *
 * ⚠️ 刻意与 `command-parser.ts` 的 `HELP_TEXT`（结构化指令版）**分开命名**：
 *    那两个是两种使用方式（人话 vs 指令），混用会让「到底哪份才是给同事看的」失焦。
 */
export const CHAT_HELP = [
  '我是后台助手，你在企微里说一句，我照做。',
  '',
  '最常用的三件：',
  '1  给楼排套餐 / 换套餐 —— 说楼名 + 哪天 + 哪个套餐',
  '2  查订单 —— 说哪天',
  '3  看我的审批进度',
  '',
  '要看数据（自动带上期对比与超线提醒）：',
  '· 经营情况 —— GMV、单量、退款率、毛利',
  '· 楼栋排行 · 菜品热度 · 留存 · 页面停留',
  '· 可指定档位：「近 30 天经营情况」「昨天的经营数据」',
  '',
  '要用后台其它功能：',
  '· 发「操作目录」看全部功能（按模块分组，只列你能用的）',
  '· 或直接搜：「找 退款」「找 团长」「找 优惠券」',
  '· 出招募物料：发「生成招募页 <一句话需求>」（AI 起草文案与海报，草稿需人工终审）',
  '· 出运营日报：发「生成今日日报」（AI 汇总近 7 天经营数据，给总览·亮点·风险·行动建议）',
  '· 出选品提案：发「生成选品提案」（AI 基于近 30 天热销与套餐目录，给下周留用/试水/观察建议）',
  '· 出招募提案：发「生成招募提案」（AI 基于近 30 天楼栋销量与团长覆盖缺口，给招募优先级·话术草稿·新人赋能要点）',
  '· 出发券策略：发「生成发券策略」（AI 基于近 30 天留存与楼栋表现，给新客/沉睡/楼栋/复购四类券建议与预算，需人工确认后发放）',
  '· 出需求预测：发「生成需求预测」（AI 基于近 30 天日级销量做周几规律与环比分解，预测未来 7 天并对照供应商日产能给预警，需人工确认）',
  '· 出增长实验：发「生成增长实验」（AI 基于近 30 天楼栋/套餐/券种数据，设计 1~2 个可回滚的 A/B 增长实验方案，需人工确认后执行）',
  '· 跑每日编排：发「跑每日编排」（AI 自动跑全部分析节点生成草稿并推送摘要；仅分析不执行，须人工确认）',
  '· 出风控对账：发「生成风控对账」（AI 基于本地三头对账差异 + 退款积压 + 应付未出单 + 提现待审批，给风控体检报告与人工处置建议，需人工确认后处置）',
  '· 出流失预警召回：发「生成流失预警」（AI 基于全量用户下单频次/最近下单日 + D50 留存，给沉默用户规模与召回券/代绑楼/复购提升方案，需人工确认后发券）',
  '· 出团长健康度：发「生成团长健康度」（AI 基于在职团长出单活跃、收款/协议卡点、晋级差距，给掉队预警与留存干预方案，需人工确认后处置）',
  '· 出经营健康度：发「生成经营健康度」（AI 把增长/留存/资金/履约/组织五维各 20 分收成一个 0~100 分与红黄绿，给三条优先动作；只分析不执行）',
  '· 出社群排期：发「生成社群运营」（AI 按放量/维持/唤醒/沉默四档给出一周社群排期、分档话术与朋友圈文案；不发群不发券，须人工执行）',
  '· 出退款根因：发「生成退款根因」（AI 对近 30 天退款逐笔聚类，给原因占比、金额分档、重复退款与整改建议；不审批不退款）',
  '· 出开团草稿：发「生成开团草稿」（AI 把选品结论落成「哪个楼群用哪个套餐」的结构化草稿，ID 只从真实模板/楼群取；只出草稿不写库）',
  '· 执行开团：草稿出来后发「确认开团」才真排（只排其中几条：发「确认开团 1,3」；仅负责人可用，草稿当天有效）',
  '选好之后我只问缺的那几个参数，回 1 才真执行。',
  '',
  '直接说事，例如：',
  '「给量子大厦 A 座上明天的 A 套餐」',
  '「今天多少单」',
  '',
  '动钱、动单、动团长这类敏感操作，同事只能提交申请，等负责人批了才生效。',
].join('\n');

/** 认不出意图时：不猜，给能做的事 + 例子 */
export const CHAT_FALLBACK = [
  '这句我没听准。可以这样说：',
  '「给量子大厦 A 座上明天的 A 套餐」',
  '「今天多少单」',
  '「我的审批」',
  '',
  '发「帮助」看全部。',
].join('\n');

export const CHAT_NEGATED =
  '听起来你是在取消或否定这件事，我什么都没做。\n要真执行的话，去掉「别 / 不要」这类词，重新说一遍。';

/**
 * 后台错误码 → 同事能听懂的一句话（纯函数，便于单测）
 *
 * ⚠️ 码义以 `common/constants/error-code.ts` 为准：
 *    30003 是**订单状态机**拒绝（已备货/已退款），不是「截单」——
 *    把截单话术挂在 30003 上会让人以为「改个日期就能过」，实际是这单不能再动。
 *    截单是 30013（MEAL_PUBLISH_AFTER_CUTOFF）。
 *
 * ⚠️ 本表**只放后端仍会抛的码**（2026-12-04）：`20012 BUILDING_LEADER_OCCUPIED`
 *    自 `cf74bab` 起**不再抛出**（一栋楼可以有多位在职团长，那个「腾位置」闸门已废止），
 *    留着这条映射就是一份**永远走不到的文案** —— 它不会报错，只会让下一个维护者
 *    以为那道闸门还在，从而按一个不存在的前提改代码。故删除映射；
 *    **错误码常量本身保留**（`20012` 是契约号位，老端上可能仍按它弹框）。
 */
export function chatErrorText(code: number, msg?: string): string {
  const map: Record<number, string> = {
    30011: '这天这栋楼已经排过套餐了。要换套餐得改原来那条，我暂时做不了，请让负责人在后台改。',
    30013: '这天已经截单了（交付日前一天 0 点截单），排上也下不了单。换一天吧。',
    30003: '这条记录现在的状态不允许这么改，可能已经备货或退款了。',
    10002: '我这边身份过期了，你再说一遍，我重新登录一次。',
    404: '这个东西找不到了，可能刚被删掉。',
  };
  return map[code] || msg || '后台没成功，也没说原因。';
}

/**
 * 把 `GET /admin/orders` 的出参说成人话
 *
 * ⚠️ 汇总在 **`summary`** 下（`totalCount` / `validCount` / `validQuantity`），
 *    顶层只有分页字段 —— 读顶层永远拿不到数，表现是「有返回但说不出话」。
 *    `valid*` 已剔除取消/退款等无效单，是老板要看的那个数。
 */
export function summarizeOrderData(data: unknown): string | null {
  if (!data || typeof data !== 'object') return null;
  const d = data as Record<string, unknown>;
  const s = (d.summary && typeof d.summary === 'object' ? d.summary : {}) as Record<
    string,
    unknown
  >;
  const num = (v: unknown): number | null => {
    if (typeof v === 'number' && Number.isFinite(v)) return v;
    if (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v))) return Number(v);
    return null;
  };
  const valid = num(s.validCount);
  const total = num(s.totalCount);
  const qty = num(s.validQuantity);
  const abnormal = num(s.abnormalCount);
  if (valid == null && total == null && qty == null) return null;

  const parts: string[] = [];
  if (valid != null) parts.push(`${valid} 单`);
  else if (total != null) parts.push(`${total} 单`);
  if (qty != null) parts.push(`${qty} 份`);
  let text = parts.join('，');
  if (total != null && valid != null && total > valid) {
    text += `（另有 ${total - valid} 单已取消/退款）`;
  }
  if (abnormal != null && abnormal > 0) text += `，其中异常 ${abnormal} 单要人看`;
  return text;
}

/**
 * 是不是「结构化指令」（`执行 publish_assignment id=123` 那种）。
 *
 * 两种入口都保留：人话给同事，结构化指令给负责人和排障用。
 * 但**「帮助」不算指令** —— 它走人话版菜单，因为第一次用的人看到的应该是「说一句就能干活」，
 * 而不是一串 `opCode` 参数表。
 */
export function looksLikeStructuredCommand(text: string): boolean {
  const v = (text || '').trim().split(/\s+/)[0];
  return [
    '执行',
    '提交',
    '查询',
    '撤回',
    '审批通过',
    '审批拒绝',
    'exec',
    'submit',
    'query',
    'recall',
    'approve',
    'reject',
  ].includes(v);
}

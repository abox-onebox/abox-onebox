/**
 * 团长在职/停职的**区间留痕**：写一行、读一条区间、判「某一刻在不在职」
 *
 * ## 为什么需要这张表（一句话）
 *
 * 佣金口径是「按**确认收口时刻**卡」：停职前发生的交付照发，停职后产生的不发。
 * 于是判钱之前必须先回答「**任意历史时刻**他在不在职」—— 这是一个**区间查询**，
 * 而 `ab_team_leader.status` 只保存「最后一次」，问不出历史：
 * `suspend → restore → suspend` 之后就再也答不出「11-05 那笔交付当时他在不在职」，
 * 只能按最后一次停职时刻**误判**，且多发/少发**事后都无法发现**
 * （见 `docs/decisions/提案-团长停职与佣金口径-2026-12-03.md` §1.1）。
 *
 * ## 三条纪律
 *
 * 1. **只加表，不加列** —— 不给 `ab_team_leader` 补 `status_changed_at`：
 *    那是同一件事的第二份表述（单列装不下区间语义），本项目头号顽疾。
 * 2. **append-only** —— 只插不改不删。改历史留痕等于让判据依赖一个可被抹掉的过去。
 * 3. **与状态写同事务** —— 每个写点都在写 `ab_team_leader.status` 的**同一事务**里插这一行。
 *    写在事务外就会出现「状态回滚了、日志却记着已停职」（或反之），
 *    而那种分裂**不报错**，只在某天发现钱多发/少发时才被想起。
 *
 * ## ⚠️ 这里没有「事件」语义，只有「状态快照」语义
 *
 * 每行的 `to_status` 是**变更之后**的状态（1 在职 / 2 停职），**每一行的类型都一样**
 * （「这个人从这一刻起是这个状态」），不是「停职事件 / 恢复事件」两种行。
 * 因此判定只需取 `changed_at <= at` 的**最后一行**看它的 `to_status`，
 * 不需要提案 §1.2 里那套「找最近一次停职、再看它之后有没有恢复」的两段推理 ——
 * 那套写法只有在「只记停职事件」时才必要，而它多一步判断就多一个错法。
 *
 * ## ⚠️ 判据与「读库」刻意分成两个函数，但**判据只有一份**
 *
 * | 函数 | 职责 |
 * |---|---|
 * | `loadLeaderStatusTimeline` | **读**：一次把某个团长的整条状态轴取回内存 |
 * | `isLeaderActiveAt` | **判**：任意时刻在不在职（**唯一实现**，纯函数） |
 *
 * 分开的理由是 N+1：计佣是按**批次**判的（一键分发一次几十单、兜底一次全楼），
 * 逐单查库就是一批 50 单 50 次查询，且只在「一次确认很多单」时才发作
 * （开发时永远只有一两条，看不出慢）。一位团长的状态变更次数是「人手操作量级」，
 * 整条轴读回内存后逐单判定是纯计算。**判据仍只有 `isLeaderActiveAt` 一份**。
 *
 * 返回 **`boolean | null` 三态**，不是布尔：`null` = **该时刻之前没有任何留痕**
 * （本批之前的老团长、增量上线的空窗期）。三个值**语义各不相同，不许折叠**：
 *   · `true`  该刻在职 ⇒ 照发；
 *   · `false` 该刻停职 ⇒ 他人单**拦**（停职后产生的交付不发钱）；
 *   · `null`  不知道 ⇒ **他人单放行**（＝旧口径）。理由见下。
 *
 * ## ⚠️ `null` 为什么是「放行」而不是「拦」
 *
 * 旧口径里他人单**根本不看团长状态**。若把 `null` 当 `false`，上线当天一批
 * 「已停职 + 名下有已交付未确认单」的存量单会从**发**翻成**不发** —— 那不是零影响，
 * 是一批老单突然不给钱（而货是真送了：`completed_at` 有值就是确认收口过）。
 * 故 `null` ⇒ 完全等于旧口径，翻面为 0；只有「有留痕且明确停职后收口」才拦。
 * 代价是「写点不完整导致的无留痕停职」会多发 —— 7 处写点补全后不再产生这种形状，
 * 且消费方对每一次放行**留一条 warn**（`noStatusLogPassed`），可事后统计。
 *
 * ## ⚠️ 自购分支**不用**本判据（刻意）
 *
 * 自购返点闸门挡的是「停职者用自己账号给自己刷点」，判的是**当下**在职态
 * （`isLeaderActive(leader.status)`），不是那一刻。两者方向相反、不能统一：
 * 自购更严（停职者当下不享返点），他人单更公（停职前送过的货照发）。
 * 详见 `commission.service.ts` 里 `active` 与 `activeAtDelivery` 两处注释。
 */

import type { EntityManager } from 'typeorm';

import { LeaderStatus } from '@abox/shared-types';

import { LeaderStatusLog } from '../../database/entities/leader.entity';

/** 时刻轴上的一个状态快照（`changed_at` 之后、下一行之前，团长就是这个状态） */
export interface LeaderStatusPoint {
  changedAt: Date;
  /** 1 在职 / 2 停职（`LeaderStatus`） */
  toStatus: number;
}

/** 时刻轴（按 `changed_at` 升序；同一毫秒内按 `id` 升序，保证「最后一行」确定） */
export type LeaderStatusTimeline = readonly LeaderStatusPoint[];

/**
 * 读一个团长的完整状态轴（**一次查询**）
 *
 * ## 排序：`(changed_at, id)` —— 并列靠 `id` 解成全序
 *
 * 索引 `idx_leader_status_log (team_leader_id, changed_at, id)` 与 `ORDER BY` 同序。
 * 只按 `changed_at` 排是**不够的**：同毫秒并列时 MySQL 返回哪行不定，
 * 「最后一行」就成了一个不定的答案 —— 而计佣有幂等（先查后写），
 * 错的那一次会被**永久提交且无法复现**。
 *
 * 本批的读法是「整条轴读回内存 + 逐单内存判定」，与逐单 `ORDER BY changed_at DESC,
 * id DESC LIMIT 1` **结论等价**，但一批 50 单只查 1 次（N+1 见文件头）。
 * 所以这里不写成 `DESC ... LIMIT 1` 也不是偷懒：形状不同，答案相同，代价差两个数量级。
 *
 * ⚠️ `leaderId` 先归一成数字并做非空守卫：`Number(null) === 0`、`Number(undefined) === NaN`，
 *    不守卫会用一个非法 id 去查（MySQL 上可能命中 `id = 0` 的脏行，也可能全表扫）。
 */
export async function loadLeaderStatusTimeline(
  m: EntityManager,
  leaderId: number | null | undefined,
): Promise<LeaderStatusTimeline> {
  const id = Number(leaderId);
  if (!Number.isFinite(id) || id <= 0) return [];

  const rows = await m.find(LeaderStatusLog, {
    where: { teamLeaderId: id },
    order: { changedAt: 'ASC', id: 'ASC' },
  });
  return rows.map((r) => ({ changedAt: new Date(r.changedAt), toStatus: Number(r.toStatus) }));
}

/**
 * 「`at` 这一刻他在不在职」—— **唯一判据实现**（纯函数，无 IO）
 *
 * @param timeline `loadLeaderStatusTimeline` 的结果（升序；调用方按批次复用同一份）
 * @param at       判定时刻 —— 一律取**确认收口时刻** `ab_order.completed_at`
 *
 * ⚠️ 它是**「确认收口时刻」，不是「物理送达时刻」**：
 *    团长手动确认时是点按钮那一刻，14:00 兜底时是兜底那一刻
 *    （`CONFIRMABLE_FROM_STATUSES` 含 `paid`，两者可差数小时）。
 *    取它是因为**它恒晚于物理送达** ⇒ 判据只会偏保守（判成已停职 ⇒ 少发），不会错发。
 *    也不是 `ab_commission.settled_at`（那只是入账时刻），不是日志行的 `created_at`。
 *
 * @returns `true` 在职 / `false` 停职 / `null` **该时刻之前没有任何留痕**（未知）
 *
 * ⚠️ `at` 缺值（`null`/`undefined`/非法日期）同样返回 `null`（未知）：调用方对 `null`
 *    的处置是「他人单放行（旧口径）+ warn」，对缺值还额外 `logger.error` 一次
 *    （缺值是**调用点漏回写**的产物，见 `missingCompletedAt`）。
 */
export function isLeaderActiveAt(
  timeline: LeaderStatusTimeline,
  at: Date | string | null | undefined,
): boolean | null {
  const t = toTime(at);
  if (t === null || !timeline.length) return null;

  let last: LeaderStatusPoint | null = null;
  for (const p of timeline) {
    if (p.changedAt.getTime() > t) break; // 升序：后面的一定更晚，可提前停
    last = p;
  }
  if (!last) return null; // 该时刻之前一行都没有 ⇒ 未知
  return Number(last.toStatus) === LeaderStatus.ACTIVE;
}

/**
 * 写一行状态留痕（**唯一写点形状**：全部状态写点都走它）
 *
 * 两个「落库前先炸」的守卫都不是防御性编程，是**对着真实形状**写的：
 *   · `leaderId = 0`（`Number(null)` / `Number(undefined)` 的产物）落一行永远查不到的日志，
 *     而表里有行数会让人以为「留痕正常」——静默失败里最难查的一种；
 *   · `changedAt` 缺省成插入时刻，判据就会拿「谁在什么时候点了按钮」去代替
 *     「停职真正生效那一刻」，跑批补跑、事务重试都会把它推到另一天。
 *
 * ⚠️ 调用点纪律：**`affected > 0` 才调**。并发下 `UPDATE` 打空却插一行日志，
 *    等于凭空造一个从没发生过的状态变更 —— 判据随后会按这行「事实」发/不发钱。
 *
 * ## ⛔ 关于 `affected`：两个数据库语义**不同**，别指望单测/e2e 能测到它
 *
 * | 环境 | `affected` 的取值 | 后果 |
 * |---|---|---|
 * | MySQL（生产，mysql2 **未开** `CLIENT_FOUND_ROWS`） | **实际改变的行数**（changed rows） | 「打空」与「写了同值」都返回 0 ⇒ 判据真生效 |
 * | SQLite（本地单测 / e2e） | **被 UPDATE 命中的行数**（`changes()`），值相同也算 | **恒 ≥ 1** ⇒ 并发分支永远不进 |
 *
 * ⇒ 这条守卫在单测与 e2e 里**测不出来**（永远绿）。它能被证明，只有两种办法：
 *   ① 用**桩**直接把 `affected` 返回成 0（`leader-status-log.spec.ts` 的 `makeRacedManager` 就是干这个）；
 *   ② 在真实 MySQL 上压并发（本批未做）。
 * **看到「单测全绿」不等于「并发分支被覆盖了」** —— 这是本项目已经吃过的同类亏：
 * 探针绿了，缺陷没被测到。
 */
export async function logLeaderStatusChange(
  m: EntityManager,
  args: {
    /** `ab_team_leader.id`（**不是** `ab_user.id`，两者是不同的数） */
    leaderId: number;
    /** 变更前状态；**首次落行时传 `null`**（建档即停职这类脏数据） */
    fromStatus: number | null | undefined;
    /** 变更后状态：1 在职 / 2 停职 */
    toStatus: number;
    /** **业务时刻**（停职/恢复真正生效那一刻），不是插入时刻、不是 `created_at` */
    changedAt: Date;
    /** 停职/恢复原因；自动跑批写清依据（如「见习期内 30 天未促成订单」） */
    reason?: string | null;
    /** 后台操作人；用户自助 / 跑批一律 `null`（如实表达，不伪装成管理员操作） */
    operatorAdminId?: number | null;
  },
): Promise<void> {
  const id = Number(args.leaderId);
  if (!Number.isFinite(id) || id <= 0) {
    throw new Error(
      `leader-status-log: leaderId 非法（${String(args.leaderId)}），状态留痕不能落库 —— ` +
        '写点传错 id 时宁可直接失败，也不要写一行查不到的日志',
    );
  }
  if (!(args.changedAt instanceof Date) || Number.isNaN(args.changedAt.getTime())) {
    throw new Error(
      `leader-status-log: changedAt 非法（${String(args.changedAt)}）—— ` +
        '它必须是业务时刻（停职/恢复真正生效那一刻），不许缺省成插入时刻',
    );
  }

  await m.save(
    m.create(LeaderStatusLog, {
      teamLeaderId: id,
      fromStatus: args.fromStatus ?? null,
      toStatus: Number(args.toStatus),
      changedAt: args.changedAt,
      reason: args.reason ?? null,
      operatorAdminId: args.operatorAdminId ?? null,
    }),
  );
}

/** 时刻归一（`Date` / ISO 串 / 缺值 → 毫秒时间戳或 `null`） */
function toTime(at: Date | string | null | undefined): number | null {
  if (at == null) return null;
  const d = at instanceof Date ? at : new Date(at);
  const t = d.getTime();
  return Number.isFinite(t) ? t : null;
}

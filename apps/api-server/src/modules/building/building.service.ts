import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, IsNull, Repository } from 'typeorm';

import { BuildingStatus, LeaderStatus } from '@abox/shared-types';

import { Building } from '../../database/entities/building.entity';
import { TeamLeader } from '../../database/entities/leader.entity';

/** 用户端可选的一栋楼（`GET /building` 出参行） */
export interface BuildingOption {
  id: number;
  name: string;
  address: string;
  /** 行政区（可能为空 —— 运营未录） */
  district: string | null;
  /**
   * 该楼在任团长的**一位**姓名（按 `id ASC` 取第一个，仅用于列表观感）
   *
   * ⚠️ 它**不代表「选这栋就归他」** —— 归属由用户在首页自己的「选择团长」里定。
   *    多团长时端上必须结合 `leaderCount` 显示成「3 位团长」，只说一个人名会误导。
   */
  leaderName: string | null;
  /** 该楼在职团长人数（0 = 无团长，此楼不会出现在列表里） */
  leaderCount: number;
}

/**
 * Building 服务 —— **用户端**只读（U 系列）
 *
 * ## 为什么本文件此前是空的，而它是个真缺陷
 *
 * `building.module.ts` 的头注自 M3-6 就写着「`BuildingController` —— 用户端只读，
 * 用户端『切换办公楼』等场景（U 系列）」，但 `BuildingController` / `BuildingService`
 * **一直是空壳**（`export class X {}`），于是：
 *
 * · 用户 `ab_user.building_id` 为空时，`MealService.resolveUserGroup` 抛 `10004`
 *   「你还未绑定办公楼」；而首页 `index.vue` 的 `emptyText` **对任何错误码都显示
 *   「本楼今日未开团」**，真实原因被吞掉；
 * · 「我的 → 切换团长（绑定办公楼）」只有一句 toast「请通过该楼团长邀请链接进入」
 *   —— 即**唯一的绑楼途径是别人发链接**。真实联调里（同事扫码进来）表现为
 *   「首页一片空白 + 重新加载」，而没有任何自助出口。
 *
 * 本批补两支：`GET /building`（可选楼列表）+ `PUT /me/building`（自助绑定，
 * 写在 `UserService.bindBuilding`）。
 *
 * ## ⚠️ 只做「读 + 绑」，**不做** C 端写楼栋
 *
 * 新建 / 编辑 / 停用楼栋只有后台一个入口（`BuildingAdminController` D13–D15）。
 * 此处若再开一个 C 端写口，就会出现「运营在后台停用、用户在端上自选」的双入口，
 * 而两边都不报错。
 *
 * ## ⚠️ 只返回 `status = 1`（营业中）
 *
 * 「待开通 / 已暂停」的楼没有开团资格（`meal.service` 只按营业中的楼群编排），
 * 让用户选它等于给他一个**必然下不了单**的选项，且失败时要到第 2 步才暴露。
 * 不发定位、不索取手机号（L9 口径）也是同一条：不给用户他不该有的选择。
 */
@Injectable()
export class BuildingService {
  constructor(
    @InjectRepository(Building) private readonly buildingRepo: Repository<Building>,
    @InjectRepository(TeamLeader) private readonly leaderRepo: Repository<TeamLeader>,
  ) {}

  /**
   * 用户端可选办公楼列表
   *
   * ⭐ **带上「该楼在任团长」**是有意的：用户选楼的真正目的是「跟着谁取餐」，
   *    只有楼名他判断不了。且 `leaderName = null` 时端上要如实写「暂无团长」——
   *    2026-11-11 补排期后这类楼变成「能看不能买」（首页 canOrder=true、下单抛 `30007`），
   *    故本方法已改为 **只返回有在职团长的楼**，从源头不给用户必然失败的选择（P0-5 收口）。
   *
   * ⚠️ 一栋楼可能有多个在职团长，`leaderName` 只取 **id 最小**的那个**作展示提示用**
   *    （排序只为稳定，不表达归属）。⭐ 2026-11-29 订正：此处原写「与
   *    `MealService.resolveLeader` 的回落判据逐字一致」——那条「按楼取 id 最小团长」
   *    的回落判据已**永久废止**（它把真实订单记给了种子假团长李明 #1）。归属只能由
   *    用户在首页「选择团长」自己定；本字段不参与任何归属判断，`leaderCount` 才是
   *    「这栋楼有没有团长」的判据。**别再把它当归属依据。**
   */
  async listSelectable(): Promise<{ list: BuildingOption[]; note: string }> {
    const rows = await this.buildingRepo.find({
      where: { status: BuildingStatus.ACTIVE, deletedAt: IsNull() },
      order: { name: 'ASC' },
    });

    const ids = rows.map((b) => Number(b.id));
    const leaders = ids.length
      ? await this.leaderRepo.find({
          where: { buildingId: In(ids), status: LeaderStatus.ACTIVE },
          order: { id: 'ASC' },
        })
      : [];

    const leaderOf = new Map<number, string>();
    const countOf = new Map<number, number>();
    for (const l of leaders) {
      const key = Number(l.buildingId);
      if (!leaderOf.has(key)) leaderOf.set(key, l.realName);
      countOf.set(key, (countOf.get(key) ?? 0) + 1);
    }

    return {
      // ⭐⭐ 2026-12-08 放开（推翻 11-11 的 P0-5「只开放有在职团长的楼」）：
      //    原裁定按「业务已铺开、每栋楼都有团长」设计；实际生产 12 栋里只有 1 栋有在职团长
      //    ⇒ 其余楼的人**根本进不来**（列表里看不见自己的楼），表现出来就是「办公楼不可选」。
      //    代价（明知而取）：选到无团长的楼会停在「能看不能买」。兜底必须同时成立：
      //    ① 端上如实标「该楼暂无在职团长」（`leaderText`），不美化；
      //    ② 首页 card3「所在办公楼没有团长？→ 申请成为团长」是这条链路的出口；
      //    ③ `bindBuilding` 必须同批放开，否则列表给得出、点下去绑不上。
      //    真正的收口不是「藏掉失败的选项」，而是「让用户能自己把团长补上」。
      //
      // ⚠️ 2026-11-29 订正一处**曾经写在这里的假话**：注释原文说选楼后
      //    「系统按楼匹配团长」，那正是被删掉的猜测逻辑。现在选楼**不产生**任何
      //    团长归属，归属只能由用户在首页「选择团长」里自己定。
      list: rows.map((b) => ({
        id: Number(b.id),
        name: b.name,
        address: b.address,
        district: b.district ?? null,
        leaderName: leaderOf.get(Number(b.id)) ?? null,
        leaderCount: countOf.get(Number(b.id)) ?? 0,
      })),
      /**
       * 口径说明由**服务端下发**（端上不复制一份文案）
       *
       * 必须讲清三件事：① 楼栋是「选」而不是「定位」（App 不读定位，L9 口径）；
       * ② 选楼只决定「能不能下单 / 由谁配送」，**不决定佣金归谁**；
       * ③ 佣金归属由首页「选择团长」自己定 —— 不说的话，用户会以为选了楼就自动跟了某个人。
       */
      note: '选择你上班的办公楼即可下单（系统按楼匹配次日套餐与配送团长）。App 不读取定位。佣金归属以你在首页选择的团长为准。',
    };
  }
}

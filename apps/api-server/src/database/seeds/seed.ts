import 'reflect-metadata';
import 'dotenv/config';

import dataSource from '../data-source';
import { ALL_ENTITIES } from '../entities';
import { Building, BuildingGroup } from '../entities/building.entity';
import { DistributionCenter } from '../entities/finance.entity';
import { LeaderInvite, TeamLeader } from '../entities/leader.entity';
import { MealAssignment, SetMeal, SetMealItem } from '../entities/meal.entity';
import { Item, Supplier, SupplierItemDaily } from '../entities/supplier.entity';
import { AdminUser, MessageTemplate, SysConfig } from '../entities/system.entity';
import { User } from '../entities/user.entity';
import { addDays, cutoffAtOf, publishAtOf, todayBj, tomorrowBj } from '../../common/utils/time';
import { MESSAGE_TEMPLATE_SPECS } from '../../modules/admin/template/message-template.specs';

/**
 * 种子数据（依据《种子数据清单 v1.0》）
 *
 * 覆盖：5 楼群 · 12 办公楼 · 5 示例团长 · 4 已核验供货方 + 6 备选 · 4 加工场所 ·
 *       商品库 · 7 套餐模板 · 全局配置 · 7 日内菜单/分配
 *
 * 纪律：
 *  1. **生产环境禁止导入**（NODE_ENV=production 直接退出）
 *  2. 幂等：基础表先清后插，可反复执行
 *  3. 数字与原型 v4.9.2 同源（李明 186 单 / ¥575.86 等）
 */

const UNIT_PRICE = '25.80'; // C1 锁定：套餐统一售价

/**
 * C9 示例值 · 供应商供价合计（4 家商品供应商）
 * ⚠️ **非固定口径**：实际以供价表「与各供应商逐菜协商价」为准，
 *    本值仅供本地种子 / 演示使用，禁止在业务逻辑中当作常量校验。
 */
const DEMO_SUPPLIER_COST_TOTAL = '14.00';

/**
 * 双重守卫（M5-7 加固 · 整体审查报告 §二）
 *
 * 第一道是「环境名」，第二道是「**显式确认**」。
 *
 * 为什么单靠环境名不够：真正出事的形态**不是**「明知是生产还执行」，
 * 而是「**`NODE_ENV` 忘了设成 production、但连接串指向了生产库**」——
 * 那时第一道守卫整个失效，而本脚本会**清空全部表**（当前 27 张）。
 * 要求一次有意识的确认为：门禁 `gate.mjs seed` 与 `local-test.mjs --seed`
 * 都自带 `ABOX_SEED_CONFIRM=1`，只有**人手敲命令**时才需要显式加 ——
 * 这恰好把「脚本里带的」与「人现场敲的」分成两类，而后者正是要拦的那类。
 */
function assertSafeToWipe(): void {
  if (process.env.NODE_ENV === 'production') {
    console.error('✖ 种子数据禁止在生产环境导入（NODE_ENV=production）');
    process.exit(1);
  }
  if (!/^(1|true|yes)$/i.test(process.env.ABOX_SEED_CONFIRM ?? '')) {
    console.error(
      '✖ 未确认：本脚本会**清空全部表**（不可逆）。\n' +
        '  确认要执行请显式加上环境变量：ABOX_SEED_CONFIRM=1\n' +
        '  （走门禁 `node scripts/gate.mjs seed` 时已自带，无需手动加。）',
    );
    process.exit(1);
  }
}

/**
 * 幂等清空：**一次性清空全部表**（`ALL_ENTITIES`，当前 **27** 张），再开始插入。
 *
 * 为什么不能边清边插：
 *   各板块自身的 `repo.clear()` 会按「父 → 子」顺序执行，
 *   例如先清 ab_building_group 时 ab_building 仍持有 FK 引用 → 直接报错。
 *   故统一「关外键 → 逐表 DELETE → 开外键」，与表声明顺序无关，稳定可重复。
 */
async function wipeAll(): Promise<void> {
  const isSqlite = dataSource.options.type === 'better-sqlite3';
  await dataSource.query(isSqlite ? 'PRAGMA foreign_keys = OFF' : 'SET FOREIGN_KEY_CHECKS = 0');
  for (const entity of ALL_ENTITIES) {
    await dataSource.getRepository(entity).clear();
  }
  await dataSource.query(isSqlite ? 'PRAGMA foreign_keys = ON' : 'SET FOREIGN_KEY_CHECKS = 1');
}

async function main(): Promise<void> {
  assertSafeToWipe();

  await dataSource.initialize();
  console.log('→ 已连接数据库，开始导入种子数据…');

  await wipeAll();
  console.log('→ 已清空全部表（幂等重置完成）');

  // ---------- 1. 楼群（5） ----------
  const bgRepo = dataSource.getRepository(BuildingGroup);
  await bgRepo.clear();
  await bgRepo.save([
    { id: 1, name: '国贸三期组', city: '北京', district: '朝阳区', status: 1, version: 0 },
    { id: 2, name: '建外 SOHO 组', city: '北京', district: '朝阳区', status: 1, version: 0 },
    { id: 3, name: '银泰中心组', city: '北京', district: '朝阳区', status: 1, version: 0 },
    { id: 4, name: '华贸组', city: '北京', district: '朝阳区', status: 1, version: 0 },
    { id: 5, name: '远洋光华组', city: '北京', district: '朝阳区', status: 1, version: 0 },
  ]);

  // ---------- 2. 全局配置（23 项） ----------
  // ⚠️ C9 口径修订（2026-09-15）：成本项**不写死**，全部走配置；平台毛利为**结果值**。
  //    等式：售价 = 供应商供价 + 集散/场地费 + 打包人工 + 配送费 + 佣金 + 平台毛利
  const cfgRepo = dataSource.getRepository(SysConfig);
  await cfgRepo.clear();
  await cfgRepo.save(
    [
      ['set_meal.default_price', UNIT_PRICE, '套餐默认售价（C1 锁定统一定价）'],
      // ⚠️ 时刻类种子值必须与 `common/utils/order-timeline.ts` 的 `DEFAULT_TIMELINE` **逐字一致**。
      //    本文件的角色是「把出厂口径落库」；真正的运行时真相是 DEFAULT_TIMELINE，
      //    两者不一致时会出现「配置页显示 23:59、实际按 00:00 跑」的静默偏差（缺陷 #49）。
      //    `24:00` 是**合法值**（= 次日 0 点），不是笔误。
      ['set_meal.publish_time', '14:00', '开团时间（T-1 14:00）'],
      ['set_meal.cutoff_time', '24:00', '截单时间（T-1 24:00 = T 日 00:00）'],
      ['order.cutoff_window_minutes', '10', '截单前 10 分钟禁止下单'],
      ['set_meal.delivery_arrival_time', '11:30', '送达办公楼（T 日 11:30）'],
      ['commission.rate.trainee', '0.0800', '见习团长佣金（C2 锁定）'],
      ['commission.rate.formal', '0.0900', '正式团长佣金（C2 锁定）'],
      ['commission.rate.gold', '0.1000', '金牌团长佣金（C2 锁定）'],
      ['commission.rate.chief', '0.1200', '首席团长佣金（C2 锁定）'],
      ['commission.auto_confirm_time', '14:00', '自动确认收货（T 日 14:00）'],
      ['commission.settle_hour', '02:00', '佣金结算时点（T+1）'],
      // 0.00 = **不限起提** —— 真源是 D3 定稿（2026-10-26 用户拍板，在工作区根：
      // `ABox_D3提现规则定稿_2026-10-26.html` 第三节 1）），非《接口规范 v1.0》（09-14，
      // 已被 D3 取代）。地板 ¥0.01 由 DTO `@Min(0.01)` 兜（finance.dto.ts:169）。
      // ⚠️ 2026-10-27 曾按《接口规范》旧文案改成 10.00（属回退，非修复），已撤销。
      ['commission.min_withdraw', '0.00', '最低提现金额'],
      ['commission.withdraw_daily_limit', '2000.00', '单日提现上限（元）'],
      ['commission.withdraw_daily_count', '1', '单日提现笔数上限'],
      ['commission.payout_channel', 'FLEX_MANUAL', '出款通道（C11：灵活用工平台人工通道）'],
      ['distribution_center.default_count', '4', '集散中心默认数量（C4 表驱动）'],
      // —— C9 成本项（全部可变，默认 0，按实际登记）——
      [
        'settlement.supplier_purchase_price',
        'negotiated',
        '供应商供价来源：与各供应商**逐菜协商**（非固定）',
      ],
      [
        'settlement.site_fee',
        '0.00',
        '场所摊销：ABox **自有持证场所**（自营口径）—— 默认 0 表示**未登记**，不代表真实为 0',
      ],
      [
        'settlement.packing_labor_fee',
        '0.00',
        '打包人工：雇佣**兼职**打包（按件/按时/按班次），默认 0',
      ],
      ['settlement.delivery_fee', '0.00', '配送费：安排**货拉拉**送货（按趟/按路线），默认 0'],
      [
        'settlement.gross_profit_policy',
        'residual',
        '平台毛利口径：**结果值** = 售价 − 成本合计 − 佣金',
      ],
      [
        'distribution_center.rice_fee',
        '0.00',
        '米饭成本（默认并入供应商供价，本项默认 0，按实际登记）',
      ],
      [
        'distribution_center.pack_fee',
        '0.00',
        '打包费（改由平台兼职打包承担 → packing_labor_fee，本项默认 0）',
      ],
      ['order.max_quantity', '20', '单次下单上限'],
      ['supplier.settle_cycle', 'daily', '供应商结算周期（C11：日结，人工对公转账）'],
      // —— U17 客服入口（2026-10-04 口径：三档在线客服，缺省 none 兜底）——
      // ⚠️ 演示占位值，上线前由运营在后台系统配置页替换为真实客服号
      ['service.wechat_id', 'abox_service', '客服微信号（演示占位；退出团长/资金争议等人工入口）'],
      ['service.wechat_qrcode', '', '客服微信二维码图片 URL（可空，端上按空值隐藏）'],
      ['service.phone', '', '客服电话（可空）'],
      ['service.hours', '工作日 9:00 – 18:00', '客服服务时间'],
      [
        'service.tips',
        // ⚠️ 三档共用同一份文案，故不写「添加客服微信后…」—— 那种措辞只对 none 档成立
        '请直接说明遇到的问题（附上订单号或截图），我们会尽快为你处理，不需要重复发送。',
        '客服页提示文案（端上不自造，服务端下发）',
      ],
      // ⭐ 在线客服三档。`none` = 复制微信号（兜底档）。
      //
      // ⚠️️ **`cs_mode` 刻意保持 `none`，不在种子里切 `wechat_kf`** —— 切换有**两个外部前提**：
      //   ① 企微「微信客服」已开通并通过审核（2026-10-13 已完成）；
      //   ② **小程序后台「功能 › 客服 › 微信客服」已绑定与小程序主体一致的企业 ID**。
      //   二者缺一时切过去，用户会点到一个**唤不起会话**的按钮（端上会退到「在线客服暂时
      //   不可用，可先复制微信号」）。这两步都是**运营动作**，不是代码动作 ⇒ 开关留给运营
      //   在后台系统配置页确认无误后切换，**不由种子代劳**。
      //
      // ⚠️ `cs_corpid` / `cs_url` 已于 2026-10-13 由祝总提供**真值**（企微审核通过后）。
      //   二者都是「用户点了客服就会看到」的**公开标识，不是密钥**，故可以进仓库；
      //   且**只有 `cs_mode=wechat_kf` 时才下发**（`BizConfigService.supportContact()`）——
      //   当前 `none` 档下它们不会出现在任何接口出参里，不会造成「配一半」的歧义。
      //
      // ⚠️ **「两个真相」的边界**：线上**生效值永远是 `ab_config` 的库值，不是本文件**。
      //    种子只在**新环境首次部署**时写一次；运营之后在后台系统配置页改的值
      //    **不会回流到这里**。⇒ 查线上实际生效值一律看后台 / 库，**不要看本文件**，
      //    否则会拿着种子的旧值去判断线上行为。
      [
        'service.cs_mode',
        'none',
        '在线客服接入模式：none 复制微信号 / contact 原生客服消息 / wechat_kf 微信客服',
      ],
      ['service.cs_corpid', 'ww907ec7cbac818563', '微信客服企业 ID（仅 cs_mode=wechat_kf 时下发）'],
      [
        'service.cs_url',
        'https://work.weixin.qq.com/kfid/kfc3b874b0f41e62691',
        '微信客服链接（仅 cs_mode=wechat_kf 时下发）',
      ],
    ].map(([configKey, configValue, description]) => ({ configKey, configValue, description })),
  );

  // ---------- 2.5 通知模板（5 场景 · 由代码声明派生 · M3-12） ----------
  // ⚠️ **不给第二份场景列表**：`MESSAGE_TEMPLATE_SPECS` 是唯一真相，
  //    增删场景只改那一处，种子自动跟着变。
  // ⚠️ 种子里只有「微信群兜底」场景是启用的（`leader_delivery`）——
  //    订阅消息渠道需要微信模板 ID，而一期没有微信账号，**强行启用就是假绿灯**。
  const tplRepo = dataSource.getRepository(MessageTemplate);
  await tplRepo.clear();
  await tplRepo.save(
    MESSAGE_TEMPLATE_SPECS.map((s) => ({
      scene: s.scene,
      enabled: s.seed.enabled,
      wechatTemplateId: s.seed.wechatTemplateId,
      groupContent: s.seed.groupContent || null,
      updatedBy: null,
    })),
  );

  // ---------- 3. 供应商（4 家已核验 + 6 家备选 · 均为半成品供货方） ----------
  // ⚠️ **自营口径（M4-0）**：不再写 `type` —— 自营下不存在「承担集散的供应商」，
  //    「出餐型 / 集散型 / 混合型」三分法失效，供应商只有一种角色：半成品供货方。
  const supRepo = dataSource.getRepository(Supplier);

  /**
   * 外卖平台店铺链接构造（原型 P33「外卖平台店铺链接配置」· M5-14 起被用户端 P38 消费）
   *
   * ⚠️ 三处形状必须与 `takeoutLinksOut()` / `readTakeoutLinks()` 的**读写口径**一致：
   *    · 三个平台键（`meituan` / `taobao` / `jd`），**未入驻的平台直接不写键**
   *      （不是写 `{url: null}` —— 读侧把「键不存在」与「值为空」同样当未入驻，
   *        但库里保持最小形状，免得两种「空」在数据里各存一半）；
   *    · `__recommended.url` 里存的是**平台 key**，不是链接（该格复用了 `{url, shopId}`
   *      的形状，命名有误导性 —— 见 `common/utils/takeout.ts` 头注）。
   *
   * ⚠️ 链接是**演示占位**（对齐原型 P33 表格的 `shop_id=100xxx` / `shopId=200xxx` /
   *    `shopId=300xxx` 号段），不代表任何真实店铺。真实链接由运营在
   *    `/supplier/takeout-links` 逐家配置，**不得靠改种子来"上线"**。
   */
  const takeout = (
    shopIds: { meituan?: string; taobao?: string; jd?: string },
    recommended: 'meituan' | 'taobao' | 'jd',
  ): Record<string, { url: string | null; shopId?: string | null }> => {
    const links: Record<string, { url: string | null; shopId?: string | null }> = {};
    if (shopIds.meituan) {
      links.meituan = {
        url: `pages/shop/index?shop_id=${shopIds.meituan}`,
        shopId: shopIds.meituan,
      };
    }
    if (shopIds.taobao) {
      links.taobao = {
        url: `m.taobao.com/page/shop?shopId=${shopIds.taobao}`,
        shopId: shopIds.taobao,
      };
    }
    if (shopIds.jd) {
      links.jd = { url: `pages/shop/index?shopId=${shopIds.jd}`, shopId: shopIds.jd };
    }
    links.__recommended = { url: recommended, shopId: null };
    return links;
  };

  await supRepo.clear();
  await supRepo.save([
    // 出餐型（演示占位名 · C5：不得使用「巡礼之年」）
    {
      id: 1,
      name: '三味屋',
      contactName: '王经理',
      contactPhone: '13900000001',
      // 4 家演示供应商**均为已核验**：出餐链路（S1/S2/S3）要求 canServe=true
      // （合作中 ∧ 资质已通过 ∧ 证照未过期），否则演示环境一进 P21 就被 50001 拦。
      auditStatus: 'approved',
      licenseExpireAt: '2027-12-31',
      auditedBy: 1,
      status: 1,
      payeeType: 'corporate',
      // 证照（M5-14）：用户端 P38 溯源卡的「已通过 X 核验」读这两列**且**要求
      // `audit_status=approved`（有文件 ≠ 核验过）。值均为**演示占位**，非真实证照号。
      businessLicense: '91110105DEMO000001',
      foodLicense: 'JY1110105DEMO000001',
      // 美团 + 淘宝 + 京东（原型 P33：三平台齐全，推荐美团）
      takeoutLinks: takeout({ meituan: '100001', taobao: '200001', jd: '300001' }, 'meituan'),
    },
    {
      id: 2,
      name: '四季鲜蔬',
      contactName: '李经理',
      contactPhone: '13900000002',
      auditStatus: 'approved',
      licenseExpireAt: '2027-12-31',
      auditedBy: 1,
      status: 1,
      payeeType: 'corporate',
      businessLicense: '91110105DEMO000002',
      foodLicense: 'JY1110105DEMO000002',
      // 美团 + 淘宝（**缺京东** —— 原型 P33 特意留一个「⚠️ 缺京东」样本，
      // 用来验证「未入驻是合法状态、端上置灰而不是整行消失」）
      takeoutLinks: takeout({ meituan: '100002', taobao: '200002' }, 'taobao'),
    },
    {
      id: 3,
      name: '京味小馆',
      contactName: '赵经理',
      contactPhone: '13900000003',
      auditStatus: 'approved',
      licenseExpireAt: '2027-12-31',
      auditedBy: 1,
      status: 1,
      payeeType: 'corporate',
      businessLicense: '91110105DEMO000003',
      foodLicense: 'JY1110105DEMO000003',
      // 美团 + 京东（**缺淘宝** —— 原型 P33 的另一个缺项样本）
      takeoutLinks: takeout({ meituan: '100003', jd: '300003' }, 'meituan'),
    },
    {
      id: 4,
      name: '老李家',
      contactName: '孙经理',
      contactPhone: '13900000004',
      auditStatus: 'approved',
      licenseExpireAt: '2027-12-31',
      auditedBy: 1,
      status: 1,
      payeeType: 'corporate',
      businessLicense: '91110105DEMO000004',
      foodLicense: 'JY1110105DEMO000004',
      // 美团 + 淘宝（**缺京东**）
      takeoutLinks: takeout({ meituan: '100004', taobao: '200004' }, 'meituan'),
    },
    // 备选（仅外卖平台跳转，不出餐不分账 · C8：不在用户端溯源页展示）
    {
      id: 5,
      name: '老北京炸酱面',
      contactName: '—',
      contactPhone: '13900000005',
      status: 1,
      payeeType: 'corporate',
    },
    {
      id: 6,
      name: '川渝小炒',
      contactName: '—',
      contactPhone: '13900000006',
      status: 1,
      payeeType: 'corporate',
    },
    {
      id: 7,
      name: '粤式烧腊',
      contactName: '—',
      contactPhone: '13900000007',
      status: 1,
      payeeType: 'corporate',
    },
    {
      id: 8,
      name: '江南私房菜',
      contactName: '—',
      contactPhone: '13900000008',
      status: 1,
      payeeType: 'corporate',
    },
    {
      id: 9,
      name: '轻食沙拉工坊',
      contactName: '—',
      contactPhone: '13900000009',
      status: 1,
      payeeType: 'corporate',
    },
    {
      id: 10,
      name: '西北面点',
      contactName: '—',
      contactPhone: '13900000010',
      status: 1,
      payeeType: 'corporate',
    },
    // ⭐ 去餐化 · 快消品供应商（2026-10-15）：泡面 / 零食 / 饮品组合的出品方
    {
      id: 11,
      name: '优选便利仓',
      contactName: '—',
      contactPhone: '13900000011',
      status: 1,
      payeeType: 'corporate',
    },
    {
      id: 12,
      name: '零食研究所',
      contactName: '—',
      contactPhone: '13900000012',
      status: 1,
      payeeType: 'corporate',
    },
  ]);

  // ---------- 4. 集散中心（4 · C4 表驱动 · = ABox 自有加工/出餐场所） ----------
  // ⚠️ **自营口径（M4-0）**：集散中心即 **ABox 自有加工 / 出餐场所**，
  //    **不归属任何合作供应商** → 不再写 `supplierId`（该列已停用为历史字段）。
  //    `riceFee` / `packFee` 默认 0 的含义是「**未登记**」而非「免费」——
  //    它们是 ABox 自身履约成本、不出付款单，未登记时经营毛利会被系统性高估。
  //    场地必须是 ABox **自有持证场所**（证照地址 = 线上店铺地址 = 实际出餐地址）。
  const dcRepo = dataSource.getRepository(DistributionCenter);
  await dcRepo.clear();
  await dcRepo.save([
    {
      id: 1,
      name: '集散中心 1（国贸/建外）',
      address: '朝阳区建国路 88 号',
      contactName: '王师傅',
      contactPhone: '13800000001',
      riceFee: '0.00',
      packFee: '0.00',
      serviceGroups: [1, 2],
      status: 1,
    },
    {
      id: 2,
      name: '集散中心 2（银泰/建外）',
      address: '朝阳区光华路 21 号',
      contactName: '刘师傅',
      contactPhone: '13800000002',
      riceFee: '0.00',
      packFee: '0.00',
      serviceGroups: [3, 2],
      status: 1,
    },
    {
      id: 3,
      name: '集散中心 3（国贸/远洋）',
      address: '朝阳区东三环中路 65 号',
      contactName: '赵师傅',
      contactPhone: '13800000003',
      riceFee: '0.00',
      packFee: '0.00',
      serviceGroups: [1, 5],
      status: 1,
    },
    {
      id: 4,
      name: '集散中心 4（华贸组）',
      address: '朝阳区四惠东',
      contactName: '钱师傅',
      contactPhone: '13800000004',
      riceFee: '0.00',
      packFee: '0.00',
      serviceGroups: [4],
      status: 1,
    },
  ]);

  // ---------- 5. 商品库 ----------
  // 说明：清单 §五 明确 8 道；另补 4 道主菜以支撑 §六 的 7 个套餐模板
  // ⚠️ C9 修订：`costPrice` 为**商品供价示例值**，实际以「与各供应商逐菜协商价」为准（非固定口径）
  const itemRepo = dataSource.getRepository(Item);
  await itemRepo.clear();
  await itemRepo.save([
    {
      id: 1,
      supplierId: 1,
      name: '红烧肉',
      category: 'main',
      costPrice: '7.50',
      rating: '4.90',
      status: 1,
    },
    {
      id: 2,
      supplierId: 1,
      name: '东坡肉',
      category: 'main',
      costPrice: '8.50',
      rating: '4.80',
      status: 1,
    },
    {
      id: 3,
      supplierId: 1,
      name: '啤酒鸭',
      category: 'main',
      costPrice: '8.00',
      rating: '4.70',
      status: 1,
    },
    {
      id: 4,
      supplierId: 2,
      name: '清炒时蔬',
      category: 'veg',
      costPrice: '3.00',
      rating: '4.60',
      status: 1,
    },
    {
      id: 5,
      supplierId: 2,
      name: '凉拌黄瓜',
      category: 'veg',
      costPrice: '2.20',
      rating: '4.50',
      status: 1,
    },
    {
      id: 6,
      supplierId: 3,
      name: '卤蛋',
      category: 'half',
      costPrice: '1.50',
      rating: '4.60',
      status: 1,
    },
    {
      id: 7,
      supplierId: 4,
      name: '酸辣汤',
      category: 'soup',
      costPrice: '2.00',
      rating: '4.70',
      status: 1,
    },
    {
      id: 8,
      supplierId: 4,
      name: '番茄蛋汤',
      category: 'soup',
      costPrice: '2.00',
      rating: '4.50',
      status: 1,
    },
    // 套餐模板扩展主菜（同归三味屋）
    {
      id: 9,
      supplierId: 1,
      name: '宫保鸡丁',
      category: 'main',
      costPrice: '6.50',
      rating: '4.60',
      status: 1,
    },
    {
      id: 10,
      supplierId: 1,
      name: '清真牛肉',
      category: 'main',
      costPrice: '8.50',
      rating: '4.70',
      status: 1,
    },
    {
      id: 11,
      supplierId: 1,
      name: '番茄鱼',
      category: 'main',
      costPrice: '8.00',
      rating: '4.60',
      status: 1,
    },
    {
      id: 12,
      supplierId: 1,
      name: '咖喱鸡',
      category: 'main',
      costPrice: '6.00',
      rating: '4.50',
      status: 1,
    },
    // ⭐ 去餐化 · 快消品商品（2026-10-15）：category 留空 → 端上回落通用包裹图标
    {
      id: 101,
      supplierId: 11,
      name: '红烧牛肉面',
      category: null,
      costPrice: '4.50',
      rating: '4.80',
      status: 1,
    },
    {
      id: 102,
      supplierId: 11,
      name: '鲜虾鱼板面',
      category: null,
      costPrice: '4.50',
      rating: '4.70',
      status: 1,
    },
    {
      id: 103,
      supplierId: 11,
      name: '冰镇酸梅汤',
      category: null,
      costPrice: '2.00',
      rating: '4.60',
      status: 1,
    },
    {
      id: 104,
      supplierId: 11,
      name: '手冲挂耳咖啡',
      category: null,
      costPrice: '3.00',
      rating: '4.90',
      status: 1,
    },
    {
      id: 105,
      supplierId: 12,
      name: '海盐薯片',
      category: null,
      costPrice: '3.00',
      rating: '4.70',
      status: 1,
    },
    {
      id: 106,
      supplierId: 12,
      name: '每日坚果',
      category: null,
      costPrice: '4.00',
      rating: '4.80',
      status: 1,
    },
    {
      id: 107,
      supplierId: 12,
      name: '乳酸菌小软糖',
      category: null,
      costPrice: '2.50',
      rating: '4.50',
      status: 1,
    },
    {
      id: 108,
      supplierId: 12,
      name: '手工曲奇',
      category: null,
      costPrice: '3.50',
      rating: '4.60',
      status: 1,
    },
    /**
     * ⭐ 2026-12-04 补：**主食（米饭）**
     *
     * 种子里原先**一件 `staple` 都没有**，而 2026-11-26 起「三菜 + 主食」是硬构成：
     * `REQUIRED_SLOTS=[1,2,3]` + 饭类**必填** slot5
     * （`common/utils/meal-template.ts` 的 `STAPLE_REQUIRED_KINDS`，与共享常量
     * `SET_MEAL_COMPOSITION.stapleRequiredFor=['meal']` 逐字同源）。
     *
     * ⇒ 缺了它，**任何 `meal` 模板都建不出来**：`e2e-m3` 的 D7 段（一饭四菜）只能报
     *   「缺少随附档位（随附）—— 饭类必须挂一件主食，如米饭」，而那是**种子缺数据**，
     *   不是模板接口有 bug。同一类缺口还有「种子里没有团员」（见 user 1006）。
     *
     * `category: 'staple'` 非空是必要条件：`dishFitsKind('meal', ...)` 要求
     * `isCookedDish(category)` 为真，主食属现做菜一侧（`main/half/veg/soup/staple`）。
     * ⚠️ 别把它改成 `null`（那是 `fmcg` 侧的标记），否则 meal 模板一律 `kind_mismatch`。
     */
    {
      id: 13,
      supplierId: 10,
      name: '米饭',
      category: 'staple',
      costPrice: '1.00',
      rating: '4.70',
      status: 1,
    },
  ]);

  // ---------- 6. 办公楼（12 栋） ----------
  // ⚠️ 状态三态（M3-7）：1 营业中 / 2 待开通 / 3 已暂停 —— 见 BuildingStatus。
  //    M3-7 之前「待开通」与「已暂停」都写成 2，一值两义；本批次拆开。
  // ⚠️ population 是**运营估算的覆盖人数**（原型 P37 列表「约 N 人」），非实时统计。
  const bRepo = dataSource.getRepository(Building);
  await bRepo.clear();
  await bRepo.save([
    {
      id: 1,
      buildingGroupId: 1,
      name: '国贸三期 A 座',
      address: '建国门外大街 1 号 A 座',
      city: '北京',
      district: '朝阳区',
      population: 520,
      status: 1,
    },
    {
      id: 2,
      buildingGroupId: 1,
      name: '国贸三期 B 座',
      address: '建国门外大街 1 号 B 座',
      city: '北京',
      district: '朝阳区',
      population: 480,
      status: 1,
    },
    {
      id: 3,
      buildingGroupId: 1,
      name: '国贸三期 C 座',
      address: '建国门外大街 1 号 C 座',
      city: '北京',
      district: '朝阳区',
      population: 310,
      status: 2,
    },
    {
      id: 4,
      buildingGroupId: 1,
      name: '国贸三期 D 座',
      address: '建国门外大街 1 号 D 座',
      city: '北京',
      district: '朝阳区',
      population: 250,
      status: 1,
    },
    {
      id: 5,
      buildingGroupId: 2,
      name: '建外 SOHO 北区',
      address: '东三环中路 39 号',
      city: '北京',
      district: '朝阳区',
      population: 480,
      status: 1,
    },
    {
      id: 6,
      buildingGroupId: 3,
      name: '银泰中心 1 栋',
      address: '建国门外大街 2 号 1 栋',
      city: '北京',
      district: '朝阳区',
      population: 360,
      status: 1,
    },
    {
      id: 7,
      buildingGroupId: 3,
      name: '银泰中心 2 栋',
      address: '建国门外大街 2 号 2 栋',
      city: '北京',
      district: '朝阳区',
      population: 320,
      status: 1,
    },
    {
      id: 8,
      buildingGroupId: 4,
      name: '华贸 1 号楼',
      address: '建国路 79 号 1 号楼',
      city: '北京',
      district: '朝阳区',
      population: 380,
      status: 1,
    },
    {
      id: 9,
      buildingGroupId: 4,
      name: '华贸 2 号楼',
      address: '建国路 79 号 2 号楼',
      city: '北京',
      district: '朝阳区',
      population: 280,
      status: 1,
    },
    {
      id: 10,
      buildingGroupId: 4,
      name: '华贸 3 号楼',
      address: '建国路 79 号 3 号楼',
      city: '北京',
      district: '朝阳区',
      population: 260,
      status: 3,
    },
    {
      id: 11,
      buildingGroupId: 5,
      name: '远洋光华 AB 座',
      address: '光华路 9 号 AB 座',
      city: '北京',
      district: '朝阳区',
      population: 320,
      status: 1,
    },
    {
      id: 12,
      buildingGroupId: 5,
      name: '远洋光华 C 座',
      address: '光华路 9 号 C 座',
      city: '北京',
      district: '朝阳区',
      population: 200,
      status: 1,
    },
  ]);

  // ---------- 7. 用户（5 示例用户，与团长一一对应） ----------
  const userRepo = dataSource.getRepository(User);
  await userRepo.save([
    {
      id: 1001,
      openid: 'mock_openid_1001',
      nickname: '李明',
      phone: '18600000001',
      buildingId: 1,
      teamLeaderId: null,
      status: 1,
    },
    {
      id: 1002,
      openid: 'mock_openid_1002',
      nickname: '王芳',
      phone: '18600000002',
      buildingId: 4,
      teamLeaderId: 1,
      status: 1,
    },
    {
      id: 1003,
      openid: 'mock_openid_1003',
      nickname: '张磊',
      phone: '18600000003',
      buildingId: 5,
      teamLeaderId: 1,
      status: 1,
    },
    {
      id: 1004,
      openid: 'mock_openid_1004',
      nickname: '赵静',
      phone: '18600000004',
      buildingId: 6,
      teamLeaderId: 1,
      status: 1,
    },
    {
      id: 1005,
      openid: 'mock_openid_1005',
      nickname: '陈强',
      phone: '18600000005',
      buildingId: 2,
      teamLeaderId: null,
      status: 1,
    },
    /**
     * ⭐ 2026-12-04 补：**一名普通团员**（楼 1 · 归属团长 1 李明）
     *
     * 原先 1001–1005 **全是团长**，种子里一个「只当团员、不当团长」的用户都没有。
     * 而「团长带小团」才是这个业务的常态，于是所有「需要一张归属团长的订单」的
     * 验收都造不出合法样本：
     *   · `e2e-m2` 4.0 只能让团长李明**本人**下单 ⇒ 自购单 ⇒ `isSelfPurchase` 命中
     *     ⇒ **不计佣**（`2ae89c1` 起）⇒ 后面佣金/余额/提现/冻结/流水/月单 29 条连锁红；
     *   · `e2e-coupon-blindbox` 的「团长代退」也只能拿团长自购单去试 ⇒ 代退判据
     *     `isOrderAttributedTo(order.teamLeaderId=null, ...)` 为假 ⇒ 被拒
     *     （判据本身是对的：代退是「团长替团员退」，自购单该走用户自助退款）；
     *   · `e2e-m3` 的 D11 只能跨楼借码，撞 `LEADER_NOT_FOUND`。
     *
     * 三处同一个缺口 ⇒ 补在种子里一处，而不是每个脚本各造一遍。
     * `teamLeaderId: 1` 与 `buildingId: 1` 配套（团长只服务本楼，跨楼会被判成未绑定）。
     */
    {
      id: 1006,
      openid: 'mock_openid_1006',
      nickname: '周敏',
      phone: '18600000006',
      buildingId: 1,
      teamLeaderId: 1,
      status: 1,
    },
  ]);

  // ---------- 8. 团长（5 · 等级/费率/佣金与原型一致） ----------
  // 校验式：月单 × 25.80 × 费率 —— 李明 186×25.80×12% = 575.86 / 王芳 78×10% = 201.24
  // 张磊 42×9% = 97.52 / 赵静 30×9% = 69.66 / 陈强 8×8% = 16.51
  //
  // ⚠️ **`monthOrders` 是「推导值的落库缓存」，不是手工事实**（缺陷 #94 另注 · 2026-09-18）：
  //    `LeaderPromotionService.audit()` 每次晋级审计都会用 `ab_commission` 的**当月份数统计**
  //    重算并回写它（`PromotionService:141-150`）。故这里的 186 / 78 / 42 / 30 / 8 只在
  //    **刚种完、还没跑过任何计佣审计** 时成立；此后会被真实统计覆盖（例如 e2e 在「本月」
  //    给李明造过单，审计后 `month_orders` 就变成那个数）。这不是数据错误，是「演示值 vs 实算值」。
  //    ⭐ 副作用：`level` 只升不降（C2 审计的语义），于是「首席团长本月 7 单」会同时出现
  //    「生效等级 chief」与「业绩测算 trainee」——**这正是缺陷 #94 的样本**，
  //    也是 P16/P20 必须把这两个概念分开显示的原因（见《接口规范》§4.6 `mine` 三字段）。
  const tlRepo = dataSource.getRepository(TeamLeader);
  await tlRepo.save([
    {
      id: 1,
      userId: 1001,
      buildingId: 1,
      phone: '18600000001',
      realName: '李明',
      floor: '12F',
      level: 'chief',
      commissionRate: '0.1200',
      status: 1,
      monthOrders: 186,
      totalOrders: 186,
      invitedFormalCount: 5,
      totalCommission: '575.86',
      agreedAt: new Date('2026-06-01T10:00:00Z'),
    },
    {
      id: 2,
      userId: 1002,
      buildingId: 4,
      phone: '18600000002',
      realName: '王芳',
      floor: '8F',
      level: 'gold',
      commissionRate: '0.1000',
      status: 1,
      monthOrders: 78,
      totalOrders: 78,
      invitedFormalCount: 3,
      totalCommission: '201.24',
      agreedAt: new Date('2026-06-15T10:00:00Z'),
    },
    {
      id: 3,
      userId: 1003,
      buildingId: 5,
      phone: '18600000003',
      realName: '张磊',
      floor: '6F',
      level: 'formal',
      commissionRate: '0.0900',
      status: 1,
      monthOrders: 42,
      totalOrders: 42,
      invitedFormalCount: 1,
      totalCommission: '97.52',
      agreedAt: new Date('2026-07-01T10:00:00Z'),
    },
    {
      id: 4,
      userId: 1004,
      buildingId: 6,
      phone: '18600000004',
      realName: '赵静',
      floor: '15F',
      level: 'formal',
      commissionRate: '0.0900',
      status: 1,
      monthOrders: 30,
      totalOrders: 30,
      invitedFormalCount: 0,
      totalCommission: '69.66',
      agreedAt: new Date('2026-07-10T10:00:00Z'),
    },
    {
      id: 5,
      userId: 1005,
      buildingId: 2,
      phone: '18600000005',
      realName: '陈强',
      floor: '3F',
      level: 'trainee',
      commissionRate: '0.0800',
      status: 1,
      monthOrders: 8,
      totalOrders: 8,
      invitedFormalCount: 0,
      totalCommission: '16.51',
      agreedAt: new Date('2026-09-01T10:00:00Z'),
    },
  ]);

  // ---------- 9. 推荐关系（C2 晋级审计） ----------
  const invRepo = dataSource.getRepository(LeaderInvite);
  await invRepo.save([
    {
      id: 1,
      inviterLeaderId: 1,
      inviteeUserId: 1002,
      inviteeLeaderId: 2,
      channel: 'qrcode',
      bindAt: new Date('2026-06-15T09:00:00Z'),
      isFormal: 1,
      formalAt: new Date('2026-08-01T09:00:00Z'),
    },
    {
      id: 2,
      inviterLeaderId: 1,
      inviteeUserId: 1003,
      inviteeLeaderId: 3,
      channel: 'link',
      bindAt: new Date('2026-07-01T09:00:00Z'),
      isFormal: 1,
      formalAt: new Date('2026-08-20T09:00:00Z'),
    },
    {
      id: 3,
      inviterLeaderId: 1,
      inviteeUserId: 1004,
      inviteeLeaderId: 4,
      channel: 'poster',
      bindAt: new Date('2026-07-10T09:00:00Z'),
      isFormal: 1,
      formalAt: new Date('2026-09-01T09:00:00Z'),
    },
    {
      id: 4,
      inviterLeaderId: null,
      inviteeUserId: 1005,
      inviteeLeaderId: 5,
      channel: 'self',
      bindAt: new Date('2026-09-01T09:00:00Z'),
      isFormal: 0,
    },
  ]);

  // ---------- 10. 套餐模板（7）+ 明细 ----------
  const smRepo = dataSource.getRepository(SetMeal);
  const smiRepo = dataSource.getRepository(SetMealItem);
  await smRepo.save([
    {
      id: 1,
      name: '红烧肉套餐',
      price: '25.80',
      // costPrice = 逐菜供价求和 = 红烧肉 7.50 + 卤蛋 1.50 + 清炒时蔬 3.00 + 米饭 1.00 = 13.00
      costPrice: '13.00', // 示例值：实际按与各供应商逐菜协商价
      oneLiner: '招牌红烧肉 · 本日精选',
      status: 1,
    },
    {
      id: 2,
      name: '东坡肉套餐',
      price: '29.80',
      // costPrice = 逐菜供价求和 = 东坡肉 8.50 + 卤蛋 1.50 + 清炒时蔬 3.00 + 米饭 1.00 = 14.00
      costPrice: '14.00',
      oneLiner: '慢炖东坡肉 · 本日精选',
      status: 1,
    },
    {
      id: 3,
      name: '宫保鸡丁套餐',
      price: '25.80',
      costPrice: '13.50',
      oneLiner: '川味宫保鸡丁 · 本日精选',
      status: 1,
    },
    {
      id: 4,
      name: '清真牛肉套餐',
      price: '28.80',
      costPrice: '15.50',
      oneLiner: '清真牛肉 · 本日精选',
      status: 1,
    },
    {
      id: 5,
      name: '番茄鱼套餐',
      price: '28.80',
      costPrice: '15.00',
      oneLiner: '番茄鱼片 · 本日精选',
      status: 1,
    },
    {
      id: 6,
      name: '啤酒鸭套餐',
      price: '27.80',
      costPrice: '14.50',
      oneLiner: '啤酒鸭 · 本日精选',
      status: 1,
    },
    {
      id: 7,
      name: '咖喱鸡套餐',
      price: '25.80',
      costPrice: '13.00',
      oneLiner: '台式咖喱鸡 · 本日精选',
      status: 1,
    },
    // ⭐ 去餐化 · 快消品套餐（2026-10-15）：kind='fmcg' → 跳过一饭四菜校验、端上隐藏米饭行、切换包裹图标
    {
      id: 8,
      name: '泡面宵夜包',
      price: '25.80',
      costPrice: '14.00',
      oneLiner: '夜宵也能很讲究',
      kind: 'fmcg',
      status: 1,
    },
    {
      id: 9,
      name: '零食能量包',
      price: '25.80',
      costPrice: '13.00',
      oneLiner: '办公室的能量补给站',
      kind: 'fmcg',
      status: 1,
    },
  ]);
  // slot：1 主件（主荤） / 2 辅品（半荤） / 3 素品（素菜） / 4 附品（汤 · **现行构成已不含**） / 5 随附（主食）
  // ⭐ 快消品套餐改用「1 主件 / 2 辅品 / 3 素品 / 4 附品」档位（去餐化，slot 注释见 entity）
  //
  // ⚠️ **现行构成（2026-11-26 用户裁定）**，真源 `common/utils/meal-template.ts` +
  //    `packages/shared-utils/src/biz.ts` 的 `SET_MEAL_COMPOSITION`：
  //      · `REQUIRED_SLOTS = [1,2,3]` —— 主件 / 辅品 / 素品 **各一道**；
  //      · `STAPLE_SLOT = 5` —— **饭类必填**，即「三菜 + 主食」；
  //      · slot 4（附品 / 汤）**已不在允许档位内**：`extra = slots.filter(s => s !== 5 &&
  //        !REQUIRED_SLOTS.includes(s))` 会把它判成「多了不允许的档位」。
  //      · 旧口径「主食由集散中心统一供米（¥2/份）、不计入供应商商品成本、故不建 item」
  //        **已作废**（`common/utils/staple-row.ts` 头注亦明写该口径作废）。现在主食就是
  //        普通商品项（item 13 米饭 / `category='staple'` / supplier 10 / ¥1.00），
  //        必须挂在模板的 slot 5 上 —— 端上首页「主食行」读的就是它
  //        （`splitStapleRow(rawItems)` 只认 `slot === 5`；缺了整行**静默不渲染、接口不报错**）。
  //
  // ⭐ 模板 1 / 2 **已按现行构成修正**为「三菜 + 主食」：它们有 active 排期在用
  //    （#1520/#1521/#1522/#1525），正是「首页主食行不渲染」这个缺陷的直接现场。
  // ⛔ 模板 3–7 **故意保留旧四档** `[1,2,3,4]`（模板 4 连 slot2 都没有，一并保留），
  //    作为「存量旧构成」样本：`scripts/e2e-m3.mjs` 的 D6 靠模板 3 验「后台模板库要把
  //    **不合新口径的历史模板**也照实列出来」。别"顺手"把它们也改成三菜 + 主食 ——
  //    那会让 D6 的存量兼容断言失去样本、直接转红。
  await smiRepo.save([
    { setMealId: 1, itemId: 1, supplierId: 1, slot: 1, shareAmount: '7.50' },
    { setMealId: 1, itemId: 6, supplierId: 3, slot: 2, shareAmount: '1.50' },
    { setMealId: 1, itemId: 4, supplierId: 2, slot: 3, shareAmount: '3.00' },
    // ⭐ slot 5 = 随附（主食）：端上首页「主食行」唯一数据来源（`splitStapleRow` 只认 slot===5）。
    //    ⛔ 别退回 slot: 4 / itemId: 7（旧「一饭四菜」里的汤）—— 那会让首页主食行静默消失。
    { setMealId: 1, itemId: 13, supplierId: 10, slot: 5, shareAmount: '1.00' },
    { setMealId: 2, itemId: 2, supplierId: 1, slot: 1, shareAmount: '8.50' },
    { setMealId: 2, itemId: 6, supplierId: 3, slot: 2, shareAmount: '1.50' },
    { setMealId: 2, itemId: 4, supplierId: 2, slot: 3, shareAmount: '3.00' },
    // ⭐ slot 5 = 随附（主食），同模板 1：这是 #1522 / #1525 active 排期在用的模板。
    { setMealId: 2, itemId: 13, supplierId: 10, slot: 5, shareAmount: '1.00' },
    { setMealId: 3, itemId: 9, supplierId: 1, slot: 1, shareAmount: '6.50' },
    { setMealId: 3, itemId: 6, supplierId: 3, slot: 2, shareAmount: '1.50' },
    { setMealId: 3, itemId: 4, supplierId: 2, slot: 3, shareAmount: '3.00' },
    { setMealId: 3, itemId: 8, supplierId: 4, slot: 4, shareAmount: '2.00' },
    { setMealId: 4, itemId: 10, supplierId: 1, slot: 1, shareAmount: '8.50' },
    { setMealId: 4, itemId: 4, supplierId: 2, slot: 3, shareAmount: '3.00' },
    { setMealId: 4, itemId: 8, supplierId: 4, slot: 4, shareAmount: '2.00' },
    { setMealId: 5, itemId: 11, supplierId: 1, slot: 1, shareAmount: '8.00' },
    { setMealId: 5, itemId: 6, supplierId: 3, slot: 2, shareAmount: '1.50' },
    { setMealId: 5, itemId: 4, supplierId: 2, slot: 3, shareAmount: '3.00' },
    { setMealId: 5, itemId: 7, supplierId: 4, slot: 4, shareAmount: '2.00' },
    { setMealId: 6, itemId: 3, supplierId: 1, slot: 1, shareAmount: '8.00' },
    { setMealId: 6, itemId: 6, supplierId: 3, slot: 2, shareAmount: '1.50' },
    { setMealId: 6, itemId: 4, supplierId: 2, slot: 3, shareAmount: '3.00' },
    { setMealId: 6, itemId: 7, supplierId: 4, slot: 4, shareAmount: '2.00' },
    { setMealId: 7, itemId: 12, supplierId: 1, slot: 1, shareAmount: '6.00' },
    { setMealId: 7, itemId: 6, supplierId: 3, slot: 2, shareAmount: '1.50' },
    { setMealId: 7, itemId: 4, supplierId: 2, slot: 3, shareAmount: '3.00' },
    { setMealId: 7, itemId: 8, supplierId: 4, slot: 4, shareAmount: '2.00' },
    // ⭐ 快消品套餐明细（id 8 泡面宵夜包 / id 9 零食能量包）：slot 1-4 通用档位，shareAmount=供应商成本
    { setMealId: 8, itemId: 101, supplierId: 11, slot: 1, shareAmount: '4.50' },
    { setMealId: 8, itemId: 102, supplierId: 11, slot: 2, shareAmount: '4.50' },
    { setMealId: 8, itemId: 104, supplierId: 11, slot: 3, shareAmount: '3.00' },
    { setMealId: 8, itemId: 103, supplierId: 11, slot: 4, shareAmount: '2.00' },
    { setMealId: 9, itemId: 105, supplierId: 12, slot: 1, shareAmount: '3.00' },
    { setMealId: 9, itemId: 106, supplierId: 12, slot: 2, shareAmount: '4.00' },
    { setMealId: 9, itemId: 107, supplierId: 12, slot: 3, shareAmount: '2.50' },
    { setMealId: 9, itemId: 108, supplierId: 12, slot: 4, shareAmount: '3.50' },
  ]);

  // ---------- 11. 分配与每日菜单（**日期相对**：随运行日自动前移，禁止写死） ----------
  // ⚠️ 历史缺陷：旧实现把 mealDate 写死为某个具体日期，导致「次日套餐」在第二天即失效
  //    （U1 取明日套餐 → 查无分配 → 30005「该办公楼今日未开团」）。
  //    现改为按运行日推算：T+1 = 明日（可下单）· T-1 = 昨日（供 U2 历史归档）。
  const TODAY = todayBj();
  const TOMORROW = tomorrowBj();
  const YESTERDAY = addDays(TODAY, -1);

  const maRepo = dataSource.getRepository(MealAssignment);
  await maRepo.save([
    {
      mealDate: TOMORROW,
      buildingGroupId: 1,
      setMealId: 1,
      distributionCenterId: 1,
      status: 'active',
      publishAt: publishAtOf(TOMORROW),
      cutoffAt: cutoffAtOf(TOMORROW),
      soldCount: 45,
    },
    {
      mealDate: TOMORROW,
      buildingGroupId: 2,
      setMealId: 1,
      distributionCenterId: 1,
      status: 'active',
      soldCount: 0,
    },
    {
      mealDate: TOMORROW,
      buildingGroupId: 3,
      setMealId: 2,
      distributionCenterId: 2,
      status: 'active',
      soldCount: 0,
    },
    {
      mealDate: TOMORROW,
      buildingGroupId: 4,
      setMealId: 3,
      distributionCenterId: 4,
      status: 'pending',
      soldCount: 0,
    },
    {
      mealDate: TOMORROW,
      buildingGroupId: 5,
      setMealId: 4,
      distributionCenterId: 3,
      status: 'pending',
      soldCount: 0,
    },
    // —— 历史归档（T-1）：供 U2 `/home/history` 有数据可查 ——
    {
      mealDate: YESTERDAY,
      buildingGroupId: 1,
      setMealId: 2,
      distributionCenterId: 1,
      status: 'active',
      publishAt: publishAtOf(YESTERDAY),
      cutoffAt: cutoffAtOf(YESTERDAY),
      soldCount: 52,
    },
  ]);

  const sddRepo = dataSource.getRepository(SupplierItemDaily);
  await sddRepo.save([
    {
      supplierId: 1,
      itemId: 1,
      produceDate: TOMORROW,
      planQuantity: 45,
      unitPrice: '7.50',
      status: 'pending',
    },
    {
      supplierId: 2,
      itemId: 4,
      produceDate: TOMORROW,
      planQuantity: 45,
      unitPrice: '3.00',
      status: 'pending',
    },
    {
      supplierId: 3,
      itemId: 6,
      produceDate: TOMORROW,
      planQuantity: 45,
      unitPrice: '1.50',
      status: 'pending',
    },
    {
      supplierId: 4,
      itemId: 7,
      produceDate: TOMORROW,
      planQuantity: 45,
      unitPrice: '2.00',
      status: 'pending',
    },
  ]);

  // ---------- 12. 后台账号 ----------
  const adminRepo = dataSource.getRepository(AdminUser);
  await adminRepo.save([
    // 密码明文 admin123（开发期占位；上线前改为 bcrypt 种子）
    {
      id: 1,
      username: 'admin',
      passwordHash: 'dev_plain:admin123',
      realName: '超级管理员',
      role: 'super_admin',
      status: 1,
    },
    {
      id: 2,
      username: 'finance',
      passwordHash: 'dev_plain:finance123',
      realName: '财务',
      role: 'finance',
      status: 1,
    },
    {
      id: 3,
      username: 'sanweiwu',
      passwordHash: 'dev_plain:supplier123',
      realName: '三味屋',
      role: 'supplier',
      supplierId: 1,
      status: 1,
    },
  ]);

  // ---------- 校验 ----------
  const check = {
    楼群: await bgRepo.count(),
    办公楼: await bRepo.count(),
    团长: await tlRepo.count(),
    推荐关系: await invRepo.count(),
    供应商: await supRepo.count(),
    集散中心: await dcRepo.count(),
    商品: await itemRepo.count(),
    套餐: await smRepo.count(),
    套餐明细: await smiRepo.count(),
    配置: await cfgRepo.count(),
  };

  console.log('✔ 种子导入完成：', JSON.stringify(check, null, 0));
  console.log(
    `  出餐日锚点（随运行日推算）：昨日 ${YESTERDAY}（历史归档）· 今日 ${TODAY} · 明日 ${TOMORROW}（可下单）`,
  );

  // C9 口径修订（2026-09-15）：成本项**可配置**、平台毛利为**结果值**
  // 下面用「示例值」演示等式闭合，实际一律以配置项 / 协商价 / 实际发生额为准
  const demoSupplier = Number(DEMO_SUPPLIER_COST_TOTAL); // 供应商供价（示例）
  const demoSiteFee = 0; // 集散/场地费（复用合作供应商场地 → 默认 0）
  const demoPackingLabor = 0; // 打包人工（兼职）
  const demoDelivery = 0; // 配送费（货拉拉）
  const demoRate = 0.12; // 首席团长
  const demoCommission = Number((Number(UNIT_PRICE) * demoRate).toFixed(2));
  const demoGross =
    Number(UNIT_PRICE) -
    (demoSupplier + demoSiteFee + demoPackingLabor + demoDelivery) -
    demoCommission;

  console.log('  单份结算等式（成本项可配置 · 平台毛利为结果值）：');
  console.log(
    `    售价 ${UNIT_PRICE} = 供价 ${demoSupplier.toFixed(2)}(示例) + 场地 ${demoSiteFee.toFixed(2)} + 打包人工 ${demoPackingLabor.toFixed(2)} + 配送 ${demoDelivery.toFixed(2)} + 佣金 ${demoCommission.toFixed(2)}(首席 12%) + 毛利 ${demoGross.toFixed(2)}(结果值)`,
  );
  console.log(
    '    ⚠️ 供应商供价按逐菜协商、打包人工与配送费按实际发生登记 —— 以上为示例，非固定口径',
  );
  console.log('  测试登录：POST /api/v1/auth/login  { "code": "dev:1001" }  → 李明（首席团长）');

  await dataSource.destroy();
}

main().catch((err) => {
  console.error('✖ 种子导入失败：', err);
  process.exit(1);
});

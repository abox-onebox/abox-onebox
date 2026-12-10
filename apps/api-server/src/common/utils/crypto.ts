import { createHash } from 'crypto';

/**
 * 手机号脱敏（《接口规范》§1.6）
 *   出参一律脱敏：`13800000007` → `138****0007`
 *   ⚠️ 完整手机号仅 `/leader/orders` 导出接口返回，且必须写操作日志。
 */
export function maskPhone(phone?: string | null): string | null {
  if (!phone) return null;
  const digits = phone.replace(/\D/g, '');
  if (digits.length < 7) return '***';
  return `${digits.slice(0, 3)}****${digits.slice(-4)}`;
}

/**
 * 手机号哈希（存 ab_user.phone_hash，用于「同号去重」而不落明文）
 * 加盐取独立盐值，避免明文可枚举。
 */
export function phoneHash(phone: string, salt = 'abox_phone'): string {
  return createHash('sha256')
    .update(`${salt}:${phone.replace(/\D/g, '')}`)
    .digest('hex');
}

/**
 * 收款账号脱敏（银行卡 / 支付宝）
 *   `6222021234567890123` → `6222****0123`
 *   短于 8 位时只留前 2 位 + 掩码。
 *
 * ⚠️ 落库口径（**2026-12-09 起反转**）：`ab_team_leader.payout_account` 与
 *    `ab_withdraw.receive_account` 一律**存全号**，本函数**只用于出参**。
 *    此前注释写的是「一律存脱敏值」，那正是「绑定即永久丢失账号」这个缺陷的源头：
 *    一期出款要「导出清单 → 提交平台」，清单需要完整账号。
 *    ⛔ 出参脱敏、**入库不脱敏**；反向做会导致流程全通、钱打不出去。
 */
export function maskAccount(account?: string | null): string | null {
  if (!account) return null;
  const s = account.replace(/\s/g, '');
  if (s.length <= 8) return `${s.slice(0, 2)}****`;
  return `${s.slice(0, 4)}****${s.slice(-4)}`;
}

/**
 * 收款账号入参校验（**判据单点** · 2026-12-09）
 *
 * ## 为什么必须单独收一个函数
 *
 * 收款账号有**两条写入路径**（团长资料 L15 / 提现申请 L12 的首次顺带绑定）。
 * 两条各写一份判据 ⇒ 必然漂移，而漂移的表现不是报错，是「一边能存、一边不能存」。
 *
 * ## 三条判据
 *
 * 1. **去空白后再判长度** —— 用户习惯把卡号打成 `6222 0000 1111 1234`，
 *    直接拒绝空格会让人反复重试却不知道错在哪；清洗掉空白才是他要的意思。
 * 2. **长度 4–64** —— 列宽是 `varchar(64)`；银行卡最长 19 位、IBAN 34、
 *    支付宝邮箱一般 ≤ 64。下限 4 挡住误触（只敲了 1–2 位）。
 * 3. ⭐ **不得含 `*`** —— 这是本函数存在的**主要理由**：
 *    资料页回显的是脱敏值 `6222****1234`，若用户把它当完整账号再提交，
 *    `maskAccount` 是**幂等**的（再脱敏一次还是同一个串）⇒ **不会报任何错**，
 *    于是库里那条本来就残缺的账号被「确认」了一遍，事后无法分辨它是残缺的还是真的。
 *    唯一能拦住它的地方就是这里。
 *
 * ⚠️ 不抛异常：调用方分属两个模块，错误码与异常类型归各自决定。
 *    本函数只回答「这个入参合不合法」，返回 `error` 文案（可直接展示给用户）。
 */
export function checkPayoutAccount(raw: string): { value: string; error: string | null } {
  // 清洗：去掉全部空白（含从聊天软件复制时带进来的换行/制表符）
  const value = raw.replace(/\s/g, '');
  if (value.length < 4) return { value, error: '收款账号太短，请填写完整账号' };
  if (value.length > 64) return { value, error: '收款账号过长（最多 64 个字符）' };
  if (value.includes('*')) {
    return { value, error: '收款账号不能是带 **** 的脱敏值，请重新填写完整账号' };
  }
  return { value, error: null };
}

/**
 * 身份证号脱敏（出参用 · 2026-12-10）
 *
 *   `11010519491231002X` → `110************02X`
 *
 * ⚠️ 只保留**前 3 位（省级码）+ 后 4 位**，中段按长度补 `*`。
 *    保留前 6 位会暴露户籍区县，而这里脱敏的目的只是「让人认出是不是自己那张」，
 *    不是「让人核对区县」—— 末 4 位 + 长度已经够辨认。
 * ⚠️ 与 `maskAccount` 一样是**幂等**的：对已脱敏值再调用返回同一个串。
 */
export function maskIdCard(id?: string | null): string | null {
  if (!id) return null;
  const s = id.replace(/\s/g, '');
  if (s.length <= 7) return '***';
  return `${s.slice(0, 3)}${'*'.repeat(s.length - 7)}${s.slice(-4)}`;
}

/** 18 位身份证校验位权重与映射（GB 11643-1999） */
const ID_WEIGHTS = [7, 9, 10, 5, 8, 4, 2, 1, 6, 3, 7, 9, 10, 5, 8, 4, 2] as const;
const ID_CHECK_CODES = '10X98765432';

/**
 * 身份证号入参校验（**判据单点** · 2026-12-10）
 *
 * ## 为什么现在必须有这一列
 *
 * 《互联网平台企业涉税信息报送规定》（国务院令 810 号）要求报送从业人员
 * 「姓名 + 证件类型 + **证件号码**」；灵活用工平台代发同样认身份证。
 * 此前全库**没有任何身份证字段** —— 两条出款/报送通路都被这一列卡死。
 *
 * ## 判据（五条，缺一不可）
 *
 * 1. **去空白 + 转大写** —— 末位 `x` 是常见输入，`X` 才是规范写法；
 *    不清洗会让同一张证出现两个字符串。
 * 2. ⭐ **不得含 `*`** —— 与 `checkPayoutAccount` **完全同一个理由**：
 *    回显的是脱敏值 `110************02X`，用户若把它当完整号码再提交，
 *    `maskIdCard` 幂等 ⇒ **不报任何错**，残 data 被「确认」一遍。
 * 3. **必须 18 位** —— 一代 15 位证 2013 年起已停用，税局模板只认 18 位；
 *    收下 15 位等于收下一份报不出去的号码。
 * 4. **出生日期必须是真实日期** —— `20261301` 这种能通过纯正则，
 *    但报送到税局会因「证件号码不合法」被整批退回。
 * 5. **校验位（GB 11643）** —— 唯一能拦住「随手敲 18 位」的一条。
 *
 * ⚠️ 不抛异常：错误码归调用方决定，本函数只回答「合不合法」。
 */
export function checkIdCard(raw: string): { value: string; error: string | null } {
  const value = raw.replace(/\s/g, '').toUpperCase();
  if (!value) return { value, error: '请填写身份证号' };
  if (value.includes('*')) {
    return { value, error: '身份证号不能是带 **** 的脱敏值，请重新填写完整号码' };
  }
  if (value.length !== 18) {
    return { value, error: '身份证号应为 18 位（一代 15 位证已停用，请填写 18 位）' };
  }
  if (!/^\d{17}[\dX]$/.test(value)) {
    return { value, error: '身份证号只能包含数字，末位可为 X' };
  }
  // 出生日期段（第 7–14 位）：必须是真实存在的日期，且不能晚于今天
  const y = Number(value.slice(6, 10));
  const m = Number(value.slice(10, 12));
  const d = Number(value.slice(12, 14));
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (
    y < 1900 ||
    dt.getUTCFullYear() !== y ||
    dt.getUTCMonth() !== m - 1 ||
    dt.getUTCDate() !== d ||
    dt.getTime() > Date.now()
  ) {
    return { value, error: '身份证号中的出生日期不合法' };
  }
  // 校验位
  let sum = 0;
  for (let i = 0; i < 17; i += 1) sum += Number(value[i]) * ID_WEIGHTS[i];
  if (ID_CHECK_CODES[sum % 11] !== value[17]) {
    return { value, error: '身份证号校验位不匹配，请核对后重填' };
  }
  return { value, error: null };
}

/** 简易 UUID v4（幂等键兜底 / mock 场景，无需引入 uuid 依赖） */
export function uuidV4(): string {
  const hex = createHash('sha1')
    .update(`${Date.now()}_${Math.random()}_${process.hrtime.bigint().toString()}`)
    .digest('hex');
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    `4${hex.slice(13, 16)}`,
    `a${hex.slice(17, 20)}`,
    hex.slice(20, 32),
  ].join('-');
}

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
 * ⚠️ 落库口径：`ab_team_leader.payout_account` 与 `ab_withdraw.receive_account`
 *    一律**存脱敏值**（业务只需展示与人工核对末四位，无需完整账号）。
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

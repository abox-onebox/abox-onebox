/**
 * 身份证号契约：校验位 / 脱敏 / 「别把脱敏值当全号」（2026-12-10）
 *
 * ## 这批测试防的是什么
 *
 * 加这一列的直接原因是税务报送与平台代发都要求「证件号码」，但真正的风险
 * 不在「列有没有加」，而在**加完之后没人能保证值是对的**：
 *
 * 1. **随手敲 18 位**（`110105194912310021`）能过纯正则，却过不了 GB 11643 校验位。
 *    税局对不合法证件号是**整批退回** —— 一个人的错号会让整个季度的报送都进不去。
 * 2. **把回显的脱敏值当全号提交**：资料页回显 `110************02X`，
 *    而 `maskIdCard` 对已脱敏串**幂等**（再脱一次还是同一个串）⇒ 不报任何错，
 *    残缺数据被「确认」一遍。与 `checkPayoutAccount` 的 `*` 判据同一个坑。
 * 3. **出生日期段是假的**（`20261301`、`18990230`）—— 正则也拦不住。
 *
 * 所以断言必须成对：合法号**必须过**、每一种错号**必须被拦**。
 * 只测「合法能过」的测试，在判据退化成 `return {value, error:null}` 时照样全绿。
 *
 * ⚠️ 下面用的合法号 `11010519491231002X` 是**公开的校验位样例**（GB 11643 算例），
 *    不是真实公民信息；`110105194912310021` 是它**末位被改错**的负样本。
 */
import { checkIdCard, maskIdCard } from '../../src/common/utils/crypto';

/** 校验位正确的样例（前 6 位 110105 = 北京朝阳，中段为样例生日） */
const VALID = '11010519491231002X';
/** 与 VALID 只差末位：校验位应当不匹配 */
const BAD_CHECKSUM = '110105194912310021';

describe('checkIdCard：合法号必须通过', () => {
  it('标准 18 位（末位 X）通过，并转成大写', () => {
    expect(checkIdCard(VALID.toLowerCase())).toEqual({ value: VALID, error: null });
  });

  it('清洗用户带进来的空格（1234 5678 这类分段输入）', () => {
    expect(checkIdCard('110105 19491231 002X')).toEqual({ value: VALID, error: null });
  });

  it('末位是数字的合法号同样通过（不能用「末位必须 X」当判据）', () => {
    // 110105 19900307 001 + 校验位 7 —— 末位是数字，独立算出的合法样例
    expect(checkIdCard('110105199003070017')).toEqual({
      value: '110105199003070017',
      error: null,
    });
  });
});

describe('checkIdCard：每一种错号都必须被拦下', () => {
  it('校验位不匹配 → 报错（只差最后一位）', () => {
    const r = checkIdCard(BAD_CHECKSUM);
    expect(r.error).toBeTruthy();
    expect(r.error).toContain('校验位');
  });

  it('含 * 的脱敏值 → 必须拒收（幂等陷阱）', () => {
    const masked = maskIdCard(VALID) as string;
    const r = checkIdCard(masked);
    expect(r.error).toBeTruthy();
    expect(r.error).toContain('脱敏');
  });

  it('15 位一代证 → 拒收（税局模板只认 18 位）', () => {
    expect(checkIdCard('110105491231002').error).toBeTruthy();
  });

  it('16 位 / 19 位 → 拒收（长度判据不能只写 >=18）', () => {
    expect(checkIdCard(`${VALID}1`).error).toBeTruthy();
    expect(checkIdCard(VALID.slice(0, 16)).error).toBeTruthy();
  });

  it('含字母（非末位 X）→ 拒收', () => {
    expect(checkIdCard('11010519491231002A').error).toBeTruthy();
  });

  it('出生日期不合法（13 月 / 2 月 30 日）→ 拒收', () => {
    // 把月份改成 13：110105 19491331 002X
    expect(checkIdCard('110105194913310025').error).toContain('出生日期');
    // 2 月 30 日：110105 19490230 002X
    expect(checkIdCard('110105194902300028').error).toContain('出生日期');
  });

  it('空串 → 提示填写（不能静默当合法）', () => {
    expect(checkIdCard('   ').error).toBeTruthy();
  });
});

describe('maskIdCard：脱敏形态与幂等', () => {
  it('保留前 3 后 4，中段按长度补 *', () => {
    // 用拼接构造期望值，不手数星号：18 位 = 前 3 + 11 个 * + 后 4
    expect(maskIdCard(VALID)).toBe(`${VALID.slice(0, 3)}${'*'.repeat(11)}${VALID.slice(-4)}`);
  });

  it('长度不变（前 3 + 掩码 + 后 4 = 原长），便于人一眼辨认是不是自己那张', () => {
    const masked = maskIdCard(VALID) as string;
    expect(masked).toHaveLength(VALID.length);
  });

  it('幂等：对已脱敏值再脱一次结果不变', () => {
    const once = maskIdCard(VALID) as string;
    expect(maskIdCard(once)).toBe(once);
  });

  it('null / 空 → null（出参不能出现 "undefined" 字符串）', () => {
    expect(maskIdCard(null)).toBeNull();
    expect(maskIdCard('')).toBeNull();
  });
});

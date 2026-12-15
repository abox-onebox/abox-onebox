/**
 * `ab_withdraw.payout_batch_no` 长度契约（2026-12-14 生产事故）
 *
 * ## 事故
 *
 * 12-14 15:49 首次**真正成功**发起微信商家转账，微信已受理并返回
 * `transfer_bill_no = 1330001001207072612140091066921290`（**34 位**），
 * 随后写库报 `Data too long for column 'payout_batch_no'`（当时列是 `varchar(32)`）：
 * 钱已发出、状态没落到 `paying`、`package_info` 也没存下。
 *
 * ⛔ 前两次（12-12）都被 `NOT_ENOUGH` 挡在**建单之前**，所以这个缺陷
 *    直到「余额到位、请求真正成功」那一刻才暴露 —— 失败路径跑熟了，成功路径没跑过。
 *
 * ## 这条测试钉什么
 *
 * 钉的是**实体声明**（迁移与生产 DDL 都以它为契约源），不是钉某个数字好记：
 * 只要有人把 `length` 改回小于 34，这里必红。
 */
import { getMetadataArgsStorage } from 'typeorm';

import { Withdraw } from '../../src/database/entities/withdraw.entity';

describe('ab_withdraw.payout_batch_no 长度契约', () => {
  it('字段长度必须容纳微信 transfer_bill_no（实测 34 位）', () => {
    const col = getMetadataArgsStorage().columns.find(
      (c) => c.target === Withdraw && c.propertyName === 'payoutBatchNo',
    );

    expect(col).toBeDefined();

    const options = col?.options as { length?: number | string } | undefined;
    const length = Number(options?.length ?? 0);

    expect(Number.isFinite(length)).toBe(true);
    expect(length).toBeGreaterThanOrEqual(34);
  });

  it('真实样本确实超过旧的 32 位（防止把判据写松）', () => {
    const sample = '1330001001207072612140091066921290';

    expect(sample).toHaveLength(34);
    expect(sample.length).toBeGreaterThan(32);
  });
});

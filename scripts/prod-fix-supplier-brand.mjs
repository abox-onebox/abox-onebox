#!/usr/bin/env node
/**
 * prod-fix-supplier-brand.mjs —— 修正「饮品位品牌错配」与「假证照数据」
 * ------------------------------------------------------------------
 * 背景（2026-11-26 提审前核查）：
 *   种子脚本把 slot5 的饮品**直接挂到当日主商品的供应商**上，于是端上首页饮品行
 *   出现「元气森林气泡水 / 来自：旺旺」「可口可乐 / 来自：康师傅」这类错配。
 *   端上 `itemsOfSetMeal()` 取的是 `ab_set_meal_item.supplier_id`（不是 `ab_item`
 *   自己的 supplier_id），故**只改这张表**即可同时修正首页与追溯页。
 *
 * 同时清理两处遗留（2026-09 餐饮路线产物，改预包装零售后不该存在）：
 *   · `business_license` / `food_license` 是种子写的 DEMO 假编号
 *     （形如 `91110105DEMO00000013`），端上资质页会原样显示「编号 9111…」；
 *   · `store_photos` 里 category='license' 的条目指向一张 **AI 生成的空白
 *     食品经营许可证模板**（字段全是省略号、带 WORKBUDDY 水印、印章是福州鼓楼区），
 *     7 个品牌共用同一张 —— 属伪造证照，必须清掉。
 *   · 同一列的 URL 还是 `http://154.8.164.180:8081`（http + IP），
 *     小程序正式版加载必失败，一并改成 https 域名。
 *
 * 设计要点：
 *   ✅ 默认 dry-run，必须 --apply 才写库；写后回读自检。
 *   ✅ 供应商按 `name` 幂等：已存在则复用，不重复插入。
 *   ✅ 只动这 7 个套餐与这 7 家供应商，不扫描全库。
 *
 * 运行（容器内，env 已注入 DB_*）：
 *   docker cp scripts/prod-fix-supplier-brand.mjs abox-api-prod:/app/fix-brand.mjs
 *   docker exec -i abox-api-prod node /app/fix-brand.mjs            # 预演
 *   docker exec -i abox-api-prod node /app/fix-brand.mjs --apply    # 写入
 */

import { createConnection } from 'mysql2/promise';

/** 本次要处理的 7 个「零食盒」套餐 */
const MEAL_IDS = [17, 18, 19, 20, 21, 22, 23];

/**
 * slot5 应归属的品牌
 * key = 商品名（`ab_item.name`），value = 品牌（`ab_supplier.name`）
 * ⚠️ 「旺旺碎冰冰」归旺旺 —— 这张表按**商品本身的品牌**写，不按套餐主商品写。
 */
const BEVERAGE_BRAND = {
  '可口可乐 330ml': '可口可乐',
  元气森林气泡水: '元气森林',
  '椰树椰汁 245ml': '椰树',
  今麦郎凉白开: '今麦郎',
  和其正凉茶: '和其正',
  娃哈哈营养快线: '娃哈哈',
  旺旺碎冰冰: '旺旺',
};

/** 需要清掉假执照编号的供应商（7 个零食品牌） */
const BRAND_SUPPLIER_IDS = [13, 15, 16, 17, 18, 19, 20];

const OLD_BASE = /^http:\/\/154\.8\.164\.180:8081/;
const NEW_BASE = 'https://api.xunlizhinian.cn';

function parsePhotos(v) {
  if (v == null) return null;
  if (Array.isArray(v)) return v;
  if (Buffer.isBuffer(v)) v = v.toString('utf8');
  if (typeof v === 'string') {
    try {
      return JSON.parse(v);
    } catch {
      return null;
    }
  }
  return null;
}

async function main() {
  const apply = process.argv.includes('--apply');
  const cfg = {
    host: process.env.DB_HOST ?? '127.0.0.1',
    port: Number(process.env.DB_PORT ?? 3306),
    user: process.env.DB_USER ?? 'root',
    password: process.env.DB_PASSWORD ?? '',
    database: process.env.DB_DATABASE ?? 'abox_onebox',
    connectTimeout: 10000,
  };
  console.log('=== 饮品品牌映射 + 假证照清理 ===');
  console.log(
    `模式 ${apply ? 'APPLY' : 'DRY-RUN'}  DB ${cfg.user}@${cfg.host}:${cfg.port}/${cfg.database}`,
  );

  const conn = await createConnection(cfg);
  const run = async (sql, params) => {
    if (!apply) return [{ affectedRows: 0, insertId: -1 }];
    return conn.query(sql, params);
  };

  // ---------- 1. 现状 ----------
  const [slot5] = await conn.query(
    `SELECT i.set_meal_id AS meal, i.item_id AS itemId, i.supplier_id AS curSup,
            it.name AS itemName, s.name AS curBrand
       FROM ab_set_meal_item i
       JOIN ab_item it ON it.id = i.item_id
       LEFT JOIN ab_supplier s ON s.id = i.supplier_id
      WHERE i.slot = 5 AND i.set_meal_id IN (?)
      ORDER BY i.set_meal_id`,
    [MEAL_IDS],
  );
  console.log(`\n[现状] slot5 共 ${slot5.length} 行`);
  for (const r of slot5) {
    const want = BEVERAGE_BRAND[r.itemName] ?? '（未登记）';
    const flag = want === r.curBrand ? 'OK ' : 'FIX';
    console.log(`  ${flag} 套餐${r.meal} ${r.itemName} → 现「${r.curBrand}」应为「${want}」`);
  }

  // ---------- 2. 补齐缺失的品牌供应商 ----------
  const needed = [...new Set(Object.values(BEVERAGE_BRAND))];
  const [existing] = await conn.query(
    `SELECT id, name FROM ab_supplier WHERE name IN (?) AND deleted_at IS NULL`,
    [needed],
  );
  const brandId = new Map(existing.map((r) => [r.name, Number(r.id)]));
  const toCreate = needed.filter((n) => !brandId.has(n));
  console.log(`\n[供应商] 已存在 ${existing.length} 个，需新建 ${toCreate.length} 个：`);
  for (const n of existing) console.log(`  复用 #${n.id} ${n.name}`);
  for (const n of toCreate) console.log(`  新建 ${n}`);

  for (const name of toCreate) {
    const [res] = await run(
      `INSERT INTO ab_supplier
         (name, type, contact_name, contact_phone, share_rate, payee_type,
          status, total_served, version, audit_status, created_at, updated_at)
       VALUES (?, 'dish', 'ABox', '', 0.0000, 'corporate', 1, 0, 0, 'approved', NOW(3), NOW(3))`,
      [name],
    );
    if (apply) brandId.set(name, Number(res.insertId));
    else brandId.set(name, -1);
    console.log(`  ${apply ? '已建' : '将建'} ${name} → id=${apply ? res.insertId : '(dry)'}`);
  }

  // ---------- 3. 重指 slot5 ----------
  console.log('\n[重指] set_meal_item.supplier_id');
  for (const r of slot5) {
    const want = BEVERAGE_BRAND[r.itemName];
    if (!want) continue;
    if (want === r.curBrand) continue;
    const id = brandId.get(want);
    if (!apply) {
      console.log(`  将改 套餐${r.meal} ${r.itemName} → 「${want}」`);
      continue;
    }
    if (!id || id < 0) {
      console.log(`  [跳过] 套餐${r.meal} 找不到「${want}」的供应商 id`);
      continue;
    }
    const [res] = await conn.query(
      `UPDATE ab_set_meal_item SET supplier_id = ? WHERE set_meal_id = ? AND slot = 5`,
      [id, r.meal],
    );
    console.log(
      `  已改 套餐${r.meal} ${r.itemName} → 「${want}」(#${id}) rows=${res.affectedRows}`,
    );
  }

  // ---------- 4. 清 DEMO 假编号 ----------
  const [demoRows] = await conn.query(
    `SELECT id, name, business_license AS bl, food_license AS fl
       FROM ab_supplier WHERE id IN (?)`,
    [BRAND_SUPPLIER_IDS],
  );
  const hasDemo = demoRows.filter(
    (r) => (r.bl && String(r.bl).includes('DEMO')) || (r.fl && String(r.fl).includes('DEMO')),
  );
  console.log(`\n[假编号] 命中 ${hasDemo.length} 家带 DEMO 编号`);
  for (const r of hasDemo) console.log(`  #${r.id} ${r.name}: ${r.bl ?? '-'} / ${r.fl ?? '-'}`);
  if (hasDemo.length) {
    const [res] = await run(
      `UPDATE ab_supplier SET business_license = NULL, food_license = NULL
        WHERE id IN (?) AND (business_license LIKE '%DEMO%' OR food_license LIKE '%DEMO%')`,
      [BRAND_SUPPLIER_IDS],
    );
    console.log(`  ${apply ? '已清空' : '将清空'} rows=${apply ? res.affectedRows : '(dry)'}`);
  }

  // ---------- 5. store_photos：删 license 类目 + 换 https ----------
  const [photoRows] = await conn.query(
    `SELECT id, name, store_photos AS photos FROM ab_supplier WHERE id IN (?)`,
    [BRAND_SUPPLIER_IDS],
  );
  console.log('\n[门店照] 处理 license 类目与 http 域名');
  for (const r of photoRows) {
    const arr = parsePhotos(r.photos);
    if (!arr) {
      console.log(`  #${r.id} ${r.name}: 无照片`);
      continue;
    }
    const kept = arr
      .filter((p) => p && p.category !== 'license')
      .map((p) => ({
        ...p,
        url: typeof p.url === 'string' ? p.url.replace(OLD_BASE, NEW_BASE) : p.url,
      }));
    const dropped = arr.length - kept.length;
    const changedUrl = arr.filter((p) => typeof p.url === 'string' && OLD_BASE.test(p.url)).length;
    console.log(
      `  #${r.id} ${r.name}: ${arr.length} → ${kept.length}（删 license ${dropped}，改域名 ${changedUrl}）`,
    );
    if (apply && (dropped > 0 || changedUrl > 0)) {
      await conn.query(`UPDATE ab_supplier SET store_photos = ? WHERE id = ?`, [
        JSON.stringify(kept),
        r.id,
      ]);
    }
  }

  // ---------- 6. 自检 ----------
  if (apply) {
    console.log('\n=== 写后自检 ===');
    const [after] = await conn.query(
      `SELECT i.set_meal_id AS meal, it.name AS itemName, s.name AS brand
         FROM ab_set_meal_item i
         JOIN ab_item it ON it.id = i.item_id
         LEFT JOIN ab_supplier s ON s.id = i.supplier_id
        WHERE i.slot = 5 AND i.set_meal_id IN (?) ORDER BY i.set_meal_id`,
      [MEAL_IDS],
    );
    let bad = 0;
    for (const r of after) {
      const want = BEVERAGE_BRAND[r.itemName];
      const ok = want === r.brand;
      if (!ok) bad++;
      console.log(`  ${ok ? 'OK ' : 'XX '} 套餐${r.meal} ${r.itemName} → ${r.brand}`);
    }
    const [demoLeft] = await conn.query(
      `SELECT COUNT(*) AS n FROM ab_supplier
        WHERE id IN (?) AND (business_license LIKE '%DEMO%' OR food_license LIKE '%DEMO%')`,
      [BRAND_SUPPLIER_IDS],
    );
    const [licLeft] = await conn.query(
      `SELECT COUNT(*) AS n FROM ab_supplier
        WHERE id IN (?) AND JSON_SEARCH(store_photos, 'one', 'license', NULL, '$[*].category') IS NOT NULL`,
      [BRAND_SUPPLIER_IDS],
    );
    const [httpLeft] = await conn.query(
      `SELECT COUNT(*) AS n FROM ab_supplier
        WHERE id IN (?) AND JSON_SEARCH(store_photos, 'one', 'http://154.8.164.180:8081%', NULL, '$[*].url') IS NOT NULL`,
      [BRAND_SUPPLIER_IDS],
    );
    console.log(`  品牌不符 ${bad} 行（应为 0）`);
    console.log(`  残留 DEMO 编号 ${demoLeft[0].n} 家（应为 0）`);
    console.log(`  残留 license 照片 ${licLeft[0].n} 家（应为 0）`);
    console.log(`  残留 http/IP 地址 ${httpLeft[0].n} 家（应为 0）`);
  }

  await conn.end();
  console.log(`\n${apply ? '完成' : '预演结束（未写库，加 --apply 生效）'}`);
}

main().catch((e) => {
  console.error('[失败]', e?.message ?? e);
  process.exit(1);
});

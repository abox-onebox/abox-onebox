<script setup lang="ts">
import { computed, onMounted, reactive, ref } from 'vue';
import { ElMessage, ElMessageBox } from 'element-plus';

import { useNarrow } from '@/composables/use-narrow';

import DeliveryProofDialog from './components/delivery-proof-dialog.vue';

import {
  advanceDeliveryStatus,
  completeDelivery,
  fetchAdminDeliveryBuildings,
  fetchDeliveries,
  fetchLeaderCopy,
  patchDelivery,
  type DeliveryAdvanceResult,
  type DeliveryBuildingRow,
  type DeliveryListResult,
  type DeliveryPatchBody,
  type DeliveryRow,
} from '@/api/delivery';
import {
  fetchIncidents,
  handleIncident,
  type DeliveryIncidentItem,
  type DeliveryIncidentListResult,
} from '@/api/incident';

/**
 * 配送单管理（运营后台 · M5-1 · D61 查看 / D62 人工修正 · M5-8 · D63 状态推进）
 *
 * 收口挂账 #61：跑批对已存在的配送单**跳过不覆盖**（保护人工录入的司机 / 车牌），
 * 代价是份数也被一起冻住 —— 在此之前**没有任何页面能改**，口子只在 DBA 手里。
 *
 * ⭐ M5-8 补 D63：在此之前**配送状态也推进不了**（只有接口、没有入口），
 *    而「发车 / 送达」正是订单 `cooked → delivering → delivered` 的**唯一驱动** ——
 *    订单于是永远停在 `cut_off`、佣金永不产生、且**不报任何错**（《缺陷与陷阱》#79）。
 *    本页的「推进」按钮就是那条链在**运营手上**的入口。
 *
 * ⚠️ 份数与订单不符 **不等于「被人改过」**：也可能是截单后订单侧退款 / 取消，
 *    而配送单份数在截单时已定格、不会跟着降。本页不区分这两者（系统也无法），
 *    只如实标出差异并给出排查入口（操作日志 `module=delivery`）。口径说明
 *    由服务端随出参下发（`note`），端上原样展示、不复制第二份文案。
 */
const loading = ref(false);
const saving = ref(false);
const date = ref('');
const status = ref('');
const data = ref<DeliveryListResult | null>(null);

const rows = computed<DeliveryRow[]>(() => data.value?.list ?? []);
const statusOptions = computed(() => data.value?.statusOptions ?? []);

/**
 * 窄屏（员工在楼门口用手机点「货已到楼」）—— 判据唯一真源是 `useNarrow()`
 *
 * ## 为什么这一页必须做
 * 交付现场没有电脑：员工站在楼门口，手里只有手机。桌面版是 9 列宽表 +
 * 248px 固定操作列（内容最小宽 ≈ 1200px），390px 视口上必须横向滑动才能点到
 * 「一键完成」—— 拇指目标被推到屏幕外，等于没有入口。
 *
 * ## 为什么窄屏只保留「一键完成」
 * 与 `finance/commission.vue` 同一裁定：后台移动端只做**关键路径**，不做全站
 * 响应式。现场要回答的问题只有一个「货到没到」；改件数 / 录司机 / 单步推进
 * 都带语义判断（改数要写原因、连点会跳级），留在桌面端做。
 */
const { narrow } = useNarrow();

/**
 * 窄屏汇总：已到几个楼群 / 共几个
 *
 * ⚠️ 终态判据用 `nextOf() === null`（= 履约流最后一态），**不写死 `'arrived'`**：
 *    状态枚举一旦改名或增删，写死的那份会静默变成「恒 0 已到」。
 */
const arrivedCount = computed(() => rows.value.filter((r) => !nextOf(r.status)).length);

/**
 * 履约流顺序与中文名 —— **全部取自服务端下发的 `statusOptions`**
 *
 * ⚠️ 端上刻意**不写第二份** `['pending','called','en_route','arrived']`：
 *    顺序与文案各写一份就会各错各的（同族 #15 / #63 / #67 / #76），
 *    而 `statusOptions` 正是服务端按 `DELIVERY_STATUS_ORDER` 生成的那一份。
 */
const labelOf = (v: string) => statusOptions.value.find((o) => o.value === v)?.label ?? v;

function nextOf(cur: string): string | null {
  const order = statusOptions.value.map((o) => o.value);
  const i = order.indexOf(cur);
  return i >= 0 && i < order.length - 1 ? order[i + 1] : null;
}

async function load() {
  loading.value = true;
  try {
    const r = await fetchDeliveries({
      date: date.value || undefined,
      status: status.value || undefined,
    });
    data.value = r;
    // 服务端 `date` 缺省时自行推导了「最近有单的出餐日」—— 回填选择器，让端上与之一致
    if (r.date) date.value = r.date;
    await Promise.all([loadIncidents(), loadBuildings()]);
  } catch (e) {
    ElMessage.error((e as Error).message || '加载失败');
  } finally {
    loading.value = false;
  }
}

// ---------------------------------------------------------------- 楼级送达（2026-12-09）

/**
 * 每张配送单的楼级到达明细
 *
 * 配送单粒度是「交付日 × 楼群」，而一个楼群可含**多栋楼**（线上「国贸三期组」= A/B/C/D）。
 * 运营必须能看出「A 座到了、B 座还在车上」—— 否则「一键完成」会把整群一起标成
 * 已送达，团长据此下楼会跑空，且事后从日志里看不出是哪栋。
 */
const bldOf = ref<Record<number, DeliveryBuildingRow[] | null>>({});
const bldVisible = ref(false);
const bldRow = ref<DeliveryRow | null>(null);
const bldList = ref<DeliveryBuildingRow[]>([]);
const bldLoading = ref(false);
const bldBusyKey = ref<string | null>(null);

async function loadBuildings(): Promise<void> {
  const ids = rows.value.map((r) => r.id);
  if (!ids.length) {
    bldOf.value = {};
    return;
  }
  const pairs = await Promise.all(
    ids.map(async (id) => {
      try {
        return [id, await fetchAdminDeliveryBuildings(id)] as const;
      } catch {
        // 拉不到记 null：列上显示 `—`，而不是假装「0/0 栋」
        return [id, null] as const;
      }
    }),
  );
  bldOf.value = Object.fromEntries(pairs);
}

/** 「已到 X / Y 栋」；拉不到明细时显示 `—`（可区分「没数据」与「一栋都没到」） */
function bldSummary(id: number): string {
  const list = bldOf.value[id];
  if (!list) return '—';
  if (!list.length) return '无楼';
  return `${list.filter((b) => b.arrived).length}/${list.length} 栋`;
}

/** 部分到达用橙色：这是最容易被人当成「全送到了」的状态 */
function bldTone(id: number): 'ok' | 'warn' | 'plain' {
  const list = bldOf.value[id];
  if (!list || !list.length) return 'plain';
  const done = list.filter((b) => b.arrived).length;
  if (done === 0) return 'plain';
  return done === list.length ? 'ok' : 'warn';
}

async function openBuildings(row: DeliveryRow, preloaded?: DeliveryBuildingRow[]): Promise<void> {
  bldRow.value = row;
  bldList.value = preloaded ?? bldOf.value[row.id] ?? [];
  bldVisible.value = true;
  if (!preloaded && !bldList.value.length) {
    bldLoading.value = true;
    try {
      bldList.value = await fetchAdminDeliveryBuildings(row.id);
    } catch (e) {
      ElMessage.error((e as Error).message || '楼级明细加载失败');
    } finally {
      bldLoading.value = false;
    }
  }
}

async function completeBuildingInDialog(b: DeliveryBuildingRow): Promise<void> {
  const row = bldRow.value;
  if (!row || b.arrived) return;
  bldBusyKey.value = `${row.id}:${b.buildingId}`;
  try {
    const r = await completeDelivery(row.id, {
      version: row.version,
      note: '运营按楼标记到达',
      buildingId: b.buildingId,
    });
    ElMessage.success(r.note || '已记为到达');
    bldList.value = await fetchAdminDeliveryBuildings(row.id);
    const keepId = row.id;
    await load();
    const fresh = rows.value.find((x) => x.id === keepId);
    if (fresh) bldRow.value = fresh;
  } catch (e) {
    ElMessage.error((e as Error).message || '标记失败');
  } finally {
    bldBusyKey.value = null;
  }
}

// ---------------------------------------------------------------- 交付异常（第四批）

/**
 * 当天的交付异常
 *
 * ⭐ 必须**显式传 `date`**：服务端 `date` 缺省时取「最近有异常的那一天」，
 * 那可能是**另一天** —— 于是页面显示 12-07 的配送单、弹层里却是 12-05 的异常。
 * 两天的数据长得都像「今天的」，这种错位没人能一眼看出来。
 */
const incidents = ref<DeliveryIncidentListResult | null>(null);
const incidentVisible = ref(false);
const handlingId = ref<number | null>(null);

/** 待处理条数（工具栏按钮上要显眼） */
const openIncidentCount = computed(() => incidents.value?.summary.openCount ?? 0);

/** 按楼群分组：窄屏卡片上每张单只显示**自己那栋楼**的异常数 */
const incidentsByGroup = computed(() => {
  const m = new Map<number, DeliveryIncidentItem[]>();
  for (const it of incidents.value?.list ?? []) {
    const arr = m.get(it.buildingGroupId) ?? [];
    arr.push(it);
    m.set(it.buildingGroupId, arr);
  }
  return m;
});

async function loadIncidents(): Promise<void> {
  const day = data.value?.date;
  if (!day) {
    incidents.value = null;
    return;
  }
  try {
    incidents.value = await fetchIncidents({ date: day });
  } catch {
    // 异常是**旁路信息**：拉不到不该让配送列表显示成失败
    incidents.value = null;
  }
}

function openIncidents(): void {
  incidentVisible.value = true;
}

/** 某楼群待处理的异常条数（窄屏卡片上显示，不点开也知道这栋有事） */
function incidentOpenOf(buildingGroupId: number): number {
  return (incidentsByGroup.value.get(buildingGroupId) ?? []).filter((x) => x.status === 'open')
    .length;
}

/** 从 ISO 串取时分：异常列表上「几点报的」比日期有用（同一天的事） */
function hhmmOf(v: string): string {
  const m = /(\d{2}:\d{2})/.exec(v);
  return m ? m[1] : v;
}

/**
 * 处理 / 退回一条异常
 *
 * 就地更新，**不整页刷新** —— 运营常要连续处理几条，刷新会让弹层关掉、
 * 已处理到第几条也得重找。同时重算 `openCount`，工具栏那个数要跟着变。
 */
async function markIncident(it: DeliveryIncidentItem, next: 'handled' | 'open'): Promise<void> {
  if (handlingId.value !== null) return;
  handlingId.value = it.id;
  try {
    const updated = await handleIncident(it.id, { status: next });
    const list = incidents.value?.list ?? [];
    const idx = list.findIndex((x) => x.id === it.id);
    if (idx >= 0) list[idx] = updated;
    if (incidents.value) {
      incidents.value.summary.openCount = list.filter((x) => x.status === 'open').length;
    }
    ElMessage.success(next === 'handled' ? '已标记处理' : '已退回待处理');
  } catch (e) {
    ElMessage.error(e instanceof Error ? e.message : '操作失败，请重试');
  } finally {
    handlingId.value = null;
  }
}

// ---------------------------------------------------------------- 修正弹窗
const dialogVisible = ref(false);
const editing = ref<DeliveryRow | null>(null);
const form = reactive({
  totalQuantity: 0,
  driverName: '',
  driverPhone: '',
  plateNo: '',
  remark: '',
  reason: '',
});

/** 文本归一：与服务端同一规则（空串 = 清空该字段 → null） */
const norm = (v: string) => (v.trim() === '' ? null : v.trim());

/** 变更预览 —— 只列**真正变了**的字段（与服务端 `changed` 判定同规则） */
const diffs = computed<Array<{ label: string; from: string; to: string }>>(() => {
  const row = editing.value;
  if (!row) return [];
  const out: Array<{ label: string; from: string; to: string }> = [];
  const show = (v: string | number | null) => (v === null || v === '' ? '（空）' : String(v));

  if (form.totalQuantity !== row.totalQuantity) {
    out.push({ label: '件数', from: show(row.totalQuantity), to: show(form.totalQuantity) });
  }
  const texts: Array<[string, string, string | null, string]> = [
    ['司机', 'driverName', row.driverName, form.driverName],
    ['司机电话', 'driverPhone', row.driverPhone, form.driverPhone],
    ['车牌', 'plateNo', row.plateNo, form.plateNo],
    ['备注', 'remark', row.remark, form.remark],
  ];
  for (const [label, , from, to] of texts) {
    if (norm(from ?? '') !== norm(to)) out.push({ label, from: show(from), to: show(norm(to)) });
  }
  return out;
});

const reasonOk = computed(() => form.reason.trim().length >= 2);

function openEdit(row: DeliveryRow) {
  editing.value = row;
  form.totalQuantity = row.totalQuantity;
  form.driverName = row.driverName ?? '';
  form.driverPhone = row.driverPhone ?? '';
  form.plateNo = row.plateNo ?? '';
  form.remark = row.remark ?? '';
  form.reason = '';
  dialogVisible.value = true;
}

async function submit() {
  const row = editing.value;
  if (!row || !diffs.value.length || !reasonOk.value) return;

  // ⚠️ 只提交**真正变了**的字段：提交未改的字段会进服务端 `unchanged[]`，
  //    虽然不会写库，但会让操作日志里多一堆无意义的字段噪音。
  const body: DeliveryPatchBody = { version: row.version, reason: form.reason.trim() };
  for (const d of diffs.value) {
    if (d.label === '件数') body.totalQuantity = form.totalQuantity;
    if (d.label === '司机') body.driverName = form.driverName;
    if (d.label === '司机电话') body.driverPhone = form.driverPhone;
    if (d.label === '车牌') body.plateNo = form.plateNo;
    if (d.label === '备注') body.remark = form.remark;
  }

  saving.value = true;
  try {
    const r = await patchDelivery(row.id, body);
    ElMessage.success(`已修正 ${r.changed.length} 项（版本 → ${r.version}）`);
    dialogVisible.value = false;
    await load();
  } catch (e) {
    const err = e as { code?: number; message?: string };
    if (err.code === 30016) {
      // 乐观锁冲突：别人刚改过这张单。刷新拿最新值后重提 —— 不覆盖他人的修改。
      ElMessage.warning(err.message || '这张配送单已被他人修改，已刷新为最新值');
      dialogVisible.value = false;
      await load();
    } else {
      ElMessage.error(err.message || '修正失败');
    }
  } finally {
    saving.value = false;
  }
}

// -------------------------------------------------------- 推进履约（D63）
const advVisible = ref(false);

// -------------------------------------------------------- Q3 送达凭证
const proofVisible = ref(false);
const proofTarget = ref<DeliveryRow | null>(null);
/** 弹窗副标题（楼群 + 发货日）—— 点错单时能立刻看出来 */
const proofSubtitle = computed(() => {
  const r = proofTarget.value;
  if (!r) return '';
  return `${r.buildingGroupName ?? `楼群 #${r.buildingGroupId}`} · 发货日 ${r.mealDate}`;
});

// ------------------------------------------------ 团长群文案（人工转发到客户群）

/**
 * 为什么是「复制」而不是「直接推送到群」
 *
 * 团长是微信用户、不在企微通讯录；而企微**外部群没有任何自动推送通道**——
 * 群机器人仅限内部群，客户群群发（`add_msg_template`）每群每天 1 条、且要成员
 * 手动确认，还受企业外部联系人规模约束（线上实测 `610023 customer limit exhausted`）。
 * 所以当下唯一合规通路就是「人转发一次」：本弹窗把文案准备好，运营只需粘贴。
 */
const copyVisible = ref(false);
const copyText = ref('');
const copyNote = ref('');
const copyLoading = ref(false);

async function openLeaderCopy(row: DeliveryRow) {
  copyVisible.value = true;
  copyLoading.value = true;
  copyText.value = '';
  copyNote.value = '';
  try {
    const r = await fetchLeaderCopy(row.id);
    if (r.enabled && r.text) {
      copyText.value = r.text;
      await copyToClipboard(r.text);
    } else {
      copyNote.value = r.note || '暂时没有可用的送达文案';
    }
  } catch (e) {
    copyNote.value = e instanceof Error ? e.message : '取文案失败，请重试';
  } finally {
    copyLoading.value = false;
  }
}

/**
 * 复制到剪贴板（**两级兜底，不是冗余**）
 *
 * ⛔ 后台入口是 `http://154.8.164.180:8080`，**非安全上下文** ⇒ `navigator.clipboard`
 *    在那里压根不存在。只写 clipboard API 的版本，线上点下去毫无反应，
 *    还会被当成「按钮坏了」。
 * ⇒ 退回 `execCommand('copy')` + 隐藏 textarea；再失败就明确让人手动全选复制。
 */
async function copyToClipboard(text: string): Promise<boolean> {
  if (window.isSecureContext && navigator.clipboard) {
    try {
      await navigator.clipboard.writeText(text);
      ElMessage.success('已复制，去团长群粘贴');
      return true;
    } catch {
      // 落到下面的兜底
    }
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.top = '-9999px';
    document.body.appendChild(ta);
    ta.select();
    ta.setSelectionRange(0, text.length);
    const ok = document.execCommand('copy');
    document.body.removeChild(ta);
    if (ok) {
      ElMessage.success('已复制，去团长群粘贴');
      return true;
    }
  } catch {
    // 忽略，走最后的提示
  }
  ElMessage.warning('浏览器不允许自动复制，请在弹窗里全选后手动复制');
  return false;
}

function openProof(row: DeliveryRow) {
  proofTarget.value = row;
  proofVisible.value = true;
}
const advancing = ref(false);
const advRow = ref<DeliveryRow | null>(null);
const advTo = ref('');
const advNote = ref('');

/**
 * 该行有没有订单「没跟上」
 *
 * ⭐ `cut_off` 的订单意味着**上游出餐还没确认**（T7 没发生）—— 此时即使把配送单推到
 *    「已送达」，订单也不会动（T9 的条件更新是 `delivering → delivered`）。
 *    把它在行内标出来，运营就不会把「推了没反应」当成系统坏了。
 */
const laggingOf = (row: DeliveryRow) =>
  (row.orderStatusBreakdown ?? []).find((b) => b.status === 'cut_off');

function openAdvance(row: DeliveryRow) {
  const to = nextOf(row.status);
  if (!to) return;
  advRow.value = row;
  advTo.value = to;
  advNote.value = '';
  advVisible.value = true;
}

async function submitAdvance() {
  const row = advRow.value;
  if (!row || !advTo.value) return;
  advancing.value = true;
  try {
    const r = await advanceDeliveryStatus(row.id, {
      to: advTo.value,
      version: row.version,
      ...(advNote.value.trim() ? { note: advNote.value.trim() } : {}),
    });
    advVisible.value = false;
    await load();
    ElMessage.success(describeAdvance(r));
    // ⚠️「推进了但订单没跟上」必须**单独警示**：只在成功提示里带一句会被忽略，
    //    而它正是 #79 的形状（链子断了却不报错）。
    if (r.orderTransition && r.orderTransition.advanced === 0) {
      ElMessage.warning(r.orderTransition.note || '配送单已推进，但订单状态没有跟着动');
    }
  } catch (e) {
    const err = e as { code?: number; message?: string };
    if (err.code === 30016) {
      ElMessage.warning(err.message || '这张配送单已被他人修改，已刷新为最新值');
      advVisible.value = false;
      await load();
    } else {
      ElMessage.error(err.message || '推进失败');
    }
  } finally {
    advancing.value = false;
  }
}

// -------------------------------------------------------- 一键完成（D65）
const completing = ref(false);

/**
 * 一键完成配送：把「叫车 / 在途 / 到达」三次点击合成一次
 *
 * ⚠️ 这不是「跳级」。服务端仍逐跳推进（每跳留日志、各联动一次订单），
 *    只是把**人的意图**合并成一个 —— 现场的人只知道「货到了没」。
 *
 * ⚠️ 该楼群当天还停在「已截单」的订单，会按「货已到楼」这一事实补记为「已备货」，
 *    故必须在确认框里**写明**，不能让运营点完才发现系统替供应商记了一笔。
 */
async function completeOne(row: DeliveryRow) {
  const name = row.buildingGroupName ?? `楼群 #${row.buildingGroupId}`;

  // ⭐ 楼级送达：**多栋楼时不允许盲点整群**
  //
  // 这张单可能对应一个楼群里的多栋楼（线上国贸三期组 = A/B/C/D）。
  // 整群一次点击会把还停在车上的那栋也标成「已送达」——团长据此下楼会跑空，
  // 而事后从操作日志里只看得到「某张单被完成」，看不出是哪栋。
  // ⇒ 多栋时切到楼级弹窗，一栋一栋点。
  const list = bldOf.value[row.id];
  if (list === undefined || list === null) {
    ElMessage.warning('楼级明细还没加载出来，请刷新页面后再操作');
    return;
  }
  if (list.length > 1) {
    await openBuildings(row, list);
    return;
  }

  try {
    await ElMessageBox.confirm(
      `将把「${name}」这张配送单一次性推进到「已送达」：\n` +
        '· 叫车 → 在途 → 到达，逐跳补记（每一跳各留一条操作日志）\n' +
        '· 该楼群当天仍停在「已截单」的订单，会按「货已到楼」补记为「已备货」\n' +
        '· 送达后订单进入「待签收」，团长确认或 14:00 自动收口',
      '一键完成配送',
      {
        type: 'warning',
        confirmButtonText: '确认货已到楼',
        cancelButtonText: '取消',
        distinguishCancelAndClose: true,
      },
    );
  } catch {
    return;
  }

  completing.value = true;
  try {
    const r = await completeDelivery(row.id, {
      version: row.version,
      note: '运营一键完成（货已到楼）',
    });
    await load();
    ElMessage.success(r.note);
  } catch (e) {
    const err = e as { code?: number; message?: string };
    if (err.code === 30016) {
      ElMessage.warning(err.message || '这张配送单已被他人修改，已刷新为最新值');
      await load();
    } else {
      ElMessage.error(err.message || '一键完成失败');
    }
  } finally {
    completing.value = false;
  }
}

/** 成功提示：把「配送单 → X」与「订单联动了几单」写进**同一句话** */
function describeAdvance(r: DeliveryAdvanceResult): string {
  const head = `配送单 ${r.fromText} → ${r.toText}`;
  const t = r.orderTransition;
  if (!t) return `${head}（本步不联动订单）`;
  return t.advanced > 0
    ? `${head}；联动订单 ${t.advanced} 单（${t.fromText} → ${t.toText}）`
    : `${head}；订单未联动（${t.note ?? '无符合条件的订单'}）`;
}

onMounted(load);
</script>

<template>
  <div v-loading="loading" class="page">
    <el-card shadow="never">
      <div class="head">
        <div>
          <h3>配送单管理</h3>
          <p class="sub">按楼群查看当日配送单，可人工修正件数 / 司机 / 车牌</p>
        </div>
        <div class="ops">
          <el-date-picker
            v-model="date"
            type="date"
            value-format="YYYY-MM-DD"
            placeholder="发货日"
            clearable
            @change="load"
          />
          <el-select v-model="status" class="sel" placeholder="全部状态" clearable @change="load">
            <el-option
              v-for="o in statusOptions"
              :key="o.value"
              :label="o.label"
              :value="o.value"
            />
          </el-select>
          <el-button @click="load">刷新</el-button>
          <!-- 异常入口：有未处理时按钮自己变黄，不用先点开才知道 -->
          <el-button
            :type="openIncidentCount > 0 ? 'warning' : 'default'"
            :disabled="!incidents"
            @click="openIncidents"
          >
            异常 {{ incidents?.summary.count ?? 0 }}
            <template v-if="openIncidentCount">· 待处理 {{ openIncidentCount }}</template>
          </el-button>
        </div>
      </div>

      <!--
        窄屏只保留「哪张能点」：口径说明与 5 个汇总数字都属**运营复盘**信息，
        在手机上会把第一张卡挤出首屏。份数不符的警示已逐条落在卡片上（`mcard__bad`），
        不会因为这里收起而看不见。
      -->
      <el-alert
        v-if="!narrow"
        type="info"
        show-icon
        :closable="false"
        class="note"
        title="件数与订单不符有两种成因，本页不区分"
        :description="data?.note ?? ''"
      />

      <div v-if="!narrow" class="stats">
        <div class="stat">
          <div class="stat__v">{{ data?.summary.count ?? 0 }}</div>
          <div class="stat__l">配送单</div>
        </div>
        <div class="stat">
          <div class="stat__v">{{ data?.summary.totalQuantity ?? 0 }}</div>
          <div class="stat__l">配送件数</div>
        </div>
        <div class="stat">
          <div class="stat__v">{{ data?.summary.totalOrderQuantity ?? 0 }}</div>
          <div class="stat__l">订单件数</div>
        </div>
        <div class="stat">
          <div class="stat__v" :class="{ 'stat__v--warn': (data?.summary.mismatchCount ?? 0) > 0 }">
            {{ data?.summary.mismatchCount ?? 0 }}
          </div>
          <div class="stat__l">件数不符</div>
        </div>
        <div class="stat">
          <div class="stat__v">{{ data?.summary.manualInputCount ?? 0 }}</div>
          <div class="stat__l">已录司机</div>
        </div>
      </div>
    </el-card>

    <el-empty v-if="!loading && !rows.length" :description="data?.reason ?? '该发货日没有配送单'" />

    <el-card v-else shadow="never" class="table-card">
      <!-- 桌面：9 列宽表 + 全量操作。窄屏改渲染下方卡片（见 `useNarrow()` 注释） -->
      <el-table v-if="!narrow" :data="rows" size="small" border>
        <el-table-column label="楼群" min-width="150">
          <template #default="{ row }">{{
            row.buildingGroupName ?? `#${row.buildingGroupId}`
          }}</template>
        </el-table-column>
        <el-table-column label="状态" width="90">
          <template #default="{ row }">
            <el-tag size="small" effect="plain">{{ row.statusText }}</el-tag>
          </template>
        </el-table-column>
        <el-table-column label="配送 / 订单" width="110" align="center">
          <template #default="{ row }">
            <span :class="{ qty__v: true, 'qty__v--bad': row.quantityMismatch }">
              {{ row.totalQuantity }} / {{ row.orderQuantity }}
            </span>
            <div v-if="row.quantityMismatch" class="qty__d">
              差 {{ row.quantityDiff > 0 ? '+' : '' }}{{ row.quantityDiff }}
            </div>
          </template>
        </el-table-column>
        <el-table-column label="司机" min-width="110">
          <template #default="{ row }">
            <span v-if="row.driverName">{{ row.driverName }}</span>
            <span v-else class="muted">未录入</span>
          </template>
        </el-table-column>
        <el-table-column label="司机电话" width="130">
          <template #default="{ row }">
            <span v-if="row.driverPhone">{{ row.driverPhone }}</span>
            <span v-else class="muted">—</span>
          </template>
        </el-table-column>
        <el-table-column label="车牌" width="110">
          <template #default="{ row }">
            <span v-if="row.plateNo">{{ row.plateNo }}</span>
            <span v-else class="muted">—</span>
          </template>
        </el-table-column>
        <el-table-column label="预计送达" width="150">
          <template #default="{ row }">{{ row.expectedAt ?? '—' }}</template>
        </el-table-column>
        <el-table-column label="备注" min-width="120">
          <template #default="{ row }">
            <span v-if="row.remark">{{ row.remark }}</span>
            <span v-else class="muted">—</span>
          </template>
        </el-table-column>
        <el-table-column label="订单进度" min-width="170">
          <template #default="{ row }">
            <template v-if="(row as DeliveryRow).orderStatusBreakdown?.length">
              <span
                v-for="b in (row as DeliveryRow).orderStatusBreakdown"
                :key="b.status"
                class="bd"
                :class="{ 'bd--warn': b.status === 'cut_off' }"
              >
                {{ b.statusText }} {{ b.orderCount }}
              </span>
            </template>
            <span v-else class="muted">无订单</span>
            <div v-if="laggingOf(row as DeliveryRow)" class="bd__warn">
              有订单还停在「已截单」—— 出餐未确认，推进履约不会带着它走
            </div>
          </template>
        </el-table-column>
        <el-table-column label="楼级到达" width="104" align="center">
          <template #default="{ row }">
            <!-- 点开看「哪几栋、各几份、送到没有」；部分到达用警告色标出来，
                 那是最容易被当成「全送到了」的状态 -->
            <span
              class="bld"
              :class="`bld--${bldTone((row as DeliveryRow).id)}`"
              @click="openBuildings(row as DeliveryRow)"
            >
              {{ bldSummary((row as DeliveryRow).id) }}
            </span>
          </template>
        </el-table-column>
        <el-table-column label="操作" width="320" fixed="right">
          <template #default="{ row }">
            <el-button link type="info" @click="openProof(row as DeliveryRow)">凭证</el-button>
            <el-button link type="primary" @click="openEdit(row as DeliveryRow)">修正</el-button>
            <el-tooltip
              :disabled="!nextOf((row as DeliveryRow).status)"
              content="还没送达，暂时没有可转发的文案"
              placement="top"
            >
              <span>
                <el-button
                  link
                  type="success"
                  :disabled="!!nextOf((row as DeliveryRow).status)"
                  @click="openLeaderCopy(row as DeliveryRow)"
                >
                  复制文案
                </el-button>
              </span>
            </el-tooltip>
            <el-tooltip
              :disabled="!!nextOf((row as DeliveryRow).status)"
              content="已是终态（已送达），履约流到此为止"
              placement="top"
            >
              <span>
                <el-button
                  link
                  type="warning"
                  :disabled="!nextOf((row as DeliveryRow).status) || completing"
                  @click="completeOne(row as DeliveryRow)"
                >
                  一键完成
                </el-button>
              </span>
            </el-tooltip>
            <el-tooltip
              :disabled="!!nextOf((row as DeliveryRow).status)"
              content="已是终态（已送达），履约流到此为止"
              placement="top"
            >
              <span>
                <el-button
                  link
                  type="success"
                  :disabled="!nextOf((row as DeliveryRow).status)"
                  @click="openAdvance(row as DeliveryRow)"
                >
                  推进到{{ labelOf(nextOf((row as DeliveryRow).status) ?? '') || '—' }}
                </el-button>
              </span>
            </el-tooltip>
          </template>
        </el-table-column>
      </el-table>

      <!--
        窄屏：一个楼群一张卡，主按钮是「货已到楼，完成」。
        ⚠️ 字段名与桌面表逐字一致（件数 / 订单 / 预计送达「已截单」…）：
           两份表述各写各的，员工在手机上看到的词就会和电脑上漂移。
        ⚠️ 已送达的卡**不隐藏**（置灰留在原位）：员工点完一张，下一张不会跳到
           他刚点的位置下面，误触的代价比多看一张灰卡大得多。
      -->
      <div v-else-if="rows.length" class="mcards">
        <div class="mcards__sum">已到 {{ arrivedCount }} / {{ rows.length }} 个楼群</div>

        <div
          v-for="row in rows"
          :key="row.id"
          class="mcard"
          :class="{ 'mcard--done': !nextOf(row.status) }"
        >
          <div class="mcard__hd">
            <span class="mcard__who">{{ row.buildingGroupName ?? `#${row.buildingGroupId}` }}</span>
            <el-tag size="small" effect="plain">{{ row.statusText }}</el-tag>
          </div>

          <div class="mcard__qty">
            <strong :class="{ mcard__bad: row.quantityMismatch }">{{ row.totalQuantity }}</strong>
            份
            <span class="mcard__muted">
              · 订单 {{ row.orderQuantity }} 份
              <template v-if="row.quantityMismatch">
                （差 {{ row.quantityDiff > 0 ? '+' : '' }}{{ row.quantityDiff }}）
              </template>
            </span>
          </div>

          <div class="mcard__meta">
            <span>预计 {{ row.expectedAt ?? '—' }}</span>
            <span v-if="row.driverName">
              · {{ row.driverName }}<template v-if="row.plateNo"> · {{ row.plateNo }}</template>
            </span>
            <span v-else class="mcard__muted">· 未录司机</span>
          </div>

          <div v-if="laggingOf(row)" class="mcard__warn">
            有 {{ laggingOf(row)?.orderCount }} 单还停在「已截单」—— 出餐未确认，完成配送时会按
            「货已到楼」补记为「已备货」
          </div>

          <!-- 这一栋报过异常 ⇒ 卡片上直接说。员工报完看不见反馈，就不会再报 -->
          <div
            v-if="(incidentsByGroup.get(row.buildingGroupId) ?? []).length"
            class="mcard__inc"
            @click="openIncidents"
          >
            异常 {{ (incidentsByGroup.get(row.buildingGroupId) ?? []).length }} 条
            <template v-if="incidentOpenOf(row.buildingGroupId)">
              · 待处理 {{ incidentOpenOf(row.buildingGroupId) }}
            </template>
          </div>

          <el-button
            v-if="nextOf(row.status)"
            class="mcard__btn"
            type="primary"
            size="large"
            :loading="completing"
            @click="completeOne(row)"
          >
            货已到楼，完成
          </el-button>
          <div v-else class="mcard__done">
            已送达<template v-if="row.actualAt"> · {{ row.actualAt }}</template>
          </div>

          <div class="mcard__ops">
            <el-button link type="info" @click="openProof(row)">送达凭证</el-button>
            <el-button link type="primary" @click="openEdit(row)">修正件数 / 司机</el-button>
            <!-- 楼级到达：一张单可能对应多栋楼，这里看「哪栋到了」并逐栋标记 -->
            <el-button link type="primary" @click="openBuildings(row)">
              楼级 {{ bldSummary(row.id) }}
            </el-button>
            <!-- 只在已送达出现：还没到货就没有「已到达」文案可转发 -->
            <el-button v-if="!nextOf(row.status)" link type="success" @click="openLeaderCopy(row)">
              复制团长群文案
            </el-button>
          </div>
        </div>
      </div>
    </el-card>

    <!-- 团长群转发文案：企微**外部群没有自动推送通道**（群机器人仅限内部群、
         客户群群发每天 1 条且需手动确认），所以只能「人转发一次」。
         文案由服务端按 leader_delivery 模板渲染（真源在库），前端不拼第二份。 -->
    <el-dialog v-model="copyVisible" title="团长群送达文案" width="560px" class="copy__dlg">
      <div v-loading="copyLoading">
        <p v-if="copyNote" class="copy__note">{{ copyNote }}</p>
        <template v-else>
          <p class="copy__hint">已尝试复制到剪贴板，去团长群粘贴发送即可。</p>
          <el-input v-model="copyText" type="textarea" :rows="4" readonly />
        </template>
      </div>
      <template #footer>
        <el-button @click="copyVisible = false">关闭</el-button>
        <el-button v-if="copyText" type="primary" @click="copyToClipboard(copyText)">
          再复制一次
        </el-button>
      </template>
    </el-dialog>

    <!-- 交付异常（第四批）：员工在现场报的「少送 / 破损 / 送错 / 收货人不在」。
         ⚠️ 异常与「送达凭证」是两件事：这里报的异常**不会**让「还缺几个楼群凭证」变少，
            两张表刻意分开（凭证=送到了的证据，异常=没送全的记录）。 -->
    <el-dialog
      v-model="incidentVisible"
      :title="incidents?.date ? `${incidents.date} 交付异常` : '交付异常'"
      width="640px"
      class="inc-dlg"
    >
      <p v-if="incidents" class="inc-dlg__note">{{ incidents.note }}</p>

      <div v-if="incidents?.summary.byType.length" class="inc-dlg__sum">
        <el-tag v-for="b in incidents.summary.byType" :key="b.type" size="small" effect="plain">
          {{ b.typeText }} {{ b.count }}
        </el-tag>
      </div>

      <el-empty v-if="!incidents?.list.length" description="这一天没有异常" />

      <div v-else class="inc-list">
        <div
          v-for="it in incidents.list"
          :key="it.id"
          class="inc-row"
          :class="{ 'inc-row--done': it.status === 'handled' }"
        >
          <div class="inc-row__hd">
            <span class="inc-row__group">
              {{ it.buildingGroupName ?? `#${it.buildingGroupId}` }}
            </span>
            <el-tag
              size="small"
              :type="it.status === 'open' ? 'warning' : 'success'"
              effect="plain"
            >
              {{ it.statusText }}
            </el-tag>
          </div>

          <p class="inc-row__type">
            {{ it.typeText }}
            <span v-if="it.quantity !== null" class="inc-row__qty">
              · 涉及 {{ it.quantity }} 份
            </span>
            <span class="inc-row__time">· {{ hhmmOf(it.createdAt) }} 报</span>
          </p>

          <p v-if="it.note" class="inc-row__note">{{ it.note }}</p>

          <div v-if="it.photos.length" class="inc-row__photos">
            <el-image
              v-for="u in it.photos"
              :key="u"
              :src="u"
              :preview-src-list="it.photos"
              fit="cover"
              class="inc-row__img"
            />
          </div>

          <p v-if="it.handleNote" class="inc-row__handled">处理说明：{{ it.handleNote }}</p>

          <div class="inc-row__ops">
            <el-button
              v-if="it.status === 'open'"
              size="small"
              type="primary"
              :loading="handlingId === it.id"
              @click="markIncident(it, 'handled')"
            >
              标记已处理
            </el-button>
            <el-button
              v-else
              size="small"
              :loading="handlingId === it.id"
              @click="markIncident(it, 'open')"
            >
              退回待处理
            </el-button>
          </div>
        </div>
      </div>
    </el-dialog>

    <!-- 修正弹窗：提交前展示 before → after，避免「点了保存不知道改了什么」 -->
    <el-dialog v-model="dialogVisible" title="人工修正配送单" width="560px">
      <div v-if="editing" class="dlg">
        <p class="sub">
          {{ editing.buildingGroupName ?? `楼群 #${editing.buildingGroupId}` }} · 发货日
          {{ editing.mealDate }} · 当前版本 v{{ editing.version }}
        </p>

        <el-form label-width="90px" class="form">
          <el-form-item label="配送件数">
            <el-input-number v-model="form.totalQuantity" :min="0" :max="9999" />
            <span class="sub hint">按订单算出的件数是 {{ editing.orderQuantity }}</span>
          </el-form-item>
          <el-form-item label="司机">
            <el-input v-model="form.driverName" maxlength="64" placeholder="留空表示不填" />
          </el-form-item>
          <el-form-item label="司机电话">
            <el-input v-model="form.driverPhone" maxlength="20" placeholder="留空表示不填" />
          </el-form-item>
          <el-form-item label="车牌">
            <el-input v-model="form.plateNo" maxlength="16" placeholder="留空表示不填" />
          </el-form-item>
          <el-form-item label="备注">
            <el-input
              v-model="form.remark"
              type="textarea"
              :rows="2"
              maxlength="256"
              show-word-limit
            />
          </el-form-item>
          <el-form-item label="修正原因" required>
            <el-input
              v-model="form.reason"
              maxlength="64"
              placeholder="至少 2 个字，会写入操作日志"
            />
          </el-form-item>
        </el-form>

        <div class="diff">
          <div class="diff__t">本次变更</div>
          <el-empty v-if="!diffs.length" description="没有任何字段发生变化" :image-size="48" />
          <ul v-else class="diff__list">
            <li v-for="d in diffs" :key="d.label">
              <span class="diff__k">{{ d.label }}</span>
              <span class="diff__from">{{ d.from }}</span>
              <span class="diff__arrow">→</span>
              <span class="diff__to">{{ d.to }}</span>
            </li>
          </ul>
        </div>
      </div>

      <template #footer>
        <el-button @click="dialogVisible = false">取消</el-button>
        <el-button
          type="primary"
          :loading="saving"
          :disabled="!diffs.length || !reasonOk"
          @click="submit"
        >
          提交修正
        </el-button>
      </template>
    </el-dialog>

    <!-- 推进履约弹窗（D63）：确认目标态 + 可选补充说明。
         ⚠️ 只给「紧邻下一态」——跳级会跳过 T8（订单联动），服务端也会以 30018 拒绝。 -->
    <el-dialog v-model="advVisible" title="推进配送状态" width="520px">
      <div v-if="advRow" class="dlg">
        <p class="sub">
          {{ advRow.buildingGroupName ?? `楼群 #${advRow.buildingGroupId}` }} · 发货日
          {{ advRow.mealDate }} · 当前版本 v{{ advRow.version }}
        </p>

        <div class="adv">
          <span class="adv__from">{{ advRow.statusText }}</span>
          <span class="adv__arrow">→</span>
          <span class="adv__to">{{ labelOf(advTo) }}</span>
        </div>

        <p class="sub adv__hint">
          推进后：<b>配送单</b>状态随之变化，并<template v-if="advTo === 'en_route'">
            联动该楼群订单 <b>已发货 → 配送中</b>（状态机 T8）</template
          ><template v-else-if="advTo === 'arrived'">
            联动该楼群订单 <b>配送中 → 已送达</b>（状态机 T9），订单「送达」之后
            佣金链路才可达</template
          ><template v-else>
            本步<b>不动订单</b>（货还在加工场所，订单要到「配送中」才该动）</template
          >。
        </p>

        <el-alert
          v-if="laggingOf(advRow)"
          type="warning"
          show-icon
          :closable="false"
          title="本楼群有订单还停在「已截单」"
          description="那些订单不会跟着动（上游发货未确认）。请先让供应商完成发货确认，否则这部分订单会一直卡住、佣金也不会产生。"
        />

        <el-form label-width="90px" class="form">
          <el-form-item label="补充说明">
            <el-input
              v-model="advNote"
              maxlength="64"
              placeholder="可选，如「堵车晚点 20 分钟」，会写入操作日志"
            />
          </el-form-item>
        </el-form>
      </div>

      <template #footer>
        <el-button @click="advVisible = false">取消</el-button>
        <el-button type="success" :loading="advancing" @click="submitAdvance">
          确认推进到「{{ labelOf(advTo) }}」
        </el-button>
      </template>
    </el-dialog>

    <!-- 楼级送达：一趟车送多栋楼时，一栋一栋标记。
         「一键完成」在多栋时会切到这里 —— 整群盲点会把没送到的楼也标成已送达。 -->
    <el-dialog v-model="bldVisible" title="楼级到达" width="520px">
      <p v-if="bldRow" class="bld__hd">
        {{ bldRow.buildingGroupName || `楼群 #${bldRow.buildingGroupId}` }} ·
        {{ bldRow.mealDate }} · 共 {{ bldRow.totalQuantity }} 份
      </p>
      <p class="bld__note">
        一张配送单对应整个楼群，而楼群里可能有几栋楼。<strong>送到哪栋点哪栋</strong> ——
        全部有单的楼都到齐，配送单才会自动收口为「已送达」；没到齐时它保持「配送中」。
      </p>
      <p v-if="bldLoading" class="bld__empty">加载中…</p>
      <p v-else-if="!bldList.length" class="bld__empty">这张单当天没有要交付的楼。</p>
      <ul v-else class="bld__list">
        <li v-for="b in bldList" :key="b.buildingId" class="bld__item">
          <span class="bld__bname">{{ b.buildingName || `楼 #${b.buildingId}` }}</span>
          <span class="bld__meta">
            {{ b.quantity }} 份
            <template v-if="b.arrived && b.arrivedAt"> · {{ hhmmOf(b.arrivedAt) }} 到达</template>
            <template v-else-if="b.pendingDelivered"> · {{ b.pendingDelivered }} 单在途</template>
          </span>
          <span v-if="b.arrived" class="bld__ok"><AbIcon name="check" size="16" /> 已到</span>
          <el-button
            v-else
            link
            type="primary"
            :loading="bldBusyKey === `${bldRow?.id}:${b.buildingId}`"
            @click="completeBuildingInDialog(b)"
          >
            标记到楼
          </el-button>
        </li>
      </ul>
      <template #footer>
        <el-button @click="bldVisible = false">关闭</el-button>
      </template>
    </el-dialog>

    <!-- Q3 送达凭证：后台代传 / 查看 / 撤销（团长端未接入，见 utils 说明） -->
    <DeliveryProofDialog
      v-model="proofVisible"
      :delivery-id="proofTarget?.id ?? null"
      :subtitle="proofSubtitle"
    />
  </div>
</template>

<style lang="scss" scoped>
.page {
  padding: 4px;
}
.head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}
.head h3 {
  margin: 0 0 4px;
}
.sub {
  color: var(--el-text-color-secondary);
  font-size: 13px;
}
.ops {
  display: flex;
  align-items: center;
  gap: 8px;
}
.note {
  margin-top: 12px;
}
.stats {
  display: flex;
  gap: 32px;
  margin-top: 16px;
}
.stat__v {
  font-size: 22px;
  font-weight: 700;
}
.stat__v--warn {
  color: var(--el-color-warning);
}
.stat__l {
  margin-top: 2px;
  color: var(--el-text-color-secondary);
  font-size: 12px;
}
.table-card {
  margin-top: 12px;
}
.qty__v {
  font-variant-numeric: tabular-nums;
}
.qty__v--bad {
  color: var(--el-color-warning);
  font-weight: 700;
}
.qty__d {
  color: var(--el-color-warning);
  font-size: 12px;
}
.muted {
  color: var(--el-text-color-placeholder);
}
/* 订单进度：状态分布 chips（⚠️ 停在 cut_off 的高亮 —— 那是「没跟上」） */
.bd {
  display: inline-block;
  margin: 0 4px 2px 0;
  padding: 1px 6px;
  border: 1px solid var(--el-border-color-lighter);
  border-radius: 3px;
  font-size: 12px;
  font-variant-numeric: tabular-nums;
}
.bd--warn {
  border-color: var(--el-color-warning);
  color: var(--el-color-warning);
  font-weight: 600;
}
.bd__warn {
  margin-top: 2px;
  color: var(--el-color-warning);
  font-size: 12px;
}
/* 推进弹窗 */
.adv {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 12px;
  padding: 10px 0;
}
.adv__from {
  color: var(--el-text-color-placeholder);
  text-decoration: line-through;
}
.adv__arrow {
  color: var(--el-text-color-secondary);
}
.adv__to {
  font-size: 18px;
  font-weight: 700;
}
.adv__hint {
  margin-bottom: 12px;
}
.dlg .form {
  margin-top: 8px;
}
.hint {
  margin-left: 10px;
}
.diff {
  border-top: 1px solid var(--el-border-color-lighter);
  padding-top: 10px;
}
.diff__t {
  font-weight: 600;
  margin-bottom: 6px;
}
.diff__list {
  margin: 0;
  padding-left: 18px;
}
.diff__k {
  display: inline-block;
  min-width: 72px;
  color: var(--el-text-color-secondary);
}
.diff__from {
  color: var(--el-text-color-placeholder);
  text-decoration: line-through;
}
.diff__arrow {
  margin: 0 6px;
}
.diff__to {
  font-weight: 600;
}

/* 状态筛选：桌面固定 130px；窄屏由下面的 is-narrow 块铺满（不再写内联 width） */
.sel {
  width: 130px;
}

/**
 * ── 窄屏 · 交付现场（员工手机）──
 *
 * 祖先 `.ab-layout.is-narrow` 由 `layouts/default-layout.vue` 挂上
 * （唯一真源 = `composables/use-narrow.ts` 的 `NARROW_MAX`）。
 * ⚠️ 此处**故意不写 `@media`**：写第二份断点就与 JS 真源错开，而门禁看不见。
 */
.mcards {
  display: flex;
  flex-direction: column;
  gap: $space-2;
}

.mcards__sum {
  color: $c-text-weak;
  font-size: $fs-caption;
}

.mcard {
  padding: $space-3;
  background: $c-surface;
  border: 1px solid $c-border;
  border-radius: $radius-md;

  &__hd {
    display: flex;
    align-items: center;
    gap: $space-2;
  }

  &__who {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    white-space: nowrap;
    text-overflow: ellipsis;
    font-weight: 600;
    font-size: $fs-h2;
  }

  &__qty {
    margin-top: $space-1;
    font-variant-numeric: tabular-nums;

    strong {
      font-size: 22px;
      font-weight: 700;
    }
  }

  &__bad {
    color: var(--el-color-warning);
  }

  &__muted {
    color: $c-text-weak;
    font-size: $fs-caption;
  }

  &__meta {
    margin-top: 2px;
    color: $c-text-weak;
    font-size: $fs-caption;
  }

  &__warn {
    margin-top: $space-1;
    color: var(--el-color-warning);
    font-size: $fs-caption;
    line-height: 1.6;
  }

  /* 主按钮：整块宽、44px 拇指目标 —— 这是本页在手机上存在的唯一理由 */
  &__btn {
    width: 100%;
    min-height: 44px;
    margin-top: $space-2;
    font-size: 16px;
  }

  &__done {
    margin-top: $space-2;
    color: $c-text-weak;
    font-size: $fs-caption;
  }

  &__ops {
    display: flex;
    gap: $space-2;
    margin-top: $space-1;

    :deep(.el-button) {
      min-height: 40px;
      margin-left: 0;
      font-size: $fs-caption;
    }
  }

  /* 已送达：置灰但**不移除**（位置稳定，减少误触下一张） */
  &--done {
    opacity: 0.72;
    background: $c-mut-bg;
  }
}

.ab-layout.is-narrow {
  .head {
    flex-direction: column;
    align-items: stretch;
    gap: $space-2;
  }

  .ops {
    flex-wrap: wrap;
    gap: $space-2;

    :deep(.el-date-editor),
    .sel {
      width: 100%;
    }

    :deep(.el-date-editor .el-input__wrapper),
    :deep(.el-select__wrapper) {
      min-height: 44px;
    }

    :deep(.el-button) {
      flex: 1;
      min-height: 44px;
    }
  }
}

/* ---------------- 交付异常（第四批） ---------------- */

/* 窄屏卡片上的一行：这栋楼报过异常。
   用左边线而不是整块底色 —— 它与上面的「备货提醒」性质不同（那是可选的下一步，
   这是已发生的事实），两块黄底同屏时人会分不清哪条更要紧。 */
.mcard__inc {
  margin: $space-2 0 0;
  padding: $space-1 $space-2;
  font-size: $fs-caption;
  color: $c-warn-fg;
  border-left: 3px solid $c-warn-bd;
}

.inc-dlg__note {
  margin: 0 0 $space-2;
  font-size: $fs-caption;
  color: $c-text-weak;
}

.inc-dlg__sum {
  display: flex;
  flex-wrap: wrap;
  gap: $space-1;
  margin-bottom: $space-3;
}

.inc-list {
  display: flex;
  flex-direction: column;
  gap: $space-2;
}

.inc-row {
  padding: $space-2;
  border: 1px solid $c-border;
  border-radius: 6px;
}

/* 已处理的整块变淡但仍能读：运营要能回头核对「这条当时是怎么处理的」 */
.inc-row--done {
  background: $c-surface-2;
  opacity: 0.82;
}

.inc-row__hd {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: $space-2;
}

.inc-row__group {
  font-weight: 600;
  color: $c-text;
}

.inc-row__type {
  margin: $space-1 0 0;
  font-size: $fs-caption;
  color: $c-text;
}

.inc-row__qty {
  color: $c-warn-fg;
}

.inc-row__time {
  color: $c-text-weak;
}

.inc-row__note {
  margin: $space-1 0 0;
  font-size: $fs-caption;
  color: $c-text-weak;
}

.inc-row__photos {
  display: flex;
  flex-wrap: wrap;
  gap: $space-1;
  margin-top: $space-2;
}

.inc-row__img {
  width: 72px;
  height: 72px;
  border-radius: 4px;
  cursor: zoom-in;
}

.inc-row__handled {
  margin: $space-2 0 0;
  font-size: $fs-caption;
  color: $c-ok-fg;
}

.inc-row__ops {
  margin-top: $space-2;
  text-align: right;
}

/* 团长群文案弹窗 */
.copy__note {
  margin: 0;
  padding: $space-2 $space-3;
  border: 1px solid $c-warn-bd;
  border-radius: $radius-md;
  color: $c-warn-fg;
  font-size: $fs-caption;
  line-height: 1.6;
}

.copy__hint {
  margin: 0 0 $space-2;
  color: $c-text-weak;
  font-size: $fs-caption;
}

/* ---------------- 楼级到达（一趟车送多栋 · 2026-12-09） ---------------- */

.bld {
  font-size: $fs-caption;
  color: $c-text-weak;
  cursor: pointer;
}

.bld--ok {
  font-weight: 600;
  color: $c-ok-fg;
}

/* 部分到达用警告色：这是最容易被当成「全送到了」的状态 */
.bld--warn {
  font-weight: 600;
  color: $c-warn-fg;
}

.bld__hd {
  margin: 0 0 $space-2;
  font-size: $fs-body;
  color: $c-text;
}

.bld__note {
  margin: 0 0 $space-3;
  font-size: $fs-caption;
  line-height: 1.6;
  color: $c-text-weak;
}

.bld__empty {
  margin: $space-3 0;
  font-size: $fs-caption;
  color: $c-text-weak;
}

.bld__list {
  margin: 0;
  padding: 0;
  list-style: none;
}

.bld__item {
  display: flex;
  gap: $space-2;
  align-items: center;
  padding: $space-2 0;
  border-bottom: 1px solid $c-border;
}

.bld__bname {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.bld__meta {
  flex: 0 0 auto;
  font-size: $fs-caption;
  color: $c-text-weak;
}

.bld__ok {
  flex: 0 0 auto;
  font-size: $fs-caption;
  font-weight: 600;
  color: $c-ok-fg;
}
</style>

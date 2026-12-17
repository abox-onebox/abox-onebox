<template>
  <div class="sd">
    <div class="sd__head">
      <h1 class="sd__title">{{ title }}</h1>
      <p v-if="rows.length" class="sd__sum">已到 {{ doneCount }} / {{ rows.length }} 个楼群</p>
    </div>

    <p v-if="loading" class="sd__hint">加载中…</p>
    <p v-else-if="error" class="sd__hint sd__hint--err">{{ error }}</p>
    <p v-else-if="!rows.length" class="sd__hint">{{ data?.reason || '今天还没有配送单。' }}</p>

    <ul v-else class="sd__list">
      <li v-for="r in rows" :key="r.id" class="card" :class="{ 'card--done': isDone(r) }">
        <div class="card__top">
          <span class="card__name">{{ groupName(r) }}</span>
          <span class="card__status">{{ r.statusText }}</span>
        </div>

        <p class="card__meta">
          {{ r.totalQuantity }} 份
          <template v-if="r.quantityMismatch">
            · 订单 {{ r.orderQuantity }} 份（差 {{ r.quantityDiff > 0 ? '+' : ''
            }}{{ r.quantityDiff }}）
          </template>
          <template v-if="r.expectedAt"> · 预计 {{ hhmm(r.expectedAt) }}</template>
        </p>

        <!-- 两个「现场工具」并排：看明细（发给谁）、报异常（记下问题）。
             位置**恒定**在份数下面，已送达的卡也保留 —— 事后对账同样要查。
             ⚠️ 刻意不做成两个虚线框按钮：它们会与「已备货」的虚线框上下相邻，
                看起来像同一组并列动作，而这一组其实从属于上面的数字。 -->
        <div class="card__tools">
          <button
            type="button"
            class="card__tool"
            :aria-expanded="expandedId === r.id"
            @click="toggleOrders(r)"
          >
            {{ expandedId === r.id ? '收起明细 ▴' : '看订单明细 ▾' }}
          </button>
          <button type="button" class="card__tool" @click="openIncident(r)">报异常</button>
        </div>

        <!-- 报过的异常要留在卡面上：现场最怕「我明明报过，怎么没人管」。
             可点开看每一条的**处理结论** —— 只显示「已处理」不足以让人相信
             这件事真的有人接手了，他要看到「谁、什么结论、什么时候」。 -->
        <button
          v-if="incidentNote(r.id)"
          type="button"
          class="card__incident"
          :class="{ 'card__incident--open': expandedIncidentId !== r.id }"
          :aria-expanded="expandedIncidentId === r.id"
          @click="toggleIncidents(r)"
        >
          {{ incidentNote(r.id) }}
          <span class="card__incident-caret">{{ expandedIncidentId === r.id ? '▴' : '▾' }}</span>
        </button>

        <div v-if="expandedIncidentId === r.id" class="incidents">
          <div v-for="i in incidentsOf[r.id] ?? []" :key="i.id" class="incidents__row">
            <p class="incidents__head">
              <span class="incidents__type">{{ i.typeText }}</span>
              <span v-if="i.quantity != null" class="incidents__qty">{{ i.quantity }} 份</span>
              <span class="incidents__st" :class="{ 'incidents__st--open': i.status === 'open' }">
                {{ i.statusText }}
              </span>
            </p>
            <p v-if="i.note" class="incidents__note">{{ i.note }}</p>
            <p v-if="i.handledAt" class="incidents__handled">
              处理：{{ i.handleNote || '已处理（未写说明）' }} · {{ hhmm(i.handledAt) }}
            </p>
            <p class="incidents__time">{{ hhmm(i.createdAt) }} 上报</p>
          </div>
        </div>

        <div v-if="expandedId === r.id" class="orders">
          <p v-if="ordersLoading" class="orders__hint">加载中…</p>
          <p v-else-if="ordersError" class="orders__hint orders__hint--err">{{ ordersError }}</p>
          <template v-else-if="orders">
            <!-- 明细合计与卡片份数不一致 ⇒ 列表是旧快照，别照着发 -->
            <p v-if="orders.totalQuantity !== r.orderQuantity" class="orders__warn">
              明细合计 {{ orders.totalQuantity }} 份，卡片写 {{ r.orderQuantity }} 份 ——
              刷新一下再发
            </p>
            <ul class="orders__list">
              <li v-for="o in orders.list" :key="o.id" class="orders__row">
                <span class="orders__who">
                  {{ o.recipientName || '未填称呼' }}
                  <!-- 退款 / 已退款要看得见：这批货可能不必送了，但别让员工自己猜 -->
                  <em v-if="isRefundLike(o.status)" class="orders__tag">{{ o.statusText }}</em>
                </span>
                <span class="orders__ws">{{ o.workstation || '未填工位' }}</span>
                <span class="orders__qty">{{ o.quantity }} 份</span>
              </li>
            </ul>
            <p class="orders__note">{{ orders.note }}</p>
          </template>
        </div>

        <p v-if="!isDone(r) && pendingCooked(r) > 0" class="card__warn">
          还有 {{ pendingCooked(r) }} 单没登记「已备货」
        </p>
        <p v-else-if="!isDone(r) && hasForward(r)" class="card__ok">
          <AbIcon name="check" size="16" /> 已备货
        </p>

        <!-- ⭐ 楼级送达（2026-12-09）：一趟车可能送**多栋楼**，到一栋点一栋。
             配送单粒度是「交付日 × 楼群」，整群一次点击会把还没送到的楼也标成
             「已送达」—— 团长据此下楼会跑空，且事后从日志里看不出是哪栋。
             ⛔ 只有「一栋楼有单」时才保留一键：少一次点击，且效果完全等价。
             ⛔ 楼级明细**没加载出来时不放按钮**：宁可让他刷新，也不能默默退化成
                整群送达（那正是这条改动要消灭的错误事实）。 -->
        <template v-if="!isDone(r)">
          <p v-if="buildingsState(r.id) === 'loading'" class="bl__hint">加载楼级明细…</p>
          <p v-else-if="buildingsState(r.id) === 'error'" class="bl__hint bl__hint--err">
            楼级明细没加载出来。刷新页面再送 —— 现在点可能送错楼。
          </p>
          <template v-else-if="buildingsOf[r.id] && buildingsOf[r.id]!.length > 1">
            <p class="bl__hint">这单有 {{ buildingsOf[r.id]!.length }} 栋楼，送到哪栋点哪栋</p>
            <button
              v-for="b in buildingsOf[r.id] ?? []"
              :key="b.buildingId"
              type="button"
              class="bl__row"
              :class="{ 'bl__row--done': b.arrived }"
              :disabled="b.arrived || busyBuildingKey === `${r.id}:${b.buildingId}`"
              @click="onCompleteBuilding(r, b)"
            >
              <span class="bl__name">{{ b.buildingName || `楼 #${b.buildingId}` }}</span>
              <span class="bl__meta">
                {{ b.quantity }} 份
                <template v-if="b.arrived && b.arrivedAt"> · 已到 {{ hhmm(b.arrivedAt) }}</template>
              </span>
              <span class="bl__act">
                <AbIcon v-if="b.arrived" name="check" size="16" label="已到" />
                <template v-else-if="busyBuildingKey === `${r.id}:${b.buildingId}`"
                  >提交中…</template
                >
                <template v-else>到楼</template>
              </span>
            </button>
          </template>
          <button
            v-else
            type="button"
            class="card__btn"
            :disabled="busyId === r.id"
            @click="onComplete(r)"
          >
            {{ busyId === r.id ? '提交中…' : '货已到楼，完成' }}
          </button>
        </template>
        <!-- 已送达的卡置灰但**不移除**：点完一张，下一张不会顶到他刚才的位置上 -->
        <template v-else>
          <p class="card__done">已送达{{ r.actualAt ? ` · ${hhmm(r.actualAt)}` : '' }}</p>
          <!-- 误点的补救口。
               点「完成」前已有一道确认框（`onComplete` 里的 ElMessageBox），但现场
               单手、戴手套、赶时间，仍会点错。不给入口的后果是他只能打电话找人，
               而对方还要先问清是哪张单、哪个楼群。走这条口子，纠错就和异常同一条流水。 -->
          <button type="button" class="card__tool" @click="openMisclick(r)">
            点错了？报一条纠错
          </button>
        </template>

        <!-- 次要动作，**刻意排在主按钮之后**。
             主流程只有「货已到楼」一步；把「已备货」放在主按钮前面或与之并列，
             现场就会先纠结「哪个该先点」——而这一项本来就是可选的。 -->
        <button
          v-if="!isDone(r) && pendingCooked(r) > 0"
          type="button"
          class="card__sub"
          :disabled="preparingId === r.id"
          @click="onPrepare(r)"
        >
          {{ preparingId === r.id ? '登记中…' : '货还在装？先登记「已备货」' }}
        </button>
      </li>
    </ul>

    <!-- 上报异常（现场用）。
         宽度写 92%：Element 默认 50% 在 390px 视口上会挤成一条窄缝，
         而这里要放「5 个类型按钮 + 说明 + 照片」，是整页最复杂的一屏。 -->
    <el-dialog
      v-model="incidentVisible"
      :title="incidentTarget ? `上报异常 · ${groupName(incidentTarget)}` : '上报异常'"
      width="92%"
      class="sd-incident"
      :close-on-click-modal="false"
      append-to-body
    >
      <div v-if="incidentTarget" class="inc">
        <p class="inc__hd">{{ incidentTarget.mealDate }} · 这批货出了什么问题？</p>

        <!-- 类型用按钮而非下拉：现场戴手套、只看一眼，下拉要多两次点击 -->
        <div class="inc__types">
          <button
            v-for="t in INCIDENT_TYPE_OPTIONS"
            :key="t.value"
            type="button"
            class="inc__type"
            :class="{ 'inc__type--on': incForm.type === t.value }"
            @click="incForm.type = t.value"
          >
            {{ t.label }}
          </button>
        </div>

        <label class="inc__field">
          <span class="inc__label">涉及份数（不适用就留空）</span>
          <el-input
            v-model="incQuantity"
            type="number"
            inputmode="numeric"
            placeholder="留空表示不涉及份数"
          />
        </label>

        <label class="inc__field">
          <span class="inc__label">现场说明</span>
          <el-input
            v-model="incForm.note"
            type="textarea"
            :rows="2"
            :maxlength="INCIDENT_NOTE_MAX"
            show-word-limit
            placeholder="如「一楼前台只收到 20 份」"
          />
        </label>

        <div class="inc__field">
          <span class="inc__label"> 现场照片（最多 {{ INCIDENT_PHOTOS_MAX }} 张，可不拍） </span>
          <div class="inc__photos">
            <div v-for="(u, i) in incForm.photos" :key="u" class="inc__thumb">
              <img :src="u" alt="现场照片" class="inc__img" />
              <button type="button" class="inc__del" @click="removePhoto(i)">删除</button>
            </div>
            <button
              v-if="incForm.photos.length < INCIDENT_PHOTOS_MAX"
              type="button"
              class="inc__add"
              :disabled="uploading"
              @click="pickPhoto"
            >
              {{ uploading ? '上传中…' : '拍照 / 选图' }}
            </button>
          </div>
          <!-- `capture=environment`：手机上一按直接开后置相机，不用再翻「文件」 -->
          <input
            ref="fileInput"
            type="file"
            accept="image/*"
            capture="environment"
            class="inc__file"
            @change="onPickPhoto"
          />
        </div>

        <p class="inc__warn">
          异常<strong>不会</strong>改变配送单状态或份数 —— 少送 3 份仍然是「已送达」。
          要改份数请回后台「修正」（那里要求写原因）。
        </p>
      </div>

      <template #footer>
        <el-button @click="incidentVisible = false">取消</el-button>
        <el-button type="primary" :loading="submitting" @click="submitIncident">
          提交上报
        </el-button>
      </template>
    </el-dialog>
  </div>
</template>

<script setup lang="ts">
import { OrderStatus } from '@abox/shared-types';
import { ElMessage, ElMessageBox } from 'element-plus';
import { computed, onMounted, reactive, ref } from 'vue';

import {
  completeStaffDelivery,
  confirmStaffPrepared,
  fetchStaffDeliveries,
  fetchStaffDeliveryBuildings,
  fetchStaffDeliveryOrders,
  type DeliveryBuildingRow,
  type DeliveryListResult,
  type DeliveryOrderListResult,
  type DeliveryRow,
} from '@/api/delivery';
import {
  fetchStaffIncidents,
  INCIDENT_NOTE_MAX,
  INCIDENT_PHOTOS_MAX,
  INCIDENT_TYPE_OPTIONS,
  reportStaffIncident,
  uploadStaffPhoto,
  type DeliveryIncidentItem,
} from '@/api/incident';

/**
 * 员工端 · 今日交付（`/staff/delivery`）
 *
 * ## 与后台 `views/order/delivery.vue` 的分工
 *
 * 那一页是**运营页**：9 列宽表、改份数、录司机、上传凭证，桌面上用。
 * 本页是**现场页**：一屏一两张卡、一个按钮。刻意不复用同一组件 ——
 * 后台页的「宽表 / 卡片」双套渲染依赖窗口宽度（`useNarrow()` 按 <768px），
 * 员工用平板打开会得到宽表，而宽表上的按钮在屏幕外，等于没有入口。
 *
 * ## 只调 `/staff/*`
 *
 * 员工令牌调不了 `/admin/deliveries`（class 级 `@Roles` 不含 staff），
 * 这是**结构保证**的最小权限，不是「告诉他别点别的」。
 *
 * ## 一个刻意的取舍
 *
 * 不做「撤销 / 反悔」。点是单向的，点错只能回后台改。
 * 理由：现场只有两个可能的事实（到了 / 没到），给一个人「撤销」按钮，
 * 他会用来「刚才点错了」——而操作日志里那两次点击会变成一条说不清的历史。
 * 宁可让他回后台找运营，也不要一条自相矛盾的送达记录。
 */
const data = ref<DeliveryListResult | null>(null);
const loading = ref(true);
const error = ref('');
const busyId = ref<number | null>(null);
/** 「已备货」登记中的那张单 —— 与 `busyId` 分开：两个按钮各自防重复点击 */
const preparingId = ref<number | null>(null);
/** 楼级送达进行中的 `配送单id:楼id` —— 多栋各自独立防连点 */
const busyBuildingKey = ref<string | null>(null);
/**
 * 每张配送单的楼级明细
 *
 * 三个状态刻意可区分：
 * · `undefined` —— 还没拉到（模板显示「加载中」）
 * · `null` —— 拉失败（模板**不给按钮**，让他刷新：默默退化成整群送达正是要消灭的错误）
 * · 数组 —— 正常（长度为 1 时仍走一键，等价且少一次点击）
 */
const buildingsOf = ref<Record<number, DeliveryBuildingRow[] | null | undefined>>({});

/**
 * 展开中的配送单（**同时只展开一张**）
 *
 * 现场一次只面对一个楼群（到了一车货，先发这栋）。允许多张同时展开的后果是
 * 屏幕变成长列表，且「刚才点的是哪张」要靠滚动位置回忆 —— 那正是本页要避免的。
 */
const expandedId = ref<number | null>(null);
const ordersLoading = ref(false);
const ordersError = ref('');
const orders = ref<DeliveryOrderListResult | null>(null);
/** 展开请求的自增序号（丢弃过期响应，见 `toggleOrders`） */
let ordersSeq = 0;

// ------------------------------------------------ 异常上报

/**
 * 每张配送单已报的异常（按配送单 id 索引）
 *
 * 整页加载后**并发拉一次**：员工需要看到「别人是不是已经报过了」——
 * 同一件事三个人各报一条，运营就得逐条判断是不是重复。
 * 拉失败一律降级成空数组（卡面不显示），不阻断主列表 ——
 * 「今天有哪些货要送」比「异常数准不准」重要。
 */
const incidentsOf = ref<Record<number, DeliveryIncidentItem[]>>({});
/** 展开着异常清单的那张卡（与订单明细的 `expandedId` 各自独立：两个都能同时开） */
const expandedIncidentId = ref<number | null>(null);
const incidentVisible = ref(false);
const incidentTarget = ref<DeliveryRow | null>(null);
/** 份数用**字符串**承接：`el-input` 清空时给空串，直接绑 number 会变成 0（而 0 是错的） */
const incQuantity = ref('');
const incForm = reactive({ type: '', note: '', photos: [] as string[] });
const uploading = ref(false);
const submitting = ref(false);
const fileInput = ref<HTMLInputElement | null>(null);

const rows = computed<DeliveryRow[]>(() => data.value?.list ?? []);
const doneCount = computed(() => rows.value.filter(isDone).length);

/** 「已送达」判据与服务端 `DeliveryStatus.ARRIVED` 同源，端上不做第二份状态表 */
function isDone(r: DeliveryRow): boolean {
  return r.status === 'arrived';
}

function groupName(r: DeliveryRow): string {
  return r.buildingGroupName || `楼群 #${r.buildingGroupId}`;
}

/** 只取时分：服务端下发的是带日期的 ISO 串，员工只关心几点 */
function hhmm(v: string): string {
  const m = /(\d{2}:\d{2})/.exec(v);
  return m ? m[1] : v;
}

/** 还停在「已截单」的订单份数 —— 登记「已备货」或点「货已到楼」都会被推进 */
function pendingCooked(r: DeliveryRow): number {
  return r.orderStatusBreakdown
    .filter((x) => x.status === OrderStatus.CUT_OFF)
    .reduce((sum, x) => sum + x.quantity, 0);
}

/**
 * 已经有订单越过「已截单」 ⇒ 「备货」这件事登记过了
 *
 * ⚠️ 判据**不是** `pendingCooked(r) === 0`：那个数在「这天该楼群没有可送的货」
 * （订单全退了）时同样是 0，会把「没事可送」显示成「✓ 已备货」。
 * 状态常量取 `@abox/shared-types` 的枚举，不在端上另立一份字符串表。
 */
function hasForward(r: DeliveryRow): boolean {
  const forward: string[] = [OrderStatus.COOKED, OrderStatus.DELIVERING, OrderStatus.DELIVERED];
  return r.orderStatusBreakdown.some((x) => forward.includes(x.status));
}

const title = computed(() => (data.value?.date ? `${data.value.date} 交付` : '今日交付'));

async function load(): Promise<void> {
  // 整页重新取数时收起明细：卡片对象会被整体替换，展开区留着就是对着一份旧快照在读。
  // `ordersSeq` 自增顺带让在途的明细请求作废（否则它回来后会重新填上旧数据）。
  expandedId.value = null;
  orders.value = null;
  ordersError.value = '';
  ordersSeq += 1;

  loading.value = true;
  error.value = '';
  try {
    data.value = await fetchStaffDeliveries();
    await Promise.all([loadIncidents(), loadBuildings()]);
  } catch (e) {
    error.value = e instanceof Error ? e.message : '加载失败，请重试';
  } finally {
    loading.value = false;
  }
}

async function onComplete(r: DeliveryRow): Promise<void> {
  try {
    await ElMessageBox.confirm(
      `确认 ${groupName(r)} 的 ${r.totalQuantity} 份已经到楼？`,
      '货已到楼',
      {
        confirmButtonText: '确认到楼',
        cancelButtonText: '再等等',
        type: 'warning',
        // 默认 420px 在 390px 视口上会贴边
        customClass: 'sd-confirm',
      },
    );
  } catch {
    return; // 取消
  }

  busyId.value = r.id;
  try {
    const res = await completeStaffDelivery(r.id, { version: r.version });
    ElMessage.success(res.noop ? '这张单已经是「已送达」了' : res.note || '已记为送达');
    await load();
  } catch (e) {
    ElMessage.error(e instanceof Error ? e.message : '提交失败，请重试');
  } finally {
    busyId.value = null;
  }
}

/**
 * 楼级送达：**只标记这一栋**
 *
 * ## 与 `onComplete` 的分工
 *
 * `onComplete` 是「整群一次送达」，只在**一栋楼有单**时还用（等价且少一次点击）。
 * 多栋时必须走这里 —— 否则会把还在车上的那栋也标成已送达，团长白跑一趟。
 *
 * 确认框文案必须写清「只标记这一栋」：否则员工以为点一下整批都送了，
 * 剩下的楼就不再点，结果又是一次整群误标。
 */
async function onCompleteBuilding(r: DeliveryRow, b: DeliveryBuildingRow): Promise<void> {
  if (b.arrived) return;
  const label = b.buildingName || `楼 #${b.buildingId}`;

  try {
    await ElMessageBox.confirm(
      `确认「${label}」的 ${b.quantity} 份已经到楼？\n只标记这一栋，其他楼不受影响。`,
      '送达确认',
      {
        confirmButtonText: '确认到楼',
        cancelButtonText: '再等等',
        type: 'warning',
        customClass: 'sd-confirm',
      },
    );
  } catch {
    return; // 取消
  }

  busyBuildingKey.value = `${r.id}:${b.buildingId}`;
  try {
    const res = await completeStaffDelivery(r.id, {
      version: r.version,
      buildingId: b.buildingId,
    });
    ElMessage.success(res.note || '已记为到达');
    await load();
  } catch (e) {
    ElMessage.error(e instanceof Error ? e.message : '提交失败，请重试');
  } finally {
    busyBuildingKey.value = null;
  }
}

/**
 * 登记「已备货，可发车」
 *
 * 就地替换该行的 `orderStatusBreakdown`，**不整页 reload**：
 * 现场只有几张卡，reload 会把他「刚才点的是哪张、滚到哪」都抹掉；
 * 而服务端回的 `breakdown` 本来就是「该楼群当日全量分布」，与列表同一份口径。
 */
async function onPrepare(r: DeliveryRow): Promise<void> {
  if (preparingId.value !== null) return;
  preparingId.value = r.id;
  try {
    const res = await confirmStaffPrepared(r.id, {});
    const row = rows.value.find((x) => x.id === r.id);
    if (row) row.orderStatusBreakdown = res.breakdown;
    // `noop` 时 note 讲的是「已经备过」或「这天没单」—— 那是信息，不是成功
    if (res.noop) ElMessage.info(res.note);
    else ElMessage.success(res.note);
  } catch (e) {
    ElMessage.error(e instanceof Error ? e.message : '登记失败，请重试');
  } finally {
    preparingId.value = null;
  }
}

/**
 * 展开 / 收起某张单的订单明细
 *
 * 每次展开都**重新取数**（不缓存）：员工可能先看了明细、随后运营在后台退了单，
 * 缓存会让他照着旧清单发货 —— 而「份数变了没」正是这一屏最要紧的信息。
 *
 * ⚠️ 并发保护：快速点 A 再点 B 时，A 的响应可能后到并覆盖 B 的数据
 * （表现为「明明点的是 B 楼，列表却是 A 楼的」）。用自增序号丢弃过期响应。
 */
async function toggleOrders(r: DeliveryRow): Promise<void> {
  if (expandedId.value === r.id) {
    expandedId.value = null;
    orders.value = null;
    ordersError.value = '';
    return;
  }

  expandedId.value = r.id;
  orders.value = null;
  ordersError.value = '';
  ordersLoading.value = true;

  const seq = ++ordersSeq;
  try {
    const res = await fetchStaffDeliveryOrders(r.id);
    if (seq !== ordersSeq) return; // 已被更晚的一次点击取代
    orders.value = res;
  } catch (e) {
    if (seq !== ordersSeq) return;
    ordersError.value = e instanceof Error ? e.message : '明细加载失败，请重试';
  } finally {
    if (seq === ordersSeq) ordersLoading.value = false;
  }
}

/** 退款相关状态（含已退款）：可能不必送了，但要让现场看见，不替他决定 */
function isRefundLike(status: string): boolean {
  const list: string[] = [OrderStatus.REFUND_APPLYING, OrderStatus.REFUNDING, OrderStatus.REFUNDED];
  return list.includes(status);
}

// ------------------------------------------------ 异常上报（行为）

/**
 * 并发拉取每张单的异常（失败降级成空数组，不阻断主列表）
 *
 * ⚠️ 不做「一张卡一次懒加载」：员工需要一眼看到**哪张单被人报过**，
 * 点进去才发现就等于没提示，而重复上报正是要避免的事。
 */
async function loadIncidents(): Promise<void> {
  const ids = rows.value.map((r) => r.id);
  if (!ids.length) {
    incidentsOf.value = {};
    return;
  }
  const pairs = await Promise.all(
    ids.map(async (id) => {
      try {
        return [id, await fetchStaffIncidents(id)] as const;
      } catch {
        return [id, [] as DeliveryIncidentItem[]] as const;
      }
    }),
  );
  incidentsOf.value = Object.fromEntries(pairs);
}

/**
 * 拉每张**未完成**配送单的楼级明细
 *
 * 只拉未完成的：已送达的卡不再需要「送到哪栋」，请求少一半。
 *
 * ⛔ 拉失败记 `null` 而不是空数组 —— 模板据此**不给按钮**。空数组会被当成
 * 「这栋楼没有单」，于是退回一键整群；而群送达正是这条改动要消灭的错误事实。
 */
async function loadBuildings(): Promise<void> {
  const pending = rows.value.filter((r) => !isDone(r));
  if (!pending.length) {
    buildingsOf.value = {};
    return;
  }
  const pairs = await Promise.all(
    pending.map(async (r) => {
      try {
        return [r.id, await fetchStaffDeliveryBuildings(r.id)] as const;
      } catch {
        return [r.id, null] as const;
      }
    }),
  );
  buildingsOf.value = Object.fromEntries(pairs);
}

/**
 * 楼级明细的三态（模板判据）
 *
 * · `loading` 还没拉到 —— 显示「加载中」，不出按钮
 * · `error`   拉失败 —— 显示原因并让他刷新，**不出按钮**
 * · `ready`   正常 —— 一栋走一键，多栋走逐栋
 */
function buildingsState(id: number): 'loading' | 'error' | 'ready' {
  const v = buildingsOf.value[id];
  if (v === undefined) return 'loading';
  if (v === null) return 'error';
  return 'ready';
}

/** 卡面上那句提示（无异常返回空串，模板据此隐藏） */
function incidentNote(id: number): string {
  const list = incidentsOf.value[id] ?? [];
  if (!list.length) return '';
  const open = list.filter((x) => x.status === 'open').length;
  return open > 0
    ? `已报 ${list.length} 条异常 · ${open} 条待处理`
    : `已报 ${list.length} 条异常 · 均已处理`;
}

/** 展开/收起某张卡的异常清单 */
function toggleIncidents(r: DeliveryRow): void {
  expandedIncidentId.value = expandedIncidentId.value === r.id ? null : r.id;
}

/**
 * 已送达卡的「点错了」—— 走**异常**这条路，不新造一条状态回退
 *
 * 为什么不直接做「撤回」：撤回要把配送单从 `arrived` 退回去，还要把订单从
 * `delivered` 退回 `delivering`（或多跳）。那是订单状态机的新边，牵动
 * `ORDER_TRANSITIONS` 与 `order:edges` 对账，而且撤回可能与「团长已确认」撞车
 * （已计佣的单被退回，钱和状态就对不上了）。
 *
 * 本项目的口径是「事实留痕优先于状态反演」：员工报一条纠错，运营在后台用
 * 已有的 `PATCH /admin/deliveries/:id/status` 处理 —— 那条路本来就有审计。
 */
function openMisclick(r: DeliveryRow): void {
  openIncident(r);
  incForm.type = 'other';
  incForm.note = '误点「货已到楼」，实际未送达（或送错了楼）。请运营把这张配送单改回未送达。';
}

function openIncident(r: DeliveryRow): void {
  incidentTarget.value = r;
  // 默认选第一个（少送）—— 现场最多的是这个，省一次点击；选错比不选好纠正
  incForm.type = INCIDENT_TYPE_OPTIONS[0]?.value ?? '';
  incForm.note = '';
  incForm.photos = [];
  incQuantity.value = '';
  incidentVisible.value = true;
}

function pickPhoto(): void {
  fileInput.value?.click();
}

/**
 * 选图后立即上传拿 url（不等提交时再传）
 *
 * 理由：现场最怕「表单填完点提交，等半分钟失败，前面全白填」。
 * 先把图传掉，提交就只剩一次极轻的 JSON 请求。
 */
async function onPickPhoto(e: Event): Promise<void> {
  const input = e.target as HTMLInputElement;
  const file = input.files?.[0];
  // 清空 value：否则「删掉再选同一张」时 change 不触发（浏览器认为没变）
  input.value = '';
  if (!file) return;
  if (!file.type.startsWith('image/')) {
    ElMessage.error('只能上传图片');
    return;
  }

  uploading.value = true;
  try {
    const { url } = await uploadStaffPhoto(file);
    if (incForm.photos.includes(url)) return; // 同一张重复选，忽略
    if (incForm.photos.length >= INCIDENT_PHOTOS_MAX) return;
    incForm.photos.push(url);
  } catch (err) {
    ElMessage.error(err instanceof Error ? err.message : '照片上传失败，请重试');
  } finally {
    uploading.value = false;
  }
}

function removePhoto(index: number): void {
  incForm.photos.splice(index, 1);
}

/**
 * 提交上报
 *
 * ⚠️ 份数留空 = 不涉及份数（`undefined`），**不是 0**：0 会让「少了几份」的
 * 汇总算出一个假的精确值，且服务端也会拒绝（`@Min(1)`）。
 */
async function submitIncident(): Promise<void> {
  const r = incidentTarget.value;
  if (!r || submitting.value) return;
  if (!incForm.type) {
    ElMessage.warning('先选一个问题类型');
    return;
  }

  const raw = incQuantity.value.trim();
  const quantity = raw ? Number(raw) : undefined;
  if (quantity !== undefined && (!Number.isInteger(quantity) || quantity < 1)) {
    ElMessage.warning('份数要填 1 以上的整数，不涉及份数就留空');
    return;
  }

  submitting.value = true;
  try {
    const item = await reportStaffIncident(r.id, {
      type: incForm.type,
      quantity,
      note: incForm.note.trim() || undefined,
      photos: incForm.photos.length ? incForm.photos : undefined,
    });
    // 就地并入缓存，**不整页刷新** —— 现场不要「提交完屏幕闪一下重来」
    const cur = incidentsOf.value[r.id] ?? [];
    incidentsOf.value = { ...incidentsOf.value, [r.id]: [item, ...cur] };
    incidentVisible.value = false;
    ElMessage.success('已上报，运营会看到');
  } catch (e) {
    ElMessage.error(e instanceof Error ? e.message : '上报失败，请重试');
  } finally {
    submitting.value = false;
  }
}

onMounted(load);
</script>

<style lang="scss" scoped>
.sd__head {
  margin-bottom: $space-3;
}

.sd__title {
  margin: 0;
  font-size: $fs-h2;
  font-weight: 600;
  color: $c-text;
}

.sd__sum {
  margin: $space-1 0 0;
  font-size: $fs-caption;
  color: $c-text-weak;
}

.sd__hint {
  padding: $space-5 0;
  font-size: $fs-body;
  color: $c-text-weak;
  text-align: center;
}

.sd__hint--err {
  color: $c-warn-fg;
}

.sd__list {
  display: flex;
  flex-direction: column;
  gap: $space-3;
  margin: 0;
  padding: 0;
  list-style: none;
}

.card {
  padding: $space-3;
  background: $c-surface;
  border: 1px solid $c-border;
  border-radius: 8px;
}

.card--done {
  background: $c-surface-2;
  opacity: 0.72;
}

.card__top {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: $space-2;
}

.card__name {
  font-size: $fs-h2;
  font-weight: 600;
  color: $c-text;
}

.card__status {
  flex: none;
  font-size: $fs-caption;
  color: $c-text-weak;
}

.card__meta {
  margin: $space-1 0 0;
  font-size: $fs-body;
  color: $c-text-weak;
}

.card__warn {
  margin: $space-2 0 0;
  padding: $space-2;
  font-size: $fs-caption;
  color: $c-warn-fg;
  background: $c-warn-bg;
  border: 1px solid $c-warn-bd;
  border-radius: 6px;
}

.card__ok {
  margin: $space-2 0 0;
  padding: $space-2;
  font-size: $fs-caption;
  color: $c-ok-fg;
  background: $c-ok-bg;
  border: 1px solid $c-ok-bd;
  border-radius: 6px;
}

/* 两个现场工具（看明细 / 报异常）。
   **刻意不用虚线框**：与「已备货」的虚线框上下相邻时会看起来像同一组并列动作，
   而这一组其实从属于上面的数字。无边框 + 44px 触控行。 */
.card__tools {
  display: flex;
  gap: $space-3;
  margin-top: $space-1;
}

.card__tool {
  flex: 1;
  min-height: 44px;
  padding: 0;
  font-size: $fs-caption;
  color: $c-text-weak;
  text-align: left;
  background: transparent;
  border: 0;
}

/* 第二个靠右：一左一右，手指不用在两个相邻文字之间找 */
.card__tool + .card__tool {
  text-align: right;
}

.card__tool[aria-expanded='true'] {
  color: $c-gold-deep;
}

/* 已报异常：常驻卡面。用 warn 色是因为「出事」在语义上就该被看见；
   与上面的 `.card__warn`（备货提醒）区分开 —— 那条是**可选的下一步**，
   这条是**已经发生的事实**。 */
.card__incident {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  /* 从 <p> 改成 <button> 之后必须自己 reset：默认会带上边框、底色与内边距 */
  margin: $space-1 0 0;
  padding: 0;
  font-family: inherit;
  font-size: $fs-caption;
  color: $c-warn-fg;
  text-align: left;
  background: none;
  border: 0;
}

.card__incident-caret {
  opacity: 0.7;
}

/* ---------------- 异常清单（点开「已报 N 条」） ---------------- */
.incidents {
  margin-top: $space-2;
  padding-top: $space-2;
  border-top: 1px dashed $c-border;
}

.incidents__row {
  padding-bottom: $space-2;
}

.incidents__row + .incidents__row {
  padding-top: $space-2;
  border-top: 1px solid $c-border;
}

.incidents__head {
  display: flex;
  align-items: baseline;
  gap: $space-2;
  margin: 0;
  font-size: $fs-caption;
  color: $c-text;
}

.incidents__qty {
  font-weight: bold;
}

/* 待处理用 warn 色，已处理用弱化色 —— 只靠文字「已处理」不够显眼 */
.incidents__st {
  margin-left: auto;
  color: $c-text-weak;
}

.incidents__st--open {
  color: $c-warn-fg;
  font-weight: bold;
}

.incidents__note {
  margin: $space-1 0 0;
  font-size: $fs-caption;
  color: $c-text-weak;
  word-break: break-all;
}

.incidents__handled {
  margin: $space-1 0 0;
  font-size: $fs-caption;
  color: $c-ok-fg;
  word-break: break-all;
}

.incidents__time {
  margin: $space-1 0 0;
  font-size: $fs-caption;
  color: $c-text-weak;
  opacity: 0.8;
}

.orders {
  padding-top: $space-2;
  border-top: 1px dashed $c-border;
}

.orders__hint {
  margin: 0;
  padding: $space-3 0;
  font-size: $fs-caption;
  color: $c-text-weak;
  text-align: center;
}

.orders__hint--err {
  color: $c-warn-fg;
}

.orders__warn {
  margin: 0 0 $space-2;
  padding: $space-2;
  font-size: $fs-caption;
  color: $c-warn-fg;
  background: $c-warn-bg;
  border: 1px solid $c-warn-bd;
  border-radius: 6px;
}

/* 刻意**不做列表内滚动**：手机上的嵌套滚动会在手指滑到列表末尾时让「页面不走」，
   人会以为卡住了。明细本来就是逐行看的东西，让它把页面撑长更符合直觉 ——
   展开的这一张本来就是此刻唯一的注意力对象。 */
.orders__list {
  margin: 0;
  padding: 0;
  list-style: none;
}

/* 三列：称呼（可断行）/ 工位（可断行）/ 份数（不折行）。
   工位列更宽，因为它是员工真正要走的那个坐标。 */
.orders__row {
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(0, 1.2fr) auto;
  gap: $space-2;
  align-items: baseline;
  padding: $space-2 0;
  font-size: $fs-body;
  border-bottom: 1px solid $c-border;
}

.orders__row:last-child {
  border-bottom: 0;
}

.orders__who {
  min-width: 0;
  color: $c-text;
  overflow-wrap: anywhere;
}

.orders__tag {
  margin-left: $space-1;
  padding: 0 $space-1;
  font-size: $fs-caption;
  font-style: normal;
  color: $c-warn-fg;
  border: 1px solid $c-warn-bd;
  border-radius: 4px;
}

.orders__ws {
  min-width: 0;
  color: $c-text-weak;
  overflow-wrap: anywhere;
}

.orders__qty {
  color: $c-text;
  white-space: nowrap;
}

.orders__note {
  margin: $space-2 0 0;
  font-size: $fs-caption;
  color: $c-text-weak;
}

/* 次要动作：虚线框 + 弱文字，与实心主按钮形成明确主次；44px 保证触控高度 */
.card__sub {
  display: block;
  width: 100%;
  min-height: 44px;
  margin-top: $space-2;
  font-size: $fs-caption;
  color: $c-text-weak;
  background: transparent;
  border: 1px dashed $c-border;
  border-radius: 6px;
}

.card__btn {
  display: block;
  width: 100%;
  min-height: 44px;
  margin-top: $space-3;
  font-size: $fs-body;
  font-weight: 600;
  color: $c-brand-on-color;
  background: $c-gold-deep;
  border: 0;
  border-radius: 6px;
}

.card__btn:disabled {
  opacity: 0.6;
}

.card__done {
  margin: $space-3 0 0;
  font-size: $fs-body;
  color: $c-ok-fg;
  text-align: center;
}

/* ---------------- 楼级送达（一趟车送多栋 · 2026-12-09） ---------------- */

.bl__hint {
  margin: $space-3 0 $space-2;
  font-size: $fs-caption;
  color: $c-text-weak;
}

/* 加载失败用警告色：这一屏**故意没有按钮**，必须让人看出该去刷新 */
.bl__hint--err {
  color: $c-warn-fg;
}

/* 每栋一行、整行可点：52px 保证戴手套也点得中 */
.bl__row {
  display: flex;
  gap: $space-2;
  align-items: center;
  width: 100%;
  min-height: 52px;
  margin-top: $space-2;
  padding: 0 $space-3;
  font-size: $fs-body;
  color: $c-text;
  text-align: left;
  background: $c-surface;
  border: 1px solid $c-border;
  border-radius: 8px;
}

/* 已到的楼：整行转绿，但不移除 —— 让员工看见「这栋送过了」 */
.bl__row--done {
  color: $c-ok-fg;
  background: $c-ok-bg;
  border-color: $c-ok-bd;
}

.bl__row:disabled {
  opacity: 0.85;
}

.bl__name {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  font-weight: 600;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.bl__meta {
  flex: 0 0 auto;
  font-size: $fs-caption;
  opacity: 0.75;
}

.bl__act {
  flex: 0 0 auto;
  font-size: $fs-caption;
  font-weight: 600;
}

/* ---------------- 上报异常弹层 ---------------- */

.inc__hd {
  margin: 0 0 $space-3;
  font-size: $fs-caption;
  color: $c-text-weak;
}

/* 5 个类型排两列，最后一个占满一行：
   常用的「少送」固定在左上第一格，手指每次都落在同一个位置，不用找 */
.inc__types {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: $space-2;
  margin-bottom: $space-3;
}

.inc__types .inc__type:last-child {
  grid-column: span 2;
}

.inc__type {
  min-height: 48px;
  font-size: $fs-body;
  color: $c-text;
  background: $c-surface;
  border: 1px solid $c-border;
  border-radius: 6px;
}

.inc__type--on {
  color: $c-brand-on-color;
  background: $c-gold-deep;
  border-color: $c-gold-deep;
}

.inc__field {
  display: block;
  margin-bottom: $space-3;
}

.inc__label {
  display: block;
  margin-bottom: $space-1;
  font-size: $fs-caption;
  color: $c-text-weak;
}

.inc__photos {
  display: flex;
  flex-wrap: wrap;
  gap: $space-2;
}

.inc__thumb {
  position: relative;
  width: 84px;
  height: 84px;
  overflow: hidden;
  border: 1px solid $c-border;
  border-radius: 6px;
}

.inc__img {
  width: 100%;
  height: 100%;
  object-fit: cover;
}

/* 删除按钮压在图上：不做在图片外，否则 390px 视口上三张图会换行 */
.inc__del {
  position: absolute;
  right: 0;
  bottom: 0;
  padding: 2px $space-1;
  font-size: 11px;
  color: $c-brand-on-color;
  background: rgba(0, 0, 0, 0.55);
  border: 0;
}

.inc__add {
  width: 84px;
  height: 84px;
  font-size: $fs-caption;
  color: $c-text-weak;
  background: transparent;
  border: 1px dashed $c-border;
  border-radius: 6px;
}

/* 原生文件输入只做「点击代理」，不参与布局 */
.inc__file {
  display: none;
}

.inc__warn {
  margin: 0;
  padding: $space-2;
  font-size: $fs-caption;
  color: $c-text-weak;
  background: $c-surface-2;
  border-radius: 6px;
}
</style>

<style lang="scss">
/* 确认框同款在 390px 视口上会贴边（Element 默认 420px），收窄到 86% */
.sd-confirm {
  width: 86% !important;
  max-width: 420px;
}

/* 异常上报弹层：`append-to-body` 之后 scoped 样式够不到，只能写在这里。
   body 内滚是弹层的常规做法（弹层外的页面此时不可滚，不存在嵌套滚动的问题）。 */
.sd-incident {
  max-width: 520px;
}

.sd-incident .el-dialog__body {
  max-height: 70vh;
  overflow-y: auto;
}
</style>

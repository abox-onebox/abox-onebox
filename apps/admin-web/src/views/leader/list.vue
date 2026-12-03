<template>
  <div class="page-container">
    <h2 class="page-container__title">团长管理 · 名录（C2 四级分佣）</h2>
    <p class="page-container__meta">
      模块：M33-03/04 · 原型 P32 · 接口：D19 名录 / D20 任命团长 / D21 常规变更 / D22 资质补录 ·
      数据源 <code>ab_team_leader</code> + <code>ab_leader_invite</code>（手机号脱敏）
    </p>

    <!-- C3 口径：避免运营一直在等一个并不存在的「审核队列」 -->
    <el-alert type="info" :closable="false" class="note">
      <template #title>
        <b>C3 口径：团长申请即生效，没有人工审核</b> —— 用户在 App
        填微信号、手机号、办公楼后<b>立即成为见习团长（8%）</b>。 本页「待审核」恒为 0
        是<b>口径表达</b>，不是没做。发现恶意申请请用「例外处理 → 停用」。
      </template>
    </el-alert>

    <!-- ─────────────── 汇总（按当前过滤条件的全量，不受分页影响） ─────────────── -->
    <div class="stats">
      <div class="stats__item">
        <span class="stats__label">团长总数</span>
        <span class="stats__value">{{ summary.totalCount }}</span>
      </div>
      <div class="stats__item">
        <span class="stats__label">在职 / 停职</span>
        <span class="stats__value">
          {{ summary.activeCount }}
          <span class="stats__sub">/ {{ summary.suspendedCount }}</span>
        </span>
      </div>
      <div class="stats__item">
        <span class="stats__label">本月新增</span>
        <span class="stats__value">{{ summary.monthNewCount }}</span>
      </div>
      <div class="stats__item">
        <span class="stats__label">待审核申请</span>
        <span class="stats__value stats__value--muted">0</span>
      </div>
      <div class="stats__item">
        <span class="stats__label">本月佣金支出</span>
        <span class="stats__value stats__value--warn">
          {{ fenToCny(summary.monthCommissionFen) }}
        </span>
      </div>
      <div class="stats__item">
        <span class="stats__label">等级分布</span>
        <span class="stats__value stats__value--small">
          见习 {{ summary.traineeCount }} · 正式 {{ summary.formalCount }} · 金牌
          {{ summary.goldCount }} · 首席 {{ summary.chiefCount }}
        </span>
      </div>
    </div>

    <!-- ─────────────── 工具条 ─────────────── -->
    <div class="toolbar">
      <el-select
        v-model="query.groupId"
        placeholder="楼群"
        clearable
        style="width: 160px"
        @change="onGroupChange"
      >
        <el-option v-for="g in options.groups" :key="g.id" :label="g.name" :value="g.id" />
      </el-select>

      <el-select v-model="query.buildingId" placeholder="办公楼" clearable style="width: 180px">
        <el-option
          v-for="b in buildingChoices"
          :key="b.id"
          :label="b.name"
          :value="b.id"
          :disabled="b.status !== 1"
        />
      </el-select>

      <el-select v-model="query.level" placeholder="等级" clearable style="width: 130px">
        <el-option
          v-for="l in options.levels"
          :key="l.key"
          :label="`${l.label}（${l.rateText}）`"
          :value="l.key"
        />
      </el-select>

      <el-select v-model="query.status" placeholder="在职状态" clearable style="width: 120px">
        <el-option v-for="s in options.statuses" :key="s.key" :label="s.label" :value="s.key" />
      </el-select>

      <el-input
        v-model="query.keyword"
        placeholder="姓名 / 手机号 / 微信昵称"
        clearable
        style="width: 200px"
        @keyup.enter="reload"
        @clear="reload"
      />

      <div class="toolbar__right">
        <el-button :loading="loading" @click="reload()">查询</el-button>
        <el-button @click="goApplications">申请流水</el-button>
        <el-tooltip
          :disabled="canManage"
          content="仅管理员 / 超级管理员可任命团长（决定谁拿哪个楼的佣金）"
          placement="top"
        >
          <span>
            <!-- 入口名 2026-12 随口径改：旧名「任命 / 转交团长」把「转交」摆在门口，
                 让人第一眼以为这活的主线是转交；而「转交」现在只是弹窗里一个**可选项**（同时停职）。
                 与弹窗标题「任命团长（可择一停职）」同源。 -->
            <el-button type="primary" :disabled="!canManage" @click="openAppoint()">
              任命团长
            </el-button>
          </span>
        </el-tooltip>
      </div>
    </div>

    <!-- ─────────────── 名录 ─────────────── -->
    <el-table v-loading="loading" :data="rows" class="table" stripe>
      <el-table-column label="团长" min-width="150">
        <template #default="{ row }">
          <div class="stack">
            <span class="strong">{{ asRow(row).realName }}</span>
            <span class="stack__sub mono">{{ displayOr(asRow(row).phoneMasked) }}</span>
          </div>
        </template>
      </el-table-column>

      <el-table-column label="等级 / 费率" width="130">
        <template #default="{ row }">
          <div class="stack">
            <!-- 等级徽标（S6）：色块 + 文字标签，替代原「等级四色当文字」方案 -->
            <el-tag size="small" class="ab-level" :class="`ab-level--${asRow(row).level}`">
              {{ asRow(row).levelLabel }}
            </el-tag>
            <span class="stack__sub">{{ asRow(row).commissionRateText }}</span>
          </div>
        </template>
      </el-table-column>

      <el-table-column label="服务办公楼" min-width="180">
        <template #default="{ row }">
          <div class="stack">
            <span>{{ displayOr(asRow(row).buildingName) }}</span>
            <span class="stack__sub">
              {{ displayOr(asRow(row).groupName) }} ·
              {{ displayOr(asRow(row).floor) }}
            </span>
          </div>
        </template>
      </el-table-column>

      <el-table-column label="月单 / 推荐" width="110">
        <template #default="{ row }">
          <div class="stack">
            <span>{{ asRow(row).monthOrders }} 单</span>
            <span class="stack__sub">{{ asRow(row).invitedFormalCount }} 名转正</span>
          </div>
        </template>
      </el-table-column>

      <el-table-column label="余额 / 累计佣金" min-width="150">
        <template #default="{ row }">
          <div class="stack">
            <span>余额 {{ fenToCny(asRow(row).balanceFen) }}</span>
            <span class="stack__sub"> 累计 {{ fenToCny(asRow(row).totalCommissionFen) }} </span>
          </div>
        </template>
      </el-table-column>

      <el-table-column label="收款方式" width="100">
        <template #default="{ row }">
          <el-tag v-if="asRow(row).payoutBound" size="small" type="success">已绑定</el-tag>
          <el-tooltip v-else content="未绑定收款方式，提现会被 40007 拦下" placement="top">
            <el-tag size="small" type="warning">未绑定</el-tag>
          </el-tooltip>
        </template>
      </el-table-column>

      <el-table-column label="状态" width="90">
        <template #default="{ row }">
          <el-tag size="small" :type="asRow(row).status === 1 ? 'success' : 'info'">
            {{ asRow(row).statusLabel }}
          </el-tag>
        </template>
      </el-table-column>

      <el-table-column label="协议留痕" min-width="140">
        <template #default="{ row }">
          <div class="stack">
            <span class="stack__sub">
              {{ asRow(row).agreeVersion ? `已签 ${asRow(row).agreeVersion}` : '未签' }}
            </span>
            <span class="stack__sub">
              {{ asRow(row).agreedAt ? formatDateTime(asRow(row).agreedAt) : '—' }}
            </span>
          </div>
        </template>
      </el-table-column>

      <el-table-column label="操作" width="180" fixed="right">
        <template #default="{ row }">
          <el-button link type="primary" @click="goDetail(asRow(row))">详情</el-button>
          <el-tooltip
            :disabled="canManage"
            content="仅管理员 / 超级管理员可变更（改等级即改费率）"
            placement="top"
          >
            <span>
              <el-button link :disabled="!canManage" @click="openUpdate(asRow(row))">
                变更
              </el-button>
            </span>
          </el-tooltip>
          <el-tooltip
            :disabled="canManage"
            content="仅管理员 / 超级管理员可做例外处理（停用/复职/补签）"
            placement="top"
          >
            <span>
              <el-button link :disabled="!canManage" @click="openAudit(asRow(row))">
                例外处理
              </el-button>
            </span>
          </el-tooltip>
        </template>
      </el-table-column>
    </el-table>

    <div class="pager">
      <el-pagination
        v-model:current-page="query.page"
        v-model:page-size="query.pageSize"
        :page-sizes="[10, 20, 50, 100]"
        :total="total"
        layout="total, sizes, prev, pager, next"
        @size-change="reload"
        @current-change="reload"
      />
    </div>

    <!-- ─────────────── D20 任命（可择一停职） ─────────────── -->
    <!-- 标题 2026-12 随口径改：旧标题「任命 / 转交团长」与弹窗第一行「本次任命**只新增**一位」
         是两个相反的指令，而旧口径正是被「转交」这个词锚定的 ⇒ 改成中性的「任命团长（可择一停职）」 -->
    <el-dialog v-model="appointVisible" title="任命团长（可择一停职）" width="620px">
      <div class="dialog__body">
        <!-- ⚠️ 2026-12 口径变更（D20）：`transferFromLeaderId` 改为**可选**。
             不传 ⇒ 纯新增一位（同楼可多位团长，各带自己的小团）；传了 ⇒ 停职该位再新增。
             旧的「该楼已有团长」闸门（20012 + 二次确认「确认转交」）**已拆掉**，那段文案必须
             同步删干净 —— 留着运营会以为**不选一位就提交不了**，于是随手选第一个 ⇒ 又退回旧口径，
             同楼第 3 个人入库时随机顶掉一位无辜团长。 -->
        <el-alert type="info" :closable="false" class="dialog__block">
          <template #title>
            被任命者必须是<b>已注册的小程序用户</b>（团长是叠加身份，没有用户就没有微信身份）。
            同一栋楼<b>可以有多位团长</b>：本次任命<b>只新增一位</b>，不会动任何现役团长；
            若要顶替某位（他不再服务该楼），在下方「同时停职」里选中他 —— 提交后他转为<b>停职</b>
            （历史佣金与推荐关系保留）。
          </template>
        </el-alert>

        <el-form label-width="110px">
          <el-form-item label="用户 ID" required>
            <el-input-number
              v-model="appointForm.userId"
              :min="1"
              :controls="false"
              @change="onAppointUserIdChange"
            />
            <span class="dialog__tip">ab_user.id（可在「用户」或订单详情里查到）</span>
          </el-form-item>
          <el-form-item label="服务办公楼" required>
            <el-select
              v-model="appointForm.buildingId"
              placeholder="选择办公楼"
              style="width: 100%"
              @change="onAppointBuildingChange"
            >
              <el-option
                v-for="b in options.buildings"
                :key="b.id"
                :label="b.name"
                :value="b.id"
                :disabled="b.status !== 1"
              />
            </el-select>
            <span class="dialog__tip dialog__tip--block">{{ appointBuildingNote }}</span>
          </el-form-item>
          <!-- 「同时停职」是**可选项，不是必填**：不选＝纯新增（默认路径）。
               只在「该楼确有在职团长」时出现 —— 空楼下拉没有意义，还会让人以为必须选。
               `userId` 相同的那位被过滤掉（下拉里不能出现「停职他自己再加他自己」）。 -->
          <el-form-item v-if="appointSameBuildingLeaders.length" label="同时停职">
            <el-select
              v-model="appointForm.transferFromLeaderId"
              clearable
              filterable
              placeholder="不选＝纯新增（同楼可多位团长并存）"
              style="width: 100%"
            >
              <el-option
                v-for="l in appointSameBuildingLeaders"
                :key="l.id"
                :label="`${l.realName}（${l.levelLabel} · ${l.floor || '未填楼层'}）`"
                :value="l.id"
              />
            </el-select>
            <span class="dialog__tip dialog__tip--block"
              >仅在你确实要顶替某位时才选；不选不会动任何人</span
            >
          </el-form-item>
          <el-form-item label="姓名" required>
            <el-input
              v-model="appointForm.realName"
              placeholder="如：国贸三期 · 张磊"
              maxlength="32"
            />
          </el-form-item>
          <el-form-item label="手机号" required>
            <el-input
              v-model="appointForm.phone"
              placeholder="11 位手机号（用于到楼提醒）"
              maxlength="11"
            />
          </el-form-item>
          <el-form-item label="楼层">
            <el-input v-model="appointForm.floor" placeholder="如 12F（选填）" maxlength="32" />
          </el-form-item>
          <el-form-item label="起始等级">
            <el-select v-model="appointForm.level" style="width: 100%">
              <el-option
                v-for="l in options.levels"
                :key="l.key"
                :label="`${l.label}（${l.rateText}）`"
                :value="l.key"
              />
            </el-select>
            <span class="dialog__tip">
              建议保持「见习」，让 C2 门槛（月单 或 介绍转正）自然抬升，避免一上任就给高费率
            </span>
          </el-form-item>
          <el-form-item label="原因" required>
            <el-input
              v-model="appointForm.reason"
              type="textarea"
              :rows="2"
              maxlength="200"
              show-word-limit
              placeholder="任命原因（≥2 字，写入操作日志）"
            />
          </el-form-item>
        </el-form>
      </div>
      <template #footer>
        <el-button @click="appointVisible = false">取消</el-button>
        <el-button type="primary" :loading="submitting" @click="doAppoint">确认任命</el-button>
      </template>
    </el-dialog>

    <!-- ─────────────── D21 变更 ─────────────── -->
    <el-dialog v-model="updateVisible" title="变更团长" width="560px">
      <div v-if="current" class="dialog__body">
        <el-alert type="warning" :closable="false" class="dialog__block">
          <template #title>
            改<b>等级会同步改费率</b>（等级只是标签，费率才是钱）。本接口<b>不含停用/复职</b> ——
            那属例外处理，请走 D22，避免两个入口互相打架。
          </template>
        </el-alert>

        <el-descriptions :column="2" border size="small">
          <el-descriptions-item label="团长">
            {{ current.realName }}（id={{ current.id }}）
          </el-descriptions-item>
          <el-descriptions-item label="当前等级 / 费率">
            {{ current.levelLabel }} · {{ current.commissionRateText }}
          </el-descriptions-item>
          <el-descriptions-item label="当前办公楼">
            {{ displayOr(current.buildingName) }}
          </el-descriptions-item>
          <el-descriptions-item label="当前楼层">
            {{ displayOr(current.floor) }}
          </el-descriptions-item>
        </el-descriptions>

        <el-form label-width="110px">
          <el-form-item label="目标等级">
            <el-select
              v-model="updateForm.level"
              clearable
              placeholder="不变更"
              style="width: 100%"
            >
              <el-option
                v-for="l in options.levels"
                :key="l.key"
                :label="`${l.label}（${l.rateText}）`"
                :value="l.key"
              />
            </el-select>
          </el-form-item>
          <el-form-item label="目标办公楼">
            <el-select
              v-model="updateForm.buildingId"
              clearable
              placeholder="不变更"
              style="width: 100%"
            >
              <el-option
                v-for="b in options.buildings"
                :key="b.id"
                :label="b.name"
                :value="b.id"
                :disabled="b.status !== 1"
              />
            </el-select>
          </el-form-item>
          <el-form-item label="楼层">
            <el-input
              v-model="updateForm.floor"
              placeholder="不变更；填「-」表示清空"
              maxlength="32"
            />
          </el-form-item>
          <el-form-item label="变更原因" required>
            <el-input
              v-model="updateForm.reason"
              type="textarea"
              :rows="2"
              maxlength="200"
              show-word-limit
              placeholder="≥2 字，写入操作日志"
            />
          </el-form-item>
        </el-form>
      </div>
      <template #footer>
        <el-button @click="updateVisible = false">取消</el-button>
        <el-button type="primary" :loading="submitting" @click="doUpdate">确认变更</el-button>
      </template>
    </el-dialog>

    <!-- ─────────────── D22 例外处理 ─────────────── -->
    <el-dialog v-model="auditVisible" title="例外处理 / 资质补录" width="560px">
      <div v-if="current" class="dialog__body">
        <el-alert type="info" :closable="false" class="dialog__block">
          <template #title>
            这不是「审核队列」—— 团长是<b>申请即生效</b>的。本操作只做<b>事后留痕与纠偏</b>。
          </template>
        </el-alert>

        <el-descriptions :column="2" border size="small">
          <el-descriptions-item label="团长">
            {{ current.realName }}（id={{ current.id }}）
          </el-descriptions-item>
          <el-descriptions-item label="当前状态">
            {{ current.statusLabel }}
          </el-descriptions-item>
        </el-descriptions>

        <el-form label-width="110px">
          <el-form-item label="动作" required>
            <el-select v-model="auditForm.action" style="width: 100%">
              <el-option label="例外停用（违规 / 恶意申请）" value="suspend" />
              <el-option label="恢复在职（纠错，不重置等级）" value="restore" />
              <el-option label="协议补签（历史团长 / 版本升级重签）" value="sign_agreement" />
              <el-option label="资质备注（仅留痕）" value="note" />
            </el-select>
          </el-form-item>
          <el-form-item v-if="auditForm.action === 'sign_agreement'" label="协议版本" required>
            <!-- placeholder 用真源常量的当前值，不写死：写死会在升版后变成误导性的旧版本号 -->
            <el-input
              v-model="auditForm.agreementVersion"
              :placeholder="`如 ${LEADER_AGREEMENT_VERSION}`"
              maxlength="16"
            />
          </el-form-item>
          <el-form-item label="原因 / 备注" required>
            <el-input
              v-model="auditForm.reason"
              type="textarea"
              :rows="3"
              maxlength="200"
              show-word-limit
              placeholder="≥2 字。停用请写清违规事实，便于日后申辩复核"
            />
          </el-form-item>
        </el-form>
      </div>
      <template #footer>
        <el-button @click="auditVisible = false">取消</el-button>
        <el-button
          :type="auditForm.action === 'suspend' ? 'danger' : 'primary'"
          :loading="submitting"
          @click="doAudit"
        >
          确认提交
        </el-button>
      </template>
    </el-dialog>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, reactive, ref } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { ElMessage } from 'element-plus';
import { LEADER_AGREEMENT_VERSION, LeaderStatus } from '@abox/shared-types';

import {
  appointLeader,
  auditLeader,
  ERR_LEADER_TRANSFER_INVALID,
  fetchAdminLeaders,
  fetchLeaderFilterOptions,
  updateLeader,
  type LeaderAuditActionValue,
  type LeaderFilterOptions,
  type LeaderRow,
  type LeadersSummary,
} from '@/api/leader';
import { ApiError } from '@/api/request';
import { displayOr, fenToCny, formatDateTime } from '@/utils/format';

const route = useRoute();
const router = useRouter();

const loading = ref(false);
const submitting = ref(false);
const rows = ref<LeaderRow[]>([]);
const total = ref(0);
const canManage = ref(false);

const summary = reactive<LeadersSummary>({
  totalCount: 0,
  activeCount: 0,
  suspendedCount: 0,
  traineeCount: 0,
  formalCount: 0,
  goldCount: 0,
  chiefCount: 0,
  monthNewCount: 0,
  monthCommissionFen: 0,
  pendingAuditCount: 0,
});

const options = reactive<LeaderFilterOptions>({
  groups: [],
  buildings: [],
  levels: [],
  statuses: [],
});

const query = reactive({
  groupId: undefined as number | undefined,
  buildingId: undefined as number | undefined,
  level: undefined as string | undefined,
  status: undefined as number | undefined,
  keyword: '',
  page: 1,
  pageSize: 20,
});

const current = ref<LeaderRow | null>(null);

const appointVisible = ref(false);
const appointForm = reactive({
  userId: undefined as number | undefined,
  buildingId: undefined as number | undefined,
  realName: '',
  phone: '',
  floor: '',
  level: 'trainee',
  /** 可选：要顶替掉的那位在职团长 id。**不填＝纯新增**（同楼可多位团长） */
  transferFromLeaderId: undefined as number | undefined,
  reason: '',
});

/**
 * 「该楼当前在职团长」—— 只为「同时停职」下拉服务
 *
 * ⚠️ 为什么不新开接口：D19 名录本就支持 `buildingId + status` 过滤，
 *    为一次下拉再造一个 `/admin/leaders/active-of-building` 就是两处口径要各自维护
 *    （同 `leader-scope.ts` 反复记的那条教训）。这里只把同一份名录数据取窄一点。
 * ⚠️ `seq` 是**过期响应护栏**：运营在弹窗里快速换楼时，A 楼的响应可能晚于 B 楼的请求落地，
 *    不做序号校验就会把 A 楼的人列进 B 楼的下拉 —— 选了他 ⇒ 后端校验不过（或更糟，停职了别人）。
 */
const appointSameBuilding = reactive({
  loading: false,
  error: false,
  list: [] as LeaderRow[],
  /** 服务端 total（可能 > list.length，见 `appointBuildingNote` 的截断提示） */
  total: 0,
  seq: 0,
});

/**
 * 「同时停职」下拉的候选：同楼 + 在职，且排除本次被任命的这个人
 *
 * ⚠️ 排除同 `userId` 是**语义**要求而非防御：下拉里出现「停职他自己，再加他自己」，
 *    运营会以为是在做「重新入职」，实际提交会被后端按「非在职」拒。
 */
const appointSameBuildingLeaders = computed(() =>
  appointSameBuilding.list.filter((l) => l.userId !== appointForm.userId),
);

/**
 * 办公楼下方那句现状说明 —— **这次口径改动的落点**
 *
 * 旧流程是「撞 20012 → 弹确认框 → 转交」，即**默认顶替**；新流程是「默认新增，顶替只是可选项」。
 * 文案必须让「不选也没问题」先被读到，否则运营会以为这是必填，随手选第一个 ⇒ 又回到旧口径。
 */
const appointBuildingNote = computed<string>(() => {
  const s = appointSameBuilding;
  if (!appointForm.buildingId) return '先选办公楼。同一栋楼可以有多位团长，本次为新增。';
  if (s.loading) return '正在查看该楼在职团长…';
  if (s.error) return '该楼在职团长加载失败，本次只能按「纯新增」提交（可关闭弹窗重开重试）。';

  const picked = appointSameBuildingLeaders.value.find(
    (l) => l.id === appointForm.transferFromLeaderId,
  );
  if (picked) return `提交后「${picked.realName}」将转为停职，同时新增本次填写的这位。`;

  if (s.total === 0) return '该楼暂无在职团长，本次为新增。';

  // 截断必须说出来：静默只列前 N 位，运营会以为「那位已经不在了」
  const truncated =
    s.total > s.list.length ? `（下拉只列出前 ${s.list.length} 位，其余请先到名录里停职）` : '';
  return `该楼已有 ${s.total} 位在职团长，本次为新增；如需顶替某位，请在下方「同时停职」中选择${truncated}`;
});

const updateVisible = ref(false);
const updateForm = reactive({
  level: undefined as string | undefined,
  buildingId: undefined as number | undefined,
  floor: undefined as string | undefined,
  reason: '',
});

const auditVisible = ref(false);
// ⚠️ 默认值**只能取自 `@abox/shared-types` 的真源常量**：服务端已对 `agreementVersion` 加
//    `@IsIn(LEADER_AGREEMENT_VERSIONS)` 白名单（见 `dto/leader-admin.dto.ts`），此处若写死字面量，
//    真源升版后运营会拿着过期默认值提交 ⇒ 直接被白名单挡回，而这个值又是 `agree_version` 的留痕凭据。
const auditForm = reactive({
  action: 'suspend' as LeaderAuditActionValue,
  agreementVersion: LEADER_AGREEMENT_VERSION,
  reason: '',
});

/** 选了楼群后，办公楼下拉只留该楼群的楼（否则运营会选到跨楼群的楼而莫名报错） */
const buildingChoices = computed(() =>
  query.groupId ? options.buildings.filter((b) => b.groupId === query.groupId) : options.buildings,
);

/** el-table 插槽的 `row` 是宽松的 `DefaultRow`，入口处断言一次，避免 `as` 扩散到模板 */
function asRow(raw: unknown): LeaderRow {
  return raw as LeaderRow;
}

function onGroupChange(): void {
  // 换楼群后，原选中的办公楼可能不在新楼群里 → 清掉，避免「筛选条件自相矛盾返回空列表」
  if (query.buildingId && !buildingChoices.value.some((b) => b.id === query.buildingId)) {
    query.buildingId = undefined;
  }
}

async function reload(): Promise<void> {
  loading.value = true;
  try {
    const res = await fetchAdminLeaders({
      groupId: query.groupId,
      buildingId: query.buildingId,
      level: query.level,
      status: query.status,
      keyword: query.keyword.trim() || undefined,
      page: query.page,
      pageSize: query.pageSize,
    });
    rows.value = res.list ?? [];
    total.value = res.total ?? 0;
    canManage.value = Boolean(res.actions?.canManage);
    Object.assign(summary, res.summary);
  } catch (e) {
    ElMessage.error(e instanceof ApiError ? e.message : '团长名录加载失败');
  } finally {
    loading.value = false;
  }
}

function goDetail(row: LeaderRow): void {
  router.push({ path: '/leader/detail', query: { id: String(row.id) } });
}

function goApplications(): void {
  router.push('/leader/apply');
}

// ------------------------------------------------------------------ D20

/**
 * 取「该楼在职团长」（只喂「同时停职」下拉）
 *
 * ⚠️ 失败**不阻断任命**：这是可选信息的加载，加载失败时按「纯新增」提交仍然是对的
 *    （新口径下不传 `transferFromLeaderId` 就是合法请求）。故只把失败写进 `error`，
 *    由 `appointBuildingNote` 如实说明 —— 不要 toast 拦人。
 */
async function loadAppointBuildingLeaders(buildingId: number | undefined): Promise<void> {
  const s = appointSameBuilding;
  const seq = ++s.seq;
  s.list = [];
  s.total = 0;
  s.error = false;
  if (!buildingId) return;

  s.loading = true;
  try {
    const res = await fetchAdminLeaders({
      buildingId,
      status: LeaderStatus.ACTIVE,
      // 上限 100（DTO `pageSize` 的 Max）。超出时 note 会如实说「只列出前 N 位」，
      // 不做静默截断 —— 静默截断会让运营误判「那位已经不在职了」。
      pageSize: 100,
      page: 1,
    });
    if (seq !== s.seq) return; // 过期响应：期间又换了楼
    s.list = res.list ?? [];
    s.total = res.total ?? 0;
  } catch {
    if (seq !== s.seq) return;
    s.error = true;
  } finally {
    if (seq === s.seq) s.loading = false;
  }
}

/** 弹窗里换办公楼 → 清掉上次选的「同时停职」（它属于旧楼，留着必然报错）并重取候选 */
function onAppointBuildingChange(): void {
  appointForm.transferFromLeaderId = undefined;
  void loadAppointBuildingLeaders(appointForm.buildingId);
}

/**
 * 用户 ID 变了 → 若「同时停职」里选的正是这个人，清掉
 *
 * 下拉本身已把同 `userId` 的那位过滤掉了，但存在先后顺序：先选人、后改 ID 时，
 * v-model 里会留下一个**不在候选列表中的 id**，`el-select` 只能把裸 id 渲染出来 ——
 * 而那句说明（`appointBuildingNote`）也会退回「该楼已有 N 位」的常态文案，两处都对不上。
 */
function onAppointUserIdChange(): void {
  const picked = appointSameBuilding.list.find((l) => l.id === appointForm.transferFromLeaderId);
  if (picked && picked.userId === appointForm.userId) appointForm.transferFromLeaderId = undefined;
}

function openAppoint(): void {
  Object.assign(appointForm, {
    userId: undefined,
    buildingId: query.buildingId,
    realName: '',
    phone: '',
    floor: '',
    level: 'trainee',
    transferFromLeaderId: undefined,
    reason: '',
  });
  appointVisible.value = true;
  // 从工具条带了 buildingId 进来时，直接把该楼在职团长取回来 —— 别让运营先手动改一次楼才看到下拉
  void loadAppointBuildingLeaders(appointForm.buildingId);
}

async function doAppoint(): Promise<void> {
  const f = appointForm;
  if (!f.userId || !f.buildingId || !f.realName.trim() || !f.phone.trim()) {
    ElMessage.warning('请填写用户 ID、办公楼、姓名与手机号');
    return;
  }
  if (f.reason.trim().length < 2) {
    ElMessage.warning('请填写任命原因（至少 2 个字）');
    return;
  }

  submitting.value = true;
  try {
    const res = await appointLeader({
      userId: f.userId,
      buildingId: f.buildingId,
      realName: f.realName.trim(),
      phone: f.phone.trim(),
      floor: f.floor.trim() || undefined,
      level: f.level,
      // **不选＝不传**：后端按「纯新增」处理，不触碰任何现役团长。
      // 传了才走「停职该位 + 新增」（后端校验同楼 + ACTIVE，错误码 20012 已废弃）。
      transferFromLeaderId: f.transferFromLeaderId ?? undefined,
      reason: f.reason.trim(),
    });
    appointVisible.value = false;
    // 成功提示必须能分出「动了人」还是「没动人」：只写「任命已生效」的话，
    // 顶替场景下运营无法确认那位到底停没停（而这是不可逆的）。
    const stopped = res.transferredFrom?.realName;
    ElMessage.success(
      stopped
        ? `已新增团长「${res.leader.realName}」，原团长「${stopped}」已停职`
        : `已新增团长「${res.leader.realName}」`,
    );
    await reload();
  } catch (e) {
    // 20012（「该楼已有团长」）已随新口径废除 —— 这里不再有二次确认流程：
    // 同楼已有团长**不是错误**，只是「本次为新增」。若仍收到 20012，说明前后端版本不一致，
    // 如实报错让人去查，不要用旧流程把它悄悄兜住。
    //
    // 20013 = 「同时停职」里选的那位已经不成立（已停职 / 换了楼）。下拉数据是打开弹窗那一刻的
    // 快照，别人先改过就会这样。⇒ 清掉选择 + 重取候选，让运营当即可再点一次提交，
    // 而不是拿着一个永远过不了的 id 反复点「确认任命」，还以为是系统坏了。
    if (e instanceof ApiError && e.code === ERR_LEADER_TRANSFER_INVALID) {
      appointForm.transferFromLeaderId = undefined;
      void loadAppointBuildingLeaders(appointForm.buildingId);
      ElMessage.warning(e.message);
      return; // finally 里会复位 submitting；弹窗保持打开，接着选一位对的就行
    }
    ElMessage.error(e instanceof ApiError ? e.message : '任命失败');
  } finally {
    submitting.value = false;
  }
}

// ------------------------------------------------------------------ D21

function openUpdate(row: LeaderRow): void {
  current.value = row;
  Object.assign(updateForm, {
    level: undefined,
    buildingId: undefined,
    floor: undefined,
    reason: '',
  });
  updateVisible.value = true;
}

async function doUpdate(): Promise<void> {
  if (!current.value) return;
  if (updateForm.reason.trim().length < 2) {
    ElMessage.warning('请填写变更原因（至少 2 个字）');
    return;
  }
  // 「-」是清空楼层的约定（DTO 里 floor 传空字符串会被 forbidNonWhitelisted 之外的
  // minLength 规则影响，故用显式空串表达清空）
  const floor =
    updateForm.floor === undefined
      ? undefined
      : updateForm.floor.trim() === '-'
        ? ''
        : updateForm.floor.trim();

  submitting.value = true;
  try {
    const res = await updateLeader(current.value.id, {
      level: updateForm.level,
      buildingId: updateForm.buildingId,
      floor,
      reason: updateForm.reason.trim(),
    });
    updateVisible.value = false;
    ElMessage.success(res.changes.join('；'));
    await reload();
  } catch (e) {
    ElMessage.error(e instanceof ApiError ? e.message : '变更失败');
  } finally {
    submitting.value = false;
  }
}

// ------------------------------------------------------------------ D22

function openAudit(row: LeaderRow): void {
  current.value = row;
  Object.assign(auditForm, {
    action: 'suspend',
    agreementVersion: LEADER_AGREEMENT_VERSION,
    reason: '',
  });
  auditVisible.value = true;
}

async function doAudit(): Promise<void> {
  if (!current.value) return;
  if (auditForm.reason.trim().length < 2) {
    ElMessage.warning('请填写原因（至少 2 个字）');
    return;
  }
  if (auditForm.action === 'sign_agreement' && !auditForm.agreementVersion.trim()) {
    ElMessage.warning('协议补签须填写协议版本号');
    return;
  }

  submitting.value = true;
  try {
    const res = await auditLeader(current.value.id, {
      action: auditForm.action,
      agreementVersion:
        auditForm.action === 'sign_agreement' ? auditForm.agreementVersion.trim() : undefined,
      reason: auditForm.reason.trim(),
    });
    auditVisible.value = false;
    ElMessage.success(`${res.actionLabel}已完成${res.note ? `（${res.note}）` : ''}`);
    await reload();
  } catch (e) {
    ElMessage.error(e instanceof ApiError ? e.message : '操作失败');
  } finally {
    submitting.value = false;
  }
}

onMounted(async () => {
  // 从「办公楼管理 → 团长绑定」跳过来时带上 `?buildingId=`，此处预选办公楼筛选 ——
  // 让运营点过来之后不必再自己找一遍楼。参数非法（非数字）则忽略，不影响正常进入本页。
  const pre = Number(route.query.buildingId);
  if (Number.isFinite(pre) && pre > 0) query.buildingId = pre;

  try {
    Object.assign(options, await fetchLeaderFilterOptions());
  } catch {
    // 选择器失败不阻断主列表 —— 名录本身才是这个页面的主任务
  }
  await reload();
});
</script>

<style lang="scss" scoped>
.note {
  margin-bottom: $space-3;
}

.stats {
  display: flex;
  flex-wrap: wrap;
  gap: $space-4;
  padding: $space-2 $space-3;
  margin-bottom: $space-3;
  background: $c-surface;
  border: 1px solid $c-border;
  border-radius: $radius-md;

  &__item {
    display: flex;
    flex-direction: column;
  }

  &__label {
    color: $c-text-weak;
    font-size: $fs-caption;
  }

  &__value {
    font-size: $fs-h2;
    font-weight: 700;

    &--ok {
      color: $c-ok-fg;
    }

    &--warn {
      color: $c-warn-fg;
    }

    &--muted {
      color: $c-text-weak;
    }

    &--small {
      font-size: $fs-body;
      font-weight: 500;
    }
  }

  &__sub {
    color: $c-text-weak;
    font-size: $fs-caption;
    font-weight: 400;
  }
}

.toolbar {
  display: flex;
  flex-wrap: wrap;
  gap: $space-2;
  align-items: center;
  margin-bottom: $space-3;

  &__right {
    display: flex;
    gap: $space-2;
    margin-left: auto;
  }
}

.table {
  margin-bottom: $space-3;
}

.stack {
  display: flex;
  flex-direction: column;
  line-height: 1.4;

  &__sub {
    color: $c-text-weak;
    font-size: $fs-caption;
  }
}

.strong {
  font-weight: 700;
}

.mono {
  font-family: Consolas, Monaco, monospace;
  font-size: $fs-caption;
}

.pager {
  display: flex;
  justify-content: flex-end;
}

.dialog {
  &__body {
    display: flex;
    flex-direction: column;
    gap: $space-3;
  }

  &__block {
    margin-bottom: 0;
  }

  &__tip {
    margin-left: $space-2;
    color: $c-text-weak;
    font-size: $fs-caption;

    /* 独占一行的说明（如办公楼下方那句「该楼已有 N 位团长…」）：
       与输入框同一左沿，不能像行内 tip 那样往右缩 */
    &--block {
      display: block;
      margin-top: $space-1;
      margin-left: 0;
      line-height: 1.45;
    }
  }
}
</style>

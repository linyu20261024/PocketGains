import * as XLSX from 'xlsx';
import {
  ChartGranularity,
  ColumnMapping,
  EarningInput,
  EarningRecord,
  EntrySourceType,
  ImportCandidateRow,
  ParsedImportPreview,
  PeriodBucketPoint,
  SortDirection,
} from '../types/earnings';
import {
  BucketGranularity,
  buildActivityBreakdown,
  buildChannelBreakdown,
  buildChartSeries,
  buildExpenseBreakdown,
} from './analytics';
import { computeDedupeKey } from './dedupe';

const HEADER_SYNONYMS: Record<keyof ColumnMapping, string[]> = {
  dateTime: [
    '日期时间',
    '时间',
    '日期',
    '完成时间',
    '收益日期',
    '到账时间',
    '发生时间',
    'datetime',
    'completedat',
    'date',
    'time',
  ],
  platformChannel: [
    '支付平台渠道',
    '支付平台',
    '平台渠道',
    '渠道',
    '平台',
    '银行',
    '支付方式',
    'platformchannel',
    'platform',
    'channel',
  ],
  expenseItem: [
    '消费事项',
    '消费内容',
    '消费项目',
    '商户',
    '消费场景',
    '任务分类',
    'expenseitem',
    'expense',
    'merchant',
    'category',
  ],
  activityItem: [
    '活动事项',
    '活动名称',
    '周期任务',
    '任务名称',
    '任务内容',
    '活动',
    '项目名称',
    'activityitem',
    'activity',
    'taskname',
    'task',
    'name',
  ],
  rewardAmount: [
    '收益金额',
    '实际收益',
    '返现金额',
    '奖励金额',
    '收益',
    '金额',
    '返现',
    '实得金额',
    'rewardamount',
    'actual',
    'reward',
    'amount',
    'profit',
    'expected',
  ],
  threshold: ['门槛', '消费门槛', '使用门槛', '达标条件', '条件', 'threshold', 'condition'],
  notes: ['其他备注', '备注', '说明', '详情', 'feedback', 'notes', 'remark', 'memo'],
  externalTaskKey: [
    '任务id',
    '周期任务id',
    '周期编号',
    '任务编号',
    '流水号',
    '订单号',
    '唯一标识',
    'externaltaskkey',
    'taskid',
    'taskkey',
    'id',
  ],
  taskStatus: ['任务状态', '状态', '是否达标', '完成状态', '达标状态', 'status', 'completed'],
};

const INCOMPLETE_STATUS_TOKENS = [
  '未完成',
  '未达标',
  '未获优惠',
  '已过期',
  '已失效',
  '已取消',
  '已跳过',
  '待完成',
  '作废',
  '失败',
  'pending',
  'skipped',
  'canceled',
  'cancelled',
  'incomplete',
  'expired',
  'failed',
  'false',
  '否',
];

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

export function normalizeDateTimeValue(val: unknown): string {
  if (val === null || val === undefined || val === '') return '';

  if (val instanceof Date && !Number.isNaN(val.getTime())) {
    return `${val.getFullYear()}-${pad2(val.getMonth() + 1)}-${pad2(val.getDate())} ${pad2(val.getHours())}:${pad2(val.getMinutes())}`;
  }

  if (typeof val === 'number' && Number.isFinite(val)) {
    const parsed = XLSX.SSF.parse_date_code(val);
    if (parsed && parsed.y && parsed.m && parsed.d) {
      return `${parsed.y}-${pad2(parsed.m)}-${pad2(parsed.d)} ${pad2(parsed.H || 0)}:${pad2(parsed.M || 0)}`;
    }
  }

  const raw = String(val).trim();
  if (!raw) return '';

  // Handle ISO 8601 UTC/offset timestamps (e.g., 2026-11-14T10:15:23.000Z) in local timezone
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?(\.\d+)?(Z|[+-]\d{2}:?\d{2})$/i.test(raw)) {
    const isoDate = new Date(raw);
    if (!Number.isNaN(isoDate.getTime())) {
      return `${isoDate.getFullYear()}-${pad2(isoDate.getMonth() + 1)}-${pad2(isoDate.getDate())} ${pad2(isoDate.getHours())}:${pad2(isoDate.getMinutes())}`;
    }
  }

  const cleaned = raw
    .replace(/年|\//g, '-')
    .replace(/月/g, '-')
    .replace(/日/g, '')
    .replace('T', ' ')
    .replace(/\s+/g, ' ')
    .trim();

  const match = cleaned.match(
    /^(\d{4})-(\d{1,2})-(\d{1,2})(?:\s+(\d{1,2}):(\d{1,2})(?::\d{1,2})?)?/
  );
  if (match) {
    const [, y, m, d, hh = '00', mm = '00'] = match;
    return `${y}-${pad2(Number(m))}-${pad2(Number(d))} ${pad2(Number(hh))}:${pad2(Number(mm))}`;
  }

  const fallbackDate = new Date(raw);
  if (!Number.isNaN(fallbackDate.getTime())) {
    return `${fallbackDate.getFullYear()}-${pad2(fallbackDate.getMonth() + 1)}-${pad2(fallbackDate.getDate())} ${pad2(fallbackDate.getHours())}:${pad2(fallbackDate.getMinutes())}`;
  }

  return '';
}

export function parseRewardNumber(val: unknown): number {
  if (typeof val === 'number') {
    return Number.isFinite(val) ? Math.round(val * 100) / 100 : 0;
  }
  if (typeof val === 'string') {
    const cleaned = val.replace(/[¥￥,\s元]/g, '').trim();
    const num = Number(cleaned);
    return Number.isFinite(num) ? Math.round(num * 100) / 100 : 0;
  }
  return 0;
}

export function inferColumnMapping(headers: string[]): ColumnMapping {
  const findMatch = (field: keyof ColumnMapping): string => {
    const synonyms = HEADER_SYNONYMS[field];
    for (const syn of synonyms) {
      const matched = headers.find(
        (h) => h.trim().toLowerCase().replace(/\s+/g, '') === syn
      );
      if (matched) return matched;
    }
    for (const h of headers) {
      const normalized = h.trim().toLowerCase().replace(/\s+/g, '');
      if (synonyms.some((s) => normalized.includes(s) || s.includes(normalized))) {
        return h;
      }
    }
    return '';
  };

  return {
    dateTime: findMatch('dateTime'),
    platformChannel: findMatch('platformChannel'),
    expenseItem: findMatch('expenseItem'),
    activityItem: findMatch('activityItem'),
    rewardAmount: findMatch('rewardAmount'),
    threshold: findMatch('threshold'),
    notes: findMatch('notes'),
    externalTaskKey: findMatch('externalTaskKey'),
    taskStatus: findMatch('taskStatus'),
  };
}

interface RecurringRuleLike {
  id?: string;
  name?: string;
  platform?: string;
  category?: string;
  time?: string;
  amount?: number;
  currency?: string;
  singleCapAmount?: number;
  periodCapAmount?: number;
  periodCapScope?: string;
  monthlyLimit?: number;
  weeklyLimit?: number;
  solarTermLimit?: number;
  notes?: string;
}

interface RecurringRecordLike {
  id?: string;
  ruleId?: string;
  name?: string;
  platform?: string;
  category?: string;
  date?: string;
  time?: string;
  completedAt?: string;
  expected?: number;
  actual?: number;
  currency?: string;
  status?: string;
  feedback?: string;
  notes?: string;
}

function buildRuleThresholdText(rule?: RecurringRuleLike): string {
  if (!rule) return '';
  const parts: string[] = [];
  if (typeof rule.singleCapAmount === 'number' && rule.singleCapAmount > 0) {
    parts.push(`单次封顶¥${rule.singleCapAmount}`);
  }
  if (typeof rule.periodCapAmount === 'number' && rule.periodCapAmount > 0) {
    const scopeMap: Record<string, string> = {
      week: '每周',
      month: '每月',
      solarTerm: '每节气',
      total: '累计',
    };
    const scope = scopeMap[rule.periodCapScope || 'month'] || '周期';
    parts.push(`${scope}封顶¥${rule.periodCapAmount}`);
  }
  if (typeof rule.weeklyLimit === 'number' && rule.weeklyLimit > 0) {
    parts.push(`每周限${rule.weeklyLimit}次`);
  }
  if (typeof rule.monthlyLimit === 'number' && rule.monthlyLimit > 0) {
    parts.push(`每月限${rule.monthlyLimit}次`);
  }
  if (typeof rule.solarTermLimit === 'number' && rule.solarTermLimit > 0) {
    parts.push(`节气限${rule.solarTermLimit}次`);
  }
  return parts.join(' / ');
}

function isRecurringCheckInBackup(
  parsed: unknown
): parsed is { version?: number; rules?: RecurringRuleLike[]; records: RecurringRecordLike[] } {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
  const obj = parsed as Record<string, unknown>;
  if (!Array.isArray(obj.records)) return false;
  // Detect RecurringCheck-inReminders backup structure (has rules array or task-style record fields)
  if (Array.isArray(obj.rules)) return true;
  const sample = obj.records[0] as Record<string, unknown> | undefined;
  if (!sample) return false;
  return (
    'ruleId' in sample ||
    ('status' in sample && ('actual' in sample || 'expected' in sample || 'date' in sample))
  );
}

/**
 * Converts RecurringCheck-inReminders v2 & v3 (optimized) backup JSON records
 * into flat tabular rows so both auto-extraction and manual column remapping work seamlessly.
 */
function flattenRecurringBackupRows(
  parsed: { version?: number; rules?: RecurringRuleLike[]; records: RecurringRecordLike[] },
  useExpectedFallback: boolean
): {
  rawRows: Record<string, unknown>[];
  ruleCount: number;
  recordCount: number;
} {
  const rules = Array.isArray(parsed.rules) ? parsed.rules : [];
  const ruleMap = new Map<string, RecurringRuleLike>();
  for (const r of rules) {
    if (r && typeof r.id === 'string') {
      ruleMap.set(r.id, r);
    }
  }

  const rawRows: Record<string, unknown>[] = parsed.records.map((rec) => {
    const rule = rec.ruleId ? ruleMap.get(rec.ruleId) : undefined;
    const name = rec.name || rule?.name || '周期任务收益';
    const platform = (rec.platform || rule?.platform || '').trim() || '其他渠道';
    const currency = rec.currency || rule?.currency || 'CNY';
    // Periodic check-in/rebate rewards are typically redeemed on their platform (e.g. 云闪付 / 支付宝)
    const expenseTarget = platform !== '其他渠道' ? platform : '';

    const resolvedDateTime = rec.completedAt
      ? normalizeDateTimeValue(rec.completedAt)
      : rec.date
        ? normalizeDateTimeValue(`${rec.date} ${rec.time || rule?.time || '00:00'}`)
        : '';

    let amount = 0;
    if (typeof rec.actual === 'number' && Number.isFinite(rec.actual)) {
      amount = rec.actual;
    } else if (
      useExpectedFallback &&
      rec.status === 'done' &&
      typeof rec.expected === 'number' &&
      Number.isFinite(rec.expected)
    ) {
      amount = rec.expected;
    }

    const noteParts = Array.from(
      new Set(
        [rec.feedback, rec.notes, rule?.notes]
          .map((s) => (s ? String(s).trim() : ''))
          .filter(Boolean)
      )
    );

    const statusText =
      rec.status === 'done'
        ? currency !== 'CNY'
          ? `非现金(${currency})`
          : '已完成'
        : rec.status === 'pending'
          ? '未完成'
          : rec.status === 'skipped'
            ? '已跳过'
            : rec.status === 'canceled'
              ? '已取消'
              : rec.status || '已完成';

    return {
      任务ID: rec.id || `${rec.ruleId || 'rule'}_${rec.date || ''}`,
      日期时间: resolvedDateTime,
      支付平台渠道: platform,
      消费事项: expenseTarget,
      活动事项: name,
      收益金额: currency !== 'CNY' ? 0 : amount,
      门槛: buildRuleThresholdText(rule),
      任务状态: statusText,
      其他备注: noteParts.join(' · '),
      _rawCurrency: currency,
      _rawStatus: rec.status || '',
      _expectedAmount: typeof rec.expected === 'number' ? rec.expected : 0,
    };
  });

  return {
    rawRows,
    ruleCount: rules.length,
    recordCount: parsed.records.length,
  };
}

interface CardBenefitRuleLike {
  id?: string;
  name?: string;
  bank?: string;
  cardType?: string;
  platform?: string;
  scene?: string;
  channel?: string;
  type?: string;
  rate?: number;
  cap?: number;
  min?: number;
  fixed?: number;
  notes?: string;
}

interface CardBenefitFeedbackLike {
  id?: string;
  ruleId?: string;
  ruleName?: string;
  bank?: string;
  cardType?: string;
  scene?: string;
  platform?: string;
  channel?: string;
  amount?: number;
  expected?: number;
  actual?: number;
  confirmed?: boolean;
  result?: string;
  when?: string;
  feedbackAt?: string;
  note?: string;
  contributedActivities?: string[];
}

interface CardBenefitTierLike {
  id?: string;
  target?: number;
  rewardName?: string;
  estimatedReward?: number;
  actualReward?: number;
  rewardStatus?: string;
  receivedDate?: string;
  rewardType?: string;
}

interface CardBenefitActivityLike {
  id?: string;
  name?: string;
  bank?: string;
  cardType?: string;
  platform?: string;
  channel?: string;
  channels?: string[];
  scene?: string;
  end?: string;
  tiers?: CardBenefitTierLike[];
  notes?: string;
}

interface CardBenefitStateLike {
  version?: number;
  rules?: CardBenefitRuleLike[];
  activities?: CardBenefitActivityLike[];
  feedback?: CardBenefitFeedbackLike[];
  customPlatforms?: Array<{ value: string; label: string }>;
  customScenes?: Array<{ value: string; label: string }>;
  customChannels?: Array<{ value: string; label: string }>;
}

const CARD_BENEFIT_CHANNEL_MAP: Record<string, string> = {
  alipay: '支付宝',
  wechat: '微信支付',
  unionpay: '云闪付',
  douyin: '抖音支付',
  jd: '京东支付',
  meituan: '美团',
  pinduoduo: '多多支付',
  mobile_pay: '手机Pay',
  bank_app: '银行App',
  transit_code: '乘车码',
  digital_cny: '数字人民币',
};

const CARD_BENEFIT_SCENE_MAP: Record<string, string> = {
  subway: '地铁出行',
  bus: '公交车',
  shared_bike: '共享单车',
  dining: '餐饮美食',
  shopping: '商超便利',
  online_shop: '网上电商',
  entertainment: '休闲娱乐',
  bills: '生活缴费',
  transport: '交通出行',
  other: '其他消费',
  any: '通用消费',
};

const CARD_TYPE_MAP: Record<string, string> = {
  credit: '信用卡',
  debit: '储蓄卡',
  digital_cny: '数字人民币',
};

function isCardBenefitBackup(parsed: unknown): parsed is {
  backupFormat?: string;
  backupVersion?: number;
  appVersion?: number;
  state?: CardBenefitStateLike;
  customPlatforms?: Array<{ value: string; label: string }>;
  customScenes?: Array<{ value: string; label: string }>;
  customChannels?: Array<{ value: string; label: string }>;
} & CardBenefitStateLike {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
  const obj = parsed as Record<string, unknown>;
  if (obj.backupFormat === 'card-recommender-backup') return true;
  if (obj.state && typeof obj.state === 'object' && Array.isArray((obj.state as Record<string, unknown>).feedback)) {
    return true;
  }
  return Array.isArray(obj.feedback) && (Array.isArray(obj.rules) || Array.isArray(obj.activities));
}

function resolveCardBenefitLabel(
  val: string | undefined,
  builtinMap: Record<string, string>,
  customList?: Array<{ value: string; label: string }>
): string {
  if (!val) return '';
  const norm = val.trim().toLowerCase().replace(/-/g, '_');
  if (builtinMap[norm]) return builtinMap[norm];
  const custom = customList?.find((c) => c.value.trim().toLowerCase().replace(/-/g, '_') === norm);
  return custom?.label || val.trim();
}

function buildCardBenefitThreshold(rule?: CardBenefitRuleLike): string {
  if (!rule) return '';
  const parts: string[] = [];
  if (typeof rule.min === 'number' && rule.min > 0) {
    parts.push(`满¥${rule.min}可用`);
  }
  if (typeof rule.cap === 'number' && rule.cap > 0) {
    parts.push(`封顶¥${rule.cap}`);
  }
  return parts.join(' / ');
}

function flattenCardBenefitBackupRows(
  parsed: ReturnType<typeof isCardBenefitBackup> extends never ? never : Record<string, unknown>,
  options: { useExpectedFallback: boolean; includeClaimedTiers: boolean }
): {
  rawRows: Record<string, unknown>[];
  version: number;
  ruleCount: number;
  feedbackCount: number;
  claimedTierCount: number;
} {
  const root = parsed as {
    backupVersion?: number;
    appVersion?: number;
    state?: CardBenefitStateLike;
    customPlatforms?: Array<{ value: string; label: string }>;
    customScenes?: Array<{ value: string; label: string }>;
    customChannels?: Array<{ value: string; label: string }>;
  } & CardBenefitStateLike;

  const st: CardBenefitStateLike = root.state || root;
  const rules = Array.isArray(st.rules) ? st.rules : [];
  const feedback = Array.isArray(st.feedback) ? st.feedback : [];
  const activities = Array.isArray(st.activities) ? st.activities : [];

  const customChannels = st.customChannels || root.customChannels || [];
  const customScenes = st.customScenes || root.customScenes || [];

  const ruleMap = new Map<string, CardBenefitRuleLike>();
  for (const r of rules) {
    if (r && typeof r.id === 'string') {
      ruleMap.set(r.id, r);
    }
  }

  const resolveChannelName = (channel?: string, bank?: string): string => {
    const normChannel = (channel || '').trim().toLowerCase().replace(/-/g, '_');
    const cleanBank =
      bank && !['通用/合作银行', '合作银行', 'any', '不限'].includes(bank.trim())
        ? bank.trim()
        : '';

    if (!normChannel || normChannel === 'any' || normChannel === 'bank_app') {
      return cleanBank || resolveCardBenefitLabel(channel, CARD_BENEFIT_CHANNEL_MAP, customChannels) || '其他渠道';
    }
    return resolveCardBenefitLabel(channel, CARD_BENEFIT_CHANNEL_MAP, customChannels) || cleanBank || '其他渠道';
  };

  const rawRows: Record<string, unknown>[] = feedback.map((fb) => {
    const rule = fb.ruleId ? ruleMap.get(fb.ruleId) : undefined;
    const bankName = fb.bank || rule?.bank || '';
    const cardType = fb.cardType || rule?.cardType || '';
    const cardTypeLabel = CARD_TYPE_MAP[cardType] || '';
    const channelLabel = resolveChannelName(fb.channel || rule?.channel, bankName);
    const sceneLabel =
      resolveCardBenefitLabel(fb.scene || rule?.scene, CARD_BENEFIT_SCENE_MAP, customScenes) ||
      '消费优惠';

    const spendAmt = typeof fb.amount === 'number' && Number.isFinite(fb.amount) ? fb.amount : 0;
    const expenseText =
      spendAmt > 0 ? `${sceneLabel}（消费 ¥${spendAmt.toFixed(2)}）` : sceneLabel;

    let rewardAmt = 0;
    if (fb.result !== 'failed') {
      if (typeof fb.actual === 'number' && Number.isFinite(fb.actual) && fb.actual > 0) {
        rewardAmt = fb.actual;
      } else if (
        options.useExpectedFallback &&
        typeof fb.expected === 'number' &&
        Number.isFinite(fb.expected) &&
        fb.expected > 0
      ) {
        rewardAmt = fb.expected;
      }
    }

    const resolvedDateTime =
      normalizeDateTimeValue(fb.when) || normalizeDateTimeValue(fb.feedbackAt);

    const noteParts: string[] = [];
    if (bankName && bankName !== channelLabel && !['通用/合作银行', '合作银行'].includes(bankName)) {
      noteParts.push(cardTypeLabel ? `${bankName}·${cardTypeLabel}` : bankName);
    } else if (cardTypeLabel) {
      noteParts.push(cardTypeLabel);
    }
    if (fb.contributedActivities && fb.contributedActivities.length > 0) {
      noteParts.push(`计入活动：${fb.contributedActivities.join('、')}`);
    }
    if (fb.note && fb.note.trim()) {
      noteParts.push(fb.note.trim());
    }

    const statusText =
      fb.result === 'failed'
        ? '未获优惠'
        : fb.result === 'discrepancy'
          ? '实得有差异'
          : '已确认';

    return {
      任务ID: fb.id || `cbp_${fb.ruleId || 'rule'}_${fb.when || ''}`,
      日期时间: resolvedDateTime,
      支付平台渠道: channelLabel,
      消费事项: expenseText,
      活动事项: fb.ruleName || rule?.name || '用卡优惠流水',
      收益金额: rewardAmt,
      门槛: buildCardBenefitThreshold(rule),
      任务状态: statusText,
      其他备注: noteParts.join(' · '),
    };
  });

  // Count claimed/confirmed milestone cashback tiers
  const claimedTierRows: Record<string, unknown>[] = [];
  for (const act of activities) {
    const tiers = Array.isArray(act.tiers) ? act.tiers : [];
    for (const tier of tiers) {
      const isSettled = tier.rewardStatus === 'confirmed' || tier.rewardStatus === 'claimed';
      const isCashLike =
        !tier.rewardType || tier.rewardType === 'cashback' || tier.rewardType === 'voucher';
      if (!isSettled || !isCashLike) continue;

      const tierAmt =
        typeof tier.actualReward === 'number' && tier.actualReward > 0
          ? tier.actualReward
          : options.useExpectedFallback &&
              typeof tier.estimatedReward === 'number' &&
              tier.estimatedReward > 0
            ? tier.estimatedReward
            : 0;

      if (tierAmt <= 0) continue;

      const channelName = resolveChannelName(
        act.channels?.[0] || act.channel,
        act.bank
      );
      const tierDate = normalizeDateTimeValue(tier.receivedDate || act.end);

      claimedTierRows.push({
        任务ID: `cbp_tier_${act.id || act.name || 'act'}_${tier.id || tier.target || ''}`,
        日期时间: tierDate,
        支付平台渠道: channelName,
        消费事项:
          typeof tier.target === 'number' && tier.target > 0
            ? `达标活动（累计消费 ¥${tier.target}）`
            : '达标活动返现',
        活动事项: `${act.name || '达标返现'}${tier.rewardName ? ` · ${tier.rewardName}` : ''}`,
        收益金额: tierAmt,
        门槛:
          typeof tier.target === 'number' && tier.target > 0
            ? `累计满¥${tier.target}达标`
            : '',
        任务状态: '已到账',
        其他备注: [act.bank, CARD_TYPE_MAP[act.cardType || ''], act.notes]
          .filter(Boolean)
          .join(' · '),
      });
    }
  }

  if (options.includeClaimedTiers) {
    rawRows.push(...claimedTierRows);
  }

  return {
    rawRows,
    version: root.backupVersion || st.version || root.appVersion || 6,
    ruleCount: rules.length,
    feedbackCount: feedback.length,
    claimedTierCount: claimedTierRows.length,
  };
}

export function evaluateImportCandidates(
  rawRows: Record<string, unknown>[],
  mapping: ColumnMapping,
  existingRecords: EarningRecord[],
  importMode: EntrySourceType,
  fileName: string
): {
  candidates: ImportCandidateRow[];
  stats: ParsedImportPreview['stats'];
} {
  const existingKeys = new Set(existingRecords.map((r) => r.dedupeKey));
  const seenInFile = new Set<string>();

  const candidates: ImportCandidateRow[] = rawRows.map((raw, idx) => {
    const getCell = (col: string) => (col ? raw[col] : undefined);

    const rawStatus = String(getCell(mapping.taskStatus) ?? '').trim().toLowerCase();
    const rewardAmount = parseRewardNumber(getCell(mapping.rewardAmount));
    const dateTime = normalizeDateTimeValue(getCell(mapping.dateTime));
    const platformChannel = String(getCell(mapping.platformChannel) ?? '').trim() || '其他渠道';
    const expenseItem = String(getCell(mapping.expenseItem) ?? '').trim() || '无消费事项';
    const activityItem = String(getCell(mapping.activityItem) ?? '').trim() || '周期任务收益';
    const threshold = String(getCell(mapping.threshold) ?? '').trim();
    const notes = String(getCell(mapping.notes) ?? '').trim();
    const externalTaskKey = String(getCell(mapping.externalTaskKey) ?? '').trim() || undefined;

    const rawSource = String(raw['来源类型'] ?? raw['sourceType'] ?? '').trim();
    const resolvedSource: EntrySourceType =
      rawSource === '手工零星录入' || rawSource === 'manual_adhoc'
        ? 'manual_adhoc'
        : rawSource === '周期任务导入' || rawSource === 'periodic_import'
          ? 'periodic_import'
          : importMode;

    const record: EarningInput = {
      dateTime,
      platformChannel,
      expenseItem,
      activityItem,
      rewardAmount,
      threshold,
      notes,
      externalTaskKey,
      sourceType: resolvedSource,
      importBatchName: fileName,
    };

    const explicitKey = String(raw['唯一指纹'] ?? raw['dedupeKey'] ?? '').trim();
    const dedupeKey = explicitKey || computeDedupeKey(record);

    const rawCurrency = String(raw['_rawCurrency'] ?? '').trim();
    if (rawCurrency && rawCurrency !== 'CNY') {
      return {
        rowIndex: idx + 1,
        raw,
        record,
        dedupeKey,
        status: 'skipped_no_reward',
        skipReason: `非现金收益 (${rawCurrency})`,
      };
    }

    if (
      rawStatus &&
      INCOMPLETE_STATUS_TOKENS.some((token) => rawStatus === token || rawStatus.includes(token))
    ) {
      return {
        rowIndex: idx + 1,
        raw,
        record,
        dedupeKey,
        status: 'skipped_no_reward',
        skipReason: `任务状态为“${String(getCell(mapping.taskStatus))}”`,
      };
    }

    if (!dateTime) {
      return {
        rowIndex: idx + 1,
        raw,
        record,
        dedupeKey,
        status: 'invalid',
        skipReason: '缺少有效的日期时间',
      };
    }

    if (rewardAmount <= 0) {
      return {
        rowIndex: idx + 1,
        raw,
        record,
        dedupeKey,
        status: 'skipped_no_reward',
        skipReason: '实际收益金额为 0 或未记录',
      };
    }

    if (existingKeys.has(dedupeKey)) {
      return {
        rowIndex: idx + 1,
        raw,
        record,
        dedupeKey,
        status: 'duplicate_existing',
        skipReason: '账本中已存在相同收益记录',
      };
    }

    if (seenInFile.has(dedupeKey)) {
      return {
        rowIndex: idx + 1,
        raw,
        record,
        dedupeKey,
        status: 'duplicate_in_file',
        skipReason: '导入文件内部存在重复记录',
      };
    }

    seenInFile.add(dedupeKey);

    return {
      rowIndex: idx + 1,
      raw,
      record,
      dedupeKey,
      status: 'new',
    };
  });

  let newCount = 0;
  let duplicateCount = 0;
  let skippedCount = 0;
  let newTotalAmount = 0;

  for (const c of candidates) {
    if (c.status === 'new') {
      newCount += 1;
      newTotalAmount = Math.round((newTotalAmount + c.record.rewardAmount) * 100) / 100;
    } else if (c.status === 'duplicate_existing' || c.status === 'duplicate_in_file') {
      duplicateCount += 1;
    } else {
      skippedCount += 1;
    }
  }

  return {
    candidates,
    stats: {
      totalRows: candidates.length,
      newCount,
      duplicateCount,
      skippedCount,
      newTotalAmount,
    },
  };
}

export async function parseImportFile(
  file: File,
  existingRecords: EarningRecord[],
  importMode: EntrySourceType,
  preferredSheet?: string,
  options?: { useExpectedFallback?: boolean; includeClaimedTiers?: boolean }
): Promise<ParsedImportPreview> {
  const lowerName = file.name.toLowerCase();

  if (lowerName.endsWith('.json')) {
    const text = await file.text();
    const parsed = JSON.parse(text);

    // 1. Dedicated adapter for CardBenefitPro backup JSON (card-recommender-backup)
    if (isCardBenefitBackup(parsed)) {
      const { rawRows, version, ruleCount, feedbackCount, claimedTierCount } =
        flattenCardBenefitBackupRows(parsed as Record<string, unknown>, {
          useExpectedFallback: Boolean(options?.useExpectedFallback),
          includeClaimedTiers: Boolean(options?.includeClaimedTiers),
        });
      const headers = [
        '任务ID',
        '日期时间',
        '支付平台渠道',
        '消费事项',
        '活动事项',
        '收益金额',
        '门槛',
        '任务状态',
        '其他备注',
      ];
      const mapping = inferColumnMapping(headers);
      const { candidates, stats } = evaluateImportCandidates(
        rawRows,
        mapping,
        existingRecords,
        importMode,
        file.name
      );

      return {
        fileName: file.name,
        sheetNames: ['用卡优惠流水记录'],
        selectedSheet: '用卡优惠流水记录',
        headers,
        rawRows,
        mapping,
        candidates,
        detectedFormat: 'card_benefit_backup',
        cardBenefitSummary: {
          version,
          ruleCount,
          feedbackCount,
          claimedTierCount,
        },
        stats,
      };
    }

    // 2. Dedicated adapter for RecurringCheck-inReminders backup JSON (v2 & v3)
    if (isRecurringCheckInBackup(parsed)) {
      const { rawRows, ruleCount, recordCount } = flattenRecurringBackupRows(
        parsed,
        Boolean(options?.useExpectedFallback)
      );
      const headers = [
        '任务ID',
        '日期时间',
        '支付平台渠道',
        '消费事项',
        '活动事项',
        '收益金额',
        '门槛',
        '任务状态',
        '其他备注',
      ];
      const mapping = inferColumnMapping(headers);
      const { candidates, stats } = evaluateImportCandidates(
        rawRows,
        mapping,
        existingRecords,
        'periodic_import',
        file.name
      );

      return {
        fileName: file.name,
        sheetNames: ['周期任务备份记录'],
        selectedSheet: '周期任务备份记录',
        headers,
        rawRows,
        mapping,
        candidates,
        detectedFormat: 'recurring_backup',
        recurringSummary: {
          version: typeof parsed.version === 'number' ? parsed.version : 2,
          ruleCount,
          recordCount,
        },
        stats,
      };
    }

    // 3. Standard flat array or { records: [...] } JSON backup
    const arr: Record<string, unknown>[] = Array.isArray(parsed)
      ? parsed
      : Array.isArray(parsed?.records)
        ? parsed.records
        : [];
    const headers = arr.length > 0 ? Array.from(new Set(arr.flatMap((r) => Object.keys(r)))) : [];
    const mapping = inferColumnMapping(headers);
    const { candidates, stats } = evaluateImportCandidates(
      arr,
      mapping,
      existingRecords,
      importMode,
      file.name
    );

    return {
      fileName: file.name,
      sheetNames: ['JSON 数据'],
      selectedSheet: 'JSON 数据',
      headers,
      rawRows: arr,
      mapping,
      candidates,
      detectedFormat: 'tabular',
      stats,
    };
  }

  const buffer = await file.arrayBuffer();
  const workbook = XLSX.read(buffer, { type: 'array', cellDates: true });
  const sheetNames = workbook.SheetNames;
  const selectedSheet =
    preferredSheet && sheetNames.includes(preferredSheet) ? preferredSheet : sheetNames[0];
  const sheet = workbook.Sheets[selectedSheet];

  const rawRows = XLSX.utils.sheet_to_json<Record<string, unknown>>(sheet, {
    defval: '',
    raw: true,
  });

  const headers =
    rawRows.length > 0 ? Array.from(new Set(rawRows.flatMap((row) => Object.keys(row)))) : [];
  const mapping = inferColumnMapping(headers);
  const { candidates, stats } = evaluateImportCandidates(
    rawRows,
    mapping,
    existingRecords,
    importMode,
    file.name
  );

  return {
    fileName: file.name,
    sheetNames,
    selectedSheet,
    headers,
    rawRows,
    mapping,
    candidates,
    detectedFormat: 'tabular',
    stats,
  };
}

export function exportToExcel(records: EarningRecord[]): void {
  const wb = XLSX.utils.book_new();

  const detailRows = records.map((r) => ({
    日期时间: r.dateTime,
    支付平台渠道: r.platformChannel,
    消费事项: r.expenseItem,
    活动事项: r.activityItem,
    收益金额: r.rewardAmount,
    门槛: r.threshold,
    来源类型: r.sourceType === 'periodic_import' ? '周期任务导入' : '手工零星录入',
    任务ID: r.externalTaskKey || '',
    其他备注: r.notes,
    导入批次: r.importBatchName || '',
    唯一指纹: r.dedupeKey,
  }));

  const wsDetails = XLSX.utils.json_to_sheet(detailRows);
  wsDetails['!cols'] = [
    { wch: 18 },
    { wch: 14 },
    { wch: 24 },
    { wch: 28 },
    { wch: 12 },
    { wch: 20 },
    { wch: 14 },
    { wch: 16 },
    { wch: 28 },
    { wch: 22 },
    { wch: 36 },
  ];
  XLSX.utils.book_append_sheet(wb, wsDetails, '收益明细');

  const monthlySeries = buildChartSeries(records, 'monthly', 'desc');
  const monthlyRows = monthlySeries.map((m) => ({
    月份: m.key,
    当月收益金额: m.periodAmount,
    截至当月累计收益: m.cumulativeAmount,
    笔数: m.count,
  }));
  const wsMonthly = XLSX.utils.json_to_sheet(monthlyRows);
  wsMonthly['!cols'] = [{ wch: 12 }, { wch: 14 }, { wch: 18 }, { wch: 10 }];
  XLSX.utils.book_append_sheet(wb, wsMonthly, '月度统计');

  const channelBreakdown = buildChannelBreakdown(records);
  const channelRows = channelBreakdown.map((c) => ({
    支付平台渠道: c.channel,
    累计收益金额: c.amount,
    笔数: c.count,
    金额占比百分比: `${c.share}%`,
  }));
  const wsChannel = XLSX.utils.json_to_sheet(channelRows);
  wsChannel['!cols'] = [{ wch: 16 }, { wch: 14 }, { wch: 10 }, { wch: 16 }];
  XLSX.utils.book_append_sheet(wb, wsChannel, '渠道汇总');

  const activityBreakdown = buildActivityBreakdown(records);
  const activityRows = activityBreakdown.map((a) => ({
    活动事项: a.activity,
    累计收益金额: a.amount,
    笔数: a.count,
    金额占比百分比: `${a.share}%`,
  }));
  const wsActivity = XLSX.utils.json_to_sheet(activityRows);
  wsActivity['!cols'] = [{ wch: 28 }, { wch: 14 }, { wch: 10 }, { wch: 16 }];
  XLSX.utils.book_append_sheet(wb, wsActivity, '活动分布');

  const expenseBreakdown = buildExpenseBreakdown(records);
  const expenseRows = expenseBreakdown.map((e) => ({
    消费事项: e.expense,
    累计收益金额: e.amount,
    笔数: e.count,
    金额占比百分比: `${e.share}%`,
  }));
  const wsExpense = XLSX.utils.json_to_sheet(expenseRows);
  wsExpense['!cols'] = [{ wch: 26 }, { wch: 14 }, { wch: 10 }, { wch: 16 }];
  XLSX.utils.book_append_sheet(wb, wsExpense, '消费分布');

  const dateTag = new Date().toISOString().slice(0, 10);
  XLSX.writeFile(wb, `零散收益统计_${dateTag}.xlsx`);
}

export interface AnalyticsExportPayload {
  records: EarningRecord[];
  distributionRecords: EarningRecord[];
  distributionPeriodLabel: string;
  granularity: ChartGranularity;
  cumulativeGranularity: BucketGranularity;
  chartSort: SortDirection;
  activeSeries: PeriodBucketPoint[];
}

export function exportAnalyticsToExcel(payload: AnalyticsExportPayload): void {
  const {
    records,
    distributionRecords,
    distributionPeriodLabel,
    granularity,
    cumulativeGranularity,
    chartSort,
    activeSeries,
  } = payload;

  const wb = XLSX.utils.book_new();

  const viewNameMap: Record<ChartGranularity, string> = {
    daily: '每日趋势',
    monthly: '每月趋势',
    yearly: '每年趋势',
    cumulative: `累计(${cumulativeGranularity === 'daily' ? '按日' : cumulativeGranularity === 'monthly' ? '按月' : '按年'})`,
  };

  // Sheet 1: Current Trend View
  const currentTrendRows = activeSeries.map((pt) => ({
    统计口径: viewNameMap[granularity],
    时间节点: pt.key,
    当期收益金额: pt.periodAmount,
    截至该期累计收益: pt.cumulativeAmount,
    笔数: pt.count,
  }));
  const wsCurrent = XLSX.utils.json_to_sheet(
    currentTrendRows.length > 0
      ? currentTrendRows
      : [{ 统计口径: viewNameMap[granularity], 时间节点: '暂无数据', 当期收益金额: 0, 截至该期累计收益: 0, 笔数: 0 }]
  );
  wsCurrent['!cols'] = [{ wch: 16 }, { wch: 14 }, { wch: 14 }, { wch: 18 }, { wch: 10 }];
  XLSX.utils.book_append_sheet(wb, wsCurrent, '当前趋势分析');

  // Sheet 2-4: Daily / Monthly / Yearly complete trend tables
  const appendTrendSheet = (
    g: 'daily' | 'monthly' | 'yearly',
    sheetName: string,
    colTitle: string
  ) => {
    const s = buildChartSeries(records, g, chartSort);
    const rows = s.map((pt) => ({
      [colTitle]: pt.key,
      当期收益金额: pt.periodAmount,
      截至该期累计收益: pt.cumulativeAmount,
      笔数: pt.count,
    }));
    const ws = XLSX.utils.json_to_sheet(rows);
    ws['!cols'] = [{ wch: 14 }, { wch: 14 }, { wch: 18 }, { wch: 10 }];
    XLSX.utils.book_append_sheet(wb, ws, sheetName);
  };

  appendTrendSheet('daily', '每日收益趋势', '日期');
  appendTrendSheet('monthly', '每月收益趋势', '月份');
  appendTrendSheet('yearly', '每年收益趋势', '年份');

  // Sheet 5: Channel Breakdown (under selected distribution period)
  const channels = buildChannelBreakdown(distributionRecords);
  const wsChannels = XLSX.utils.json_to_sheet(
    channels.map((c) => ({
      统计周期: distributionPeriodLabel,
      支付平台渠道: c.channel,
      收益金额: c.amount,
      笔数: c.count,
      金额占比百分比: `${c.share}%`,
    }))
  );
  wsChannels['!cols'] = [{ wch: 16 }, { wch: 16 }, { wch: 14 }, { wch: 10 }, { wch: 16 }];
  XLSX.utils.book_append_sheet(wb, wsChannels, '支付平台渠道分布');

  // Sheet 6: Activity Breakdown
  const activities = buildActivityBreakdown(distributionRecords);
  const wsActivities = XLSX.utils.json_to_sheet(
    activities.map((a) => ({
      统计周期: distributionPeriodLabel,
      活动事项: a.activity,
      收益金额: a.amount,
      笔数: a.count,
      金额占比百分比: `${a.share}%`,
    }))
  );
  wsActivities['!cols'] = [{ wch: 16 }, { wch: 28 }, { wch: 14 }, { wch: 10 }, { wch: 16 }];
  XLSX.utils.book_append_sheet(wb, wsActivities, '活动事项分布');

  // Sheet 7: Expense Breakdown
  const expenses = buildExpenseBreakdown(distributionRecords);
  const wsExpenses = XLSX.utils.json_to_sheet(
    expenses.map((e) => ({
      统计周期: distributionPeriodLabel,
      消费事项: e.expense,
      收益金额: e.amount,
      笔数: e.count,
      金额占比百分比: `${e.share}%`,
    }))
  );
  wsExpenses['!cols'] = [{ wch: 16 }, { wch: 26 }, { wch: 14 }, { wch: 10 }, { wch: 16 }];
  XLSX.utils.book_append_sheet(wb, wsExpenses, '消费事项分布');

  // Sheet 8: Raw Records
  const wsDetails = XLSX.utils.json_to_sheet(
    records.map((r) => ({
      日期时间: r.dateTime,
      支付平台渠道: r.platformChannel,
      消费事项: r.expenseItem,
      活动事项: r.activityItem,
      收益金额: r.rewardAmount,
      门槛: r.threshold,
      其他备注: r.notes,
    }))
  );
  wsDetails['!cols'] = [
    { wch: 18 },
    { wch: 14 },
    { wch: 24 },
    { wch: 28 },
    { wch: 12 },
    { wch: 20 },
    { wch: 26 },
  ];
  XLSX.utils.book_append_sheet(wb, wsDetails, '收益明细');

  const dateTag = new Date().toISOString().slice(0, 10);
  XLSX.writeFile(wb, `拾零账本_图表统计报告_${dateTag}.xlsx`);
}

export function exportChartSeriesToCsv(
  series: PeriodBucketPoint[],
  granularityLabel: string
): void {
  const headers = ['统计维度', '时间节点', '当期收益(元)', '截至该期累计(元)', '笔数'];
  const escapeCell = (val: string | number) => {
    const s = String(val ?? '');
    if (/[",\n\r]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
    return s;
  };
  const lines = [
    headers.join(','),
    ...series.map((pt) =>
      [
        granularityLabel,
        pt.key,
        pt.periodAmount.toFixed(2),
        pt.cumulativeAmount.toFixed(2),
        pt.count,
      ]
        .map(escapeCell)
        .join(',')
    ),
  ];
  const blob = new Blob(['\uFEFF' + lines.join('\r\n')], {
    type: 'text/csv;charset=utf-8;',
  });
  triggerBlobDownload(
    blob,
    `拾零账本_收益趋势_${new Date().toISOString().slice(0, 10)}.csv`
  );
}

export interface ChartPngExportOptions {
  series: PeriodBucketPoint[];
  granularity: ChartGranularity;
  granularityTitle: string;
  distributionPeriodLabel: string;
  yMax: number;
  yTickValues: number[];
  totalAmount: number;
  recordCount: number;
  topChannels: { name: string; amount: number; share: number }[];
  topActivities: { name: string; amount: number; share: number }[];
  topExpenses: { name: string; amount: number; share: number }[];
}

export function exportChartToPng(options: ChartPngExportOptions): void {
  const {
    series,
    granularity,
    granularityTitle,
    distributionPeriodLabel,
    yMax,
    yTickValues,
    totalAmount,
    recordCount,
    topChannels,
    topActivities,
    topExpenses,
  } = options;

  if (series.length === 0) return;

  const scale = 2;
  const width = Math.max(960, Math.min(2400, 160 + series.length * 46));
  const chartHeight = 320;
  const footerHeight = 160;
  const headerHeight = 96;
  const totalHeight = headerHeight + chartHeight + footerHeight;

  const canvas = document.createElement('canvas');
  canvas.width = width * scale;
  canvas.height = totalHeight * scale;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;

  ctx.scale(scale, scale);

  // Background
  ctx.fillStyle = '#FFFFFF';
  ctx.fillRect(0, 0, width, totalHeight);

  // Header
  ctx.fillStyle = '#0F172A';
  ctx.font = 'bold 20px system-ui, -apple-system, sans-serif';
  ctx.fillText(`拾零账本 · ${granularityTitle}`, 32, 38);

  ctx.fillStyle = '#64748B';
  ctx.font = '13px system-ui, -apple-system, sans-serif';
  const exportedDate = new Date().toISOString().slice(0, 10);
  ctx.fillText(
    `趋势范围总计：¥${totalAmount.toFixed(2)}（${recordCount} 笔）  ·  分布统计周期：${distributionPeriodLabel}  ·  导出日期：${exportedDate}`,
    32,
    64
  );

  // Divider line
  ctx.strokeStyle = '#E2E8F0';
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(32, headerHeight - 12);
  ctx.lineTo(width - 32, headerHeight - 12);
  ctx.stroke();

  // Plot area bounds
  const padLeft = 82;
  const padRight = 36;
  const padTop = headerHeight + 22;
  const plotH = chartHeight - 66;
  const plotW = width - padLeft - padRight;

  const getY = (val: number) => {
    const clamped = Math.max(0, Math.min(val, yMax));
    return padTop + plotH - (clamped / yMax) * plotH;
  };
  const getX = (idx: number) => {
    if (series.length <= 1) return padLeft + plotW / 2;
    const step = plotW / series.length;
    return padLeft + step * idx + step / 2;
  };

  // Gridlines & Y-Axis ticks
  ctx.font = '12px ui-monospace, SFMono-Regular, Menlo, monospace';
  ctx.textAlign = 'right';
  for (const val of yTickValues) {
    const y = getY(val);
    ctx.strokeStyle = val === 0 ? '#CBD5E1' : '#F1F5F9';
    ctx.beginPath();
    ctx.moveTo(padLeft, y);
    ctx.lineTo(width - padRight, y);
    ctx.stroke();

    ctx.fillStyle = '#64748B';
    const label = val === 0 ? '¥0' : Number.isInteger(val) ? `¥${val}` : `¥${val.toFixed(1)}`;
    ctx.fillText(label, padLeft - 10, y + 4);
  }

  // Left vertical axis line
  ctx.strokeStyle = '#CBD5E1';
  ctx.beginPath();
  ctx.moveTo(padLeft, padTop);
  ctx.lineTo(padLeft, padTop + plotH);
  ctx.stroke();

  const colW = plotW / series.length;
  const barW = Math.max(12, Math.min(44, colW * 0.54));

  if (granularity === 'cumulative') {
    if (series.length > 1) {
      ctx.beginPath();
      series.forEach((pt, idx) => {
        const x = getX(idx);
        const y = getY(pt.cumulativeAmount);
        if (idx === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      });
      ctx.lineTo(getX(series.length - 1), padTop + plotH);
      ctx.lineTo(getX(0), padTop + plotH);
      ctx.closePath();
      ctx.fillStyle = 'rgba(16, 185, 129, 0.14)';
      ctx.fill();

      ctx.beginPath();
      series.forEach((pt, idx) => {
        const x = getX(idx);
        const y = getY(pt.cumulativeAmount);
        if (idx === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      });
      ctx.strokeStyle = '#047857';
      ctx.lineWidth = 2.5;
      ctx.stroke();
    }

    series.forEach((pt, idx) => {
      const cx = getX(idx);
      const cy = getY(pt.cumulativeAmount);
      ctx.beginPath();
      ctx.arc(cx, cy, 4, 0, Math.PI * 2);
      ctx.fillStyle = '#047857';
      ctx.fill();
      ctx.strokeStyle = '#FFFFFF';
      ctx.lineWidth = 1.5;
      ctx.stroke();

      if (colW >= 48 || idx === series.length - 1) {
        ctx.fillStyle = '#065F46';
        ctx.font = '11px ui-monospace, SFMono-Regular, Menlo, monospace';
        ctx.textAlign = 'center';
        ctx.fillText(`¥${Number(pt.cumulativeAmount.toFixed(1))}`, cx, Math.max(padTop - 4, cy - 10));
      }
    });
  } else {
    series.forEach((pt, idx) => {
      const cx = getX(idx);
      const y = getY(pt.periodAmount);
      const barH = pt.periodAmount > 0 ? Math.max(2, padTop + plotH - y) : 0;
      if (barH > 0) {
        const bx = cx - barW / 2;
        const by = padTop + plotH - barH;
        const r = Math.min(3, barW / 2, barH);
        ctx.fillStyle = '#10B981';
        ctx.beginPath();
        ctx.moveTo(bx, by + barH);
        ctx.lineTo(bx, by + r);
        ctx.quadraticCurveTo(bx, by, bx + r, by);
        ctx.lineTo(bx + barW - r, by);
        ctx.quadraticCurveTo(bx + barW, by, bx + barW, by + r);
        ctx.lineTo(bx + barW, by + barH);
        ctx.closePath();
        ctx.fill();
      }
      if (pt.periodAmount > 0 && (colW >= 42 || idx === series.length - 1)) {
        ctx.fillStyle = '#475569';
        ctx.font = '11px ui-monospace, SFMono-Regular, Menlo, monospace';
        ctx.textAlign = 'center';
        ctx.fillText(
          `¥${Number.isInteger(pt.periodAmount) ? pt.periodAmount : Number(pt.periodAmount.toFixed(1))}`,
          cx,
          Math.max(padTop - 4, padTop + plotH - barH - 6)
        );
      }
    });
  }

  // X-Axis labels
  const labelStep = colW >= 46 ? 1 : Math.ceil(46 / Math.max(1, colW));
  ctx.font = '11px ui-monospace, SFMono-Regular, Menlo, monospace';
  ctx.textAlign = 'center';
  series.forEach((pt, idx) => {
    const isLast = idx === series.length - 1;
    const isFirst = idx === 0;
    const tooClose = !isLast && labelStep > 1 && series.length - 1 - idx < Math.ceil(labelStep * 0.65);
    if (isLast || (!tooClose && (isFirst || idx % labelStep === 0))) {
      ctx.fillStyle = isLast ? '#0F172A' : '#64748B';
      ctx.fillText(pt.label, getX(idx), padTop + plotH + 20);
    }
  });

  // Bottom 3-column Breakdown Snapshot
  const footerTop = headerHeight + chartHeight + 8;
  ctx.strokeStyle = '#E2E8F0';
  ctx.beginPath();
  ctx.moveTo(32, footerTop);
  ctx.lineTo(width - 32, footerTop);
  ctx.stroke();

  const cols = [
    { title: `支付平台渠道 TOP3（${distributionPeriodLabel}）`, items: topChannels },
    { title: `活动事项 TOP3（${distributionPeriodLabel}）`, items: topActivities },
    { title: `消费事项去向 TOP3（${distributionPeriodLabel}）`, items: topExpenses },
  ];
  const colSpan = (width - 64) / 3;
  cols.forEach((col, cIdx) => {
    const x0 = 32 + cIdx * colSpan;
    ctx.textAlign = 'left';
    ctx.fillStyle = '#0F172A';
    ctx.font = 'bold 13px system-ui, -apple-system, sans-serif';
    ctx.fillText(col.title, x0, footerTop + 26);

    if (col.items.length === 0) {
      ctx.fillStyle = '#94A3B8';
      ctx.font = '12px system-ui, -apple-system, sans-serif';
      ctx.fillText('暂无数据', x0, footerTop + 54);
    } else {
      col.items.slice(0, 3).forEach((item, rIdx) => {
        const yRow = footerTop + 54 + rIdx * 28;
        ctx.fillStyle = '#334155';
        ctx.font = '12px system-ui, -apple-system, sans-serif';
        const maxNameChars = 14;
        const shortName =
          item.name.length > maxNameChars ? `${item.name.slice(0, maxNameChars)}…` : item.name;
        ctx.fillText(`${rIdx + 1}. ${shortName}`, x0, yRow);

        ctx.fillStyle = '#047857';
        ctx.font = '12px ui-monospace, SFMono-Regular, Menlo, monospace';
        ctx.fillText(`¥${item.amount.toFixed(2)} (${item.share.toFixed(1)}%)`, x0 + 160, yRow);
      });
    }
  });

  canvas.toBlob((blob) => {
    if (!blob) return;
    triggerBlobDownload(blob, `拾零账本_收益趋势图_${exportedDate}.png`);
  }, 'image/png');
}

export function exportToCsv(records: EarningRecord[]): void {
  const headers = [
    '日期时间',
    '支付平台渠道',
    '消费事项',
    '活动事项',
    '收益金额',
    '门槛',
    '来源类型',
    '任务ID',
    '其他备注',
    '唯一指纹',
  ];

  const escapeCell = (val: string | number) => {
    const s = String(val ?? '');
    if (/[",\n\r]/.test(s)) {
      return `"${s.replace(/"/g, '""')}"`;
    }
    return s;
  };

  const lines = [
    headers.join(','),
    ...records.map((r) =>
      [
        r.dateTime,
        r.platformChannel,
        r.expenseItem,
        r.activityItem,
        r.rewardAmount.toFixed(2),
        r.threshold,
        r.sourceType === 'periodic_import' ? '周期任务导入' : '手工零星录入',
        r.externalTaskKey || '',
        r.notes,
        r.dedupeKey,
      ]
        .map(escapeCell)
        .join(',')
    ),
  ];

  const csvContent = '\uFEFF' + lines.join('\r\n');
  const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
  triggerBlobDownload(blob, `零散收益统计_${new Date().toISOString().slice(0, 10)}.csv`);
}

export function exportToJson(records: EarningRecord[]): void {
  const payload = {
    exportedAt: new Date().toISOString(),
    count: records.length,
    records,
  };
  const blob = new Blob([JSON.stringify(payload, null, 2)], {
    type: 'application/json;charset=utf-8;',
  });
  triggerBlobDownload(blob, `零散收益备份_${new Date().toISOString().slice(0, 10)}.json`);
}

export function downloadPeriodicTemplate(): void {
  const sampleRows = [
    {
      任务ID: 'CMB-W47-01',
      日期时间: '2026-11-16 18:30',
      支付平台渠道: '招商银行',
      消费事项: '山姆会员店采购',
      活动事项: '周末刷卡满额返现周期任务',
      收益金额: 30.0,
      门槛: '满300元达标',
      任务状态: '已完成',
      其他备注: '周期任务第47周导出示例，重复导入将自动去重',
    },
    {
      任务ID: 'ALI-W47-02',
      日期时间: '2026-11-15 12:15',
      支付平台渠道: '支付宝',
      消费事项: '便利店午餐',
      活动事项: '每周五消费笔笔返红包',
      收益金额: 2.88,
      门槛: '满15元可用',
      任务状态: '已完成',
      其他备注: '自动提取有效收益记录',
    },
    {
      任务ID: 'UP-W47-03',
      日期时间: '2026-11-14 09:00',
      支付平台渠道: '云闪付',
      消费事项: '无消费',
      活动事项: '银联月度签约待完成任务',
      收益金额: 0,
      门槛: '需消费3笔',
      任务状态: '未完成',
      其他备注: '未完成或收益为0的任务会在提取时自动跳过',
    },
  ];

  const wb = XLSX.utils.book_new();
  const ws = XLSX.utils.json_to_sheet(sampleRows);
  ws['!cols'] = [
    { wch: 14 },
    { wch: 18 },
    { wch: 14 },
    { wch: 20 },
    { wch: 26 },
    { wch: 12 },
    { wch: 16 },
    { wch: 10 },
    { wch: 36 },
  ];
  XLSX.utils.book_append_sheet(wb, ws, '周期任务导出示例');
  XLSX.writeFile(wb, '周期任务收益导入模板.xlsx');
}

function triggerBlobDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

import { SAMPLE_EARNING_INPUTS } from '../data/sampleData';
import { EarningRecord } from '../types/earnings';
import { buildEarningRecord, computeDedupeKey } from './dedupe';

const STORAGE_KEY = 'shiling_earnings_ledger_v1';
const SEEDED_FLAG_KEY = 'shiling_earnings_seeded_v1';

const LEGACY_PERIODIC_EXPENSE_VALUES = new Set(['签到任务', '收益任务', '周期任务']);
const LEGACY_PERIODIC_THRESHOLDS = new Set(['周期任务达标', '达标返现']);

export function migrateLegacyPeriodicRecords(records: EarningRecord[]): {
  records: EarningRecord[];
  changed: boolean;
} {
  let changed = false;

  const migrated = records.map((rec) => {
    if (rec.sourceType !== 'periodic_import') return rec;

    const currentExpense = (rec.expenseItem || '').trim();
    const currentThreshold = (rec.threshold || '').trim();
    let nextExpense = rec.expenseItem;
    let nextThreshold = rec.threshold;
    let recordChanged = false;

    if (LEGACY_PERIODIC_EXPENSE_VALUES.has(currentExpense)) {
      const ch = (rec.platformChannel || '').trim();
      nextExpense = ch && ch !== '其他渠道' ? ch : '无消费事项';
      recordChanged = nextExpense !== rec.expenseItem;
    }

    if (LEGACY_PERIODIC_THRESHOLDS.has(currentThreshold)) {
      nextThreshold = '';
      recordChanged = true;
    }

    if (!recordChanged) return rec;
    changed = true;

    const updated: EarningRecord = {
      ...rec,
      expenseItem: nextExpense,
      threshold: nextThreshold,
    };

    if (!updated.externalTaskKey) {
      updated.dedupeKey = computeDedupeKey(updated);
    }

    return updated;
  });

  return { records: migrated, changed };
}

export function loadStoredRecords(): EarningRecord[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        const valid = parsed.filter(
          (item): item is EarningRecord =>
            Boolean(item) &&
            typeof item.id === 'string' &&
            typeof item.dedupeKey === 'string' &&
            typeof item.dateTime === 'string' &&
            typeof item.rewardAmount === 'number'
        );
        const { records: migrated, changed } = migrateLegacyPeriodicRecords(valid);
        if (changed) {
          saveStoredRecords(migrated);
        }
        return migrated;
      }
    }

    const alreadySeeded = localStorage.getItem(SEEDED_FLAG_KEY);
    if (!alreadySeeded) {
      const seeded = SAMPLE_EARNING_INPUTS.map((item) => buildEarningRecord(item));
      localStorage.setItem(STORAGE_KEY, JSON.stringify(seeded));
      localStorage.setItem(SEEDED_FLAG_KEY, '1');
      return seeded;
    }

    return [];
  } catch {
    return [];
  }
}

export function saveStoredRecords(records: EarningRecord[]): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(records));
    localStorage.setItem(SEEDED_FLAG_KEY, '1');
  } catch {
    // Ignore storage quota errors gracefully
  }
}

export function restoreSampleRecords(): EarningRecord[] {
  const seeded = SAMPLE_EARNING_INPUTS.map((item) => buildEarningRecord(item));
  saveStoredRecords(seeded);
  return seeded;
}

// api/storage.js (Supabase版)
import { createClient } from '@supabase/supabase-js';
import { fetchAllRows } from './supabase-pagination.js';

const CONFIRMED_SHIFT_NOTE_PREFIX = '__confirmed_meta__:';

// --- Supabase クライアントの初期化 ---
const supabaseUrl = process.env.SUPABASE_URL;
const supabaseKey = process.env.SUPABASE_SERVICE_KEY;

if (!supabaseUrl || !supabaseKey) {
    console.error('FATAL: Supabase environment variables (SUPABASE_URL or SUPABASE_SERVICE_KEY) are not set.');
    // 接続情報がない場合はエラーをスローし、APIの起動をブロックします
    throw new Error('Supabase client initialization failed due to missing environment variables.');
}

const supabase = createClient(supabaseUrl, supabaseKey);
let paRosterWrite = Promise.resolve();

/**
 * Supabaseからデータを読み込み、既存のペイロード形式に整形して返します。
 * @returns {Promise<{names: Array, specialDays: Array, submissions: Array, confirmedShifts: Object, workdayAvailability: Array, counters: Object}>}
 */
async function read() {
    console.log('Reading data from Supabase...');
    try {
        // 1. 全テーブルからデータを並行して取得
        const [
            { data: names, error: namesError },
            { data: specialDays, error: specialDaysError },
            { data: submissions, error: submissionsError },
            { data: confirmedShifts, error: confirmedError },
            { data: workdayAvailability, error: workdayAvailabilityError }
        ] = await Promise.all([
            fetchAllRows(supabase, 'names'),
            fetchAllRows(supabase, 'special_days'),
            fetchAllRows(supabase, 'submissions'),
            fetchAllRows(supabase, 'confirmed_shifts'),
            fetchAllRows(supabase, 'workday_availability', { orderColumn: 'date' })
        ]);

        // エラーチェック
        if (namesError || specialDaysError || submissionsError || confirmedError || workdayAvailabilityError) {
            console.error(
                'Supabase read error:',
                namesError || specialDaysError || submissionsError || confirmedError || workdayAvailabilityError
            );
            throw new Error('Database query failed.');
        }

        // 2. 既存のペイロード形式に整形
        // 注意: counters は自動採番に任せるため空のオブジェクトで返します
        const payload = {
            names: names || [],
            specialDays: specialDays || [],
            submissions: normalizeSubmissionsForClient(submissions),
            confirmedShifts: deserializeConfirmedShifts(confirmedShifts || []),
            workdayAvailability: normalizeWorkdayAvailability(workdayAvailability),
            // カウンターは Supabase の自動採番 (serial PK) に任せるため不要
            counters: {}
        };

        return payload;

    } catch (error) {
        console.error('Error during Supabase read operation:', error.message);
        throw error;
    }
}

/**
 * ペイロードの内容をSupabaseの各テーブルに反映します。
 * 既存データとの差分のみを反映し、全削除を避けることで不要な書き込みを減らします。
 * @param {{specialDays: Array, submissions: Array, submissionSyncScopes?: Array, confirmedShifts: Object, workdayAvailability: Array}} payload
 * @returns {Promise<void>}
 */
async function write(payload) {
    console.log('Writing data to Supabase...');
    const {
        specialDays,
        submissions,
        submissionSyncScopes,
        confirmedShifts,
        workdayAvailability
    } = payload;

    try {
        const normalizedSubmissions = normalizeSubmissionsForInsert(submissions);
        const normalizedSpecialDays = normalizeListWithIds(specialDays);
        const confirmedShiftRows = serializeConfirmedShifts(confirmedShifts || {});
        const normalizedWorkdayAvailability = normalizeWorkdayAvailability(workdayAvailability);

        const [
            { data: currentSubmissions, error: fetchSubmissionsError },
            { data: currentConfirmedShifts, error: fetchConfirmedError },
            { data: currentSpecialDays, error: fetchSpecialDaysError },
            { data: currentWorkdayAvailability, error: fetchWorkdayAvailabilityError }
        ] = await Promise.all([
            fetchAllRows(supabase, 'submissions'),
            fetchAllRows(supabase, 'confirmed_shifts'),
            fetchAllRows(supabase, 'special_days'),
            fetchAllRows(supabase, 'workday_availability', { orderColumn: 'date' })
        ]);

        if (
            fetchSubmissionsError ||
            fetchConfirmedError ||
            fetchSpecialDaysError ||
            fetchWorkdayAvailabilityError
        ) {
            console.error(
                'Supabase fetch error:',
                fetchSubmissionsError ||
                fetchConfirmedError ||
                fetchSpecialDaysError ||
                fetchWorkdayAvailabilityError
            );
            throw new Error('Failed to fetch existing data before diff sync.');
        }

        await syncSubmissionsWithDiff({
            nextRows: normalizedSubmissions,
            currentRows: currentSubmissions || [],
            scopes: submissionSyncScopes
        });

        await syncTableWithDiff({
            tableName: 'confirmed_shifts',
            nextRows: confirmedShiftRows,
            currentRows: currentConfirmedShifts || [],
            keyFn: buildConfirmedShiftStorageKey,
            compareKeys: ['start', 'end', 'note'],
            allowIdReuse: true,
            deleteMissingRows: true
        });

        await syncTableWithDiff({
            tableName: 'special_days',
            nextRows: normalizedSpecialDays,
            currentRows: currentSpecialDays || [],
            keyFn: (row) => row.id,
            compareKeys: ['date', 'note']
        });

        await syncWorkdayAvailabilityWithDiff({
            nextRows: normalizedWorkdayAvailability,
            currentRows: currentWorkdayAvailability || []
        });

        console.log('Data successfully written to Supabase.');

    } catch (error) {
        console.error('Error during Supabase write operation:', error.message);
        throw new Error('Database write failed.');
    }
}

function savePaRoster({ names, previousNames }) {
    // Compare and write one roster at a time on this API instance.
    const save = paRosterWrite.then(async () => {
        const { data: currentNames, error } = await fetchAllRows(supabase, 'names');
        if (error) throw error;

        const currentById = new Map(currentNames.map((row) => [row.id, row]));
        const matchesCurrent = (rows) => rows.length === currentById.size && rows.every((row) => {
            const current = currentById.get(row.id);
            return current && current.name === row.name &&
                (current.is_active !== false) === row.is_active;
        });
        if (matchesCurrent(names)) return;
        if (!matchesCurrent(previousNames)) {
            const conflict = new Error('画面を開いたあとに名簿が変更されました。ページを再読み込みしてから編集してください。');
            conflict.statusCode = 409;
            throw conflict;
        }

        const renames = new Map();
        names.forEach((row) => {
            const current = currentById.get(row.id);
            if (current && current.name !== row.name) {
                renames.set(current.name, row.name);
            }
        });
        if (renames.size) {
            await renamePaShiftHistory(renames);
        }

        const { rowsToUpsert, idsToDelete } = computeDiff({
            nextRows: names,
            currentRows: currentNames,
            keyFn: (row) => row.id,
            compareKeys: ['name', 'is_active']
        });
        if (rowsToUpsert.length) {
            await syncRowsById({ tableName: 'names', rows: rowsToUpsert });
        }
        if (idsToDelete.length) {
            await deleteRowsByColumn({ tableName: 'names', columnName: 'id', values: idsToDelete });
        }
    });
    paRosterWrite = save.catch(() => {});
    return save;
}

async function renamePaShiftHistory(renames) {
    const [submissions, confirmed] = await Promise.all([
        fetchAllRows(supabase, 'submissions'),
        fetchAllRows(supabase, 'confirmed_shifts')
    ]);
    if (submissions.error) throw submissions.error;
    if (confirmed.error) throw confirmed.error;

    const rowsToRename = normalizeSubmissionsForClient(submissions.data)
        .filter((row) => renames.has(row.name));
    const knownSubmissionKeys = new Set(submissions.data.map(buildSubmissionNaturalKey));
    const renamedSubmissions = rowsToRename.map((row) => ({
        ...row,
        name: renames.get(row.name)
    }));
    if (renamedSubmissions.some((row) => knownSubmissionKeys.has(buildSubmissionNaturalKey(row)))) {
        const conflict = new Error('変更先の名前に同じ日の提出があります。別の名前を指定してください。');
        conflict.statusCode = 409;
        throw conflict;
    }

    const renamedConfirmed = confirmed.data
        .filter((row) => renames.has(row.name))
        .map((row) => {
            const name = renames.get(row.name);
            const renameLabel = (label) => {
                if (label === row.name) return name;
                if (typeof label === 'string' && label.startsWith(`${row.name}(`)) {
                    return name + label.slice(row.name.length);
                }
                return label;
            };
            const meta = decodeConfirmedShiftNote(row.note);
            const note = meta
                ? encodeConfirmedShiftNote({
                    slotLabels: Object.fromEntries(Object.entries(meta.slots)
                        .map(([slot, label]) => [slot, renameLabel(label)]))
                })
                : renameLabel(row.note);
            return { ...row, name, note };
        });

    // Updating by ID preserves submissions made after the editor was opened.
    await syncRowsById({ tableName: 'submissions', rows: renamedSubmissions });
    await syncRowsById({ tableName: 'confirmed_shifts', rows: renamedConfirmed });
}

/**
 * Replaces one PA's submissions for one month without accepting client-side IDs.
 * New rows are always inserted without an ID so Supabase can assign it safely.
 * @param {{name: string, monthKey: string, entries: Array}} submission
 * @returns {Promise<Array>}
 */
async function replaceSubmissions(submission) {
    const { name, monthKey, entries } = submission;

    const { data: matchingNames, error: nameError } = await supabase
        .from('names')
        .select('name')
        .eq('name', name)
        .limit(1);

    if (nameError) throw nameError;
    if (!matchingNames?.length) {
        const error = new Error('選択されたPAが登録されていません。');
        error.statusCode = 400;
        throw error;
    }

    const { data: currentRows, error: currentError } = await supabase
        .from('submissions')
        .select('*')
        .eq('name', name)
        .eq('monthKey', monthKey);

    if (currentError) throw currentError;

    const currentByDate = new Map();
    const duplicateIds = [];
    normalizeSubmissionsForClient(currentRows || [])
        .sort((a, b) => Number(b.id || 0) - Number(a.id || 0))
        .forEach((row) => {
            if (currentByDate.has(row.date)) {
                if (hasValidId(row.id)) duplicateIds.push(row.id);
                return;
            }
            currentByDate.set(row.date, row);
        });

    const nextDates = new Set(entries.map((entry) => entry.date));
    const rowsWithId = [];
    const rowsWithoutId = [];

    entries.forEach((entry) => {
        const existing = currentByDate.get(entry.date);
        if (existing && hasValidId(existing.id)) {
            rowsWithId.push({ ...entry, id: existing.id });
        } else {
            rowsWithoutId.push({ ...entry });
        }
    });

    // Write the requested rows first. If a write fails, the previously saved
    // month remains intact and the client can safely retry.
    if (rowsWithId.length) {
        const { error: upsertError } = await supabase
            .from('submissions')
            .upsert(rowsWithId, { onConflict: 'id' });
        if (upsertError) throw upsertError;
    }

    if (rowsWithoutId.length) {
        const { error: insertError } = await supabase
            .from('submissions')
            .insert(rowsWithoutId.map(stripIdField));
        if (insertError) throw insertError;
    }

    const staleIds = Array.from(currentByDate.values())
        .filter((row) => !nextDates.has(row.date) && hasValidId(row.id))
        .map((row) => row.id);
    const idsToDelete = Array.from(new Set([...duplicateIds, ...staleIds]));

    if (idsToDelete.length) {
        await deleteRowsByColumn({
            tableName: 'submissions',
            columnName: 'id',
            values: idsToDelete
        });
    }

    const { data: savedRows, error: savedError } = await supabase
        .from('submissions')
        .select('*')
        .eq('name', name)
        .eq('monthKey', monthKey)
        .order('date', { ascending: true });

    if (savedError) throw savedError;

    const normalizedSavedRows = normalizeSubmissionsForClient(savedRows || []);
    if (!submissionRowsMatch(entries, normalizedSavedRows)) {
        throw new Error('Database verification failed after saving submissions.');
    }

    return normalizedSavedRows;
}

function submissionRowsMatch(expectedRows, actualRows) {
    if (expectedRows.length !== actualRows.length) return false;

    const actualByDate = new Map(actualRows.map((row) => [row.date, row]));
    return expectedRows.every((expected) => {
        const actual = actualByDate.get(expected.date);
        return (
            actual?.name === expected.name &&
            actual?.monthKey === expected.monthKey &&
            actual?.shiftType === expected.shiftType &&
            normalizeValue(actual?.start) === normalizeValue(expected.start) &&
            normalizeValue(actual?.end) === normalizeValue(expected.end)
        );
    });
}

async function deleteRowsByColumn({ tableName, columnName, values }) {
    const filteredValues = Array.from(
        new Set((values || []).filter((value) => value !== undefined && value !== null))
    );

    if (!filteredValues.length) {
        return { deletedCount: 0 };
    }

    const { error } = await supabase
        .from(tableName)
        .delete()
        .in(columnName, filteredValues);

    if (error) {
        throw error;
    }

    return { deletedCount: filteredValues.length };
}

async function syncWorkdayAvailabilityWithDiff({ nextRows, currentRows }) {
    const currentMap = new Map(
        (currentRows || [])
            .filter((row) => typeof row?.date === 'string')
            .map((row) => [row.date, getAvailabilityValue(row)])
    );

    const nextMap = new Map(
        (nextRows || [])
            .filter((row) => typeof row?.date === 'string')
            .map((row) => [row.date, getAvailabilityValue(row)])
    );

    const rowsToUpsert = [];
    nextMap.forEach((isAvailable, date) => {
        if (!currentMap.has(date) || currentMap.get(date) !== isAvailable) {
            rowsToUpsert.push({ date, isavailable: isAvailable });
        }
    });

    const staleDates = Array.from(currentMap.keys()).filter((date) => !nextMap.has(date));

    if (staleDates.length) {
        console.warn(
            `[non-destructive-sync] Skipping delete for workday_availability. stale rows=${staleDates.length}`
        );
    }

    if (rowsToUpsert.length) {
        const { error: upsertError } = await supabase
            .from('workday_availability')
            .upsert(rowsToUpsert, { onConflict: 'date' });
        if (upsertError) throw upsertError;
    }
}

async function syncSubmissionsWithDiff({ nextRows, currentRows, scopes }) {
    const normalizedScopes = normalizeSubmissionSyncScopes(scopes);

    if (!normalizedScopes.length) {
        await syncTableWithDiff({
            tableName: 'submissions',
            nextRows,
            currentRows,
            keyFn: (row) => row.id,
            compareKeys: ['name', 'date', 'monthKey', 'shiftType', 'start', 'end']
        });
        return;
    }

    const scopeKeys = new Set(
        normalizedScopes.map((scope) => buildSubmissionScopeKey(scope.name, scope.monthKey))
    );
    const isInScope = (row) => scopeKeys.has(buildSubmissionScopeKey(row?.name, row?.monthKey));

    const scopedNextRows = (nextRows || []).filter(isInScope);
    const scopedCurrentRows = (currentRows || []).filter(isInScope);
    const outOfScopeNextRows = (nextRows || []).filter((row) => !isInScope(row));
    const outOfScopeCurrentRows = (currentRows || []).filter((row) => !isInScope(row));
    const duplicateScopedCurrentIds = findDuplicateRowIdsByKey(
        scopedCurrentRows,
        buildSubmissionNaturalKey
    );

    const scopedDiff = computeDiff({
        nextRows: dedupeRowsByKey(scopedNextRows, buildSubmissionNaturalKey),
        currentRows: dedupeRowsByKey(scopedCurrentRows, buildSubmissionNaturalKey),
        keyFn: buildSubmissionNaturalKey,
        compareKeys: ['shiftType', 'start', 'end'],
        allowIdReuse: true
    });

    const outOfScopeDiff = computeDiff({
        nextRows: outOfScopeNextRows,
        currentRows: outOfScopeCurrentRows,
        keyFn: (row) => row.id,
        compareKeys: ['name', 'date', 'monthKey', 'shiftType', 'start', 'end']
    });

    const scopedIdsToDelete = Array.from(
        new Set([...duplicateScopedCurrentIds, ...scopedDiff.idsToDelete])
    );

    if (scopedIdsToDelete.length) {
        await deleteRowsByColumn({
            tableName: 'submissions',
            columnName: 'id',
            values: scopedIdsToDelete
        });
    }

    if (outOfScopeDiff.idsToDelete.length) {
        console.warn(
            `[non-destructive-sync] Skipping delete for submissions outside scoped sync. stale rows=${outOfScopeDiff.idsToDelete.length}`
        );
    }

    const rowsToUpsert = [...outOfScopeDiff.rowsToUpsert, ...scopedDiff.rowsToUpsert];
    if (rowsToUpsert.length) {
        await syncRowsById({ tableName: 'submissions', rows: rowsToUpsert });
    }
}

async function syncTableWithDiff({
    tableName,
    nextRows,
    currentRows,
    keyFn,
    compareKeys,
    allowIdReuse = false,
    deleteMissingRows = false
}) {
    const { rowsToUpsert, idsToDelete } = computeDiff({
        nextRows,
        currentRows,
        keyFn,
        compareKeys,
        allowIdReuse
    });

    if (idsToDelete.length) {
        if (deleteMissingRows) {
            await deleteRowsByColumn({
                tableName,
                columnName: 'id',
                values: idsToDelete
            });
        } else {
            console.warn(
                `[non-destructive-sync] Skipping delete for ${tableName}. stale rows=${idsToDelete.length}`
            );
        }
    }

    if (rowsToUpsert.length) {
        await syncRowsById({ tableName, rows: rowsToUpsert });
    }
}

async function syncRowsById({ tableName, rows }) {
    const rowsWithId = [];
    const rowsWithoutId = [];

    (rows || []).forEach((row) => {
        if (hasValidId(row?.id)) {
            rowsWithId.push(row);
            return;
        }

        rowsWithoutId.push(stripIdField(row));
    });

    if (rowsWithId.length) {
        const { error: upsertError } = await supabase
            .from(tableName)
            .upsert(rowsWithId, { onConflict: 'id' });
        if (upsertError) throw upsertError;
    }

    if (rowsWithoutId.length) {
        const { error: insertError } = await supabase
            .from(tableName)
            .insert(rowsWithoutId);
        if (insertError) throw insertError;
    }
}

function computeDiff({ nextRows, currentRows, keyFn, compareKeys, allowIdReuse }) {
    const currentMap = new Map();
    (currentRows || []).forEach((row) => {
        const key = keyFn(row);
        if (key !== undefined && key !== null) {
            currentMap.set(key, row);
        }
    });

    const seenKeys = new Set();
    const rowsToUpsert = [];

    (nextRows || []).forEach((row) => {
        const key = keyFn(row);
        if (key === undefined || key === null) return;
        seenKeys.add(key);

        const existing = currentMap.get(key);
        const preparedRow = { ...row };

        if (existing && allowIdReuse && existing.id && !preparedRow.id) {
            preparedRow.id = existing.id;
        }

        const hasDiff = existing
            ? !areRowsEqual(existing, preparedRow, compareKeys)
            : true;

        if (hasDiff) {
            rowsToUpsert.push(preparedRow);
        }
    });

    const idsToDelete = (currentRows || [])
        .filter((row) => !seenKeys.has(keyFn(row)))
        .map((row) => row.id)
        .filter((id) => id !== undefined && id !== null);

    return { rowsToUpsert, idsToDelete };
}

function areRowsEqual(a, b, keys) {
    return keys.every((key) => normalizeValue(a?.[key]) === normalizeValue(b?.[key]));
}

function normalizeValue(value) {
    return value === undefined ? null : value;
}

function hasValidId(value) {
    const parsed = Number(value);
    return Number.isFinite(parsed) && parsed > 0;
}

function stripIdField(row) {
    if (!row || typeof row !== 'object') {
        return row;
    }

    const { id, ...rest } = row;
    return rest;
}

function normalizeSubmissionSyncScopes(scopes) {
    const uniqueScopes = new Map();

    (scopes || []).forEach((scope) => {
        const name = typeof scope?.name === 'string' ? scope.name : '';
        const monthKey = typeof scope?.monthKey === 'string' ? scope.monthKey : '';
        const key = buildSubmissionScopeKey(name, monthKey);

        if (!key) {
            return;
        }

        uniqueScopes.set(key, { name, monthKey });
    });

    return Array.from(uniqueScopes.values());
}

function buildSubmissionScopeKey(name, monthKey) {
    if (!name || !monthKey) {
        return '';
    }

    return `${name}|${monthKey}`;
}

function buildSubmissionNaturalKey(row) {
    if (
        !row ||
        typeof row.name !== 'string' ||
        typeof row.monthKey !== 'string' ||
        typeof row.date !== 'string'
    ) {
        return null;
    }

    return `${row.name}|${row.monthKey}|${row.date}`;
}

function dedupeRowsByKey(rows, keyFn) {
    const deduped = new Map();

    (rows || []).forEach((row) => {
        const key = keyFn(row);
        if (key === undefined || key === null) {
            return;
        }

        if (!deduped.has(key)) {
            deduped.set(key, row);
        }
    });

    return Array.from(deduped.values());
}

function findDuplicateRowIdsByKey(rows, keyFn) {
    const seen = new Set();
    const duplicateIds = [];

    (rows || []).forEach((row) => {
        const key = keyFn(row);
        if (key === undefined || key === null) {
            return;
        }

        if (seen.has(key)) {
            if (row?.id !== undefined && row?.id !== null) {
                duplicateIds.push(row.id);
            }
            return;
        }

        seen.add(key);
    });

    return duplicateIds;
}

function serializeConfirmedShifts(confirmedShifts) {
    const groupedRows = new Map();

    Object.entries(confirmedShifts || {}).forEach(([, entries]) => {
        if (!entries || typeof entries !== 'object') return;

        Object.entries(entries)
            .filter(([, isConfirmed]) => Boolean(isConfirmed))
            .forEach(([entryKey]) => {
                const parsed = parseConfirmedEntryKey(entryKey);
                const shiftType = parsed.shiftType || parsed.slot || null;
                const slot = parsed.slot || null;

                if (!parsed.name || !parsed.date || !shiftType || !slot) {
                    return;
                }

                const row = {
                    name: parsed.name,
                    date: parsed.date,
                    shiftType,
                    start: parsed.start || null,
                    end: parsed.end || null
                };
                const storageKey = buildConfirmedShiftStorageKey(row);

                if (!storageKey) {
                    return;
                }

                const existing = groupedRows.get(storageKey) || {
                    ...row,
                    slotLabels: {}
                };

                existing.slotLabels[slot] = parsed.label || parsed.name || '';
                groupedRows.set(storageKey, existing);
            });
    });

    return Array.from(groupedRows.values()).map((row) => ({
        name: row.name,
        date: row.date,
        shiftType: row.shiftType,
        start: row.start,
        end: row.end,
        note: encodeConfirmedShiftNote({
            slotLabels: row.slotLabels
        })
    }));
}

function deserializeConfirmedShifts(rows) {
    return (rows || []).reduce((acc, row) => {
        const monthKey = deriveMonthKey(row.date);
        const entryKeys = buildEntryKeysFromRow(row);
        if (!monthKey || !entryKeys.length) return acc;
        if (!acc[monthKey]) {
            acc[monthKey] = {};
        }
        entryKeys.forEach((entryKey) => {
            acc[monthKey][entryKey] = true;
        });
        return acc;
    }, {});
}

function deriveMonthKey(dateString) {
    if (!dateString || typeof dateString !== 'string') return null;
    const [year, month] = dateString.split('-');
    if (!year || !month) return null;
    return `${year}-${month}`;
}

function parseConfirmedEntryKey(entryKey) {
    if (!entryKey || typeof entryKey !== 'string') {
        return {};
    }
    const [date, slot, name, label, start, end, shiftType] = entryKey.split('|');
    return { date, slot, name, label, start, end, shiftType };
}

function buildEntryKeysFromRow(row) {
    if (!row) return [];
    const meta = decodeConfirmedShiftNote(row.note);
    const date = row.date || '';
    const name = row.name || '';
    const shiftType = row.shiftType || '';
    const start = row.start || '';
    const end = row.end || '';
    if (!date || !name || !shiftType) {
        return [];
    }

    const slotLabels = getConfirmedShiftSlotLabels(meta);
    if (slotLabels.length) {
        return slotLabels.map(({ slot, label }) =>
            [date, slot, name, label || row.name || '', start, end, shiftType].join('|')
        );
    }

    const fallbackSlot = shiftType || '';
    const fallbackLabel =
        typeof row.note === 'string' && !row.note.startsWith(CONFIRMED_SHIFT_NOTE_PREFIX)
            ? row.note
            : row.name || '';

    if (!fallbackSlot) {
        return [];
    }

    return [[date, fallbackSlot, name, fallbackLabel, start, end, shiftType].join('|')];
}

function buildConfirmedShiftStorageKey(row) {
    if (!row) {
        return null;
    }

    const date = row.date || '';
    const name = row.name || '';
    const shiftType = row.shiftType || '';
    const start = normalizeValue(row.start) ?? '';
    const end = normalizeValue(row.end) ?? '';

    if (!date || !name || !shiftType) {
        return null;
    }

    return [date, name, shiftType, start, end].join('|');
}

function encodeConfirmedShiftNote({ slotLabels }) {
    const payload = {
        slots: buildStableConfirmedShiftSlots(slotLabels)
    };
    return `${CONFIRMED_SHIFT_NOTE_PREFIX}${JSON.stringify(payload)}`;
}

function decodeConfirmedShiftNote(note) {
    if (typeof note !== 'string' || !note.startsWith(CONFIRMED_SHIFT_NOTE_PREFIX)) {
        return null;
    }

    try {
        const parsed = JSON.parse(note.slice(CONFIRMED_SHIFT_NOTE_PREFIX.length));
        if (parsed?.slots && typeof parsed.slots === 'object') {
            return {
                slots: buildStableConfirmedShiftSlots(parsed.slots)
            };
        }

        if (typeof parsed?.slot === 'string') {
            return {
                slots: buildStableConfirmedShiftSlots({
                    [parsed.slot]: typeof parsed?.label === 'string' ? parsed.label : ''
                })
            };
        }

        return null;
    } catch (error) {
        console.warn('Failed to parse confirmed shift note metadata', error);
        return null;
    }
}

function getConfirmedShiftSlotLabels(meta) {
    if (!meta?.slots || typeof meta.slots !== 'object') {
        return [];
    }

    return Object.entries(meta.slots)
        .filter(([slot]) => typeof slot === 'string' && slot)
        .map(([slot, label]) => ({
            slot,
            label: typeof label === 'string' ? label : ''
        }));
}

function buildStableConfirmedShiftSlots(slotLabels) {
    const source = slotLabels && typeof slotLabels === 'object' ? slotLabels : {};
    const slots = {};
    const orderedKeys = ['morning', 'afternoon'];
    const extraKeys = Object.keys(source)
        .filter((key) => !orderedKeys.includes(key))
        .sort((a, b) => a.localeCompare(b));

    [...orderedKeys, ...extraKeys].forEach((slot) => {
        const label = source[slot];
        if (typeof label === 'string' && slot) {
            slots[slot] = label;
        }
    });

    return slots;
}

function normalizeListWithIds(entries) {
    let nextId = 1;
    return (entries || []).reduce((acc, entry) => {
        if (!entry || typeof entry !== 'object') return acc;

        const parsedId = Number(entry.id);
        const id = Number.isFinite(parsedId) && parsedId > 0 ? parsedId : nextId++;
        nextId = Math.max(nextId, id + 1);

        acc.push({ ...entry, id });
        return acc;
    }, []);
}

function normalizeSubmissionsForInsert(entries) {
    let nextId = 1;
    return (entries || []).reduce((acc, entry) => {
        if (!entry || typeof entry !== 'object') return acc;

        const hasRequiredFields =
            typeof entry.name === 'string' &&
            typeof entry.date === 'string' &&
            typeof entry.monthKey === 'string' &&
            typeof entry.shiftType === 'string';

        if (!hasRequiredFields) return acc;

        const parsedId = Number(entry.id);
        const id = Number.isFinite(parsedId) && parsedId > 0 ? parsedId : nextId++;
        nextId = Math.max(nextId, id + 1);

        acc.push({
            id,
            name: entry.name,
            date: entry.date,
            monthKey: entry.monthKey,
            shiftType: entry.shiftType,
            start: entry.start ?? null,
            end: entry.end ?? null
        });
        return acc;
    }, []);
}

function normalizeSubmissionsForClient(entries) {
    return (entries || []).reduce((acc, entry) => {
        if (!entry || typeof entry !== 'object') return acc;

        const monthKey = entry.monthKey ?? entry.monthkey ?? deriveMonthKey(entry.date);
        const shiftType = entry.shiftType ?? entry.shifttype;
        if (
            typeof entry.name !== 'string' ||
            typeof entry.date !== 'string' ||
            typeof monthKey !== 'string' ||
            typeof shiftType !== 'string'
        ) {
            return acc;
        }

        acc.push({
            ...entry,
            monthKey,
            shiftType,
            start: entry.start ?? null,
            end: entry.end ?? null
        });
        return acc;
    }, []);
}

function normalizeWorkdayAvailability(entries) {
    const byDate = new Map();
    (entries || []).forEach((entry) => {
        if (!entry || typeof entry.date !== 'string') return;
        byDate.set(entry.date, {
            date: entry.date,
            isAvailable: getAvailabilityValue(entry)
        });
    });
    return Array.from(byDate.values()).sort((a, b) => a.date.localeCompare(b.date));
}

function getAvailabilityValue(entry) {
    if (!entry || typeof entry !== 'object') return false;
    if ('isAvailable' in entry) return Boolean(entry.isAvailable);
    if ('isavailable' in entry) return Boolean(entry.isavailable);
    if ('is_available' in entry) return Boolean(entry.is_available);
    return false;
}

// --- 既存の API インターフェースに合わせて createStorage 関数を定義 ---
export function createStorage(dataFilePath) {
    // dataFilePath は Supabase では使用しませんが、既存の関数シグネチャを維持
    return {
        read,
        write,
        savePaRoster,
        replaceSubmissions,
        deleteRowsByColumn
    };
}

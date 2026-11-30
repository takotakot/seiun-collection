import { createRequire } from 'module';
import { readFileSync, writeFileSync, existsSync, statSync, lstatSync, mkdirSync, realpathSync } from 'fs';
import { join, dirname, resolve, extname, sep, relative } from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
export const REPO_ROOT = resolve(__dirname, '../..');

export const VALID_KINDS = new Set(['normal', 'rare', 'super_rare', 'ultra_rare', 'ghost']);
export const DEFAULT_NAME_PATTERN = /^お守り #\d+$/;
export const MAX_INPUT_BYTES = 5 * 1024 * 1024; // 5 MiB
export const BATCH_LIMIT = 400;

const DEFAULT_INPUT_REL = 'import_4.5/テキスト.txt';
const DEFAULT_CONFIG_REL = 'admin-tools/gen4.5-rarity-config.json';
const DEFAULT_EXPORT_REL = 'import_4.5/gen4.5-names.json';

/**
 * Firestore 上のお守り名がデフォルト値（未設定または `お守り #<番号>`）かどうかを判定する
 */
export function isDefaultAmuletName(name) {
  if (name === null || name === undefined) {
    return true;
  }
  if (typeof name !== 'string') {
    return false;
  }
  const trimmed = name.trim();
  return trimmed === '' || DEFAULT_NAME_PATTERN.test(trimmed);
}

/**
 * リポジトリ配下に限定した安全なパス解決と拡張子検証を行う
 */
export function resolveRepoPath(rawPath, allowedExtensions, options = {}) {
  if (typeof rawPath !== 'string' || rawPath.trim() === '') {
    throw new Error('ファイルパスが空です。');
  }
  if (rawPath.includes('\0')) {
    throw new Error('ファイルパスに不正な文字が含まれています。');
  }

  const repoRoot = resolve(options.repoRoot ?? REPO_ROOT);
  const baseDir = resolve(options.baseDir ?? process.cwd());
  const resolved = resolve(baseDir, rawPath);

  if (resolved !== repoRoot && !resolved.startsWith(repoRoot + sep)) {
    throw new Error(`リポジトリ外のパスは指定できません: ${rawPath}`);
  }

  if (allowedExtensions && allowedExtensions.length > 0) {
    const ext = extname(resolved).toLowerCase();
    const allowed = new Set(allowedExtensions.map(e => e.toLowerCase()));
    if (!allowed.has(ext)) {
      throw new Error(
        `許可されていないファイル拡張子です (${ext || '拡張子なし'}): ${rawPath} (許可: ${Array.from(allowed).join(', ')})`
      );
    }
  }

  return resolved;
}

/**
 * サイズ上限・ファイル種別・実パス境界を検証してテキストファイルを安全に読み込む
 */
function readSafeTextFile(filePath, repoRoot = REPO_ROOT) {
  if (!existsSync(filePath)) {
    throw new Error(`ファイルが見つかりません: ${filePath}`);
  }
  const realRoot = realpathSync(repoRoot);
  const realFile = realpathSync(filePath);
  if (realFile !== realRoot && !realFile.startsWith(realRoot + sep)) {
    throw new Error(`シンボリックリンクを含め、リポジトリ外のファイルは読み込めません: ${filePath}`);
  }
  const stat = statSync(realFile);
  if (!stat.isFile()) {
    throw new Error(`通常ファイルではありません: ${filePath}`);
  }
  if (stat.size > MAX_INPUT_BYTES) {
    throw new Error(`ファイルサイズが上限 (${MAX_INPUT_BYTES} bytes) を超えています: ${filePath}`);
  }
  return readFileSync(realFile, 'utf8');
}

/**
 * gen4.5-rarity-config.json を検証し、ソート済み範囲・期待件数・kind マップを返す
 */
export function validateRarityConfig(config) {
  if (!config || typeof config !== 'object' || Array.isArray(config)) {
    throw new Error('設定ファイルの形式が不正です（JSON オブジェクトである必要があります）。');
  }
  if (config.generation !== 4.5) {
    throw new Error(`設定ファイルの generation は 4.5 である必要があります (現在: ${config.generation})`);
  }

  const expectedTotal = config.expectedTotal;
  if (!Number.isInteger(expectedTotal) || expectedTotal <= 0 || expectedTotal % 2 !== 0) {
    throw new Error(`設定ファイルの expectedTotal は正の偶数である必要があります (現在: ${expectedTotal})`);
  }

  if (!Array.isArray(config.ranges) || config.ranges.length === 0) {
    throw new Error('設定ファイルの ranges が空または配列ではありません。');
  }

  const sortedRanges = [...config.ranges].sort((a, b) => (a?.from ?? 0) - (b?.from ?? 0));
  const expectedKindByOrder = new Map();

  let cursor = 1;
  for (let i = 0; i < sortedRanges.length; i++) {
    const r = sortedRanges[i];
    if (!r || !Number.isInteger(r.from) || !Number.isInteger(r.to)) {
      throw new Error(`ranges[${i}] の from / to は整数である必要があります: from=${r?.from}, to=${r?.to}`);
    }
    if (r.from < 1 || r.to > expectedTotal || r.from > r.to) {
      throw new Error(`ranges[${i}] の範囲が無効です: from=${r.from}, to=${r.to} (許容範囲: 1〜${expectedTotal})`);
    }
    if (!VALID_KINDS.has(r.amulet_kind)) {
      throw new Error(
        `ranges[${i}] の amulet_kind が不正です: ${r.amulet_kind} (有効値: ${Array.from(VALID_KINDS).join(', ')})`
      );
    }
    if (r.from !== cursor) {
      throw new Error(
        `ranges[${i}] の範囲が連続していません (期待開始 order: ${cursor}, 実際: ${r.from})`
      );
    }
    const rangeSize = r.to - r.from + 1;
    if (rangeSize % 2 !== 0) {
      throw new Error(
        `ranges[${i}] (${r.amulet_kind}: ${r.from}〜${r.to}) の件数が奇数 (${rangeSize}) です。通常/+ のペア構成のため偶数である必要があります。`
      );
    }

    for (let ord = r.from; ord <= r.to; ord++) {
      if (expectedKindByOrder.has(ord)) {
        throw new Error(`ranges 内で order #${ord} が重複しています。`);
      }
      expectedKindByOrder.set(ord, r.amulet_kind);
    }
    cursor = r.to + 1;
  }

  if (cursor - 1 !== expectedTotal) {
    throw new Error(
      `ranges のカバー範囲が expectedTotal (${expectedTotal}) と一致しません (末尾: ${cursor - 1})`
    );
  }

  const overrides = config.overrides || {};
  if (typeof overrides !== 'object' || Array.isArray(overrides)) {
    throw new Error('設定ファイルの overrides はオブジェクトである必要があります。');
  }
  for (const [orderKey, fields] of Object.entries(overrides)) {
    const orderNum = Number(orderKey);
    if (!Number.isInteger(orderNum) || orderNum < 1 || orderNum > expectedTotal) {
      throw new Error(`overrides のキー #${orderKey} が無効です (許容範囲: 1〜${expectedTotal})`);
    }
    if (fields && fields.amulet_kind !== undefined) {
      if (!VALID_KINDS.has(fields.amulet_kind)) {
        throw new Error(`overrides[${orderKey}].amulet_kind が不正です: ${fields.amulet_kind}`);
      }
      expectedKindByOrder.set(orderNum, fields.amulet_kind);
    }
  }

  return {
    generation: 4.5,
    expectedTotal,
    ranges: sortedRanges,
    expectedKindByOrder
  };
}

/**
 * order から第4.5世代お守りの itemId / Firestore ドキュメント ID を生成する
 */
export function buildGen45AmuletIds(order) {
  const padded = String(order).padStart(3, '0');
  const itemId = `amulet_4.5_${padded}`;
  return {
    itemId,
    id: `4.5_${itemId}`
  };
}

/**
 * 空行区切りのテキストファイル（テキスト.txt）を解析し、
 * 通常 / 強化（末尾に `+`）の 1つおき 326 件の定義リストを生成する
 */
export function parseNamesText(rawText, validatedConfig) {
  if (typeof rawText !== 'string') {
    throw new Error('入力テキストが文字列ではありません。');
  }

  const normalized = rawText.replace(/^\uFEFF/, '');
  const lines = normalized.split(/\r?\n/);

  const sections = [];
  let current = [];

  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed === '') {
      if (current.length > 0) {
        sections.push(current);
        current = [];
      }
    } else {
      current.push(trimmed);
    }
  }
  if (current.length > 0) {
    sections.push(current);
  }

  if (sections.length !== validatedConfig.ranges.length) {
    const details = sections.map((s, idx) => `セクション${idx + 1}: ${s.length}件`).join(', ');
    throw new Error(
      `空行で区切られたセクション数がレアリティ設定 (${validatedConfig.ranges.length} 区分) と一致しません (実際: ${sections.length} 区分 [${details}])`
    );
  }

  const entries = [];
  const seenBaseNames = new Map();

  for (let i = 0; i < sections.length; i++) {
    const section = sections[i];
    const range = validatedConfig.ranges[i];
    const rangeSize = range.to - range.from + 1;
    const expectedBaseCount = rangeSize / 2;

    if (section.length !== expectedBaseCount) {
      throw new Error(
        `セクション ${i + 1} (${range.amulet_kind}: order ${range.from}〜${range.to}) の件数が一致しません (期待: ${expectedBaseCount} 件 [= ${rangeSize} / 2], 実際: ${section.length} 件)`
      );
    }

    for (let j = 0; j < section.length; j++) {
      const baseName = section[j];

      if (DEFAULT_NAME_PATTERN.test(baseName)) {
        throw new Error(`セクション ${i + 1} の ${j + 1} 行目がデフォルト名称形式になっています: "${baseName}"`);
      }
      if (baseName.endsWith('+') || baseName.endsWith('＋')) {
        throw new Error(
          `セクション ${i + 1} の ${j + 1} 行目が既に "+" で終わっています（基本名のみ記載してください）: "${baseName}"`
        );
      }
      if (seenBaseNames.has(baseName)) {
        const prev = seenBaseNames.get(baseName);
        throw new Error(
          `重複する名称が検出されました: "${baseName}" (セクション ${prev.section} #${prev.index} と セクション ${i + 1} #${j + 1})`
        );
      }
      seenBaseNames.set(baseName, { section: i + 1, index: j + 1 });

      const normalOrder = range.from + j * 2;
      const upgradedOrder = normalOrder + 1;

      const normalIds = buildGen45AmuletIds(normalOrder);
      const upgradedIds = buildGen45AmuletIds(upgradedOrder);

      entries.push({
        order: normalOrder,
        id: normalIds.id,
        itemId: normalIds.itemId,
        amulet_kind: validatedConfig.expectedKindByOrder.get(normalOrder),
        base_name: baseName,
        is_upgraded: false,
        name: baseName
      });

      entries.push({
        order: upgradedOrder,
        id: upgradedIds.id,
        itemId: upgradedIds.itemId,
        amulet_kind: validatedConfig.expectedKindByOrder.get(upgradedOrder),
        base_name: baseName,
        is_upgraded: true,
        name: `${baseName}+`
      });
    }
  }

  if (entries.length !== validatedConfig.expectedTotal) {
    throw new Error(
      `生成された合計件数が expectedTotal (${validatedConfig.expectedTotal}) と一致しません (実際: ${entries.length})`
    );
  }

  return entries;
}

/**
 * エクスポート形式の JSON 文字列を検証・読み込み、正規化エントリ配列を返す
 */
export function parseNamesJson(rawJson, validatedConfig) {
  let parsed;
  try {
    parsed = JSON.parse(rawJson);
  } catch (err) {
    throw new Error(`JSON のパースに失敗しました: ${err.message}`);
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('JSON 入力はオブジェクト形式 ({ generation: 4.5, items: [...] }) である必要があります。');
  }
  if (parsed.generation !== 4.5) {
    throw new Error(`JSON 入力の generation は 4.5 である必要があります (現在: ${parsed.generation})`);
  }
  if (parsed.type !== undefined && parsed.type !== 'amulet') {
    throw new Error(`JSON 入力の type は "amulet" である必要があります (現在: ${parsed.type})`);
  }
  if (!Array.isArray(parsed.items) || parsed.items.length === 0) {
    throw new Error('JSON 入力の items が空または配列ではありません。');
  }

  const seenOrders = new Set();
  const entries = [];

  for (let i = 0; i < parsed.items.length; i++) {
    const raw = parsed.items[i];
    if (!raw || typeof raw !== 'object') {
      throw new Error(`items[${i}] がオブジェクトではありません。`);
    }
    const order = raw.order;
    if (!Number.isInteger(order) || order < 1 || order > validatedConfig.expectedTotal) {
      throw new Error(`items[${i}].order が無効です: ${order} (許容範囲: 1〜${validatedConfig.expectedTotal})`);
    }
    if (seenOrders.has(order)) {
      throw new Error(`items 内で order #${order} が重複しています。`);
    }
    seenOrders.add(order);

    if (typeof raw.name !== 'string' || raw.name.trim() === '') {
      throw new Error(`items[${i}] (order #${order}) の name が空または文字列ではありません。`);
    }
    const trimmedName = raw.name.trim();
    if (DEFAULT_NAME_PATTERN.test(trimmedName)) {
      throw new Error(`items[${i}] (order #${order}) の name がデフォルト名称のままです: "${trimmedName}"`);
    }

    const expectedKind = validatedConfig.expectedKindByOrder.get(order);
    if (raw.amulet_kind !== undefined) {
      if (!VALID_KINDS.has(raw.amulet_kind)) {
        throw new Error(`items[${i}] (order #${order}) の amulet_kind が不正です: ${raw.amulet_kind}`);
      }
      if (raw.amulet_kind !== expectedKind) {
        throw new Error(
          `items[${i}] (order #${order}) の amulet_kind (${raw.amulet_kind}) が設定ファイル (${expectedKind}) と一致しません。`
        );
      }
    }

    const ids = buildGen45AmuletIds(order);
    const isUpgraded = raw.is_upgraded !== undefined ? Boolean(raw.is_upgraded) : order % 2 === 0;
    const baseName =
      typeof raw.base_name === 'string' && raw.base_name.trim() !== ''
        ? raw.base_name.trim()
        : trimmedName.endsWith('+')
          ? trimmedName.slice(0, -1)
          : trimmedName;

    entries.push({
      order,
      id: ids.id,
      itemId: ids.itemId,
      amulet_kind: expectedKind,
      base_name: baseName,
      is_upgraded: isUpgraded,
      name: trimmedName
    });
  }

  entries.sort((a, b) => a.order - b.order);
  return entries;
}

/**
 * JSON エクスポート用ペイロードを構築する
 */
export function buildExportPayload(entries, validatedConfig, sourceLabel) {
  return {
    generation: validatedConfig.generation,
    type: 'amulet',
    expectedTotal: validatedConfig.expectedTotal,
    source: sourceLabel,
    items: entries.map(e => ({
      order: e.order,
      id: e.id,
      itemId: e.itemId,
      amulet_kind: e.amulet_kind,
      base_name: e.base_name,
      is_upgraded: e.is_upgraded,
      name: e.name
    }))
  };
}

/**
 * Firestore 上の第4.5世代お守りドキュメント群とインポート候補の差分を計算する
 * - Firestore 上の name がデフォルトであれば上書き対象 (updates)
 * - 既に候補と一致していれば alreadyMatched
 * - デフォルト以外（手動登録済み）かつ候補と異なる場合は保護してスキップ (skippedCustom)
 */
export function computeNameUpdates(amuletDocs, plannedEntries) {
  const plannedByOrder = new Map();
  for (const entry of plannedEntries) {
    plannedByOrder.set(entry.order, entry);
  }

  const seenFirestoreOrders = new Map();
  const updates = [];
  const alreadyMatched = [];
  const skippedCustom = [];
  const skippedNoCandidate = [];
  const kindMismatches = [];
  const idMismatches = [];

  for (const doc of amuletDocs) {
    const { id, ref, data } = doc;
    const order = data?.order;

    if (!Number.isInteger(order)) {
      skippedNoCandidate.push({ id, order, currentName: data?.name ?? '' });
      continue;
    }

    if (seenFirestoreOrders.has(order)) {
      throw new Error(
        `Firestore 上で order #${order} が重複しています (${seenFirestoreOrders.get(order)} と ${id})。処理を中断します。`
      );
    }
    seenFirestoreOrders.set(order, id);

    const planned = plannedByOrder.get(order);
    if (!planned) {
      skippedNoCandidate.push({ id, order, currentName: data?.name ?? '' });
      continue;
    }

    if (data.amulet_kind !== planned.amulet_kind) {
      kindMismatches.push({
        id,
        order,
        firestoreKind: data.amulet_kind ?? 'none',
        expectedKind: planned.amulet_kind
      });
    }

    if (id !== planned.id) {
      idMismatches.push({
        id,
        order,
        expectedId: planned.id
      });
    }

    const currentName = typeof data.name === 'string' ? data.name : '';

    if (currentName === planned.name) {
      alreadyMatched.push({
        id,
        order,
        name: currentName,
        amuletKind: planned.amulet_kind
      });
    } else if (isDefaultAmuletName(data.name)) {
      updates.push({
        id,
        order,
        ref,
        oldName: data.name ?? '(未設定)',
        newName: planned.name,
        amuletKind: planned.amulet_kind
      });
    } else {
      skippedCustom.push({
        id,
        order,
        currentName,
        candidateName: planned.name,
        amuletKind: planned.amulet_kind
      });
    }
  }

  const missingInFirestore = [];
  for (const entry of plannedEntries) {
    if (!seenFirestoreOrders.has(entry.order)) {
      missingInFirestore.push(entry);
    }
  }

  return {
    updates,
    alreadyMatched,
    skippedCustom,
    skippedNoCandidate,
    missingInFirestore,
    kindMismatches,
    idMismatches
  };
}

/**
 * Firestore に 400 件チャンク分割で name と updated_at のみを部分更新する
 */
export async function applyNameUpdates(db, updates, FieldValue, options = {}) {
  const batchLimit = options.batchLimit ?? BATCH_LIMIT;
  const log = options.log ?? console.log;

  if (updates.length === 0) {
    return 0;
  }

  let batch = db.batch();
  let opCount = 0;
  let totalCommitted = 0;

  for (const update of updates) {
    batch.update(update.ref, {
      name: update.newName,
      updated_at: FieldValue.serverTimestamp()
    });
    opCount++;

    if (opCount >= batchLimit) {
      await batch.commit();
      totalCommitted += opCount;
      log(`バッチコミット完了 (${totalCommitted} / ${updates.length} 件)`);
      batch = db.batch();
      opCount = 0;
    }
  }

  if (opCount > 0) {
    await batch.commit();
    totalCommitted += opCount;
    log(`最終バッチコミット完了 (${totalCommitted} / ${updates.length} 件)`);
  }

  return totalCommitted;
}

/**
 * CLI 引数を厳密にパースする
 */
export function parseCliArgs(argv) {
  const opts = {
    help: false,
    apply: false,
    preview: false,
    verbose: false,
    exportJson: false,
    exportJsonPath: null,
    inputPath: null,
    configPath: null,
    projectId: null
  };

  for (const arg of argv) {
    if (arg === '--help' || arg === '-h') {
      opts.help = true;
    } else if (arg === '--apply') {
      opts.apply = true;
    } else if (arg === '--preview') {
      opts.preview = true;
    } else if (arg === '--verbose') {
      opts.verbose = true;
    } else if (arg === '--export-json') {
      opts.exportJson = true;
    } else if (arg.startsWith('--export-json=')) {
      const value = arg.slice('--export-json='.length);
      if (value.trim() === '') {
        throw new Error('--export-json= には出力ファイルパスを指定してください。');
      }
      opts.exportJson = true;
      opts.exportJsonPath = value;
    } else if (arg.startsWith('--input=')) {
      const value = arg.slice('--input='.length);
      if (value.trim() === '') {
        throw new Error('--input= には入力ファイルパスを指定してください。');
      }
      opts.inputPath = value;
    } else if (arg.startsWith('--config=')) {
      const value = arg.slice('--config='.length);
      if (value.trim() === '') {
        throw new Error('--config= には設定ファイルパスを指定してください。');
      }
      opts.configPath = value;
    } else if (arg.startsWith('--project=')) {
      const value = arg.slice('--project='.length);
      if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(value)) {
        throw new Error(`--project のプロジェクトIDが不正です: ${value}`);
      }
      opts.projectId = value;
    } else {
      throw new Error(`不明なオプションです: ${arg} (--help で使い方を確認してください)`);
    }
  }

  if (opts.apply && opts.preview) {
    throw new Error('--apply と --preview は同時に指定できません。');
  }
  if (opts.apply && opts.exportJson) {
    throw new Error('--apply と --export-json は同時に指定できません。JSON 出力後に別途 --apply を実行してください。');
  }

  return opts;
}

/**
 * ヘルプメッセージを生成する
 */
export function getHelpText() {
  return `
=== 第4.5世代 お守り名称 一括インポートスクリプト ===

使い方:
  node admin-tools/import-gen4.5-names.js [オプション]

主な実行パターン:
  1) オフライン解析確認（gcloud / Firestore 不要）
     node admin-tools/import-gen4.5-names.js --preview
     node admin-tools/import-gen4.5-names.js --preview --verbose

  2) テキストを JSON に変換・保存（gcloud / Firestore 不要）
     node admin-tools/import-gen4.5-names.js --export-json
     node admin-tools/import-gen4.5-names.js --export-json=import_4.5/gen4.5-names.json

  3) Firestore 差分確認 (DRY-RUN: デフォルト動作、書き込みなし)
     node admin-tools/import-gen4.5-names.js
     node admin-tools/import-gen4.5-names.js --input=import_4.5/gen4.5-names.json

  4) Firestore へ本番反映 (デフォルト名称のみ上書き、手動登録名は保護)
     node admin-tools/import-gen4.5-names.js --apply
     node admin-tools/import-gen4.5-names.js --apply --project=seiun-collection-prd

オプション:
  --input=<path>        入力ファイル (.txt または .json) [既定: ${DEFAULT_INPUT_REL}]
  --config=<path>       レアリティ設定 JSON [既定: ${DEFAULT_CONFIG_REL}]
  --preview             Firestore に接続せず、入力解析結果とレア度境界を確認する
  --verbose             詳細一覧（全件）を表示する
  --export-json[=path]  解析結果を JSON に出力して終了する [既定: ${DEFAULT_EXPORT_REL}]
  --project=<id>        対象の Firebase プロジェクト ID [既定: seiun-collection-prd]
  --apply               実際に Firestore の name フィールドを更新する（未指定時は DRY-RUN）
  -h, --help            このヘルプを表示する
`.trim();
}

/**
 * オフラインプレビュー出力を生成する
 */
export function formatPreviewReport(entries, validatedConfig, options = {}) {
  const lines = [];
  lines.push('\n=== レアリティ別 パース結果サマリー ===');

  const byOrder = new Map(entries.map(e => [e.order, e]));
  for (const range of validatedConfig.ranges) {
    const slice = [];
    for (let ord = range.from; ord <= range.to; ord++) {
      const entry = byOrder.get(ord);
      if (entry) slice.push(entry);
    }
    const first = slice[0];
    const last = slice[slice.length - 1];
    lines.push(
      `  [${range.amulet_kind.padEnd(10)}] #${String(range.from).padStart(3, '0')}〜#${String(range.to).padStart(3, '0')} ` +
        `(${slice.length} 件 / ${slice.length / 2} ペア): ` +
        `先頭="${first?.name ?? '-'}" 〜 末尾="${last?.name ?? '-'}"`
    );
  }
  lines.push(`  合計: ${entries.length} 件 (期待値: ${validatedConfig.expectedTotal} 件)`);

  if (options.verbose) {
    lines.push('\n=== 全エントリ一覧 ===');
    for (const e of entries) {
      lines.push(`  #${String(e.order).padStart(3, '0')} [${e.amulet_kind.padEnd(10)}] ${e.id}: ${e.name}`);
    }
  } else {
    lines.push('\n※ 全 326 件の一覧を見るには `--verbose` を付けて実行してください。');
  }

  return lines.join('\n');
}

/**
 * Firestore 差分レポートを生成する
 */
export function formatDiffReport(diff, totalFirestoreDocs, options = {}) {
  const lines = [];

  if (diff.kindMismatches.length > 0) {
    lines.push('\n⚠️ 警告: Firestore の amulet_kind が設定ファイルと一致しないドキュメントがあります（本スクリプトは name のみ更新します）:');
    for (const m of diff.kindMismatches) {
      lines.push(`  #${String(m.order).padStart(3, '0')} (${m.id}): Firestore=${m.firestoreKind} / 設定=${m.expectedKind}`);
    }
  }

  if (diff.idMismatches.length > 0) {
    lines.push('\n⚠️ 警告: ドキュメント ID が想定形式と異なるドキュメントがあります:');
    for (const m of diff.idMismatches) {
      lines.push(`  #${String(m.order).padStart(3, '0')}: 実際=${m.id} / 想定=${m.expectedId}`);
    }
  }

  if (diff.missingInFirestore.length > 0) {
    lines.push(`\n⚠️ 警告: Firestore 上に見つからない order が ${diff.missingInFirestore.length} 件あります:`);
    for (const m of diff.missingInFirestore.slice(0, 20)) {
      lines.push(`  #${String(m.order).padStart(3, '0')} (${m.id}): 候補="${m.name}"`);
    }
    if (diff.missingInFirestore.length > 20) {
      lines.push(`  ... 他 ${diff.missingInFirestore.length - 20} 件`);
    }
  }

  if (diff.skippedCustom.length > 0) {
    lines.push(`\n=== 保護・スキップ対象（手動登録済みのため上書きしない: ${diff.skippedCustom.length} 件） ===`);
    for (const item of diff.skippedCustom) {
      lines.push(
        `  #${String(item.order).padStart(3, '0')} (${item.id}): 既存="${item.currentName}" / インポート候補="${item.candidateName}"`
      );
    }
  }

  lines.push(`\n=== 更新対象一覧（デフォルト名称を上書き: ${diff.updates.length} 件） ===`);
  if (diff.updates.length === 0) {
    lines.push('✅ 更新対象のデフォルト名称ドキュメントはありません。');
  } else {
    for (const u of diff.updates) {
      lines.push(
        `  #${String(u.order).padStart(3, '0')} [${u.amuletKind.padEnd(10)}] (${u.id}): "${u.oldName}" -> "${u.newName}"`
      );
    }
  }

  if (options.verbose && diff.alreadyMatched.length > 0) {
    lines.push(`\n=== 既に一致済み (${diff.alreadyMatched.length} 件) ===`);
    for (const item of diff.alreadyMatched) {
      lines.push(`  #${String(item.order).padStart(3, '0')} (${item.id}): "${item.name}"`);
    }
  }

  lines.push('\n=== 集計結果 ===');
  lines.push(`Firestore 第4.5世代お守り総数: ${totalFirestoreDocs} 件`);
  lines.push(`更新対象 (デフォルト名称を上書き): ${diff.updates.length} 件`);
  lines.push(`既に一致 (変更なし): ${diff.alreadyMatched.length} 件`);
  lines.push(`手動登録保護 (上書きスキップ): ${diff.skippedCustom.length} 件`);
  if (diff.skippedNoCandidate.length > 0) {
    lines.push(`候補なし (スキップ): ${diff.skippedNoCandidate.length} 件`);
  }
  if (diff.missingInFirestore.length > 0) {
    lines.push(`Firestore 未存在: ${diff.missingInFirestore.length} 件`);
  }

  return lines.join('\n');
}

/**
 * ADC 認証エラーかどうかを簡易判定する
 */
function isAuthCredentialError(error) {
  const msg = String(error?.message || '');
  const code = String(error?.code || '');
  return (
    code === '16' ||
    code === 'UNAUTHENTICATED' ||
    msg.includes('Could not load the default credentials') ||
    msg.includes('Unable to detect a Project Id') ||
    msg.includes('invalid_grant') ||
    msg.includes('invalid_rapt') ||
    msg.includes('Reauthentication') ||
    msg.includes('default credentials')
  );
}

/**
 * firebase-admin を必要時のみ遅延ロードし、ADC で Firestore インスタンスを取得する
 */
function initFirestore(targetProjectId) {
  const requireBase = existsSync(join(REPO_ROOT, 'web/node_modules/firebase-admin'))
    ? new URL('../../web/package.json', import.meta.url)
    : import.meta.url;
  const require = createRequire(requireBase);
  const { initializeApp, getApp } = require('firebase-admin/app');
  const { getFirestore, FieldValue } = require('firebase-admin/firestore');

  const isEmulator =
    Boolean(process.env.FIRESTORE_EMULATOR_HOST) ||
    process.env.PUBLIC_FIREBASE_USE_EMULATOR === 'true';
  const projectId =
    targetProjectId ||
    process.env.PUBLIC_FIREBASE_PROJECT_ID ||
    process.env.FIREBASE_PROJECT_ID ||
    (isEmulator ? 'demo-seiun-collection-app' : 'seiun-collection-prd');

  if (isEmulator) {
    process.env.FIRESTORE_EMULATOR_HOST = process.env.FIRESTORE_EMULATOR_HOST || '127.0.0.1:8080';
    console.log(
      `ローカルエミュレータを使用して接続します (Host: ${process.env.FIRESTORE_EMULATOR_HOST}, Project: ${projectId})`
    );
  } else {
    console.log(`Google Cloud ADC 認証情報を使用して接続します (Project: ${projectId})`);
  }

  let app;
  try {
    app = getApp();
  } catch {
    app = initializeApp({ projectId });
  }

  return { db: getFirestore(app), FieldValue, projectId };
}

/**
 * メイン実行処理
 */
export async function main(argv = process.argv.slice(2)) {
  const opts = parseCliArgs(argv);

  if (opts.help) {
    console.log(getHelpText());
    return;
  }

  const inputPath = opts.inputPath
    ? resolveRepoPath(opts.inputPath, ['.txt', '.json'])
    : resolveRepoPath(DEFAULT_INPUT_REL, ['.txt', '.json'], { baseDir: REPO_ROOT });
  const configPath = opts.configPath
    ? resolveRepoPath(opts.configPath, ['.json'])
    : resolveRepoPath(DEFAULT_CONFIG_REL, ['.json'], { baseDir: REPO_ROOT });

  const modeLabel = opts.exportJson
    ? '【EXPORT-JSON (オフライン JSON 出力)】'
    : opts.preview
      ? '【PREVIEW (オフライン解析確認・DB接続なし)】'
      : opts.apply
        ? '【APPLY (Firestore 本番書き込み)】'
        : '【DRY-RUN (Firestore 差分確認・書き込みなし)】';

  console.log('=== 第4.5世代 お守り名称 一括インポートスクリプト ===');
  console.log(`入力ファイル: ${relative(REPO_ROOT, inputPath)}`);
  console.log(`レアリティ設定: ${relative(REPO_ROOT, configPath)}`);
  console.log(`モード: ${modeLabel}`);

  // 1. レアリティ設定の読み込みと検証
  const rawConfig = readSafeTextFile(configPath);
  const validatedConfig = validateRarityConfig(JSON.parse(rawConfig));

  // 2. 入力ファイル (.txt or .json) の読み込みと解析
  const rawInput = readSafeTextFile(inputPath);
  const inputExt = extname(inputPath).toLowerCase();
  const entries =
    inputExt === '.json'
      ? parseNamesJson(rawInput, validatedConfig)
      : parseNamesText(rawInput, validatedConfig);

  console.log(`入力バリデーション成功: ${entries.length} 件の名称マッピングを構築しました。`);

  // 3. オフライン JSON 出力モード
  if (opts.exportJson) {
    const exportPath = opts.exportJsonPath
      ? resolveRepoPath(opts.exportJsonPath, ['.json'])
      : resolveRepoPath(DEFAULT_EXPORT_REL, ['.json'], { baseDir: REPO_ROOT });

    if (existsSync(exportPath)) {
      const lstat = lstatSync(exportPath);
      if (lstat.isDirectory() || lstat.isSymbolicLink()) {
        throw new Error(`出力先にディレクトリまたはシンボリックリンクは指定できません: ${exportPath}`);
      }
    }

    mkdirSync(dirname(exportPath), { recursive: true });
    const realRoot = realpathSync(REPO_ROOT);
    const realParent = realpathSync(dirname(exportPath));
    if (realParent !== realRoot && !realParent.startsWith(realRoot + sep)) {
      throw new Error(`シンボリックリンクを含め、リポジトリ外への出力は許可されていません: ${exportPath}`);
    }
    const payload = buildExportPayload(entries, validatedConfig, relative(REPO_ROOT, inputPath));
    writeFileSync(exportPath, JSON.stringify(payload, null, 2) + '\n', 'utf8');
    console.log(formatPreviewReport(entries, validatedConfig, { verbose: opts.verbose }));
    console.log(`\n✅ JSON ファイルを出力しました: ${relative(REPO_ROOT, exportPath)}`);
    return;
  }

  // 4. オフラインプレビューモード
  if (opts.preview) {
    console.log(formatPreviewReport(entries, validatedConfig, { verbose: opts.verbose }));
    console.log('\n=== プレビュー完了 ===');
    return;
  }

  // 5. Firestore 接続 & 既存第4.5世代お守りドキュメントの取得
  const { db, FieldValue, projectId } = initFirestore(opts.projectId);
  console.log('\nFirestore から第4.5世代 (generation: 4.5) のお守りドキュメントを取得中...');

  let snapshot;
  try {
    snapshot = await db.collection('items').where('generation', '==', 4.5).get();
  } catch (error) {
    if (isAuthCredentialError(error)) {
      console.error('\n❌ Google Cloud 認証情報 (ADC) の取得または認証に失敗しました。');
      console.error('💡 ヒント: gcloud 設定後に以下を実行してください:');
      console.error('     gcloud auth application-default login');
      console.error(`     gcloud auth application-default set-quota-project ${projectId}`);
      console.error('   ※ 認証なしでのテキスト解析確認は `--preview` または `--export-json` で実行できます。');
    }
    throw error;
  }

  const amuletDocs = [];
  snapshot.forEach(doc => {
    const data = doc.data();
    if (data.type === 'amulet') {
      amuletDocs.push({ id: doc.id, ref: doc.ref, data });
    }
  });
  amuletDocs.sort((a, b) => (a.data.order || 0) - (b.data.order || 0));
  console.log(`Firestore から第4.5世代のお守りドキュメント ${amuletDocs.length} 件を取得しました。`);

  // 6. 差分計算とレポート表示
  const diff = computeNameUpdates(amuletDocs, entries);
  console.log(formatDiffReport(diff, amuletDocs.length, { verbose: opts.verbose }));

  // 7. 反映実行 (DRY-RUN or APPLY)
  if (!opts.apply) {
    console.log('\nℹ️ [DRY-RUN モード] 実際の Firestore 書き込みはスキップされました。');
    console.log('   変更を反映するには `--apply` フラグを付与して実行してください。');
    const projectFlag = opts.projectId ? ` --project=${opts.projectId}` : '';
    const inputFlag = opts.inputPath ? ` --input=${opts.inputPath}` : '';
    console.log(`   例: node admin-tools/import-gen4.5-names.js --apply${inputFlag}${projectFlag}`);
  } else if (diff.updates.length === 0) {
    console.log('\n更新対象ドキュメントが 0 件のため、Firestore 書き込みは行われませんでした。');
  } else {
    console.log(`\nFirestore への部分更新を開始します (対象: ${diff.updates.length} 件, ${BATCH_LIMIT}件チャンク分割)...`);
    const committed = await applyNameUpdates(db, diff.updates, FieldValue);
    console.log(`✅ 第4.5世代お守り名称の更新 (${committed} 件) が正常に完了しました！`);
  }

  console.log('\n=== 処理完了 ===');
}

function isExecutedDirectly() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(__filename);
  } catch {
    return resolve(process.argv[1]) === __filename;
  }
}

if (isExecutedDirectly()) {
  main().catch(error => {
    console.error('エラーが発生しました:', error?.message || error);
    process.exit(1);
  });
}

import { createRequire } from 'module';
import { readFileSync, existsSync, statSync, realpathSync } from 'fs';
import { join, dirname, resolve, sep, relative } from 'path';
import { fileURLToPath } from 'url';
import {
  REPO_ROOT,
  BATCH_LIMIT,
  MAX_INPUT_BYTES,
  resolveRepoPath,
  buildGen45AmuletIds
} from './import-gen4.5-names.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

export const DEFAULT_EFFECT_MARKER = '確認中・検証をお待ちください';
export const EXPECTED_TOTAL = 326;
const DEFAULT_INPUT_REL = 'temp/ocr_results_vertex_hydrogen.json';

/**
 * Firestore 上の effect_text がデフォルト値（未設定・空文字・プレースホルダー）かどうかを判定する
 */
export function isDefaultEffectText(text) {
  if (text === null || text === undefined) {
    return true;
  }
  if (typeof text !== 'string') {
    return false;
  }
  const trimmed = text.trim();
  return trimmed === '' || trimmed.includes(DEFAULT_EFFECT_MARKER);
}

/**
 * サイズ上限・ファイル種別・実パス境界を検証して JSON ファイルを安全に読み込む
 */
function readSafeJsonFile(filePath, repoRoot = REPO_ROOT) {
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
 * OCR 結果 JSON（配列または { items: [...] }）を検証し、order 昇順の正規化エントリ配列を返す
 */
export function loadEffectsJson(rawJson, expectedTotal = EXPECTED_TOTAL) {
  let parsed;
  try {
    parsed = JSON.parse(rawJson);
  } catch (err) {
    throw new Error(`JSON のパースに失敗しました: ${err.message}`);
  }

  const rawItems = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === 'object' && Array.isArray(parsed.items)
      ? parsed.items
      : null;

  if (!rawItems || rawItems.length === 0) {
    throw new Error('JSON 入力は空でない配列または { items: [...] } 形式である必要があります。');
  }

  const seenOrders = new Set();
  const entries = [];

  for (let i = 0; i < rawItems.length; i++) {
    const raw = rawItems[i];
    if (!raw || typeof raw !== 'object') {
      throw new Error(`エントリ [${i}] がオブジェクトではありません。`);
    }

    const order = raw.order;
    if (!Number.isInteger(order) || order < 1 || order > expectedTotal) {
      throw new Error(`エントリ [${i}].order が無効です: ${order} (許容範囲: 1〜${expectedTotal})`);
    }
    if (seenOrders.has(order)) {
      throw new Error(`入力 JSON 内で order #${order} が重複しています。`);
    }
    seenOrders.add(order);

    if (typeof raw.effect_text !== 'string' || raw.effect_text.trim() === '') {
      throw new Error(`エントリ [${i}] (order #${order}) の effect_text が空または文字列ではありません。`);
    }
    const effectText = raw.effect_text.trim();
    if (isDefaultEffectText(effectText)) {
      throw new Error(`エントリ [${i}] (order #${order}) の effect_text がデフォルト文言のままです。`);
    }

    const ids = buildGen45AmuletIds(order);
    entries.push({
      order,
      id: ids.id,
      itemId: ids.itemId,
      expected_name: typeof raw.expected_name === 'string' ? raw.expected_name : '',
      ocr_name: typeof raw.ocr_name === 'string' ? raw.ocr_name : '',
      effect_text: effectText
    });
  }

  entries.sort((a, b) => a.order - b.order);
  return entries;
}

/**
 * Firestore 上の第4.5世代お守りドキュメント群と OCR 候補の差分を計算する
 * - Firestore 上の effect_text がデフォルトであれば上書き対象 (updates)
 * - 既に候補と一致していれば alreadyMatched
 * - デフォルト以外（手動登録済み）かつ候補と異なる場合は保護してスキップ (skippedCustom)
 */
export function computeEffectUpdates(amuletDocs, plannedEntries) {
  const plannedByOrder = new Map();
  for (const entry of plannedEntries) {
    plannedByOrder.set(entry.order, entry);
  }

  const seenFirestoreOrders = new Map();
  const updates = [];
  const alreadyMatched = [];
  const skippedCustom = [];
  const skippedNoCandidate = [];

  for (const doc of amuletDocs) {
    const { id, ref, data } = doc;
    const order = data?.order;

    if (!Number.isInteger(order)) {
      skippedNoCandidate.push({ id, order, currentText: data?.effect_text ?? '' });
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
      skippedNoCandidate.push({ id, order, currentText: data?.effect_text ?? '' });
      continue;
    }

    const currentText = typeof data.effect_text === 'string' ? data.effect_text : '';
    const displayName = data.name || planned.expected_name || `#${order}`;

    if (currentText === planned.effect_text) {
      alreadyMatched.push({
        id,
        order,
        name: displayName,
        effectText: currentText
      });
    } else if (isDefaultEffectText(data.effect_text)) {
      updates.push({
        id,
        order,
        name: displayName,
        ref,
        oldText: data.effect_text ?? '(未設定)',
        newText: planned.effect_text
      });
    } else {
      skippedCustom.push({
        id,
        order,
        name: displayName,
        currentText,
        candidateText: planned.effect_text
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
    missingInFirestore
  };
}

/**
 * Firestore に 400 件チャンク分割で effect_text と updated_at のみを部分更新する（name 等は一切変更しない）
 */
export async function applyEffectUpdates(db, updates, FieldValue, options = {}) {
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
      effect_text: update.newText,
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
    inputPath: null,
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
    } else if (arg.startsWith('--input=')) {
      const value = arg.slice('--input='.length);
      if (value.trim() === '') {
        throw new Error('--input= には入力 JSON ファイルパスを指定してください。');
      }
      opts.inputPath = value;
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

  return opts;
}

export function getHelpText() {
  return `
=== 第4.5世代 お守り効果テキスト (effect_text) 一括インポートスクリプト ===

使い方:
  node temp/import-gen4.5-effects.js [オプション]

主な実行パターン:
  1) オフライン検証確認（Firestore 接続なし）
     node temp/import-gen4.5-effects.js --preview
     node temp/import-gen4.5-effects.js --preview --verbose

  2) Firestore 差分確認 (DRY-RUN: デフォルト動作、書き込みなし)
     node temp/import-gen4.5-effects.js
     node temp/import-gen4.5-effects.js --project=seiun-collection-prd

  3) Firestore へ本番反映 (デフォルト文言のみ上書き、手動登録テキストは保護、name は非変更)
     node temp/import-gen4.5-effects.js --apply
     node temp/import-gen4.5-effects.js --apply --project=seiun-collection-prd

オプション:
  --input=<path>   入力 JSON ファイル [既定: ${DEFAULT_INPUT_REL}]
  --project=<id>   Firebase プロジェクト ID [既定: seiun-collection-prd]
  --preview        Firestore に接続せず JSON 入力内容のみ検証する
  --verbose        詳細一覧（全件）を表示する
  --apply          実際に Firestore の effect_text を更新する（未指定時は DRY-RUN）
  -h, --help       このヘルプを表示する
`.trim();
}

function formatPreviewReport(entries, options = {}) {
  const lines = [];
  lines.push(`\n=== 効果テキスト JSON 検証サマリー (${entries.length} 件) ===`);
  lines.push(`  先頭: #${String(entries[0].order).padStart(3, '0')} (${entries[0].id}) ${entries[0].expected_name}: ${entries[0].effect_text}`);
  const last = entries[entries.length - 1];
  lines.push(`  末尾: #${String(last.order).padStart(3, '0')} (${last.id}) ${last.expected_name}: ${last.effect_text}`);

  if (options.verbose) {
    lines.push('\n=== 全エントリ一覧 ===');
    for (const e of entries) {
      lines.push(`  #${String(e.order).padStart(3, '0')} (${e.id}) ${e.expected_name}: ${e.effect_text}`);
    }
  } else {
    lines.push('\n※ 全件一覧を見るには `--verbose` を付けて実行してください。');
  }
  return lines.join('\n');
}

function formatDiffReport(diff, totalFirestoreDocs, options = {}) {
  const lines = [];

  if (diff.missingInFirestore.length > 0) {
    lines.push(`\n⚠️ 警告: Firestore 上に見つからない order が ${diff.missingInFirestore.length} 件あります:`);
    for (const m of diff.missingInFirestore.slice(0, 20)) {
      lines.push(`  #${String(m.order).padStart(3, '0')} (${m.id}): ${m.expected_name}`);
    }
    if (diff.missingInFirestore.length > 20) {
      lines.push(`  ... 他 ${diff.missingInFirestore.length - 20} 件`);
    }
  }

  if (diff.skippedCustom.length > 0) {
    lines.push(`\n=== 保護・スキップ対象（手動登録済みのため上書きしない: ${diff.skippedCustom.length} 件） ===`);
    for (const item of diff.skippedCustom) {
      lines.push(`  #${String(item.order).padStart(3, '0')} (${item.id}) ${item.name}:`);
      lines.push(`    既存: "${item.currentText}"`);
      lines.push(`    候補: "${item.candidateText}"`);
    }
  }

  lines.push(`\n=== 更新対象一覧（デフォルト文言を上書き: ${diff.updates.length} 件） ===`);
  if (diff.updates.length === 0) {
    lines.push('✅ 更新対象のデフォルト文言ドキュメントはありません。');
  } else {
    for (const u of diff.updates) {
      lines.push(`  #${String(u.order).padStart(3, '0')} (${u.id}) ${u.name}: "${u.newText}"`);
    }
  }

  if (options.verbose && diff.alreadyMatched.length > 0) {
    lines.push(`\n=== 既に一致済み (${diff.alreadyMatched.length} 件) ===`);
    for (const item of diff.alreadyMatched) {
      lines.push(`  #${String(item.order).padStart(3, '0')} (${item.id}) ${item.name}: "${item.effectText}"`);
    }
  }

  lines.push('\n=== 集計結果 ===');
  lines.push(`Firestore 第4.5世代お守り総数: ${totalFirestoreDocs} 件`);
  lines.push(`更新対象 (デフォルト文言を上書き): ${diff.updates.length} 件`);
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

export async function main(argv = process.argv.slice(2)) {
  const opts = parseCliArgs(argv);

  if (opts.help) {
    console.log(getHelpText());
    return;
  }

  const inputPath = opts.inputPath
    ? resolveRepoPath(opts.inputPath, ['.json'])
    : resolveRepoPath(DEFAULT_INPUT_REL, ['.json'], { baseDir: REPO_ROOT });

  const modeLabel = opts.preview
    ? '【PREVIEW (オフライン検証・DB接続なし)】'
    : opts.apply
      ? '【APPLY (Firestore 本番書き込み)】'
      : '【DRY-RUN (Firestore 差分確認・書き込みなし)】';

  console.log('=== 第4.5世代 お守り効果テキスト 一括インポートスクリプト ===');
  console.log(`入力ファイル: ${relative(REPO_ROOT, inputPath)}`);
  console.log(`モード: ${modeLabel}`);

  const rawJson = readSafeJsonFile(inputPath);
  const entries = loadEffectsJson(rawJson);
  console.log(`JSON バリデーション成功: ${entries.length} 件の効果テキストを読み込みました。`);

  if (opts.preview) {
    console.log(formatPreviewReport(entries, { verbose: opts.verbose }));
    console.log('\n=== プレビュー完了 ===');
    return;
  }

  const { db, FieldValue } = initFirestore(opts.projectId);
  console.log('\nFirestore から第4.5世代 (generation: 4.5) のお守りドキュメントを取得中...');
  const snapshot = await db.collection('items').where('generation', '==', 4.5).get();

  const amuletDocs = [];
  snapshot.forEach(doc => {
    const data = doc.data();
    if (data.type === 'amulet') {
      amuletDocs.push({ id: doc.id, ref: doc.ref, data });
    }
  });
  amuletDocs.sort((a, b) => (a.data.order || 0) - (b.data.order || 0));
  console.log(`Firestore から第4.5世代のお守りドキュメント ${amuletDocs.length} 件を取得しました。`);

  const diff = computeEffectUpdates(amuletDocs, entries);
  console.log(formatDiffReport(diff, amuletDocs.length, { verbose: opts.verbose }));

  if (!opts.apply) {
    console.log('\nℹ️ [DRY-RUN モード] 実際の Firestore 書き込みはスキップされました。');
    console.log('   変更を反映するには `--apply` フラグを付与して実行してください。');
    const projectFlag = opts.projectId ? ` --project=${opts.projectId}` : '';
    const inputFlag = opts.inputPath ? ` --input=${opts.inputPath}` : '';
    console.log(`   例: node temp/import-gen4.5-effects.js --apply${inputFlag}${projectFlag}`);
  } else if (diff.updates.length === 0) {
    console.log('\n更新対象ドキュメントが 0 件のため、Firestore 書き込みは行われませんでした。');
  } else {
    console.log(`\nFirestore への部分更新を開始します (対象: ${diff.updates.length} 件, ${BATCH_LIMIT}件チャンク分割)...`);
    const committed = await applyEffectUpdates(db, diff.updates, FieldValue);
    console.log(`✅ 第4.5世代お守り効果テキストの更新 (${committed} 件) が正常に完了しました！`);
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
  main().catch(err => {
    console.error('エラーが発生しました:', err?.message || err);
    process.exit(1);
  });
}

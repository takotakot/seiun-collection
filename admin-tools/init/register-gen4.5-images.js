import { createRequire } from 'module';
import { readdirSync, existsSync, statSync, realpathSync } from 'fs';
import { join, dirname, resolve, sep, relative } from 'path';
import { fileURLToPath } from 'url';
import { REPO_ROOT } from './import-gen4.5-names.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

export const VALID_MODES = new Set(['pool-only', 'link-empty', 'link-all']);
export const BATCH_LIMIT = 400;
const DEFAULT_DIR_REL = 'web/public/images/amulets_4.5';
const DEFAULT_URL_PREFIX = '/images/amulets_4.5';
const EXPECTED_FILE_REGEX = /^amulet_4\.5_(\d{3})\.webp$/;

export function parseCliArgs(argv) {
  const opts = {
    help: false,
    apply: false,
    preview: false,
    force: false,
    mode: 'link-empty',
    dirPath: null,
    urlPrefix: DEFAULT_URL_PREFIX,
    projectId: null
  };

  for (const arg of argv) {
    if (arg === '--help' || arg === '-h') opts.help = true;
    else if (arg === '--apply') opts.apply = true;
    else if (arg === '--preview') opts.preview = true;
    else if (arg === '--force') opts.force = true;
    else if (arg.startsWith('--mode=')) {
      const m = arg.slice('--mode='.length);
      if (!VALID_MODES.has(m)) {
        throw new Error(`--mode が不正です: ${m} (有効値: pool-only, link-empty, link-all)`);
      }
      opts.mode = m;
    } else if (arg.startsWith('--dir=')) {
      const d = arg.slice('--dir='.length);
      if (!d.trim()) throw new Error('--dir= にはディレクトリパスを指定してください。');
      opts.dirPath = d;
    } else if (arg.startsWith('--url-prefix=')) {
      const u = arg.slice('--url-prefix='.length).replace(/\/+$/, '');
      if (!u.startsWith('/')) {
        throw new Error(`--url-prefix は "/" で始まる相対 URL パスを指定してください: ${u}`);
      }
      opts.urlPrefix = u;
    } else if (arg.startsWith('--project=')) {
      const p = arg.slice('--project='.length);
      if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(p)) {
        throw new Error(`--project のプロジェクトIDが不正です: ${p}`);
      }
      opts.projectId = p;
    } else {
      throw new Error(`不明なオプションです: ${arg} (--help で使い方を確認してください)`);
    }
  }

  if (opts.apply && opts.preview) {
    throw new Error('--apply と --preview は同時に指定できません。');
  }

  return opts;
}

export function resolveSafeRepoDir(rawPath) {
  if (typeof rawPath !== 'string' || rawPath.trim() === '' || rawPath.includes('\0')) {
    throw new Error(`無効なディレクトリパスです: ${rawPath}`);
  }
  const repoRoot = resolve(REPO_ROOT);
  const resolved = resolve(repoRoot, rawPath);
  if (resolved !== repoRoot && !resolved.startsWith(repoRoot + sep)) {
    throw new Error(`リポジトリ外のディレクトリは指定できません: ${rawPath}`);
  }
  if (!existsSync(resolved)) {
    throw new Error(`ディレクトリが見つかりません: ${resolved}`);
  }
  const realRoot = realpathSync(repoRoot);
  const realDir = realpathSync(resolved);
  if (realDir !== realRoot && !realDir.startsWith(realRoot + sep)) {
    throw new Error(`シンボリックリンク先がリポジトリ外です: ${rawPath}`);
  }
  if (!statSync(realDir).isDirectory()) {
    throw new Error(`ディレクトリではありません: ${rawPath}`);
  }
  return realDir;
}

export function scanImageManifest(dirPath, urlPrefix = DEFAULT_URL_PREFIX) {
  const files = readdirSync(dirPath)
    .filter(f => /\.webp$/i.test(f) && statSync(join(dirPath, f)).isFile())
    .sort();

  const entries = [];
  const byOddOrder = new Map();

  for (const fileName of files) {
    const m = fileName.match(EXPECTED_FILE_REGEX);
    if (!m) {
      throw new Error(`想定外のファイル名が含まれています: ${fileName} (期待形式: amulet_4.5_001.webp)`);
    }
    const order = parseInt(m[1], 10);
    if (order < 1 || order > 325 || order % 2 === 0) {
      throw new Error(`ファイル名の番号は 1〜325 の奇数である必要があります: ${fileName}`);
    }
    const docId = fileName.replace(/\.webp$/i, '');
    const url = `${urlPrefix}/${fileName}`;
    const entry = {
      id: docId,
      fileName,
      url,
      baseOrder: order,
      pairOrders: [order, order + 1],
      primaryItemDocId: `4.5_amulet_4.5_${String(order).padStart(3, '0')}`
    };
    entries.push(entry);
    byOddOrder.set(order, entry);
  }

  for (let ord = 1; ord <= 325; ord += 2) {
    if (!byOddOrder.has(ord)) {
      throw new Error(`連番画像が不足しています: amulet_4.5_${String(ord).padStart(3, '0')}.webp`);
    }
  }

  return entries;
}

export function computeImagePlan(manifest, existingPoolDocs, amuletDocs, mode, force = false) {
  const manifestByPairOrder = new Map();
  for (const entry of manifest) {
    manifestByPairOrder.set(entry.baseOrder, entry);
    manifestByPairOrder.set(entry.baseOrder + 1, entry);
  }

  const itemUpdates = [];
  const itemAlreadyMatched = [];
  const itemProtected = [];
  const linkedPoolIds = new Set();

  if (mode !== 'pool-only') {
    for (const doc of amuletDocs) {
      const order = doc.data?.order;
      const entry = manifestByPairOrder.get(order);
      if (!entry) continue;

      const currentUrl = typeof doc.data?.image_url === 'string' ? doc.data.image_url.trim() : '';
      if (currentUrl === entry.url) {
        itemAlreadyMatched.push({ id: doc.id, order, name: doc.data?.name || '', url: currentUrl });
        linkedPoolIds.add(entry.id);
      } else if (currentUrl === '' || mode === 'link-all') {
        itemUpdates.push({
          id: doc.id,
          order,
          name: doc.data?.name || '',
          ref: doc.ref,
          oldUrl: currentUrl || '(未設定)',
          newUrl: entry.url,
          poolId: entry.id
        });
        linkedPoolIds.add(entry.id);
      } else {
        itemProtected.push({
          id: doc.id,
          order,
          name: doc.data?.name || '',
          currentUrl,
          candidateUrl: entry.url
        });
      }
    }
  }

  const poolWrites = [];
  const poolSkipped = [];

  for (const entry of manifest) {
    const existing = existingPoolDocs.get(entry.id);
    const shouldBeLinked = mode !== 'pool-only' && linkedPoolIds.has(entry.id);
    const desiredIsLinked = shouldBeLinked ? true : Boolean(existing?.data?.is_linked);
    const desiredTargetId = shouldBeLinked
      ? entry.primaryItemDocId
      : (existing?.data?.target_item_id ?? null);

    if (!existing) {
      poolWrites.push({
        kind: 'create',
        id: entry.id,
        fileName: entry.fileName,
        url: entry.url,
        is_linked: shouldBeLinked,
        target_item_id: shouldBeLinked ? entry.primaryItemDocId : null
      });
    } else {
      const curUrl = existing.data?.url || '';
      const curLinked = Boolean(existing.data?.is_linked);
      const curTarget = existing.data?.target_item_id ?? null;

      if (curUrl !== entry.url && !force && mode !== 'link-all') {
        poolSkipped.push({ id: entry.id, reason: `既存URL保護 (${curUrl})` });
      } else if (
        curUrl !== entry.url ||
        curLinked !== desiredIsLinked ||
        curTarget !== desiredTargetId
      ) {
        poolWrites.push({
          kind: 'update',
          id: entry.id,
          fileName: entry.fileName,
          url: entry.url,
          is_linked: desiredIsLinked,
          target_item_id: desiredTargetId
        });
      } else {
        poolSkipped.push({ id: entry.id, reason: '既に一致' });
      }
    }
  }

  return {
    poolWrites,
    poolSkipped,
    itemUpdates,
    itemAlreadyMatched,
    itemProtected
  };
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
    console.log(`ローカルエミュレータを使用します (Host: ${process.env.FIRESTORE_EMULATOR_HOST}, Project: ${projectId})`);
  } else {
    console.log(`Google Cloud ADC 認証情報を使用します (Project: ${projectId})`);
  }

  let app;
  try {
    app = getApp();
  } catch {
    app = initializeApp({ projectId });
  }
  return { db: getFirestore(app), FieldValue, projectId };
}

export function getHelpText() {
  return `
=== 第4.5世代 お守り画像 (Hosting配置) Firestore 登録スクリプト ===

使い方:
  node temp/register-gen4.5-images.js [オプション]

モード (--mode):
  link-empty  [推奨・既定] image_pool 全163件を登録し、items の image_url が空の枠のみ自動紐づけ（手動登録済み画像は保護）
  pool-only   image_pool 全163件のみ登録し、items は変更しない（Web UI から手動紐づけしたい場合）
  link-all    image_pool 全163件を登録し、第4.5世代お守り全326枠の image_url を Hosting パスで上書き

主な実行例:
  # オフライン確認 (Firestore 接続なし)
  node temp/register-gen4.5-images.js --preview

  # DRY-RUN (Firestore と突き合わせ、書き込みなし)
  node temp/register-gen4.5-images.js --mode=link-empty
  node temp/register-gen4.5-images.js --mode=pool-only

  # 本番反映
  node temp/register-gen4.5-images.js --mode=link-empty --apply

オプション:
  --mode=<mode>         pool-only | link-empty | link-all [既定: link-empty]
  --dir=<path>          画像ディレクトリ [既定: ${DEFAULT_DIR_REL}]
  --url-prefix=<path>   image_url に記録するパス接頭辞 [既定: ${DEFAULT_URL_PREFIX}]
  --project=<id>        Firebase プロジェクト ID [既定: seiun-collection-prd]
  --force               既存の image_pool エントリ URL が異なる場合も上書き
  --preview             Firestore へ接続せず画像マニフェストのみ検証
  --apply               Firestore に実際に書き込む（未指定時は DRY-RUN）
  -h, --help            このヘルプを表示
`.trim();
}

export async function main(argv = process.argv.slice(2)) {
  const opts = parseCliArgs(argv);
  if (opts.help) {
    console.log(getHelpText());
    return;
  }

  const imageDir = resolveSafeRepoDir(opts.dirPath || DEFAULT_DIR_REL);
  const manifest = scanImageManifest(imageDir, opts.urlPrefix);

  console.log('=== 第4.5世代 お守り画像 Firestore 登録スクリプト ===');
  console.log(`画像ディレクトリ: ${relative(REPO_ROOT, imageDir)} (${manifest.length} 件)`);
  console.log(`URL 接頭辞: ${opts.urlPrefix}`);
  console.log(`処理モード: ${opts.mode}`);
  console.log(`実行モード: ${opts.preview ? '【PREVIEW (オフライン検証)】' : opts.apply ? '【APPLY (本番書き込み)】' : '【DRY-RUN (書き込みなし)】'}`);

  if (opts.preview) {
    console.log(`先頭: ${manifest[0].id} -> ${manifest[0].url} (対象: #001, #002)`);
    console.log(`末尾: ${manifest[manifest.length - 1].id} -> ${manifest[manifest.length - 1].url} (対象: #325, #326)`);
    console.log('✅ 全 163 ファイルの連番整合性を確認しました。');
    return;
  }

  const { db, FieldValue } = initFirestore(opts.projectId);
  console.log('\nFirestore から image_pool と 第4.5世代 items を取得中...');

  const [poolSnap, itemsSnap] = await Promise.all([
    db.collection('image_pool').get(),
    db.collection('items').where('generation', '==', 4.5).get()
  ]);

  const existingPoolDocs = new Map();
  poolSnap.forEach(doc => existingPoolDocs.set(doc.id, { ref: doc.ref, data: doc.data() }));

  const amuletDocs = [];
  itemsSnap.forEach(doc => {
    const data = doc.data();
    if (data.type === 'amulet') {
      amuletDocs.push({ id: doc.id, ref: doc.ref, data });
    }
  });
  amuletDocs.sort((a, b) => (a.data.order || 0) - (b.data.order || 0));

  console.log(`取得完了: image_pool ${existingPoolDocs.size} 件, 第4.5世代お守り ${amuletDocs.length} 件`);

  const plan = computeImagePlan(manifest, existingPoolDocs, amuletDocs, opts.mode, opts.force);

  console.log('\n=== 差分サマリー ===');
  console.log(`image_pool 書込予定: ${plan.poolWrites.length} 件 (スキップ: ${plan.poolSkipped.length} 件)`);
  if (opts.mode !== 'pool-only') {
    console.log(`items 画像紐づけ予定: ${plan.itemUpdates.length} 件`);
    console.log(`items 既に一致: ${plan.itemAlreadyMatched.length} 件`);
    console.log(`items 既存画像保護 (スキップ): ${plan.itemProtected.length} 件`);
  }

  if (plan.itemProtected.length > 0) {
    console.log('\n--- 既存画像保護（スキップ）一覧 ---');
    for (const p of plan.itemProtected.slice(0, 20)) {
      console.log(`  #${String(p.order).padStart(3, '0')} ${p.name} (${p.id}): 既存="${p.currentUrl}"`);
    }
    if (plan.itemProtected.length > 20) {
      console.log(`  ... 他 ${plan.itemProtected.length - 20} 件`);
    }
  }

  if (!opts.apply) {
    console.log('\nℹ️ [DRY-RUN モード] 書き込みはスキップされました。反映するには `--apply` を付与してください。');
    return;
  }

  const totalOps = plan.poolWrites.length + plan.itemUpdates.length;
  if (totalOps === 0) {
    console.log('\n更新対象が 0 件のため、書き込みは行いませんでした。');
    return;
  }

  console.log(`\nFirestore 書き込み開始 (合計 ${totalOps} オペレーション, ${BATCH_LIMIT}件チャンク分割)...`);
  let batch = db.batch();
  let opCount = 0;
  let committed = 0;

  async function flushIfFull() {
    if (opCount >= BATCH_LIMIT) {
      await batch.commit();
      committed += opCount;
      console.log(`バッチコミット完了 (${committed} / ${totalOps} 件)`);
      batch = db.batch();
      opCount = 0;
    }
  }

  for (const pw of plan.poolWrites) {
    const ref = db.collection('image_pool').doc(pw.id);
    const payload = {
      id: pw.id,
      fileName: pw.fileName,
      url: pw.url,
      is_linked: pw.is_linked,
      target_item_id: pw.target_item_id,
      updated_at: FieldValue.serverTimestamp()
    };
    if (pw.kind === 'create') {
      payload.uploaded_at = FieldValue.serverTimestamp();
    }
    batch.set(ref, payload, { merge: true });
    opCount++;
    await flushIfFull();
  }

  for (const iu of plan.itemUpdates) {
    batch.update(iu.ref, {
      image_url: iu.newUrl,
      updated_at: FieldValue.serverTimestamp()
    });
    opCount++;
    await flushIfFull();
  }

  if (opCount > 0) {
    await batch.commit();
    committed += opCount;
    console.log(`最終バッチコミット完了 (${committed} / ${totalOps} 件)`);
  }

  console.log(`✅ Firestore 登録・更新 (${committed} 件) が正常に完了しました！`);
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
    console.error('エラー:', err?.message || err);
    process.exit(1);
  });
}

import { createHash } from 'crypto';
import { createRequire } from 'module';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync
} from 'fs';
import { dirname, isAbsolute, join, resolve, sep } from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
export const REPO_ROOT = resolve(dirname(__filename), '..');

export const ASSET_TARGETS = Object.freeze({
  'amulets_4.5': Object.freeze({
    name: 'amulets_4.5',
    localRelDir: 'web/public/images/amulets_4.5',
    remotePrefix: 'deploy-assets/amulets_4.5',
    fileNamePattern: /^amulet_4\.5_\d{3}\.webp$/,
    contentType: 'image/webp'
  })
});

export const DEFAULT_TARGETS = Object.freeze(['amulets_4.5']);

// 隠し機能フラグ（既定 OFF）: download --clean によるローカル余剰ファイル削除を無効化している。
// 意図せずローカルファイルを削除しないよう、通常は OFF のまま動作しないようにしてある。
export const ENABLE_DOWNLOAD_CLEAN = false;

// 隠し機能フラグ（既定 OFF）: upload --prune による GCS 側オブジェクト削除を無効化している。
// 意図せず GCS 上のファイルを削除しないよう、通常は OFF のまま動作しないようにしてある。
export const ENABLE_UPLOAD_PRUNE = false;

const BUCKET_NAME_RE = /^[a-z0-9][a-z0-9._-]{1,220}[a-z0-9]$/;
const PROJECT_ID_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;
const DEFAULT_CONCURRENCY = 8;

/**
 * CLI 引数を解析する
 */
export function parseCliArgs(
  argv,
  { enableDownloadClean = ENABLE_DOWNLOAD_CLEAN, enableUploadPrune = ENABLE_UPLOAD_PRUNE } = {}
) {
  const opts = {
    command: null,
    help: false,
    apply: false,
    prune: false,
    force: false,
    clean: false,
    targets: [...DEFAULT_TARGETS],
    bucket: null,
    projectId: null
  };

  for (const arg of argv) {
    if (arg === '--help' || arg === '-h') {
      opts.help = true;
    } else if (arg === 'upload' || arg === 'download') {
      if (opts.command) {
        throw new Error(`サブコマンドは 1 つだけ指定してください: "${opts.command}" と "${arg}"`);
      }
      opts.command = arg;
    } else if (arg === '--apply') {
      opts.apply = true;
    } else if (arg === '--prune') {
      opts.prune = true;
    } else if (arg === '--force') {
      opts.force = true;
    } else if (arg === '--clean') {
      opts.clean = true;
    } else if (arg.startsWith('--target=')) {
      const names = arg
        .slice('--target='.length)
        .split(',')
        .map(s => s.trim())
        .filter(Boolean);
      if (names.length === 0) {
        throw new Error('--target に空の値は指定できません。');
      }
      const unique = [];
      const seen = new Set();
      for (const name of names) {
        if (!Object.prototype.hasOwnProperty.call(ASSET_TARGETS, name)) {
          throw new Error(
            `未知の --target です: "${name}" (利用可能: ${Object.keys(ASSET_TARGETS).join(', ')})`
          );
        }
        if (!seen.has(name)) {
          seen.add(name);
          unique.push(name);
        }
      }
      opts.targets = unique;
    } else if (arg.startsWith('--bucket=')) {
      const b = arg.slice('--bucket='.length).trim();
      if (!BUCKET_NAME_RE.test(b)) {
        throw new Error(`--bucket のバケット名が不正です: "${b}"`);
      }
      opts.bucket = b;
    } else if (arg.startsWith('--project=')) {
      const p = arg.slice('--project='.length).trim();
      if (!PROJECT_ID_RE.test(p)) {
        throw new Error(`--project のプロジェクトIDが不正です: "${p}"`);
      }
      opts.projectId = p;
    } else {
      throw new Error(`不明な引数です: "${arg}" (--help で使い方を確認してください)`);
    }
  }

  if (opts.help) return opts;

  if (!opts.command) {
    throw new Error('サブコマンド (upload / download) を指定してください。');
  }

  if (opts.command !== 'upload') {
    if (opts.apply) throw new Error('--apply は download では使用できません（upload 専用）。');
    if (opts.prune) throw new Error('--prune は download では使用できません（upload 専用）。');
  }

  if (opts.command !== 'download' && opts.clean) {
    throw new Error('--clean は upload では使用できません（download 専用）。');
  }

  // 隠し機能フラグ OFF のため、通常運用では --clean を受け付けない（誤削除防止）
  if (opts.clean && !enableDownloadClean) {
    throw new Error(
      '--clean は現在隠し機能フラグ (ENABLE_DOWNLOAD_CLEAN=false) により無効化されています。'
    );
  }

  // 隠し機能フラグ OFF のため、通常運用では --prune を受け付けない（誤削除防止）
  if (opts.prune && !enableUploadPrune) {
    throw new Error(
      '--prune は現在隠し機能フラグ (ENABLE_UPLOAD_PRUNE=false) により無効化されています。'
    );
  }

  return opts;
}

/**
 * .env 形式のテキストから指定キー（優先順）の値を安全に抽出する
 */
export function parseEnvValue(content, keyNames) {
  const keys = Array.isArray(keyNames) ? keyNames : [keyNames];
  const parsed = new Map();

  for (const rawLine of String(content).split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;

    const line = trimmed.startsWith('export ') ? trimmed.slice('export '.length).trim() : trimmed;
    const eqIdx = line.indexOf('=');
    if (eqIdx <= 0) continue;

    const key = line.slice(0, eqIdx).trim();
    if (!keys.includes(key)) continue;

    let val = line.slice(eqIdx + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"') && val.length >= 2) ||
      (val.startsWith("'") && val.endsWith("'") && val.length >= 2)
    ) {
      val = val.slice(1, -1);
    } else {
      const commentIdx = val.indexOf(' #');
      if (commentIdx >= 0) {
        val = val.slice(0, commentIdx).trim();
      }
    }

    if (val) parsed.set(key, val);
  }

  for (const key of keys) {
    if (parsed.has(key)) return parsed.get(key);
  }
  return null;
}

/**
 * Storage バケット名を解決する（ハードコードや .appspot.com フォールバックなし）
 */
export function resolveStorageBucket({
  cliBucket = null,
  env = process.env,
  envFilePath = join(REPO_ROOT, 'web/.env')
} = {}) {
  let resolved =
    (typeof cliBucket === 'string' && cliBucket.trim()) ||
    (typeof env?.FIREBASE_STORAGE_BUCKET === 'string' && env.FIREBASE_STORAGE_BUCKET.trim()) ||
    (typeof env?.PUBLIC_FIREBASE_STORAGE_BUCKET === 'string' &&
      env.PUBLIC_FIREBASE_STORAGE_BUCKET.trim()) ||
    null;

  if (!resolved && envFilePath && existsSync(envFilePath)) {
    resolved = parseEnvValue(readFileSync(envFilePath, 'utf8'), [
      'FIREBASE_STORAGE_BUCKET',
      'PUBLIC_FIREBASE_STORAGE_BUCKET'
    ]);
  }

  if (!resolved) {
    throw new Error(
      'Storage バケット名が解決できません。--bucket=<name>、FIREBASE_STORAGE_BUCKET、PUBLIC_FIREBASE_STORAGE_BUCKET、または web/.env を設定してください。'
    );
  }

  if (!BUCKET_NAME_RE.test(resolved)) {
    throw new Error(`解決された Storage バケット名が不正です: "${resolved}"`);
  }

  return resolved;
}

function isInsideRepo(realRepoRoot, targetRealPath) {
  return targetRealPath.startsWith(realRepoRoot + sep);
}

/**
 * リポジトリ境界内のディレクトリを安全に解決する（シンボリックリンク脱出を拒否）
 */
export function resolveSafeRepoDir(repoRoot, relDir, { createIfMissing = false } = {}) {
  if (!relDir || typeof relDir !== 'string' || relDir.includes('\0') || isAbsolute(relDir)) {
    throw new Error(`不正なリポジトリ相対パスです: "${relDir}"`);
  }

  const realRepoRoot = realpathSync(repoRoot);
  const candidate = resolve(realRepoRoot, relDir);

  if (candidate === realRepoRoot || !candidate.startsWith(realRepoRoot + sep)) {
    throw new Error(`リポジトリ外のパスは許可されていません: "${relDir}"`);
  }

  if (existsSync(candidate)) {
    const realCandidate = realpathSync(candidate);
    if (!isInsideRepo(realRepoRoot, realCandidate)) {
      throw new Error(`シンボリックリンクによりリポジトリ外を参照しています: "${relDir}"`);
    }
    if (!statSync(realCandidate).isDirectory()) {
      throw new Error(`ディレクトリではありません: "${relDir}"`);
    }
    return realCandidate;
  }

  if (!createIfMissing) {
    throw new Error(`対象ディレクトリが存在しません: "${candidate}"`);
  }

  let ancestor = dirname(candidate);
  while (ancestor !== realRepoRoot && !existsSync(ancestor)) {
    const next = dirname(ancestor);
    if (next === ancestor) break;
    ancestor = next;
  }
  const realAncestor = realpathSync(ancestor);
  if (realAncestor !== realRepoRoot && !isInsideRepo(realRepoRoot, realAncestor)) {
    throw new Error(`親ディレクトリがリポジトリ外を参照しています: "${relDir}"`);
  }

  mkdirSync(candidate, { recursive: true });
  const realCreated = realpathSync(candidate);
  if (!isInsideRepo(realRepoRoot, realCreated)) {
    throw new Error(`作成先ディレクトリがリポジトリ外を参照しています: "${relDir}"`);
  }
  return realCreated;
}

export function md5Base64(buf) {
  return createHash('md5').update(buf).digest('base64');
}

function assertSafeFileName(fileName, target) {
  if (
    typeof fileName !== 'string' ||
    !fileName ||
    fileName.includes('/') ||
    fileName.includes('\\') ||
    fileName.includes('..') ||
    fileName.includes('\0')
  ) {
    throw new Error(`不正なファイル名です (${target.name}): "${fileName}"`);
  }
}

function assertValidFileName(fileName, target) {
  assertSafeFileName(fileName, target);
  if (!target.fileNamePattern.test(fileName)) {
    throw new Error(`不正または対象外のファイル名です (${target.name}): "${fileName}"`);
  }
}

async function runWithConcurrency(items, concurrency, worker) {
  if (items.length === 0) return [];
  const results = new Array(items.length);
  let cursor = 0;

  async function next() {
    while (true) {
      const idx = cursor++;
      if (idx >= items.length) return;
      results[idx] = await worker(items[idx], idx);
    }
  }

  await Promise.all(
    Array.from({ length: Math.min(concurrency, items.length) }, () => next())
  );
  return results;
}

/**
 * ADC 認証を用いて本番 GCS バケットクライアントを生成する（エミュレータ時は Fail-closed）
 */
export function createGcsBucketClient({ bucketName, projectId }) {
  if (
    process.env.FIRESTORE_EMULATOR_HOST ||
    process.env.FIREBASE_STORAGE_EMULATOR_HOST ||
    process.env.PUBLIC_FIREBASE_USE_EMULATOR === 'true'
  ) {
    throw new Error(
      'エミュレータ環境変数 (FIRESTORE_EMULATOR_HOST / FIREBASE_STORAGE_EMULATOR_HOST / PUBLIC_FIREBASE_USE_EMULATOR) が有効なため中断しました。環境変数を解除してから再実行してください。'
    );
  }

  const requireBase = existsSync(join(REPO_ROOT, 'web/node_modules/firebase-admin'))
    ? new URL('../web/package.json', import.meta.url)
    : import.meta.url;
  const require = createRequire(requireBase);
  const { getApps, initializeApp } = require('firebase-admin/app');
  const { getStorage } = require('firebase-admin/storage');

  const appName = `deploy-assets-${projectId}`;
  const existing = getApps().find(a => a.name === appName);
  const app = existing || initializeApp({ projectId, storageBucket: bucketName }, appName);
  const bucket = getStorage(app).bucket(bucketName);

  return {
    async listObjects(prefix) {
      const [files] = await bucket.getFiles({ prefix });
      return files.map(f => ({
        name: f.name,
        size: Number(f.metadata?.size || 0),
        md5Hash: f.metadata?.md5Hash || null
      }));
    },
    async downloadBuffer(remotePath) {
      const [buf] = await bucket.file(remotePath).download();
      return buf;
    },
    async uploadBuffer(remotePath, buf, contentType) {
      await bucket.file(remotePath).save(buf, {
        resumable: false,
        metadata: { contentType }
      });
    },
    async deleteObject(remotePath) {
      await bucket.file(remotePath).delete({ ignoreNotFound: true });
    }
  };
}

/**
 * ローカルアセットを GCS へ差分アップロードする（既定は DRY-RUN）
 */
export async function syncUpload({
  target,
  repoRoot = REPO_ROOT,
  bucketClient,
  apply = false,
  prune = false,
  force = false,
  concurrency = DEFAULT_CONCURRENCY,
  enableUploadPrune = ENABLE_UPLOAD_PRUNE
}) {
  const localDir = resolveSafeRepoDir(repoRoot, target.localRelDir, { createIfMissing: false });
  const localFiles = [];
  let totalBytes = 0;

  for (const dirent of readdirSync(localDir, { withFileTypes: true })) {
    if (!dirent.isFile()) {
      throw new Error(`対象ディレクトリに通常ファイル以外が含まれています: ${dirent.name}`);
    }
    assertValidFileName(dirent.name, target);
    const fullPath = join(localDir, dirent.name);
    const buf = readFileSync(fullPath);
    if (buf.length === 0) {
      throw new Error(`0 バイトのファイルは許可されていません: ${dirent.name}`);
    }
    localFiles.push({
      fileName: dirent.name,
      fullPath,
      size: buf.length,
      md5Hash: md5Base64(buf)
    });
    totalBytes += buf.length;
  }

  if (localFiles.length === 0) {
    throw new Error(`対象ディレクトリにファイルが 0 件です: ${localDir}`);
  }
  localFiles.sort((a, b) => a.fileName.localeCompare(b.fileName));

  const prefix = `${target.remotePrefix}/`;
  const remoteObjects = (await bucketClient.listObjects(prefix)).filter(
    obj => !obj.name.endsWith('/')
  );
  const remoteByName = new Map();
  for (const obj of remoteObjects) {
    const relName = obj.name.startsWith(prefix) ? obj.name.slice(prefix.length) : obj.name;
    remoteByName.set(relName, obj);
  }

  const toUpload = [];
  const unchanged = [];
  const localNameSet = new Set();

  for (const file of localFiles) {
    localNameSet.add(file.fileName);
    const remote = remoteByName.get(file.fileName);
    if (!force && remote && remote.md5Hash && remote.md5Hash === file.md5Hash) {
      unchanged.push(file);
    } else {
      toUpload.push(file);
    }
  }

  const toPrune = remoteObjects
    .filter(obj => {
      const relName = obj.name.startsWith(prefix) ? obj.name.slice(prefix.length) : obj.name;
      return !localNameSet.has(relName);
    })
    .map(obj => obj.name)
    .sort();

  if (!apply) {
    return {
      mode: 'dry-run',
      target: target.name,
      localDir,
      totalCount: localFiles.length,
      totalBytes,
      toUpload,
      unchanged,
      toPrune,
      uploadedCount: 0,
      prunedCount: 0
    };
  }

  await runWithConcurrency(toUpload, concurrency, async file => {
    const buf = readFileSync(file.fullPath);
    await bucketClient.uploadBuffer(`${prefix}${file.fileName}`, buf, target.contentType);
  });

  let prunedCount = 0;
  // 隠し機能フラグ（ENABLE_UPLOAD_PRUNE）が OFF のため、この削除分岐は通常実行されないようにしてある
  if (enableUploadPrune && prune && toPrune.length > 0) {
    await runWithConcurrency(toPrune, concurrency, async remotePath => {
      await bucketClient.deleteObject(remotePath);
    });
    prunedCount = toPrune.length;
  }

  return {
    mode: 'apply',
    target: target.name,
    localDir,
    totalCount: localFiles.length,
    totalBytes,
    toUpload,
    unchanged,
    toPrune,
    uploadedCount: toUpload.length,
    prunedCount
  };
}

/**
 * GCS からローカルへ差分ダウンロードする（失敗時は即中断・未完成ファイルを残さない）
 */
export async function syncDownload({
  target,
  repoRoot = REPO_ROOT,
  bucketClient,
  clean = false,
  force = false,
  concurrency = DEFAULT_CONCURRENCY,
  enableDownloadClean = ENABLE_DOWNLOAD_CLEAN
}) {
  const prefix = `${target.remotePrefix}/`;
  const remoteObjects = (await bucketClient.listObjects(prefix)).filter(
    obj => !obj.name.endsWith('/')
  );

  const remoteFiles = [];
  const skippedNonTarget = [];

  for (const obj of remoteObjects) {
    const fileName = obj.name.startsWith(prefix) ? obj.name.slice(prefix.length) : obj.name;
    assertSafeFileName(fileName, target);
    if (!target.fileNamePattern.test(fileName)) {
      skippedNonTarget.push(fileName);
      continue;
    }
    remoteFiles.push({
      fileName,
      remotePath: obj.name,
      size: obj.size || 0,
      md5Hash: obj.md5Hash || null
    });
  }

  if (remoteFiles.length === 0) {
    throw new Error(
      `GCS 上に対象ファイルが 0 件です: ${prefix} (先に upload --apply を実行してください)`
    );
  }
  remoteFiles.sort((a, b) => a.fileName.localeCompare(b.fileName));
  skippedNonTarget.sort();

  const localDir = resolveSafeRepoDir(repoRoot, target.localRelDir, { createIfMissing: true });
  const toDownload = [];
  const unchanged = [];

  for (const remote of remoteFiles) {
    const filePath = join(localDir, remote.fileName);
    if (!force && existsSync(filePath) && remote.md5Hash) {
      const localBuf = readFileSync(filePath);
      const sizeMatches = !remote.size || localBuf.length === remote.size;
      if (sizeMatches && md5Base64(localBuf) === remote.md5Hash) {
        unchanged.push(remote);
        continue;
      }
    }
    toDownload.push(remote);
  }

  await runWithConcurrency(toDownload, concurrency, async (remote, idx) => {
    const filePath = join(localDir, remote.fileName);
    const tmpPath = join(localDir, `${remote.fileName}.tmp.${process.pid}.${idx}`);
    try {
      const buf = await bucketClient.downloadBuffer(remote.remotePath);
      if (!buf || buf.length === 0) {
        throw new Error(`ダウンロード結果が空です: ${remote.remotePath}`);
      }
      writeFileSync(tmpPath, buf);
      renameSync(tmpPath, filePath);
    } catch (err) {
      try {
        if (existsSync(tmpPath)) unlinkSync(tmpPath);
      } catch {
        // cleanup best-effort
      }
      throw err;
    }
  });

  const removedExtra = [];
  // 隠し機能フラグ（ENABLE_DOWNLOAD_CLEAN）が OFF のため、この削除分岐は通常実行されないようにしてある
  if (enableDownloadClean && clean) {
    const expectedNames = new Set(remoteFiles.map(f => f.fileName));
    for (const dirent of readdirSync(localDir, { withFileTypes: true })) {
      if (!expectedNames.has(dirent.name) && dirent.isFile()) {
        unlinkSync(join(localDir, dirent.name));
        removedExtra.push(dirent.name);
      }
    }
    removedExtra.sort();
  }

  return {
    target: target.name,
    localDir,
    totalCount: remoteFiles.length,
    downloadedCount: toDownload.length,
    unchangedCount: unchanged.length,
    removedExtra,
    skippedNonTarget
  };
}

export function getHelpText() {
  return `
=== デプロイ用アセット同期スクリプト (Node + Google Cloud ADC) ===

対象ターゲット (--target):
  amulets_4.5  [既定] web/public/images/amulets_4.5 <-> gs://<bucket>/deploy-assets/amulets_4.5

使い方:
  # 1. アップロード DRY-RUN (差分確認のみ・書き込みなし)
  node admin-tools/sync-deploy-assets.js upload

  # 2. GCS へアップロード (新規・変更分のみ)
  node admin-tools/sync-deploy-assets.js upload --apply

  # 3. GCS からダウンロード
  node admin-tools/sync-deploy-assets.js download

オプション:
  --target=<name[,name2]>  同期対象ターゲット [既定: ${DEFAULT_TARGETS.join(',')}]
  --bucket=<name>          Storage バケット名 [未指定時は環境変数 / web/.env から解決]
  --project=<id>           Firebase プロジェクト ID [既定: seiun-collection-prd]
  --apply                  [upload] 実際に GCS へ書き込む (未指定時は DRY-RUN)
  --force                  [upload/download] 差分判定を無視して全件再転送
  -h, --help               このヘルプを表示
`.trim();
}

export async function main(argv = process.argv.slice(2)) {
  const opts = parseCliArgs(argv);
  if (opts.help) {
    console.log(getHelpText());
    return;
  }

  const projectId =
    opts.projectId ||
    process.env.PUBLIC_FIREBASE_PROJECT_ID ||
    process.env.FIREBASE_PROJECT_ID ||
    'seiun-collection-prd';
  const bucketName = resolveStorageBucket({ cliBucket: opts.bucket });
  const bucketClient = createGcsBucketClient({ bucketName, projectId });

  console.log(`=== デプロイ用アセット同期 (${opts.command}) ===`);
  console.log(`Project: ${projectId} | Bucket: ${bucketName} | Targets: ${opts.targets.join(', ')}`);

  for (const targetName of opts.targets) {
    const target = ASSET_TARGETS[targetName];
    if (opts.command === 'upload') {
      const res = await syncUpload({
        target,
        repoRoot: REPO_ROOT,
        bucketClient,
        apply: opts.apply,
        prune: opts.prune,
        force: opts.force
      });
      console.log(
        `[${res.target}] mode=${res.mode} total=${res.totalCount}件 (${res.totalBytes} B) ` +
          `upload=${res.toUpload.length}件 skip=${res.unchanged.length}件 prune候補=${res.toPrune.length}件`
      );
      if (!opts.apply) {
        console.log('ℹ️ [DRY-RUN] GCS への書き込みは行っていません。反映するには `--apply` を付けてください。');
      } else {
        console.log(
          `✅ [${res.target}] アップロード完了: uploaded=${res.uploadedCount}件, pruned=${res.prunedCount}件`
        );
      }
    } else if (opts.command === 'download') {
      const res = await syncDownload({
        target,
        repoRoot: REPO_ROOT,
        bucketClient,
        clean: opts.clean,
        force: opts.force
      });
      if (res.skippedNonTarget.length > 0) {
        console.warn(
          `⚠️ [${res.target}] 対象外オブジェクトをスキップしました: ${res.skippedNonTarget.join(', ')}`
        );
      }
      console.log(
        `✅ [${res.target}] 同期完了: total=${res.totalCount}件 ` +
          `downloaded=${res.downloadedCount}件 skip=${res.unchangedCount}件 removedExtra=${res.removedExtra.length}件`
      );
    }
  }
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
    console.error('❌ エラー:', err?.message || err);
    process.exit(1);
  });
}

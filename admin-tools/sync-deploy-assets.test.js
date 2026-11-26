import test from 'node:test';
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readdirSync,
  rmSync,
  writeFileSync
} from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  ENABLE_DOWNLOAD_CLEAN,
  ENABLE_UPLOAD_PRUNE,
  md5Base64,
  parseCliArgs,
  parseEnvValue,
  resolveSafeRepoDir,
  resolveStorageBucket,
  syncDownload,
  syncUpload
} from './sync-deploy-assets.js';

function createTempTestTarget() {
  const repoRoot = mkdtempSync(join(tmpdir(), 'seiun-sync-test-'));
  const target = {
    name: 'amulets_4.5',
    localRelDir: 'web/public/images/amulets_4.5',
    remotePrefix: 'deploy-assets/amulets_4.5',
    fileNamePattern: /^amulet_4\.5_\d{3}\.webp$/,
    contentType: 'image/webp'
  };
  return {
    repoRoot,
    target,
    localDir: join(repoRoot, target.localRelDir),
    cleanup: () => rmSync(repoRoot, { recursive: true, force: true })
  };
}

function createMockBucketClient() {
  const store = new Map(); // remotePath -> { buf, contentType, md5Hash }
  return {
    store,
    uploadCalls: [],
    deleteCalls: [],
    failDownloadFor: null,
    async listObjects(prefix) {
      return Array.from(store.entries())
        .filter(([name]) => name.startsWith(prefix))
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([name, item]) => ({
          name,
          size: item.buf.length,
          md5Hash: item.md5Hash
        }));
    },
    async downloadBuffer(remotePath) {
      if (this.failDownloadFor === remotePath) {
        throw new Error(`mock download error: ${remotePath}`);
      }
      const item = store.get(remotePath);
      if (!item) {
        throw new Error(`not found: ${remotePath}`);
      }
      return Buffer.from(item.buf);
    },
    async uploadBuffer(remotePath, buf, contentType) {
      const copy = Buffer.from(buf);
      this.uploadCalls.push({ remotePath, contentType, size: copy.length });
      store.set(remotePath, {
        buf: copy,
        contentType,
        md5Hash: md5Base64(copy)
      });
    },
    async deleteObject(remotePath) {
      this.deleteCalls.push(remotePath);
      store.delete(remotePath);
    }
  };
}

test('parseCliArgs: 有効なコマンド・オプションと隠しフラグ無効化・不正引数を正しく処理する', () => {
  assert.equal(ENABLE_DOWNLOAD_CLEAN, false);
  assert.equal(ENABLE_UPLOAD_PRUNE, false);

  const up = parseCliArgs(['upload', '--apply', '--bucket=my-bucket.firebasestorage.app']);
  assert.equal(up.command, 'upload');
  assert.equal(up.apply, true);
  assert.equal(up.prune, false);
  assert.equal(up.bucket, 'my-bucket.firebasestorage.app');
  assert.deepEqual(up.targets, ['amulets_4.5']);

  // 既定 (ENABLE_UPLOAD_PRUNE=false) では --prune を拒否し、フラグ ON 時のみ許可
  assert.throws(() => parseCliArgs(['upload', '--apply', '--prune']), /ENABLE_UPLOAD_PRUNE/);
  const upPrune = parseCliArgs(['upload', '--apply', '--prune'], { enableUploadPrune: true });
  assert.equal(upPrune.prune, true);

  const dl = parseCliArgs(['download', '--force', '--project=seiun-collection-prd']);
  assert.equal(dl.command, 'download');
  assert.equal(dl.clean, false);
  assert.equal(dl.force, true);
  assert.equal(dl.projectId, 'seiun-collection-prd');

  // 既定 (ENABLE_DOWNLOAD_CLEAN=false) では --clean を拒否
  assert.throws(() => parseCliArgs(['download', '--clean']), /隠し機能フラグ/);
  // フラグ ON 時のみ許可
  const dlClean = parseCliArgs(['download', '--clean'], { enableDownloadClean: true });
  assert.equal(dlClean.clean, true);

  assert.throws(() => parseCliArgs([]), /サブコマンド/);
  assert.throws(() => parseCliArgs(['download', '--prune']), /--prune は download では使用できません/);
  assert.throws(() => parseCliArgs(['download', '--apply']), /--apply は download では使用できません/);
  assert.throws(() => parseCliArgs(['upload', '--clean']), /--clean は upload では使用できません/);
  assert.throws(() => parseCliArgs(['upload', '--bucket=INVALID!']), /バケット名が不正/);
  assert.throws(() => parseCliArgs(['upload', '--target=unknown']), /未知の --target/);
});

test('parseEnvValue & resolveStorageBucket: 優先順位とクォート解除・Fail-closed を確認', () => {
  const envText = `
# comment line
PUBLIC_FIREBASE_PROJECT_ID="seiun-collection-prd"
PUBLIC_FIREBASE_STORAGE_BUCKET="from-env-file.firebasestorage.app"
`;
  assert.equal(
    parseEnvValue(envText, ['FIREBASE_STORAGE_BUCKET', 'PUBLIC_FIREBASE_STORAGE_BUCKET']),
    'from-env-file.firebasestorage.app'
  );

  const dir = mkdtempSync(join(tmpdir(), 'seiun-env-test-'));
  try {
    const envPath = join(dir, '.env');
    writeFileSync(envPath, envText);

    assert.equal(
      resolveStorageBucket({
        cliBucket: 'cli-bucket.firebasestorage.app',
        env: { FIREBASE_STORAGE_BUCKET: 'env-bucket.firebasestorage.app' },
        envFilePath: envPath
      }),
      'cli-bucket.firebasestorage.app'
    );
    assert.equal(
      resolveStorageBucket({
        env: { PUBLIC_FIREBASE_STORAGE_BUCKET: 'env-public.firebasestorage.app' },
        envFilePath: envPath
      }),
      'env-public.firebasestorage.app'
    );
    assert.equal(
      resolveStorageBucket({
        env: {},
        envFilePath: envPath
      }),
      'from-env-file.firebasestorage.app'
    );
    assert.throws(
      () => resolveStorageBucket({ env: {}, envFilePath: join(dir, 'missing.env') }),
      /解決できません/
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('resolveSafeRepoDir: リポジトリ外パスを拒否し境界内ディレクトリのみ許可する', () => {
  const { repoRoot, localDir, cleanup } = createTempTestTarget();
  try {
    assert.throws(() => resolveSafeRepoDir(repoRoot, '../outside', { createIfMissing: true }), /リポジトリ外/);
    assert.throws(() => resolveSafeRepoDir(repoRoot, '/tmp/abs', { createIfMissing: true }), /不正な/);
    const created = resolveSafeRepoDir(repoRoot, 'web/public/images/amulets_4.5', {
      createIfMissing: true
    });
    assert.equal(existsSync(created), true);
    assert.equal(created, localDir);
  } finally {
    cleanup();
  }
});

test('syncUpload: 空・不正ファイル名拒否・DRY-RUN・md5Hash差分アップロード・prune を確認', async () => {
  const { repoRoot, target, localDir, cleanup } = createTempTestTarget();
  const bucketClient = createMockBucketClient();
  try {
    mkdirSync(localDir, { recursive: true });

    // 空ディレクトリ拒否
    await assert.rejects(
      () => syncUpload({ target, repoRoot, bucketClient, apply: false }),
      /ファイルが 0 件/
    );

    // 不正ファイル名拒否
    writeFileSync(join(localDir, 'unexpected.png'), Buffer.from('bad'));
    await assert.rejects(
      () => syncUpload({ target, repoRoot, bucketClient, apply: false }),
      /不正または対象外/
    );
    rmSync(join(localDir, 'unexpected.png'));

    // 正常ファイル 2 件配置
    writeFileSync(join(localDir, 'amulet_4.5_001.webp'), Buffer.from('img-1-v1'));
    writeFileSync(join(localDir, 'amulet_4.5_003.webp'), Buffer.from('img-3-v1'));

    // DRY-RUN: 書き込みゼロ
    const dry = await syncUpload({ target, repoRoot, bucketClient, apply: false });
    assert.equal(dry.mode, 'dry-run');
    assert.equal(dry.toUpload.length, 2);
    assert.equal(bucketClient.uploadCalls.length, 0);

    // 初回 --apply
    const first = await syncUpload({ target, repoRoot, bucketClient, apply: true });
    assert.equal(first.uploadedCount, 2);
    assert.equal(bucketClient.store.get('deploy-assets/amulets_4.5/amulet_4.5_001.webp').contentType, 'image/webp');

    // 2回目: 1件だけ内容変更。既定 (ENABLE_UPLOAD_PRUNE=false) では prune=true でも GCS 上の古いファイルは消えない
    bucketClient.store.set('deploy-assets/amulets_4.5/amulet_4.5_313.webp', {
      buf: Buffer.from('stale-ghost'),
      contentType: 'image/webp',
      md5Hash: md5Base64(Buffer.from('stale-ghost'))
    });
    writeFileSync(join(localDir, 'amulet_4.5_003.webp'), Buffer.from('img-3-v2'));
    bucketClient.uploadCalls.length = 0;

    const incBlocked = await syncUpload({ target, repoRoot, bucketClient, apply: true, prune: true });
    assert.equal(incBlocked.uploadedCount, 1);
    assert.deepEqual(incBlocked.toUpload.map(f => f.fileName), ['amulet_4.5_003.webp']);
    assert.equal(incBlocked.prunedCount, 0);
    assert.equal(bucketClient.store.has('deploy-assets/amulets_4.5/amulet_4.5_313.webp'), true);

    // 隠しフラグ ON 時のみ古いファイルを削除
    const incPruned = await syncUpload({
      target,
      repoRoot,
      bucketClient,
      apply: true,
      prune: true,
      enableUploadPrune: true
    });
    assert.equal(incPruned.uploadedCount, 0);
    assert.equal(incPruned.prunedCount, 1);
    assert.equal(bucketClient.store.has('deploy-assets/amulets_4.5/amulet_4.5_313.webp'), false);
  } finally {
    cleanup();
  }
});

test('syncDownload: 0件/不正名拒否・ダウンロード・隠しcleanガード・md5Hash差分スキップ・失敗時ロールバックを確認', async () => {
  const { repoRoot, target, localDir, cleanup } = createTempTestTarget();
  const bucketClient = createMockBucketClient();
  try {
    // GCS が空なら Fail-closed
    await assert.rejects(
      () => syncDownload({ target, repoRoot, bucketClient }),
      /対象ファイルが 0 件/
    );

    // GCS 側に不正なパストラバーサルオブジェクトがあれば拒否
    bucketClient.store.set('deploy-assets/amulets_4.5/../evil.webp', {
      buf: Buffer.from('x'),
      contentType: 'image/webp',
      md5Hash: md5Base64(Buffer.from('x'))
    });
    await assert.rejects(
      () => syncDownload({ target, repoRoot, bucketClient }),
      /不正なファイル名/
    );
    bucketClient.store.clear();

    // 正常ファイル 2 件をアップロード + 対象外オブジェクト (旧 manifest.json 相当) を混在させる
    mkdirSync(localDir, { recursive: true });
    writeFileSync(join(localDir, 'amulet_4.5_001.webp'), Buffer.from('bytes-001'));
    writeFileSync(join(localDir, 'amulet_4.5_003.webp'), Buffer.from('bytes-003'));
    await syncUpload({ target, repoRoot, bucketClient, apply: true });
    bucketClient.store.set('deploy-assets/amulets_4.5/manifest.json', {
      buf: Buffer.from('{}'),
      contentType: 'application/json',
      md5Hash: md5Base64(Buffer.from('{}'))
    });

    // ローカルをリセットし、余剰ファイルを置いた状態で clean=true を渡しても既定(ENABLE_DOWNLOAD_CLEAN=false)では消えない
    rmSync(localDir, { recursive: true, force: true });
    mkdirSync(localDir, { recursive: true });
    writeFileSync(join(localDir, 'amulet_4.5_313.webp'), Buffer.from('unused-ghost'));

    const dl1 = await syncDownload({ target, repoRoot, bucketClient, clean: true });
    assert.equal(dl1.totalCount, 2);
    assert.equal(dl1.downloadedCount, 2);
    assert.deepEqual(dl1.removedExtra, []);
    assert.deepEqual(dl1.skippedNonTarget, ['manifest.json']);
    assert.deepEqual(readdirSync(localDir).sort(), [
      'amulet_4.5_001.webp',
      'amulet_4.5_003.webp',
      'amulet_4.5_313.webp'
    ]);

    // 2回目は md5Hash 一致でスキップ & 隠しフラグ ON 時のみ余剰ファイルを削除
    const dl2 = await syncDownload({
      target,
      repoRoot,
      bucketClient,
      clean: true,
      enableDownloadClean: true
    });
    assert.equal(dl2.downloadedCount, 0);
    assert.equal(dl2.unchangedCount, 2);
    assert.deepEqual(dl2.removedExtra, ['amulet_4.5_313.webp']);
    assert.deepEqual(readdirSync(localDir).sort(), ['amulet_4.5_001.webp', 'amulet_4.5_003.webp']);

    // ダウンロードエラー時は Fail-closed で中断し .tmp ファイルを残さない
    rmSync(join(localDir, 'amulet_4.5_001.webp'));
    bucketClient.failDownloadFor = 'deploy-assets/amulets_4.5/amulet_4.5_001.webp';
    await assert.rejects(
      () => syncDownload({ target, repoRoot, bucketClient }),
      /mock download error/
    );
    assert.deepEqual(
      readdirSync(localDir).filter(n => n.includes('.tmp.')),
      []
    );
  } finally {
    cleanup();
  }
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  REPO_ROOT,
  isDefaultAmuletName,
  validateRarityConfig,
  parseNamesText,
  parseNamesJson,
  buildExportPayload,
  computeNameUpdates,
  applyNameUpdates,
  resolveRepoPath,
  parseCliArgs
} from './import-gen4.5-names.js';

const realConfig = JSON.parse(
  readFileSync(join(REPO_ROOT, 'admin-tools/gen4.5-rarity-config.json'), 'utf8')
);
const realText = readFileSync(join(REPO_ROOT, 'import_4.5/テキスト.txt'), 'utf8');

test('isDefaultAmuletName: デフォルト名称と手動登録名称を正しく判別する', () => {
  assert.equal(isDefaultAmuletName('お守り #1'), true);
  assert.equal(isDefaultAmuletName('お守り #326'), true);
  assert.equal(isDefaultAmuletName(' お守り #42 '), true);
  assert.equal(isDefaultAmuletName(''), true);
  assert.equal(isDefaultAmuletName('   '), true);
  assert.equal(isDefaultAmuletName(null), true);
  assert.equal(isDefaultAmuletName(undefined), true);

  assert.equal(isDefaultAmuletName('嶺上の花'), false);
  assert.equal(isDefaultAmuletName('嶺上の花+'), false);
  assert.equal(isDefaultAmuletName('お守り #1+'), false);
  assert.equal(isDefaultAmuletName('お守り'), false);
  assert.equal(isDefaultAmuletName('お守り #abc'), false);
});

test('実データ (テキスト.txt + gen4.5-rarity-config.json): 全326件とレアリティ境界が厳密に一致する', () => {
  const validated = validateRarityConfig(realConfig);
  const entries = parseNamesText(realText, validated);

  assert.equal(entries.length, 326);

  // レアリティ別件数
  const counts = {};
  for (const e of entries) {
    counts[e.amulet_kind] = (counts[e.amulet_kind] || 0) + 1;
  }
  assert.deepEqual(counts, {
    normal: 94,
    rare: 92,
    super_rare: 94,
    ultra_rare: 32,
    ghost: 14
  });

  // 境界と通常/+ ペアの検証
  const byOrder = new Map(entries.map(e => [e.order, e]));

  assert.deepEqual(byOrder.get(1), {
    order: 1,
    id: '4.5_amulet_4.5_001',
    itemId: 'amulet_4.5_001',
    amulet_kind: 'normal',
    base_name: '嶺上の花',
    is_upgraded: false,
    name: '嶺上の花'
  });
  assert.deepEqual(byOrder.get(2), {
    order: 2,
    id: '4.5_amulet_4.5_002',
    itemId: 'amulet_4.5_002',
    amulet_kind: 'normal',
    base_name: '嶺上の花',
    is_upgraded: true,
    name: '嶺上の花+'
  });

  assert.equal(byOrder.get(93).name, '魂の指輪');
  assert.equal(byOrder.get(94).name, '魂の指輪+');
  assert.equal(byOrder.get(94).amulet_kind, 'normal');

  assert.equal(byOrder.get(95).name, '益々繁盛');
  assert.equal(byOrder.get(95).amulet_kind, 'rare');
  assert.equal(byOrder.get(186).name, 'デジタルパイロン+');
  assert.equal(byOrder.get(186).amulet_kind, 'rare');

  assert.equal(byOrder.get(187).name, '光の使者');
  assert.equal(byOrder.get(187).amulet_kind, 'super_rare');
  assert.equal(byOrder.get(280).name, '雪原からの援軍+');
  assert.equal(byOrder.get(280).amulet_kind, 'super_rare');

  assert.equal(byOrder.get(281).name, '魂天神社');
  assert.equal(byOrder.get(281).amulet_kind, 'ultra_rare');
  assert.equal(byOrder.get(285).name, '<開錠魔女>ゆず');
  assert.equal(byOrder.get(286).name, '<開錠魔女>ゆず+');
  assert.equal(byOrder.get(312).name, '完璧な役満モジュール+');
  assert.equal(byOrder.get(312).amulet_kind, 'ultra_rare');

  assert.equal(byOrder.get(313).name, '「傲慢」のお化け');
  assert.equal(byOrder.get(314).name, '「傲慢」のお化け+');
  assert.equal(byOrder.get(313).amulet_kind, 'ghost');
  assert.equal(byOrder.get(325).name, '「色欲」のお化け');
  assert.equal(byOrder.get(326).name, '「色欲」のお化け+');
  assert.equal(byOrder.get(326).amulet_kind, 'ghost');
});

test('parseNamesText: BOM と CRLF と連続空行を許容し、異常入力を拒否する', () => {
  const miniConfig = validateRarityConfig({
    generation: 4.5,
    expectedTotal: 6,
    ranges: [
      { from: 1, to: 4, amulet_kind: 'normal' },
      { from: 5, to: 6, amulet_kind: 'ghost' }
    ]
  });

  const entries = parseNamesText('\uFEFF花\r\n月\r\n\r\n\r\nお化け\r\n', miniConfig);
  assert.deepEqual(
    entries.map(e => [e.order, e.amulet_kind, e.name]),
    [
      [1, 'normal', '花'],
      [2, 'normal', '花+'],
      [3, 'normal', '月'],
      [4, 'normal', '月+'],
      [5, 'ghost', 'お化け'],
      [6, 'ghost', 'お化け+']
    ]
  );

  // セクション数不一致
  assert.throws(() => parseNamesText('花\n月\n', miniConfig), /セクション数/);
  // セクション内件数不一致
  assert.throws(() => parseNamesText('花\n\nお化け\n', miniConfig), /件数が一致しません/);
  // 重複名称
  assert.throws(() => parseNamesText('花\n花\n\nお化け\n', miniConfig), /重複する名称/);
  // 既に + で終わっている
  assert.throws(() => parseNamesText('花+\n月\n\nお化け\n', miniConfig), /既に "\+" で終わっています/);
});

test('JSON エクスポート & 再インポートのラウンドトリップが正しく動作する', () => {
  const validated = validateRarityConfig(realConfig);
  const fromText = parseNamesText(realText, validated);
  const payload = buildExportPayload(fromText, validated, 'import_4.5/テキスト.txt');
  const fromJson = parseNamesJson(JSON.stringify(payload), validated);

  assert.deepEqual(fromJson, fromText);

  // JSON 上で個別調整（強化名の独自変更等）も許容される
  payload.items[1].name = '嶺上の花・改';
  const customized = parseNamesJson(JSON.stringify(payload), validated);
  assert.equal(customized[1].name, '嶺上の花・改');

  // デフォルト名称のままの JSON は拒否する
  payload.items[0].name = 'お守り #1';
  assert.throws(() => parseNamesJson(JSON.stringify(payload), validated), /デフォルト名称/);
});

test('computeNameUpdates: デフォルト名称のみ上書き対象とし、手動登録済み名称は保護する', () => {
  const miniConfig = validateRarityConfig({
    generation: 4.5,
    expectedTotal: 8,
    ranges: [{ from: 1, to: 8, amulet_kind: 'normal' }]
  });
  const planned = parseNamesText('嶺上の花\n海底皓月\n点鉄成金\n赤の城砦', miniConfig);

  const firestoreDocs = [
    // デフォルト名称 -> 上書き対象
    { id: '4.5_amulet_4.5_001', ref: { id: '1' }, data: { order: 1, name: 'お守り #1', amulet_kind: 'normal' } },
    // 空文字 -> 上書き対象
    { id: '4.5_amulet_4.5_002', ref: { id: '2' }, data: { order: 2, name: '', amulet_kind: 'normal' } },
    // 既に一致 -> alreadyMatched
    { id: '4.5_amulet_4.5_003', ref: { id: '3' }, data: { order: 3, name: '海底皓月', amulet_kind: 'normal' } },
    // 手動登録済み（候補と異なる） -> 保護・スキップ
    { id: '4.5_amulet_4.5_004', ref: { id: '4' }, data: { order: 4, name: '手動登録名+', amulet_kind: 'normal' } },
    // name 未定義 + amulet_kind 不一致 -> 上書き対象かつ警告記録
    { id: '4.5_amulet_4.5_005', ref: { id: '5' }, data: { order: 5, amulet_kind: 'rare' } }
    // order 6, 7, 8 は Firestore に未存在 -> missingInFirestore
  ];

  const diff = computeNameUpdates(firestoreDocs, planned);

  assert.deepEqual(
    diff.updates.map(u => [u.order, u.oldName, u.newName]),
    [
      [1, 'お守り #1', '嶺上の花'],
      [2, '', '嶺上の花+'],
      [5, '(未設定)', '点鉄成金']
    ]
  );
  assert.deepEqual(diff.alreadyMatched.map(x => x.order), [3]);
  assert.deepEqual(
    diff.skippedCustom.map(x => [x.order, x.currentName, x.candidateName]),
    [[4, '手動登録名+', '海底皓月+']]
  );
  assert.deepEqual(diff.missingInFirestore.map(x => x.order), [6, 7, 8]);
  assert.equal(diff.kindMismatches.length, 1);
  assert.equal(diff.kindMismatches[0].order, 5);

  // 重複 order がある Firestore データは安全のため例外
  assert.throws(
    () =>
      computeNameUpdates(
        [
          { id: 'docA', ref: {}, data: { order: 1, name: 'お守り #1', amulet_kind: 'normal' } },
          { id: 'docB', ref: {}, data: { order: 1, name: 'お守り #1', amulet_kind: 'normal' } }
        ],
        planned
      ),
    /重複しています/
  );
});

test('applyNameUpdates: 400件チャンク分割で name と updated_at のみを更新する', async () => {
  const committedBatches = [];
  const mockDb = {
    batch() {
      const ops = [];
      return {
        update(ref, payload) {
          ops.push({ ref, payload });
        },
        async commit() {
          committedBatches.push(ops);
        }
      };
    }
  };
  const mockFieldValue = {
    serverTimestamp: () => '__SERVER_TIMESTAMP__'
  };

  const updates = Array.from({ length: 405 }, (_, i) => ({
    id: `4.5_amulet_4.5_${String(i + 1).padStart(3, '0')}`,
    order: i + 1,
    ref: { path: `items/${i + 1}` },
    oldName: `お守り #${i + 1}`,
    newName: `名称${i + 1}`,
    amuletKind: 'normal'
  }));

  const count = await applyNameUpdates(mockDb, updates, mockFieldValue, { log: () => {} });

  assert.equal(count, 405);
  assert.equal(committedBatches.length, 2);
  assert.equal(committedBatches[0].length, 400);
  assert.equal(committedBatches[1].length, 5);

  // 更新フィールドが name と updated_at のみであることを確認
  assert.deepEqual(committedBatches[0][0].payload, {
    name: '名称1',
    updated_at: '__SERVER_TIMESTAMP__'
  });
  assert.deepEqual(committedBatches[1][4].payload, {
    name: '名称405',
    updated_at: '__SERVER_TIMESTAMP__'
  });
});

test('resolveRepoPath & parseCliArgs: パストラバーサル・不正拡張子・不正オプションを拒否する', () => {
  // 正常ケース
  const okPath = resolveRepoPath('import_4.5/テキスト.txt', ['.txt', '.json'], { baseDir: REPO_ROOT });
  assert.equal(okPath, join(REPO_ROOT, 'import_4.5/テキスト.txt'));

  // リポジトリ外へのトラバーサル拒否
  assert.throws(
    () => resolveRepoPath('../etc/passwd.txt', ['.txt'], { baseDir: REPO_ROOT }),
    /リポジトリ外/
  );
  // 許可外拡張子拒否
  assert.throws(
    () => resolveRepoPath('admin-tools/seed.js', ['.txt', '.json'], { baseDir: REPO_ROOT }),
    /拡張子/
  );
  // NULL バイト拒否
  assert.throws(
    () => resolveRepoPath('import_4.5/a\0.txt', ['.txt'], { baseDir: REPO_ROOT }),
    /不正な文字/
  );

  // CLI オプション検証
  assert.throws(() => parseCliArgs(['--unknown-flag']), /不明なオプション/);
  assert.throws(() => parseCliArgs(['--apply', '--preview']), /同時に指定できません/);
  assert.throws(() => parseCliArgs(['--apply', '--export-json']), /同時に指定できません/);
  assert.throws(() => parseCliArgs(['--input=']), /入力ファイルパス/);
  assert.throws(() => parseCliArgs(['--config=']), /設定ファイルパス/);
  assert.throws(() => parseCliArgs(['--export-json=']), /出力ファイルパス/);
  assert.throws(() => parseCliArgs(['--project=INVALID_PROJECT!']), /プロジェクトIDが不正/);

  const parsed = parseCliArgs(['--apply', '--project=seiun-collection-prd', '--input=import_4.5/テキスト.txt']);
  assert.equal(parsed.apply, true);
  assert.equal(parsed.projectId, 'seiun-collection-prd');
  assert.equal(parsed.inputPath, 'import_4.5/テキスト.txt');
});

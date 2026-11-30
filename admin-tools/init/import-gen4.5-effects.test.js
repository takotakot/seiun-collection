import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { REPO_ROOT } from './import-gen4.5-names.js';
import {
  isDefaultEffectText,
  loadEffectsJson,
  computeEffectUpdates,
  applyEffectUpdates,
  parseCliArgs
} from './import-gen4.5-effects.js';

const realOcrRaw = readFileSync(join(REPO_ROOT, 'temp/ocr_results_vertex_hydrogen.json'), 'utf8');

test('isDefaultEffectText: デフォルト文言と手動入力文言を正しく判別する', () => {
  assert.equal(isDefaultEffectText('ゲーム内効果テキスト（確認中・検証をお待ちください）'), true);
  assert.equal(isDefaultEffectText('確認中・検証をお待ちください'), true);
  assert.equal(isDefaultEffectText(''), true);
  assert.equal(isDefaultEffectText('   '), true);
  assert.equal(isDefaultEffectText(null), true);
  assert.equal(isDefaultEffectText(undefined), true);

  assert.equal(isDefaultEffectText('テンパイ後、カンすると必ずツモ和了になる。'), false);
  assert.equal(isDefaultEffectText('0'), false);
});

test('実データ (ocr_results_vertex_hydrogen.json): 全326件を正常読込でき、#106スペースもそのまま保持される', () => {
  const entries = loadEffectsJson(realOcrRaw);
  assert.equal(entries.length, 326);

  const byOrder = new Map(entries.map(e => [e.order, e]));
  assert.equal(byOrder.get(1).id, '4.5_amulet_4.5_001');
  assert.equal(
    byOrder.get(1).effect_text,
    'テンパイ後、カンすると必ずツモ和了になる。さらに嶺上開花が+16飜になる。'
  );
  assert.equal(byOrder.get(106).effect_text, '山最後の6枚の牌をロックする。 入替回数+3。');
  assert.equal(byOrder.get(326).id, '4.5_amulet_4.5_326');
  assert.equal(
    byOrder.get(326).effect_text,
    '体力の最大値が上限の1/3になる。このお守りは売却できない。2/2ステージクリアすると消滅する。'
  );

  for (const entry of entries) {
    assert.equal(isDefaultEffectText(entry.effect_text), false);
  }
});

test('loadEffectsJson: 不正データ（重複・範囲外・空・デフォルト文言）を拒否する', () => {
  assert.throws(
    () =>
      loadEffectsJson(
        JSON.stringify([
          { order: 1, effect_text: 'テスト効果A' },
          { order: 1, effect_text: 'テスト効果B' }
        ])
      ),
    /重複しています/
  );
  assert.throws(
    () => loadEffectsJson(JSON.stringify([{ order: 0, effect_text: 'テスト効果' }])),
    /order が無効/
  );
  assert.throws(
    () => loadEffectsJson(JSON.stringify([{ order: 327, effect_text: 'テスト効果' }])),
    /order が無効/
  );
  assert.throws(
    () => loadEffectsJson(JSON.stringify([{ order: 1, effect_text: '   ' }])),
    /空または文字列ではありません/
  );
  assert.throws(
    () =>
      loadEffectsJson(
        JSON.stringify([{ order: 1, effect_text: 'ゲーム内効果テキスト（確認中・検証をお待ちください）' }])
      ),
    /デフォルト文言のまま/
  );
});

test('computeEffectUpdates: デフォルト文言のみ上書き対象とし、手動登録済みは保護する', () => {
  const planned = loadEffectsJson(
    JSON.stringify([
      { order: 1, expected_name: '嶺上の花', effect_text: '効果1' },
      { order: 2, expected_name: '嶺上の花+', effect_text: '効果2' },
      { order: 3, expected_name: '海底皓月', effect_text: '効果3' },
      { order: 4, expected_name: '海底皓月+', effect_text: '効果4' },
      { order: 5, expected_name: '点鉄成金', effect_text: '効果5' },
      { order: 6, expected_name: '点鉄成金+', effect_text: '効果6' }
    ])
  );

  const firestoreDocs = [
    {
      id: '4.5_amulet_4.5_001',
      ref: { id: '1' },
      data: { order: 1, name: '嶺上の花', effect_text: 'ゲーム内効果テキスト（確認中・検証をお待ちください）' }
    },
    {
      id: '4.5_amulet_4.5_002',
      ref: { id: '2' },
      data: { order: 2, name: '嶺上の花+', effect_text: '' }
    },
    {
      id: '4.5_amulet_4.5_003',
      ref: { id: '3' },
      data: { order: 3, name: '海底皓月', effect_text: '効果3' }
    },
    {
      id: '4.5_amulet_4.5_004',
      ref: { id: '4' },
      data: { order: 4, name: '海底皓月+', effect_text: '手動で入力した効果文' }
    },
    {
      id: '4.5_amulet_4.5_005',
      ref: { id: '5' },
      data: { order: 5, name: '点鉄成金' }
    }
    // order 6 は Firestore に未存在 -> missingInFirestore
  ];

  const diff = computeEffectUpdates(firestoreDocs, planned);

  assert.deepEqual(
    diff.updates.map(u => [u.order, u.oldText, u.newText]),
    [
      [1, 'ゲーム内効果テキスト（確認中・検証をお待ちください）', '効果1'],
      [2, '', '効果2'],
      [5, '(未設定)', '効果5']
    ]
  );
  assert.deepEqual(diff.alreadyMatched.map(x => x.order), [3]);
  assert.deepEqual(
    diff.skippedCustom.map(x => [x.order, x.currentText, x.candidateText]),
    [[4, '手動で入力した効果文', '効果4']]
  );
  assert.deepEqual(diff.missingInFirestore.map(x => x.order), [6]);

  assert.throws(
    () =>
      computeEffectUpdates(
        [
          { id: 'docA', ref: {}, data: { order: 1, effect_text: '' } },
          { id: 'docB', ref: {}, data: { order: 1, effect_text: '' } }
        ],
        planned
      ),
    /重複しています/
  );
});

test('applyEffectUpdates: 400件チャンク分割で effect_text と updated_at のみを更新し name には触れない', async () => {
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
    name: `名称${i + 1}`,
    ref: { path: `items/${i + 1}` },
    oldText: 'ゲーム内効果テキスト（確認中・検証をお待ちください）',
    newText: `効果テキスト${i + 1}`
  }));

  const count = await applyEffectUpdates(mockDb, updates, mockFieldValue, { log: () => {} });

  assert.equal(count, 405);
  assert.equal(committedBatches.length, 2);
  assert.equal(committedBatches[0].length, 400);
  assert.equal(committedBatches[1].length, 5);
  assert.deepEqual(committedBatches[0][0].payload, {
    effect_text: '効果テキスト1',
    updated_at: '__SERVER_TIMESTAMP__'
  });
  assert.equal('name' in committedBatches[0][0].payload, false);
  assert.deepEqual(committedBatches[1][4].payload, {
    effect_text: '効果テキスト405',
    updated_at: '__SERVER_TIMESTAMP__'
  });
});

test('parseCliArgs: 不正フラグや空指定を拒否する', () => {
  assert.throws(() => parseCliArgs(['--unknown']), /不明なオプション/);
  assert.throws(() => parseCliArgs(['--apply', '--preview']), /同時に指定できません/);
  assert.throws(() => parseCliArgs(['--input=']), /入力 JSON ファイルパス/);
  assert.throws(() => parseCliArgs(['--project=INVALID!']), /プロジェクトIDが不正/);

  const ok = parseCliArgs(['--apply', '--project=seiun-collection-prd']);
  assert.equal(ok.apply, true);
  assert.equal(ok.projectId, 'seiun-collection-prd');
});

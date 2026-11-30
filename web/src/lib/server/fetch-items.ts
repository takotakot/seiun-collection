import { getApps, initializeApp } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import { readFileSync, existsSync } from 'fs';
import { resolve } from 'path';

export type Generation = 4 | 4.5;
export const SUPPORTED_GENERATIONS: readonly Generation[] = [4, 4.5] as const;

export interface Item {
  id: string;
  itemId: string;
  generation: Generation;
  order: number;
  type: 'amulet' | 'stamp' | 'rune';
  amulet_kind?: 'normal' | 'rare' | 'super_rare' | 'ultra_rare' | 'ghost';
  name: string;
  effect_text: string;
  image_url: string;
  upgrade_from?: string;
  upgrade_to?: string;
  relates_from?: string;
  relates_to?: string;
  recipe_sources?: string[];
  recipe_target?: string;
  report_count?: number;
  reported_by?: string[];
  uploaded_at?: any;
  updated_at?: any;
}

export interface ImagePoolItem {
  id: string;
  fileName: string;
  url: string;
  is_linked: boolean;
  target_item_id: string | null;
  uploaded_at?: any;
  updated_at?: any;
}

export interface BuildItemsResult {
  items: Item[];
  imagePool: ImagePoolItem[];
  buildTimestamp: number;
  isFromDb: boolean;
}

function isSupportedGeneration(gen: unknown): gen is Generation {
  return gen === 4 || gen === 4.5;
}

/**
 * Astro ビルド時 (SSG) に Firestore からマスターデータおよび画像プールデータを取得する
 */
export async function getBuildItemsData(): Promise<BuildItemsResult> {
  const isPrdBuild = process.env.IS_PRD_BUILD === 'true';
  const fetchDbOnBuild = process.env.FETCH_DB_ON_BUILD;
  if (fetchDbOnBuild === 'false') {
    if (isPrdBuild) {
      throw new Error('❌ [Build Error] 本番ビルド (IS_PRD_BUILD=true) では FETCH_DB_ON_BUILD=false を指定できません。');
    }
    console.log('ℹ️ [Build] FETCH_DB_ON_BUILD=false のため、ビルド時のDBフェッチをスキップします。');
    return getFallbackData();
  }

  if (
    isPrdBuild &&
    (process.env.FIRESTORE_EMULATOR_HOST ||
      process.env.FIREBASE_STORAGE_EMULATOR_HOST ||
      process.env.PUBLIC_FIREBASE_USE_EMULATOR === 'true')
  ) {
    throw new Error('❌ [Build Error] 本番ビルド (IS_PRD_BUILD=true) 中にエミュレータ環境変数が設定されています。解除してから再実行してください。');
  }

  const projectId = process.env.PUBLIC_FIREBASE_PROJECT_ID || 'seiun-collection-prd';

  try {
    console.log(`📡 [Build] 本番 Firestore (${projectId}) からマスターデータ(世代: ${SUPPORTED_GENERATIONS.join(', ')})および画像プールを取得中...`);

    const app = getApps().length === 0
      ? initializeApp({ projectId })
      : getApps()[0];

    const db = getFirestore(app);

    // items (第4世代・第4.5世代) と image_pool を並行フェッチ
    const [itemsSnapshot, poolSnapshot] = await Promise.all([
      db.collection('items').where('generation', 'in', [...SUPPORTED_GENERATIONS]).get(),
      db.collection('image_pool').get()
    ]);

    const items: Item[] = [];
    itemsSnapshot.forEach((doc) => {
      const data = doc.data();
      const rawGen = data.generation ?? 4;
      if (!isSupportedGeneration(rawGen)) return;

      const item: Item = {
        id: doc.id,
        itemId: data.itemId || '',
        generation: rawGen,
        order: data.order ?? 0,
        type: data.type || 'amulet',
        amulet_kind: data.amulet_kind,
        name: data.name || '',
        effect_text: data.effect_text || '',
        image_url: data.image_url || '',
        upgrade_from: data.upgrade_from || '',
        upgrade_to: data.upgrade_to || '',
        relates_from: data.relates_from || '',
        relates_to: data.relates_to || '',
        recipe_sources: data.recipe_sources || [],
        recipe_target: data.recipe_target || '',
        report_count: data.report_count || 0,
        reported_by: data.reported_by || [],
        uploaded_at: data.uploaded_at?.toMillis ? data.uploaded_at.toMillis() : null,
        updated_at: data.updated_at?.toMillis ? data.updated_at.toMillis() : (data.uploaded_at?.toMillis ? data.uploaded_at.toMillis() : null)
      };
      items.push(item);
    });
    items.sort((a, b) => a.generation - b.generation || a.order - b.order);

    const imagePool: ImagePoolItem[] = [];
    poolSnapshot.forEach((doc) => {
      const data = doc.data();
      imagePool.push({
        id: doc.id,
        fileName: data.fileName || '',
        url: data.url || '',
        is_linked: !!data.is_linked,
        target_item_id: data.target_item_id || null,
        uploaded_at: data.uploaded_at?.toMillis ? data.uploaded_at.toMillis() : null,
        updated_at: data.updated_at?.toMillis ? data.updated_at.toMillis() : (data.uploaded_at?.toMillis ? data.uploaded_at.toMillis() : null)
      });
    });

    const buildTimestamp = Date.now();
    console.log(`✅ [Build] Firestore からアイテム ${items.length} 件、画像プール ${imagePool.length} 件を取得し、HTML に埋め込みました (BuildTimestamp: ${buildTimestamp})。`);

    return {
      items,
      imagePool,
      buildTimestamp,
      isFromDb: true
    };
  } catch (error) {
    if (isPrdBuild) {
      console.error('❌ [Build Error] 本番ビルド時に Firestore からのデータ取得に失敗しました。フォールバックせずビルドを中断します:', error);
      throw new Error(`本番ビルド時の Firestore データ取得に失敗しました: ${error instanceof Error ? error.message : String(error)}`);
    }
    console.warn('⚠️ [Build] Firestore からのデータ取得に失敗しました。フォールバックデータを使用します:', error);
    return getFallbackData();
  }
}

/**
 * DB接続不可時やオフラインビルド時のフォールバック処理
 */
function getFallbackData(): BuildItemsResult {
  // admin-tools/seed-items.json があればそれを試みる
  const possibleSeedPaths = [
    resolve(process.cwd(), '../admin-tools/seed-items.json'),
    resolve(process.cwd(), 'admin-tools/seed-items.json')
  ];

  for (const seedPath of possibleSeedPaths) {
    if (existsSync(seedPath)) {
      try {
        const raw = readFileSync(seedPath, 'utf8');
        const seedItems = JSON.parse(raw) as Item[];
        const supportedItems = seedItems
          .filter(it => isSupportedGeneration(it.generation))
          .sort((a, b) => a.generation - b.generation || a.order - b.order);
        console.log(`📁 [Build] シードファイル (${seedPath}) から ${supportedItems.length} 件のアイテムを読み込みました。`);
        return {
          items: supportedItems,
          imagePool: [],
          buildTimestamp: 0,
          isFromDb: false
        };
      } catch (e) {
        console.warn('⚠️ [Build] シードファイルのパースに失敗しました:', e);
      }
    }
  }

  return {
    items: [],
    imagePool: [],
    buildTimestamp: 0,
    isFromDb: false
  };
}

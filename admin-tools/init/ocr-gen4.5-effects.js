import { createRequire } from 'module';
import { readFileSync, writeFileSync, renameSync, readdirSync, existsSync, mkdirSync, statSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import { validateRarityConfig, parseNamesText, REPO_ROOT } from './import-gen4.5-names.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const WORK_DIR = join(REPO_ROOT, 'temp');

const require = createRequire(new URL('../../web/package.json', import.meta.url));
const sharp = require('sharp');
const { GoogleAuth } = require('google-auth-library');

const PILOT_ORDERS = [1, 2, 95, 199, 303, 313];
const DEFAULT_PROJECT_ID = 'seiun-collection-prd';
const DEFAULT_VERTEX_MODEL = 'gemini-2.5-flash';
const DEFAULT_VERTEX_LOCATION = 'us-central1';

const CROP_X = 30;
const CROP_W = 515;
const CROP_H = 460;

function listPngFiles(dirPath) {
  return readdirSync(dirPath)
    .filter(f => /\.png$/i.test(f) && statSync(join(dirPath, f)).isFile())
    .sort();
}

function findBoxTop(buf, width) {
  let bestY = -1;
  let bestDrop = 0;
  const rowLum = new Float64Array(420);
  for (let y = 345; y <= 415; y++) {
    let s = 0;
    let c = 0;
    for (let x = 140; x <= 435; x += 5) {
      const p = (y * width + x) * 4;
      s += (buf[p] + buf[p + 1] + buf[p + 2]) / 3;
      c++;
    }
    rowLum[y] = s / c;
  }
  for (let y = 350; y <= 410; y++) {
    const drop = rowLum[y - 3] - rowLum[y + 3];
    if (drop > bestDrop) {
      bestDrop = drop;
      bestY = y;
    }
  }
  return bestY;
}

const VALID_THINKING_LEVELS = new Set(['LOW', 'MEDIUM', 'HIGH', 'XHIGH']);
const RETRYABLE_HTTP_STATUS = new Set([408, 429, 500, 502, 503, 504]);
const REQUEST_TIMEOUT_MS = 45000;
const MAX_FETCH_ATTEMPTS = 5;

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function parseArgs(argv) {
  const opts = {
    cropOnly: false,
    compare: false,
    pilot: false,
    force: false,
    report: false,
    provider: null,
    orders: null,
    projectId: process.env.GOOGLE_CLOUD_PROJECT || process.env.PUBLIC_FIREBASE_PROJECT_ID || DEFAULT_PROJECT_ID,
    model: DEFAULT_VERTEX_MODEL,
    location: DEFAULT_VERTEX_LOCATION,
    thinkingLevel: null,
    tag: null,
    apiVersion: 'v1',
    concurrency: 3,
    help: false
  };

  for (const arg of argv) {
    if (arg === '--help' || arg === '-h') opts.help = true;
    else if (arg === '--crop-only') opts.cropOnly = true;
    else if (arg === '--compare') opts.compare = true;
    else if (arg === '--pilot') opts.pilot = true;
    else if (arg === '--force') opts.force = true;
    else if (arg === '--report') opts.report = true;
    else if (arg.startsWith('--provider=')) opts.provider = arg.slice('--provider='.length);
    else if (arg.startsWith('--orders=')) {
      opts.orders = arg
        .slice('--orders='.length)
        .split(',')
        .map(s => parseInt(s.trim(), 10))
        .filter(n => Number.isInteger(n) && n >= 1 && n <= 326);
    } else if (arg.startsWith('--project=')) opts.projectId = arg.slice('--project='.length);
    else if (arg.startsWith('--model=')) opts.model = arg.slice('--model='.length);
    else if (arg.startsWith('--location=')) opts.location = arg.slice('--location='.length);
    else if (arg.startsWith('--thinking-level=')) {
      const level = arg.slice('--thinking-level='.length).toUpperCase();
      if (!VALID_THINKING_LEVELS.has(level)) {
        throw new Error(`--thinking-level が不正です: ${level} (有効値: LOW, MEDIUM, HIGH, XHIGH)`);
      }
      opts.thinkingLevel = level;
    } else if (arg.startsWith('--tag=')) {
      const tag = arg.slice('--tag='.length);
      if (!/^[a-zA-Z0-9_-]+$/.test(tag)) {
        throw new Error(`--tag が不正です: ${tag}`);
      }
      opts.tag = tag;
    } else if (arg.startsWith('--api-version=')) {
      const ver = arg.slice('--api-version='.length);
      if (!['v1', 'v1beta1'].includes(ver)) {
        throw new Error(`--api-version が不正です: ${ver}`);
      }
      opts.apiVersion = ver;
    } else if (arg.startsWith('--concurrency=')) {
      const n = parseInt(arg.slice('--concurrency='.length), 10);
      if (!Number.isInteger(n) || n < 1 || n > 8) {
        throw new Error(`--concurrency は 1〜8 の整数で指定してください: ${arg}`);
      }
      opts.concurrency = n;
    } else throw new Error(`不明なオプションです: ${arg}`);
  }

  if (!opts.thinkingLevel && opts.model.startsWith('gemini-4-')) {
    opts.thinkingLevel = 'LOW';
  }

  return opts;
}

function buildManifest() {
  const config = JSON.parse(readFileSync(join(REPO_ROOT, 'admin-tools/gen4.5-rarity-config.json'), 'utf8'));
  const validated = validateRarityConfig(config);
  const rawText = readFileSync(join(REPO_ROOT, 'import_4.5/テキスト.txt'), 'utf8');
  const entries = parseNamesText(rawText, validated);

  const normDir = join(REPO_ROOT, 'import_4.5/通常');
  const plusDir = join(REPO_ROOT, 'import_4.5/強化');
  const normFiles = listPngFiles(normDir);
  const plusFiles = listPngFiles(plusDir);

  if (normFiles.length !== 163 || plusFiles.length !== 163) {
    throw new Error(`PNG ファイル数が 163 ではありません: 通常=${normFiles.length}, 強化=${plusFiles.length}`);
  }

  return entries.map(entry => {
    const pairIdx = Math.floor((entry.order - 1) / 2);
    const isPlus = entry.is_upgraded;
    const file = isPlus ? plusFiles[pairIdx] : normFiles[pairIdx];
    const srcPath = join(isPlus ? plusDir : normDir, file);
    const cropFileName = `${String(entry.order).padStart(3, '0')}_${entry.id}.png`;
    return {
      order: entry.order,
      id: entry.id,
      itemId: entry.itemId,
      amulet_kind: entry.amulet_kind,
      expected_name: entry.name,
      is_upgraded: isPlus,
      file,
      srcPath,
      cropPath: join(WORK_DIR, 'ocr_crops', cropFileName)
    };
  });
}

async function ensureCrops(items) {
  const cropsDir = join(WORK_DIR, 'ocr_crops');
  mkdirSync(cropsDir, { recursive: true });
  let created = 0;

  for (const item of items) {
    if (existsSync(item.cropPath)) continue;
    const img = sharp(item.srcPath);
    const meta = await img.metadata();
    const raw = await img.ensureAlpha().raw().toBuffer();
    const boxTop = findBoxTop(raw, meta.width);
    const top = Math.max(0, boxTop - 8);
    const height = Math.min(CROP_H, meta.height - top);

    await sharp(item.srcPath)
      .extract({ left: CROP_X, top, width: CROP_W, height })
      .png()
      .toFile(item.cropPath);
    created++;
  }
  return created;
}

async function getAdcToken() {
  const auth = new GoogleAuth({
    scopes: ['https://www.googleapis.com/auth/cloud-platform']
  });
  const client = await auth.getClient();
  const tokenResponse = await client.getAccessToken();
  const token = typeof tokenResponse === 'string' ? tokenResponse : tokenResponse?.token;
  if (!token) {
    throw new Error('ADC アクセストークンの取得に失敗しました。');
  }
  return token;
}

function handleApiHttpError(provider, status, bodyText, projectId, location, model) {
  let msg = bodyText;
  try {
    const parsed = JSON.parse(bodyText);
    msg = parsed?.error?.message || bodyText;
  } catch {
    // keep raw text
  }
  console.error(`\n❌ [${provider}] API エラー (HTTP ${status}): ${msg}`);
  if (status === 401) {
    console.error('💡 ヒント: ADC 認証が期限切れまたは未設定の可能性があります: gcloud auth application-default login');
  } else if (status === 403) {
    if (provider === 'vision') {
      console.error(`💡 ヒント: Vision API が無効または権限不足です。有効化例:\n   gcloud services enable vision.googleapis.com --project=${projectId}`);
    } else {
      console.error(`💡 ヒント: Vertex AI API が無効または権限不足です。有効化例:\n   gcloud services enable aiplatform.googleapis.com --project=${projectId}`);
    }
  } else if (status === 404 && provider === 'vertex') {
    console.error(
      `💡 ヒント: モデル (${model}) またはロケーション (${location}) が見つかりません。--location=global や --location=asia-northeast1 をお試しください。`
    );
  }
}

function getBoxYCenter(boundingBox) {
  const vs = boundingBox?.vertices || [];
  if (vs.length === 0) return 0;
  let sum = 0;
  for (const v of vs) sum += v.y || 0;
  return sum / vs.length;
}

function getBoxXMin(boundingBox) {
  const vs = boundingBox?.vertices || [];
  if (vs.length === 0) return 0;
  return Math.min(...vs.map(v => v.x || 0));
}

function extractVisionFields(annotation) {
  const rawText = annotation?.fullTextAnnotation?.text || '';
  const pages = annotation?.fullTextAnnotation?.pages || [];

  const titleSymbols = [];
  const bodyLines = [];

  for (const page of pages) {
    for (const block of page.blocks || []) {
      for (const para of block.paragraphs || []) {
        // Collect words with coordinates, group by line break or Y row
        const words = [];
        for (const word of para.words || []) {
          const text = (word.symbols || []).map(s => s.text || '').join('');
          const yc = getBoxYCenter(word.boundingBox);
          const x0 = getBoxXMin(word.boundingBox);
          const lastSym = word.symbols?.[word.symbols.length - 1];
          const brk = lastSym?.property?.detectedBreak?.type || '';
          words.push({ text, yc, x0, brk });
        }

        const paraY = getBoxYCenter(para.boundingBox);
        if (paraY < 95) {
          for (const w of words) titleSymbols.push(w);
        } else {
          // Group words into visual lines by yc proximity (within 14px)
          const sorted = [...words].sort((a, b) => a.yc - b.yc || a.x0 - b.x0);
          let curLine = [];
          let curY = null;
          for (const w of sorted) {
            if (curY === null || Math.abs(w.yc - curY) <= 14) {
              curLine.push(w);
              curY = curY === null ? w.yc : (curY + w.yc) / 2;
            } else {
              curLine.sort((a, b) => a.x0 - b.x0);
              bodyLines.push(curLine.map(x => x.text).join(''));
              curLine = [w];
              curY = w.yc;
            }
          }
          if (curLine.length > 0) {
            curLine.sort((a, b) => a.x0 - b.x0);
            bodyLines.push(curLine.map(x => x.text).join(''));
          }
        }
      }
    }
  }

  titleSymbols.sort((a, b) => a.x0 - b.x0);
  const ocrName = titleSymbols.map(w => w.text).join('').trim();
  const effectText = bodyLines.join('').trim();

  return {
    ocr_name: ocrName,
    effect_text: effectText,
    raw_text: rawText.trim()
  };
}

async function fetchWithRetry(url, buildRequestInit, tokenProvider, contextLabel) {
  let refreshedOn401 = false;
  let lastError = null;

  for (let attempt = 1; attempt <= MAX_FETCH_ATTEMPTS; attempt++) {
    const token = await tokenProvider.getToken(false);
    const reqInit = buildRequestInit(token);
    reqInit.signal = AbortSignal.timeout(REQUEST_TIMEOUT_MS);

    try {
      const res = await fetch(url, reqInit);
      const bodyText = await res.text();

      if (res.status === 401 && !refreshedOn401) {
        refreshedOn401 = true;
        console.warn(`  [RETRY ${contextLabel}] HTTP 401: ADC トークンを再取得してリトライします...`);
        await tokenProvider.getToken(true);
        continue;
      }

      if (RETRYABLE_HTTP_STATUS.has(res.status) && attempt < MAX_FETCH_ATTEMPTS) {
        const delayMs = Math.round(1500 * Math.pow(2, attempt - 1) + Math.random() * 500);
        console.warn(
          `  [RETRY ${contextLabel}] HTTP ${res.status} (${attempt}/${MAX_FETCH_ATTEMPTS}): ${delayMs}ms 後に再試行します`
        );
        await sleep(delayMs);
        continue;
      }

      return { ok: res.ok, status: res.status, bodyText };
    } catch (err) {
      lastError = err;
      if (attempt < MAX_FETCH_ATTEMPTS) {
        const delayMs = Math.round(1500 * Math.pow(2, attempt - 1) + Math.random() * 500);
        console.warn(
          `  [RETRY ${contextLabel}] 通信/タイムアウト (${err?.name || 'Error'}: ${err?.message || ''}) (${attempt}/${MAX_FETCH_ATTEMPTS}): ${delayMs}ms 後に再試行します`
        );
        await sleep(delayMs);
        continue;
      }
    }
  }

  throw lastError || new Error(`Request failed after ${MAX_FETCH_ATTEMPTS} attempts (${contextLabel})`);
}

async function callVisionApi(cropPath, tokenProvider, projectId) {
  const b64 = readFileSync(cropPath).toString('base64');
  const { ok, status, bodyText } = await fetchWithRetry(
    'https://vision.googleapis.com/v1/images:annotate',
    token => ({
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'x-goog-user-project': projectId,
        'Content-Type': 'application/json; charset=utf-8'
      },
      body: JSON.stringify({
        requests: [
          {
            image: { content: b64 },
            features: [{ type: 'DOCUMENT_TEXT_DETECTION' }],
            imageContext: { languageHints: ['ja'] }
          }
        ]
      })
    }),
    tokenProvider,
    'vision'
  );

  if (!ok) {
    handleApiHttpError('vision', status, bodyText, projectId);
    throw new Error(`Vision API failed with HTTP ${status}`);
  }
  const json = JSON.parse(bodyText);
  const resp = json.responses?.[0];
  if (resp?.error) {
    throw new Error(`Vision API item error: ${resp.error.message}`);
  }
  return extractVisionFields(resp);
}

async function callVertexGemini(cropPath, tokenProvider, projectId, location, model, options = {}) {
  const b64 = readFileSync(cropPath).toString('base64');
  const host = location === 'global' ? 'aiplatform.googleapis.com' : `${location}-aiplatform.googleapis.com`;
  const apiVersion = options.apiVersion || 'v1';
  const url = `https://${host}/${apiVersion}/projects/${projectId}/locations/${location}/publishers/google/models/${model}:generateContent`;

  const prompt = [
    'この画像は麻雀ゲーム『雀魂』のお守り説明欄です。',
    '上部のタイトル枠の名称（name）と、その下の効果説明本文（effect_text）を一字一句そのまま正確に文字起こししてください。',
    '厳守事項:',
    '1. 枠幅による自動折り返しの改行は、間にスペースを入れずそのまま1文に繋いでください（例: 7 の直後に改行して 8飜 なら「78飜」、基礎スコ の直後に ア なら「基礎スコア」、。）の直前改行もスペースなしで繋ぐ）。',
    '2. 麻雀用語の漢字・記号を正確に保ってください: 「飜」（「翻」にしない）、「摸」、「嶺上開花」、「和了」、「テンパイ」、「勝ち星」、「琳琅」、「魔蔓」、乗算記号は半角小文字「x」（例: x0.3, x1.5, x2, x3）。',
    '3. 意訳・要約・補完はせず、画像に書かれた通りの文字だけを返してください。',
    '4. 画像に存在しない半角スペースを一切挿入しないでください（「。入手時:」「獲得する（現在…」のように句点や括弧の前後にスペースを入れない）。',
    '5. 括弧は画像どおり全角の「（」「）」を維持してください。'
  ].join('\n');

  const generationConfig = {
    temperature: 0,
    responseMimeType: 'application/json',
    responseSchema: {
      type: 'OBJECT',
      properties: {
        name: { type: 'STRING' },
        effect_text: { type: 'STRING' }
      },
      required: ['name', 'effect_text']
    }
  };
  if (options.thinkingLevel) {
    generationConfig.thinkingConfig = { thinkingLevel: options.thinkingLevel };
  }

  const requestPayload = JSON.stringify({
    contents: [
      {
        role: 'user',
        parts: [
          { text: prompt },
          { inlineData: { mimeType: 'image/png', data: b64 } }
        ]
      }
    ],
    generationConfig
  });

  for (let parseAttempt = 1; parseAttempt <= 3; parseAttempt++) {
    const { ok, status, bodyText } = await fetchWithRetry(
      url,
      token => ({
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'x-goog-user-project': projectId,
          'Content-Type': 'application/json; charset=utf-8'
        },
        body: requestPayload
      }),
      tokenProvider,
      `vertex-${model}`
    );

    if (!ok) {
      handleApiHttpError('vertex', status, bodyText, projectId, location, model);
      throw new Error(`Vertex AI failed with HTTP ${status}`);
    }

    try {
      const json = JSON.parse(bodyText);
      const rawPart = json.candidates?.[0]?.content?.parts?.[0]?.text || '';
      if (!rawPart) {
        throw new Error('Empty candidate response text');
      }
      const parsed = JSON.parse(rawPart);
      const um = json.usageMetadata || null;
      return {
        ocr_name: String(parsed.name || '').trim(),
        effect_text: String(parsed.effect_text || '').trim(),
        raw_text: rawPart,
        usage: um
          ? {
              promptTokenCount: um.promptTokenCount || 0,
              candidatesTokenCount: um.candidatesTokenCount || 0,
              thoughtsTokenCount: um.thoughtsTokenCount || 0,
              totalTokenCount: um.totalTokenCount || 0
            }
          : null
      };
    } catch (err) {
      if (parseAttempt < 3) {
        console.warn(`  [RETRY vertex-json] 応答 JSON 解析失敗 (${parseAttempt}/3): ${err.message}`);
        await sleep(1500 * parseAttempt);
        continue;
      }
      throw err;
    }
  }
}

function loadCache(cachePath) {
  if (!existsSync(cachePath)) return {};
  try {
    const arr = JSON.parse(readFileSync(cachePath, 'utf8'));
    const map = {};
    for (const item of arr) {
      map[item.order] = item;
    }
    return map;
  } catch {
    return {};
  }
}

function saveCache(cachePath, map) {
  const arr = Object.values(map).sort((a, b) => a.order - b.order);
  const tmpPath = `${cachePath}.tmp`;
  writeFileSync(tmpPath, JSON.stringify(arr, null, 2) + '\n', 'utf8');
  renameSync(tmpPath, cachePath);
}

function checkEffectAnomalies(text) {
  const flags = [];
  if (!text || text.trim() === '') {
    flags.push('空文字');
    return flags;
  }
  if (text.length < 6) flags.push(`極端に短い (${text.length}文字)`);
  if (text.includes('\n') || text.includes('\r')) flags.push('改行残存');
  if (text.includes('翻')) flags.push('「翻」混入（飜の可能性）');
  if (/[ぁ-んァ-ヶ一-龯。、] +| +[ぁ-んァ-ヶ一-龯。（]/.test(text)) {
    flags.push('日本語前後に半角スペース');
  }
  if (/[()]/.test(text)) flags.push('半角括弧 () あり');
  const openFull = (text.match(/（/g) || []).length;
  const closeFull = (text.match(/）/g) || []).length;
  if (openFull !== closeFull) flags.push(`全角括弧不整合 (${openFull}:${closeFull})`);
  const openQ = (text.match(/「/g) || []).length;
  const closeQ = (text.match(/」/g) || []).length;
  if (openQ !== closeQ) flags.push(`鉤括弧不整合 (${openQ}:${closeQ})`);
  return flags;
}

function textSimilarity(a, b) {
  if (!a && !b) return 1;
  if (!a || !b) return 0;
  const len = Math.max(a.length, b.length);
  let same = 0;
  const minLen = Math.min(a.length, b.length);
  for (let i = 0; i < minLen; i++) {
    if (a[i] === b[i]) same++;
  }
  return same / len;
}

function generateReviewReport(cache, cacheFileName, allItems) {
  const entries = allItems.map(it => cache[it.order]).filter(Boolean);
  const nameMismatches = entries.filter(e => e.ocr_name !== e.expected_name);
  const anomalies = [];
  for (const e of entries) {
    const flags = checkEffectAnomalies(e.effect_text);
    if (flags.length > 0) {
      anomalies.push({ ...e, flags });
    }
  }

  let sumPrompt = 0;
  let sumCand = 0;
  let sumThought = 0;
  let sumTotal = 0;
  let usageCnt = 0;
  for (const e of entries) {
    if (e.usage) {
      sumPrompt += e.usage.promptTokenCount || 0;
      sumCand += e.usage.candidatesTokenCount || 0;
      sumThought += e.usage.thoughtsTokenCount || 0;
      sumTotal += e.usage.totalTokenCount || 0;
      usageCnt++;
    }
  }
  const estCostUsd = (sumPrompt / 1e6) * 1.5 + ((sumCand + sumThought) / 1e6) * 7.5;

  const pairRows = [];
  const suspiciousPairs = [];
  for (let ord = 1; ord <= 325; ord += 2) {
    const a = cache[ord];
    const b = cache[ord + 1];
    if (!a && !b) continue;
    const tA = a?.effect_text || '';
    const tB = b?.effect_text || '';
    const isSame = tA === tB && tA !== '';
    const sim = textSimilarity(tA, tB);
    const note = isSame ? '通常と強化が完全同一' : sim < 0.35 ? `類似度低 (${(sim * 100).toFixed(0)}%)` : '';
    if (note) {
      suspiciousPairs.push({ ord, a, b, note });
    }
    pairRows.push({ ord, a, b, note });
  }

  const lines = [];
  lines.push('# 第4.5世代 お守り OCR 品質レビューレポート');
  lines.push('');
  lines.push(`- **ソースキャッシュ**: \`temp/${cacheFileName}\``);
  lines.push(`- **完了件数**: ${entries.length} / ${allItems.length} 件`);
  lines.push(`- **名称一致 (` + '`ocr_name === expected_name`' + `)**: ${entries.length - nameMismatches.length} / ${entries.length} 件`);
  lines.push(`- **名称不一致**: ${nameMismatches.length} 件`);
  lines.push(`- **ルールベース異常検知**: ${anomalies.length} 件`);
  lines.push(`- **通常/強化ペア要確認**: ${suspiciousPairs.length} ペア`);
  if (usageCnt > 0) {
    lines.push(
      `- **トークン実績 (${usageCnt}件)**: prompt=${sumPrompt.toLocaleString()}, candidates=${sumCand.toLocaleString()}, thoughts=${sumThought.toLocaleString()}, total=${sumTotal.toLocaleString()} (推定コスト: \$${estCostUsd.toFixed(3)})`
    );
  }
  lines.push('');

  lines.push(`## 1. 名称不一致一覧 (${nameMismatches.length} 件)`);
  lines.push('');
  if (nameMismatches.length === 0) {
    lines.push('なし（全件一致）');
  } else {
    lines.push('| order | ファイル | テキスト.txt 名称 | OCR 読取名称 | 効果テキスト |');
    lines.push('| :--- | :--- | :--- | :--- | :--- |');
    for (const m of nameMismatches) {
      lines.push(
        `| #${String(m.order).padStart(3, '0')} | \`${m.file}\` | ${m.expected_name} | ${m.ocr_name} | ${m.effect_text} |`
      );
    }
  }
  lines.push('');

  lines.push(`## 2. ルールベース異常検知 (${anomalies.length} 件)`);
  lines.push('');
  if (anomalies.length === 0) {
    lines.push('なし');
  } else {
    lines.push('| order | 名称 | フラグ | 効果テキスト |');
    lines.push('| :--- | :--- | :--- | :--- |');
    for (const a of anomalies) {
      lines.push(
        `| #${String(a.order).padStart(3, '0')} | ${a.expected_name} | ${a.flags.join(', ')} | ${a.effect_text} |`
      );
    }
  }
  lines.push('');

  lines.push(`## 3. 通常 / 強化ペア差分チェック (要確認: ${suspiciousPairs.length} ペア)`);
  lines.push('');
  if (suspiciousPairs.length > 0) {
    lines.push('### 要確認ペア');
    lines.push('');
    lines.push('| ペア | 名称 | 指摘 | 通常版 | 強化版 |');
    lines.push('| :--- | :--- | :--- | :--- | :--- |');
    for (const p of suspiciousPairs) {
      lines.push(
        `| #${String(p.ord).padStart(3, '0')}/#${String(p.ord + 1).padStart(3, '0')} | ${p.a?.expected_name || ''} | ${p.note} | ${p.a?.effect_text || ''} | ${p.b?.effect_text || ''} |`
      );
    }
    lines.push('');
  }

  lines.push('### 全 163 ペア一覧');
  lines.push('');
  lines.push('| ペア | 名称 | 通常版 | 強化版 |');
  lines.push('| :--- | :--- | :--- | :--- |');
  for (const p of pairRows) {
    lines.push(
      `| #${String(p.ord).padStart(3, '0')}/#${String(p.ord + 1).padStart(3, '0')} | ${p.a?.expected_name || ''} | ${p.a?.effect_text || ''} | ${p.b?.effect_text || ''} |`
    );
  }
  lines.push('');

  mkdirSync(WORK_DIR, { recursive: true });
  const reportPath = join(WORK_DIR, 'ocr_review_report.md');
  writeFileSync(reportPath, lines.join('\n'), 'utf8');
  return {
    reportPath,
    completed: entries.length,
    nameMismatches: nameMismatches.length,
    anomalies: anomalies.length,
    suspiciousPairs: suspiciousPairs.length,
    estCostUsd
  };
}

function printCompare() {
  if (!existsSync(WORK_DIR)) {
    console.log('比較対象の OCR 結果がまだありません。');
    return;
  }
  const resultFiles = readdirSync(WORK_DIR)
    .filter(f => /^ocr_results_.*\.json$/i.test(f))
    .sort();

  if (resultFiles.length === 0) {
    console.log('比較対象の OCR 結果がまだありません。');
    return;
  }

  const datasets = resultFiles.map(file => ({
    label: file.replace(/^ocr_results_/, '').replace(/\.json$/i, ''),
    file,
    map: loadCache(join(WORK_DIR, file))
  }));

  const orders = Array.from(
    new Set(datasets.flatMap(d => Object.keys(d.map).map(Number)))
  ).sort((a, b) => a - b);

  if (orders.length === 0) {
    console.log('比較対象の OCR 結果がまだありません。');
    return;
  }

  console.log('\n=== OCR 結果比較 ===');
  for (const ord of orders) {
    const first = datasets.map(d => d.map[ord]).find(Boolean);
    const exp = first?.expected_name || '';
    console.log(`\n#${String(ord).padStart(3, '0')} [期待名称: ${exp}] (${first?.file})`);
    for (const d of datasets) {
      const rec = d.map[ord];
      if (!rec) continue;
      console.log(`  [${d.label}] name="${rec.ocr_name}" (${rec.ocr_name === exp ? '一致' : '不一致'})`);
      console.log(`           effect="${rec.effect_text}"`);
    }
  }

  console.log('\n=== 比較サマリー ===');
  console.log(`対象件数: ${orders.length} 件`);
  for (const d of datasets) {
    const recs = Object.values(d.map);
    const matches = recs.filter(r => r.ocr_name === r.expected_name).length;
    console.log(`  ${d.label}: 名称一致 ${matches} / ${recs.length}`);
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log(`使い方:
  node temp/ocr-gen4.5-effects.js --crop-only
  node temp/ocr-gen4.5-effects.js --provider=vision --pilot [--project=seiun-collection-prd]
  node temp/ocr-gen4.5-effects.js --provider=vertex --pilot [--location=global] [--model=gemini-4-hydrogen] [--thinking-level=LOW] [--tag=hydrogen]
  node temp/ocr-gen4.5-effects.js --compare`);
    return;
  }

  if (opts.compare) {
    printCompare();
    return;
  }

  const allItems = buildManifest();
  const created = await ensureCrops(allItems);
  console.log(`OCR テキスト枠クロップ確認: 全 326 件準備完了 (新規生成: ${created} 件) -> temp/ocr_crops/`);

  if (opts.cropOnly) {
    return;
  }

  if (!opts.provider || !['vision', 'vertex'].includes(opts.provider)) {
    throw new Error('--provider=vision または --provider=vertex を指定してください（または --crop-only / --compare）。');
  }

  const targetOrders = opts.orders
    ? new Set(opts.orders)
    : opts.pilot
      ? new Set(PILOT_ORDERS)
      : new Set(allItems.map(i => i.order));

  const targets = allItems.filter(i => targetOrders.has(i.order));
  const suffix = opts.tag ? `_${opts.tag}` : '';
  mkdirSync(WORK_DIR, { recursive: true });
  const cacheFileName = `ocr_results_${opts.provider}${suffix}.json`;
  const cachePath = join(WORK_DIR, cacheFileName);
  const cache = loadCache(cachePath);

  console.log(
    `\n=== OCR 実行 (${opts.provider}) | Project=${opts.projectId}` +
      (opts.provider === 'vertex'
        ? `, Location=${opts.location}, Model=${opts.model}${opts.thinkingLevel ? `, Thinking=${opts.thinkingLevel}` : ''}, API=${opts.apiVersion}`
        : '') +
      ` | 対象=${targets.length} 件 ===`
  );

  const authClientPromise = (async () => {
    const auth = new GoogleAuth({
      scopes: ['https://www.googleapis.com/auth/cloud-platform']
    });
    return auth.getClient();
  })();

  let cachedToken = null;
  let tokenFetchedAt = 0;
  let tokenRefreshPromise = null;

  const tokenProvider = {
    async getToken(forceRefresh = false) {
      const now = Date.now();
      if (!forceRefresh && cachedToken && now - tokenFetchedAt < 45 * 60 * 1000) {
        return cachedToken;
      }
      if (!tokenRefreshPromise || forceRefresh) {
        tokenRefreshPromise = (async () => {
          const client = await authClientPromise;
          const resp = await client.getAccessToken();
          const t = typeof resp === 'string' ? resp : resp?.token;
          if (!t) {
            throw new Error('ADC アクセストークンの取得に失敗しました。');
          }
          cachedToken = t;
          tokenFetchedAt = Date.now();
          return t;
        })().finally(() => {
          tokenRefreshPromise = null;
        });
      }
      return tokenRefreshPromise;
    }
  };

  await tokenProvider.getToken(false);

  const pending = [];
  let sumPrompt = 0;
  let sumCandidates = 0;
  let sumThoughts = 0;
  let sumTotal = 0;
  let usageCount = 0;
  let skippedCount = 0;

  for (const item of targets) {
    if (!opts.force && cache[item.order]) {
      skippedCount++;
      if (cache[item.order].usage) {
        sumPrompt += cache[item.order].usage.promptTokenCount || 0;
        sumCandidates += cache[item.order].usage.candidatesTokenCount || 0;
        sumThoughts += cache[item.order].usage.thoughtsTokenCount || 0;
        sumTotal += cache[item.order].usage.totalTokenCount || 0;
        usageCount++;
      }
    } else {
      pending.push(item);
    }
  }

  console.log(
    `キャッシュ済みスキップ: ${skippedCount} 件, 今回実行対象: ${pending.length} 件 (並列数: ${opts.concurrency})`
  );

  let nextIdx = 0;
  let doneCount = skippedCount;
  const totalCount = targets.length;
  let fatalError = null;

  async function worker() {
    while (!fatalError) {
      const idx = nextIdx++;
      if (idx >= pending.length) return;
      const item = pending[idx];

      try {
        const res =
          opts.provider === 'vision'
            ? await callVisionApi(item.cropPath, tokenProvider, opts.projectId)
            : await callVertexGemini(item.cropPath, tokenProvider, opts.projectId, opts.location, opts.model, {
                thinkingLevel: opts.thinkingLevel,
                apiVersion: opts.apiVersion
              });

        cache[item.order] = {
          order: item.order,
          id: item.id,
          file: item.file,
          expected_name: item.expected_name,
          ocr_name: res.ocr_name,
          effect_text: res.effect_text,
          raw_text: res.raw_text,
          ...(res.usage ? { usage: res.usage } : {})
        };
        saveCache(cachePath, cache);

        if (res.usage) {
          sumPrompt += res.usage.promptTokenCount || 0;
          sumCandidates += res.usage.candidatesTokenCount || 0;
          sumThoughts += res.usage.thoughtsTokenCount || 0;
          sumTotal += res.usage.totalTokenCount || 0;
          usageCount++;
        }

        doneCount++;
        const nameOk = res.ocr_name === item.expected_name ? 'OK' : `DIFF(${res.ocr_name})`;
        console.log(
          `  [${String(doneCount).padStart(3, ' ')}/${totalCount}] #${String(item.order).padStart(3, '0')} [${nameOk}] ${item.expected_name}: ${res.effect_text}`
        );
      } catch (err) {
        fatalError = err;
        return;
      }
    }
  }

  const workerCount = Math.min(opts.concurrency, Math.max(1, pending.length));
  await Promise.all(Array.from({ length: workerCount }, () => worker()));

  if (fatalError) {
    console.error(`\n⚠️ 一部中断しました（完了分は temp/${cacheFileName} に保存済み）。同コマンド再実行で再開できます。`);
    throw fatalError;
  }

  if (usageCount > 0) {
    console.log(
      `\nトークン集計 (${usageCount}件): prompt=${sumPrompt}, candidates=${sumCandidates}, thoughts=${sumThoughts}, total=${sumTotal}`
    );
  }
  console.log(`\n保存完了: temp/${cacheFileName}`);

  if (opts.report || targets.length === allItems.length) {
    const rep = generateReviewReport(cache, cacheFileName, allItems);
    console.log(
      `品質レポート出力: temp/ocr_review_report.md (完了=${rep.completed}/${allItems.length}, 名称不一致=${rep.nameMismatches}, 異常検知=${rep.anomalies}, 要確認ペア=${rep.suspiciousPairs}, 推定コスト=$${rep.estCostUsd.toFixed(3)})`
    );
  }
}

main().catch(err => {
  console.error('エラー:', err?.message || err);
  process.exit(1);
});

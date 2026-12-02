import { mkdir, readFile, rename, rm } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { Database } from 'bun:sqlite'
import { configureModelRuntime, loadTransformers } from './model_runtime'
import type { FeatureExtractor } from './model_runtime'

interface LegalSource {
  id: string
  file: string
  title: string
  status: string
  issuer?: string
  document_type?: string
  document_number?: string
  effective_from?: string
  effective_to?: string | null
  source_url?: string
}

interface LegalCatalog {
  sources?: LegalSource[]
}

interface ArticleDraft {
  article: string
  numeral: string
  lines: string[]
}

interface ArticleChunk {
  chunk_id: string
  source_id: string
  title: string
  issuer: string
  document_type: string
  document_number: string
  article: string
  article_number: number | null
  chapter: string
  effective_from: string
  effective_to: string | null
  source_url: string
  article_text: string
  retrieval_text: string
  tokens: string[]
}

interface IndexMetadata {
  embedding_model: string
  active_source_count: number
  chunk_count: number
  indexed_at: string
}

const scriptDir = path.dirname(fileURLToPath(import.meta.url))
const projectDir = path.resolve(scriptDir, '../..')
const ragDir = path.join(projectDir, 'rag')
const backendDir = path.join(projectDir, 'backend')
await readDotEnv()
const indexPath = process.env.RAG_INDEX_PATH || path.join(backendDir, '.rag-data', 'legal-index.sqlite3')
const temporaryPath = `${indexPath}.tmp`
const modelName = process.env.RAG_EMBEDDING_MODEL || 'Xenova/bge-small-zh-v1.5'
const modelCache = path.join(path.dirname(indexPath), 'models')
const articlePattern = /^\s*第([零〇一二三四五六七八九十百千万]+)条\s*(.*)$/

async function readDotEnv(): Promise<void> {
  const envPath = path.join(backendDir, '.env')
  try {
    for (const line of (await readFile(envPath, 'utf8')).split(/\r?\n/)) {
      const match = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/)
      if (match && process.env[match[1]] === undefined) {
        process.env[match[1]] = match[2].replace(/^(['"])(.*)\1$/, '$2')
      }
    }
  } catch (error: unknown) {
    const code = typeof error === 'object' && error !== null && 'code' in error
      ? error.code
      : undefined
    if (code !== 'ENOENT') throw error
  }
}

function chineseNumber(value: string): number | null {
  const digits: Record<string, number> = { 零: 0, 〇: 0, 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 }
  const units: Record<string, number> = { 十: 10, 百: 100, 千: 1000, 万: 10000 }
  let total = 0
  let section = 0
  let number = 0
  for (const char of value) {
    if (Object.hasOwn(digits, char)) {
      number = digits[char]
    } else if (Object.hasOwn(units, char)) {
      const unit = units[char]
      if (unit === 10000) {
        section += number
        total += section * unit
        section = 0
        number = 0
      } else {
        section += (number || 1) * unit
        number = 0
      }
    } else {
      return null
    }
  }
  return total + section + number
}

function tokenize(text: string): string[] {
  const normalized = text.normalize('NFKC').toLowerCase()
  const words = normalized.match(/[a-z0-9]+/g) || []
  const hanGroups = normalized.match(/[\u4e00-\u9fff]+/g) || []
  const hanBigrams = hanGroups.flatMap((group) => {
    const tokens = []
    for (let index = 0; index < Math.max(1, group.length - 1); index += 1) {
      tokens.push(group.slice(index, index + 2))
    }
    return tokens
  })
  return [...words, ...hanBigrams]
}

async function parseArticles(source: LegalSource): Promise<ArticleChunk[]> {
  const filePath = path.join(ragDir, source.file)
  let raw
  try {
    raw = await readFile(filePath, 'utf8')
  } catch {
    throw new Error(`法源文件不存在：${filePath}`)
  }
  const content = raw.includes('<!-- INFO END -->')
    ? raw.split('<!-- INFO END -->').slice(1).join('<!-- INFO END -->')
    : raw
  const chunks = []
  const chapterParts = []
  let current: ArticleDraft | null = null

  const flush = () => {
    const draft = current
    if (!draft) return
    const body = draft.lines.join('\n').trim()
    if (!body) return
    const articleText = `${draft.article} ${body}`.trim()
    const chapter = chapterParts.join(' / ')
    const retrievalText = [source.title, chapter, articleText].filter(Boolean).join('\n')
    chunks.push({
      chunk_id: `${source.id}:${draft.article}:${chunks.length + 1}`,
      source_id: source.id,
      title: source.title,
      issuer: source.issuer || '',
      document_type: source.document_type || '',
      document_number: source.document_number || '',
      article: draft.article,
      article_number: chineseNumber(draft.numeral),
      chapter,
      effective_from: source.effective_from || '',
      effective_to: source.effective_to ?? null,
      source_url: source.source_url || '',
      article_text: articleText,
      retrieval_text: retrievalText,
      tokens: tokenize(retrievalText),
    })
  }

  for (const line of content.split(/\r?\n/)) {
    if (line.startsWith('##')) {
      if (current) {
        flush()
        current = null
      }
      const heading = line.replace(/^#+\s*/, '').trim()
      if (heading) {
        const depth = line.match(/^#+/)?.[0].length || 2
        chapterParts.splice(Math.max(0, depth - 2))
        chapterParts.push(heading)
      }
    }
    const match = line.match(articlePattern)
    if (match) {
      flush()
      const [, numeral, remainder] = match
      current = { article: `第${numeral}条`, numeral, lines: remainder ? [remainder] : [] }
    } else if (current) {
      current.lines.push(line)
    }
  }
  flush()
  return chunks
}

const configuredModel = process.env.RAG_EMBEDDING_MODEL || modelName
const catalog = JSON.parse(await readFile(path.join(ragDir, 'catalog.json'), 'utf8')) as LegalCatalog
const allSources = catalog.sources
if (!Array.isArray(allSources)) throw new Error('rag/catalog.json 必须包含 sources 数组。')
const activeSources = allSources.filter((source) => source.status === 'active')
if (activeSources.length === 0) throw new Error('rag/catalog.json 中没有 status=active 的法源。')

const knownFiles = new Set(allSources.map((source) => source.file))
const unlistedFiles = []
for await (const filename of new Bun.Glob('*.md').scan({ cwd: ragDir })) {
  if (!knownFiles.has(filename)) unlistedFiles.push(filename)
}
unlistedFiles.sort()
if (unlistedFiles.length > 0) {
  console.warn('以下 Markdown 未登记在 rag/catalog.json，本次不会进入索引：')
  for (const filename of unlistedFiles) console.warn(`  - ${filename}`)
}

const chunks: ArticleChunk[] = []
for (const source of activeSources) chunks.push(...await parseArticles(source))
if (chunks.length === 0) throw new Error('没有解析出法条，请检查 Markdown 是否按“第…条”分段。')
console.log(`已读取 ${activeSources.length} 份现行资料，共解析 ${chunks.length} 个法条块，开始生成向量。`)

const { env, pipeline } = await loadTransformers()
await configureModelRuntime(env, modelCache)
let extractor: FeatureExtractor
try {
  extractor = await pipeline('feature-extraction', configuredModel, { device: 'cpu', dtype: 'q8' })
} catch (error: unknown) {
  const modelDirectory = path.join(modelCache, configuredModel)
  const details = error instanceof Error ? error.message : String(error)
  throw new Error(
    `无法下载或加载向量模型 ${configuredModel}：${details}\n` +
    `如果当前网络无法访问 Hugging Face，请手动下载模型文件并放到：${modelDirectory}\n` +
    '至少需要 config.json、tokenizer.json、tokenizer_config.json、vocab.txt、special_tokens_map.json、onnx/model_quantized.onnx。',
  )
}

const vectors: number[][] = []
for (let start = 0; start < chunks.length; start += 32) {
  const batch = chunks.slice(start, start + 32)
  const result = await extractor(batch.map((chunk) => chunk.retrieval_text), { pooling: 'mean', normalize: true })
  vectors.push(...result.tolist())
  console.error(`已生成法条向量 ${vectors.length}/${chunks.length}`)
}

await mkdir(path.dirname(indexPath), { recursive: true })
await rm(temporaryPath, { force: true })
const database = new Database(temporaryPath)
try {
  database.exec(`
    PRAGMA journal_mode = DELETE;
    CREATE TABLE index_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE chunks (
      chunk_id TEXT PRIMARY KEY,
      source_id TEXT NOT NULL,
      title TEXT NOT NULL,
      issuer TEXT NOT NULL,
      document_type TEXT NOT NULL,
      document_number TEXT NOT NULL,
      article TEXT NOT NULL,
      article_number INTEGER,
      chapter TEXT NOT NULL,
      effective_from TEXT NOT NULL,
      effective_to TEXT,
      source_url TEXT NOT NULL,
      article_text TEXT NOT NULL,
      retrieval_text TEXT NOT NULL,
      tokens TEXT NOT NULL,
      embedding TEXT NOT NULL
    );
  `)
  const indexedAt = new Date().toISOString()
  const metadata: IndexMetadata = {
    embedding_model: configuredModel,
    active_source_count: activeSources.length,
    chunk_count: chunks.length,
    indexed_at: indexedAt,
  }
  const metaInsert = database.query('INSERT INTO index_meta(key, value) VALUES (?, ?)')
  for (const [key, value] of Object.entries(metadata)) metaInsert.run(key, JSON.stringify(value))

  const chunkInsert = database.query(`INSERT INTO chunks VALUES (
    ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
  )`)
  const insertAll = database.transaction((items: ArticleChunk[]) => {
    items.forEach((chunk, index) => chunkInsert.run(
      chunk.chunk_id,
      chunk.source_id,
      chunk.title,
      chunk.issuer,
      chunk.document_type,
      chunk.document_number,
      chunk.article,
      chunk.article_number,
      chunk.chapter,
      chunk.effective_from,
      chunk.effective_to,
      chunk.source_url,
      chunk.article_text,
      chunk.retrieval_text,
      JSON.stringify(chunk.tokens),
      JSON.stringify(vectors[index]),
    ))
  })
  insertAll(chunks)
  database.close()
  await rename(temporaryPath, indexPath)
  console.log(`法条索引已建立：${activeSources.length} 份现行资料，${chunks.length} 个法条块，向量模型 ${configuredModel}。`)
} catch (error) {
  database.close()
  await rm(temporaryPath, { force: true })
  throw error
}

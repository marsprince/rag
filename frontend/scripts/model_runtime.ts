import { createHash } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

export interface ModelCache {
  match(key: string): Promise<Response | undefined>
  put(key: string, response: Response): Promise<void>
}

export interface TransformersEnvironment {
  localModelPath: string
  allowLocalModels: boolean
  allowRemoteModels: boolean
  useFSCache: boolean
  useBrowserCache: boolean
  useCustomCache: boolean
  customCache: ModelCache | null
}

export interface EmbeddingTensor {
  tolist(): number[][]
}

export interface FeatureExtractor {
  (
    texts: string[],
    options: { pooling: 'mean'; normalize: true },
  ): Promise<EmbeddingTensor>
}

export interface TransformersModule {
  env: TransformersEnvironment
  pipeline(
    task: 'feature-extraction',
    modelName: string,
    options: { device: 'cpu'; dtype: 'q8' },
  ): Promise<FeatureExtractor>
}

const scriptDir = path.dirname(fileURLToPath(import.meta.url))
const frontendDir = path.resolve(scriptDir, '..')

export async function loadTransformers(): Promise<TransformersModule> {
  const packageEntry = path.join(
    frontendDir,
    'node_modules',
    '@huggingface',
    'transformers',
    'dist',
    'transformers.node.mjs',
  )
  const patchedEntry = path.join(frontendDir, 'node_modules', '.cache', 'askflow-transformers.node.mjs')
  const source = await readFile(packageEntry, 'utf8')
  const sharpImport = 'import * as __WEBPACK_EXTERNAL_MODULE_sharp__ from "sharp";'
  if (!source.includes(sharpImport)) {
    throw new Error('Transformers.js Node bundle layout changed; update the local image-module shim.')
  }
  const patched = source
    .replace(sharpImport, 'const __WEBPACK_EXTERNAL_MODULE_sharp__ = {};')
    .replace(
      "throw new Error('Unable to load image processing library.');",
      "createCanvasFunction = () => { throw new Error('Image processing is disabled in the legal text indexer.') };\n    loadImageFunction = async () => { throw new Error('Image processing is disabled in the legal text indexer.') };",
    )
  await mkdir(path.dirname(patchedEntry), { recursive: true })
  await writeFile(patchedEntry, patched)
  return await import(pathToFileURL(patchedEntry).href) as TransformersModule
}

export async function configureModelRuntime(
  env: TransformersEnvironment,
  modelCache: string,
): Promise<void> {
  await mkdir(modelCache, { recursive: true })
  const cacheDir = path.join(modelCache, '.transformers-cache')
  await mkdir(cacheDir, { recursive: true })

  env.localModelPath = pathToFileURL(`${path.resolve(modelCache)}${path.sep}`).href
  env.allowLocalModels = false
  env.allowRemoteModels = true
  env.useFSCache = false
  env.useBrowserCache = false
  env.useCustomCache = true
  env.customCache = {
    async match(key) {
      if (String(key).startsWith('file://')) {
        const localFile = Bun.file(fileURLToPath(key))
        if (await localFile.exists()) return new Response(localFile)
      }
      const digest = createHash('sha256').update(String(key)).digest('hex')
      const file = Bun.file(path.join(cacheDir, digest))
      return await file.exists() ? new Response(file) : undefined
    },
    async put(key, response) {
      const digest = createHash('sha256').update(String(key)).digest('hex')
      await Bun.write(path.join(cacheDir, digest), await response.arrayBuffer())
    },
  }
}

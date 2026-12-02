import { createInterface } from 'node:readline'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { configureModelRuntime, loadTransformers } from './model_runtime'
import type { FeatureExtractor } from './model_runtime'

interface EmbedRequest {
  shutdown?: boolean
  texts?: unknown
}

type EmbedResponse =
  | { vectors: number[][] }
  | { error: string }

const scriptDir = path.dirname(fileURLToPath(import.meta.url))
const projectDir = path.resolve(scriptDir, '../..')
const modelCache = process.env.RAG_MODEL_CACHE || path.join(projectDir, 'backend', '.rag-data', 'models')
const modelName = process.env.RAG_EMBEDDING_MODEL || 'Xenova/bge-small-zh-v1.5'

const { env, pipeline } = await loadTransformers()
await configureModelRuntime(env, modelCache)

let extractorPromise: Promise<FeatureExtractor> | undefined
function getExtractor(): Promise<FeatureExtractor> {
  if (!extractorPromise) {
    extractorPromise = pipeline('feature-extraction', modelName, { device: 'cpu', dtype: 'q8' })
  }
  return extractorPromise
}

function send(value: EmbedResponse): void {
  process.stdout.write(`${JSON.stringify(value)}\n`)
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

const input = createInterface({ input: process.stdin, crlfDelay: Infinity })
for await (const line of input) {
  if (!line.trim()) continue
  try {
    const request = JSON.parse(line) as EmbedRequest
    if (request.shutdown) break
    if (!Array.isArray(request.texts) || request.texts.some((text) => typeof text !== 'string')) {
      throw new Error('texts must be an array of strings')
    }
    const extractor = await getExtractor()
    const output = await extractor(request.texts as string[], { pooling: 'mean', normalize: true })
    send({ vectors: output.tolist() })
  } catch (error) {
    send({ error: errorMessage(error) })
  }
}

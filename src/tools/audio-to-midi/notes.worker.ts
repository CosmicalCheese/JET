import { outputToNotes } from './notes'
import type { ModelOutput, NoteSettings } from './transcribe'

let output: ModelOutput | null = null

self.onmessage = (e: MessageEvent<{ id: number; output?: ModelOutput; settings: NoteSettings }>) => {
  const { id, settings } = e.data
  if (e.data.output) output = e.data.output
  if (!output) return
  try {
    const notes = outputToNotes(output, settings)
    self.postMessage({ id, notes })
  } catch (err) {
    self.postMessage({ id, error: String(err) })
  }
}

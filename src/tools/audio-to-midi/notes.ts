import { outputToNotesPoly, noteFramesToTime } from '@spotify/basic-pitch/esm/toMidi.js'
import { MODEL_SAMPLE_RATE, type ModelOutput, type Note, type NoteSettings } from './transcribe'

// Imported from the toMidi module directly so this worker does not pull in TensorFlow.js.
// Note: the library truncates hz→bin indices, hence the +1.2 / +0.2 offsets below to keep min/max pitch inclusive.

const midiToHz = (m: number) => 440 * Math.pow(2, (m - 69) / 12)
const FRAMES_PER_SECOND = MODEL_SAMPLE_RATE / 256

/** Turn raw model output into notes. Pure — runs inside the worker. */
export function outputToNotes(output: ModelOutput, s: NoteSettings): Note[] {
  // outputToNotesPoly mutates its inputs, so hand it copies.
  const frames = output.frames.map((r) => r.slice())
  const onsets = output.onsets.map((r) => r.slice())
  const minLenFrames = Math.max(1, Math.round((s.minNoteMs / 1000) * FRAMES_PER_SECOND))
  const events = outputToNotesPoly(
    frames,
    onsets,
    s.onsetThreshold,
    s.frameThreshold,
    minLenFrames,
    true,
    s.maxPitch < 108 ? midiToHz(s.maxPitch + 1.2) : null,
    s.minPitch > 21 ? midiToHz(s.minPitch + 0.2) : null,
    s.melodiaTrick,
  )
  return noteFramesToTime(events)
    .map((n) => ({
      start: n.startTimeSeconds,
      duration: n.durationSeconds,
      pitch: n.pitchMidi,
      velocity: Math.min(1, Math.max(0.05, n.amplitude)),
    }))
    .sort((a, b) => a.start - b.start || a.pitch - b.pitch)
}


import { Midi } from '@tonejs/midi'

/** Sample rate Basic Pitch expects (mono). */
export const MODEL_SAMPLE_RATE = 22050
const MODEL_URL = '/models/basic-pitch/model.json'

/** Raw model output, kept so note settings can be re-applied without re-running the model. */
export interface ModelOutput {
  frames: number[][]
  onsets: number[][]
  contours: number[][]
}

export interface NoteSettings {
  /** 0–1. Higher = fewer note starts detected. */
  onsetThreshold: number
  /** 0–1. Higher = notes end sooner / fewer quiet notes. */
  frameThreshold: number
  /** Minimum note length in milliseconds. */
  minNoteMs: number
  /** Lowest / highest pitch kept, as MIDI note numbers. */
  minPitch: number
  maxPitch: number
  /** Recover extra notes from remaining energy (slower, finds more notes). */
  melodiaTrick: boolean
}

export const DEFAULT_SETTINGS: NoteSettings = {
  onsetThreshold: 0.5,
  frameThreshold: 0.3,
  minNoteMs: 120,
  minPitch: 21, // A0
  maxPitch: 108, // C8
  melodiaTrick: true,
}

export interface Note {
  start: number
  duration: number
  pitch: number
  velocity: number // 0–1
}

/** Decode any browser-supported audio file and resample to mono 22.05 kHz. */
export async function decodeToModelRate(file: File): Promise<{ mono: Float32Array; original: AudioBuffer }> {
  const bytes = await file.arrayBuffer()
  const ctx = new AudioContext()
  let original: AudioBuffer
  try {
    original = await ctx.decodeAudioData(bytes)
  } finally {
    void ctx.close()
  }
  const length = Math.ceil(original.duration * MODEL_SAMPLE_RATE)
  const offline = new OfflineAudioContext(1, length, MODEL_SAMPLE_RATE)
  const src = offline.createBufferSource()
  src.buffer = original
  src.connect(offline.destination) // multi-channel is down-mixed to mono by the destination
  src.start()
  const rendered = await offline.startRendering()
  return { mono: rendered.getChannelData(0), original }
}

/** Run the Basic Pitch model. Loaded lazily so TensorFlow.js only downloads when used. */
export async function runModel(mono: Float32Array, onProgress: (pct: number) => void): Promise<ModelOutput> {
  const { BasicPitch } = await import('@spotify/basic-pitch')
  const basicPitch = new BasicPitch(MODEL_URL)
  const out: ModelOutput = { frames: [], onsets: [], contours: [] }
  await basicPitch.evaluateModel(
    mono,
    (f, o, c) => {
      out.frames.push(...f)
      out.onsets.push(...o)
      out.contours.push(...c)
    },
    onProgress,
  )
  return out
}

/** Snap note starts/ends to a grid of `division` notes per beat (e.g. 4 = 16ths). */
export function quantize(notes: Note[], bpm: number, division: number): Note[] {
  const step = 60 / bpm / division
  return notes.map((n) => {
    const start = Math.round(n.start / step) * step
    const end = Math.max(start + step, Math.round((n.start + n.duration) / step) * step)
    return { ...n, start, duration: end - start }
  })
}

export function buildMidi(notes: Note[], opts: { bpm: number; program: number; name: string }): Uint8Array {
  const midi = new Midi()
  midi.header.setTempo(opts.bpm)
  midi.header.name = opts.name
  const track = midi.addTrack()
  track.name = opts.name
  track.instrument.number = opts.program
  for (const n of notes) {
    track.addNote({ midi: n.pitch, time: n.start, duration: n.duration, velocity: n.velocity })
  }
  return midi.toArray()
}

const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B']
export const noteName = (m: number) => `${NOTE_NAMES[m % 12]}${Math.floor(m / 12) - 1}`

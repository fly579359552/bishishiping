const assert = require('node:assert/strict')
const test = require('node:test')
const load = require('./load-source.cjs')

function fixture() {
  const previousWindow = global.window
  const calls = { capture: 0, stopCapture: 0, startASR: 0, stopASR: 0 }
  let capture = async () => {}
  let startASR = async () => {}
  let errorMessage = null
  const settings = { dashscopeApiKey: 'fixture-only', conversationSilenceMs: 800 }
  const transcription = {
    isTranscribing: false,
    setIsTranscribing: (value) => {
      transcription.isTranscribing = value
    }
  }
  global.window = {
    api: {
      startTranscription: async () => {
        ++calls.startASR
        await startASR()
      },
      stopTranscription: async () => {
        ++calls.stopASR
      }
    }
  }
  const api = load('src/renderer/src/conversation/listening.ts', {
    sonner: { toast: () => {} },
    '@/lib/store/settings': { useSettingsStore: { getState: () => settings } },
    '@/lib/store/transcription': { useTranscriptionStore: { getState: () => transcription } },
    '@/lib/store/conversation': {
      useConversationStore: {
        getState: () => ({
          setErrorMessage: (message) => {
            errorMessage = message
          }
        })
      }
    },
    '@/lib/audio-capture': {
      startAudioCapture: async () => {
        ++calls.capture
        await capture()
      },
      stopAudioCapture: () => {
        ++calls.stopCapture
      },
      describeCaptureError: (message) => message
    }
  })
  return {
    api,
    calls,
    settings,
    transcription,
    capture: (fn) => {
      capture = fn
    },
    startASR: (fn) => {
      startASR = fn
    },
    error: () => errorMessage,
    close: () => {
      global.window = previousWindow
    }
  }
}

test('automatic listening start reuses an active recorder and coalesces concurrent starts', async () => {
  const f = fixture()
  try {
    let finish
    f.capture(
      () =>
        new Promise((resolve) => {
          finish = resolve
        })
    )
    const first = f.api.startListening()
    await f.api.startListening()
    assert.equal(f.calls.capture, 1)
    finish()
    await first
    assert.equal(f.calls.startASR, 1)
    assert.equal(f.transcription.isTranscribing, true)
    await f.api.startListening()
    assert.equal(f.calls.capture, 1)
  } finally {
    f.close()
  }
})

test('stopping while audio capture is opening prevents a late listening start', async () => {
  const f = fixture()
  try {
    let finish
    f.capture(
      () =>
        new Promise((resolve) => {
          finish = resolve
        })
    )
    const first = f.api.startListening()
    await f.api.stopListening()
    finish()
    await first
    assert.equal(f.calls.startASR, 0)
    assert.equal(f.transcription.isTranscribing, false)
    f.capture(async () => {})
    await f.api.startListening()
    assert.equal(f.transcription.isTranscribing, true)
  } finally {
    f.close()
  }
})

test('the listening toggle cancels an automatic start while capture is still opening', async () => {
  const f = fixture()
  try {
    let finish
    f.capture(
      () =>
        new Promise((resolve) => {
          finish = resolve
        })
    )
    const first = f.api.startListening()
    f.api.toggleListening()
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(f.calls.stopASR, 1)
    finish()
    await first
    assert.equal(f.calls.startASR, 0)
    assert.equal(f.transcription.isTranscribing, false)
  } finally {
    f.close()
  }
})

test('stopping during an ASR start leaves the recorder stopped after its response', async () => {
  const f = fixture()
  try {
    let finish
    f.startASR(
      () =>
        new Promise((resolve) => {
          finish = resolve
        })
    )
    const first = f.api.startListening()
    await new Promise((resolve) => setImmediate(resolve))
    await f.api.stopListening()
    finish()
    await first
    assert.equal(f.transcription.isTranscribing, false)
    assert(f.calls.stopASR >= 1)
  } finally {
    f.close()
  }
})

test('missing speech credentials produce the existing setup error and permit retry', async () => {
  const f = fixture()
  try {
    f.settings.dashscopeApiKey = ''
    await f.api.startListening()
    assert.match(f.error(), /百炼平台 API Key/)
    assert.equal(f.calls.capture, 0)
    f.settings.dashscopeApiKey = 'fixture-only'
    await f.api.startListening()
    assert.equal(f.transcription.isTranscribing, true)
    assert.equal(f.error(), null)
  } finally {
    f.close()
  }
})

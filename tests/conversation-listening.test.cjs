const assert = require('node:assert/strict')
const test = require('node:test')
const load = require('./load-source.cjs')
const fs = require('node:fs')
const path = require('node:path')
const speakingPrompt = fs.readFileSync(
  path.join(__dirname, '../src/renderer/src/lib/store/prompts/speaking-task.md'),
  'utf8'
)

const settle = () => new Promise((resolve) => setImmediate(resolve))

function fixture() {
  const handlers = new Map()
  const calls = []
  const events = []
  let sentence, ended
  let capture = async () => 'question-image'
  let pick = async () => 'region-image'
  let running = true
  let stream = async function* () {
    yield { kind: 'text', delta: 'B. By train' }
  }
  const settings = { conversationHintMode: 'auto', conversationMinChars: 4 }
  const profiles = {
    screenshot: { apiKey: 'fixture-vision-key', vision: true },
    conversation: { apiKey: 'fixture-text-key' }
  }
  const record = (mode) => (messages, signal, query) => {
    calls.push({ mode, messages, signal, query })
    return stream(signal)
  }
  const previousWindow = global.mainWindow
  global.mainWindow = {
    isDestroyed: () => false,
    webContents: { send: (channel, ...args) => events.push([channel, ...args]) }
  }
  const api = load('src/main/conversation.ts', {
    electron: { app: { on: () => {} }, ipcMain: { handle: (name, fn) => handlers.set(name, fn) } },
    './ai': {
      getHintStream: record('conversation'),
      getSolutionStream: record('screenshot'),
      getSpeakingStream: (messages, systemPrompt, signal, query) => {
        calls.push({ mode: 'screenshot', messages, systemPrompt, signal, query })
        return stream(signal)
      }
    },
    './take-screenshot': { takeScreenshot: () => capture() },
    './settings': {
      settings,
      getModeProfile: (mode) => profiles[mode],
      onSettingsChanged: () => {}
    },
    './save-conversation': { saveConversation: async () => {}, saveConversationSync: () => {} },
    './transcription': {
      isTranscriptionRunning: () => running,
      onConversationSentence: (fn) => {
        sentence = fn
      },
      onTranscriptionEnd: (fn) => {
        ended = fn
      }
    },
    './mobile-sync': { markMobileDirty: () => {}, registerMobileSource: () => {} }
  })
  return {
    api,
    calls,
    events,
    settings,
    profiles,
    invoke: (name, ...args) => handlers.get(name)(null, ...args),
    snapshot: () => handlers.get('conversation:get-snapshot')(),
    sentence: (text, final = true) => sentence(text, final),
    end: () => {
      running = false
      ended()
    },
    capture: (fn) => {
      capture = fn
    },
    pick: (fn) => {
      pick = fn
    },
    captureRegion: () => api.captureListeningQuestion(() => pick()),
    stream: (fn) => {
      stream = fn
    },
    close: () => {
      api.clearConversation()
      global.mainWindow = previousWindow
    }
  }
}

test('ordinary conversation continues to use text-only hints and its own profile', async () => {
  const f = fixture()
  try {
    f.sentence('How do you design a reliable service?')
    await settle()
    assert.equal(f.calls[0].mode, 'conversation')
    assert.equal(typeof f.calls[0].messages[0].content, 'string')
    assert.equal(f.snapshot().question.enabled, false)
  } finally {
    f.close()
  }
})

test('audio heard before capturing is combined with the image through the screenshot API', async () => {
  const f = fixture()
  try {
    f.api.setListeningQuestionMode(true)
    f.sentence('She will travel by train tomorrow.')
    assert.equal(f.calls.length, 0)
    await f.api.captureListeningQuestion()
    await settle()
    assert.equal(f.calls[0].mode, 'screenshot')
    const [image, text] = f.calls[0].messages[0].content
    assert.deepEqual(image, { type: 'image', image: 'data:image/png;base64,question-image' })
    assert.match(text.text, /She will travel by train tomorrow/)
    assert.equal(f.snapshot().hints[0].status, 'done')
    assert.equal(f.snapshot().listening, true)
  } finally {
    f.close()
  }
})

test('one question keeps all its sentences and updates one answer card', async () => {
  const f = fixture()
  try {
    f.api.setListeningQuestionMode(true)
    await f.api.captureListeningQuestion()
    assert.equal(f.calls.length, 0)
    for (let n = 0; n < 25; n++) {
      f.sentence(`Listening passage sentence ${n}.`)
      await settle()
    }
    assert.equal(f.snapshot().hints.length, 1)
    const text = f.calls.at(-1).messages[0].content[1].text
    assert.match(text, /sentence 0\./)
    assert.match(text, /sentence 24\./)
    assert.equal(f.snapshot().hints[0].toId, 25)
  } finally {
    f.close()
  }
})

test('manual mode waits for the hint action, including while a sentence is partial', async () => {
  const f = fixture()
  try {
    f.settings.conversationHintMode = 'manual'
    f.api.setListeningQuestionMode(true)
    await f.api.captureListeningQuestion()
    f.sentence('The train leaves at', false)
    assert.equal(f.calls.length, 0)
    f.api.requestHint()
    await settle()
    assert.match(f.calls[0].messages[0].content[1].text, /The train leaves at/)
    assert.equal(f.snapshot().hints[0].source, 'manual')
  } finally {
    f.close()
  }
})

test('next question drops old image, text, unfinished speech and in-flight answer', async () => {
  const f = fixture()
  try {
    f.api.setListeningQuestionMode(true)
    await f.api.captureListeningQuestion()
    f.stream(async function* (signal) {
      await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }))
      yield { kind: 'text', delta: 'stale answer' }
    })
    f.sentence('Old question is about trains.')
    const old = f.calls.at(-1)
    f.sentence('Old sentence still growing', false)
    f.capture(async () => 'next-image')
    await f.invoke('conversation:next-question')
    f.sentence('Tail of old sentence', true)
    f.stream(async function* () {
      yield { kind: 'text', delta: 'A. On Monday' }
    })
    f.sentence('New question is about Monday.')
    await settle()
    assert.equal(old.signal.aborted, true)
    const message = f.calls.at(-1).messages[0].content
    assert.equal(message[0].image, 'data:image/png;base64,next-image')
    assert.doesNotMatch(message[1].text, /Old|Tail/)
    assert.match(message[1].text, /Monday/)
    assert.equal(f.snapshot().hints[0].text, 'A. On Monday')
    assert.equal(f.snapshot().listening, true)
  } finally {
    f.close()
  }
})

test('cancelled region pick retains the previous question and has no extra API call', async () => {
  const f = fixture()
  try {
    f.api.setListeningQuestionMode(true)
    await f.api.captureListeningQuestion()
    f.pick(async () => null)
    await f.captureRegion()
    assert.equal(f.snapshot().question.image, 'question-image')
    assert.equal(f.snapshot().question.capturing, false)
    assert.equal(f.calls.length, 0)
  } finally {
    f.close()
  }
})

test('clear and stop invalidate screenshots which finish later', async () => {
  const f = fixture()
  try {
    f.api.setListeningQuestionMode(true)
    for (const stop of [() => f.api.stopHints(), () => f.api.clearConversation()]) {
      let finish
      f.capture(
        () =>
          new Promise((resolve) => {
            finish = resolve
          })
      )
      const pending = f.api.captureListeningQuestion()
      assert.equal(f.snapshot().question.capturing, true)
      stop()
      finish('stale-image')
      await pending
      assert.equal(f.snapshot().question.image, null)
      assert.equal(f.snapshot().question.capturing, false)
    }
  } finally {
    f.close()
  }
})

test('a cancelled recapture leaves the current answer streaming', async () => {
  const f = fixture()
  try {
    f.api.setListeningQuestionMode(true)
    await f.api.captureListeningQuestion()
    f.stream(async function* (signal) {
      await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }))
      yield { kind: 'text', delta: 'late cancelled chunk' }
    })
    f.sentence('The answer is about a train.')
    const current = f.calls.at(-1)
    f.pick(async () => null)
    await f.captureRegion()
    assert.equal(current.signal.aborted, false)
    assert.equal(f.snapshot().hints[0].status, 'streaming')
    assert.equal(f.snapshot().question.image, 'question-image')
  } finally {
    f.close()
  }
})

test('sentences finalized during a cancelled or failed recapture still update the answer', async () => {
  for (const fails of [false, true]) {
    const f = fixture()
    try {
      f.api.setListeningQuestionMode(true)
      await f.api.captureListeningQuestion()
      f.sentence('The first part of the passage.')
      await settle()
      let finish
      const pending = f.api.captureListeningQuestion(
        () =>
          new Promise((resolve, reject) => {
            finish = () => (fails ? reject(new Error('fixture capture failure')) : resolve(null))
          })
      )
      f.sentence('The final part says train.')
      assert.equal(f.calls.length, 1)
      finish()
      await pending
      await settle()
      assert.equal(f.calls.length, 2)
      assert.match(f.calls.at(-1).messages[0].content[1].text, /final part says train/)
      assert.equal(f.snapshot().question.image, 'question-image')
    } finally {
      f.close()
    }
  }
})

test('an automatic answer withdrawn for more speech resumes after switching to manual', async () => {
  const f = fixture()
  try {
    f.api.setListeningQuestionMode(true)
    await f.api.captureListeningQuestion()
    f.stream(async function* (signal) {
      await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }))
      yield { kind: 'text', delta: 'late withdrawn chunk' }
    })
    f.sentence('The train leaves soon.')
    f.sentence('There is more to say', false)
    assert.equal(f.snapshot().hints[0].status, 'waiting')
    f.settings.conversationHintMode = 'manual'
    f.stream(async function* () {
      yield { kind: 'text', delta: 'B' }
    })
    f.sentence('Yes.', true)
    await settle()
    assert.equal(f.snapshot().hints[0].status, 'done')
    assert.equal(f.snapshot().hints[0].text, 'B')
  } finally {
    f.close()
  }
})

test('finalizing the same partial sentence during a cancelled recapture refreshes its answer', async () => {
  const f = fixture()
  try {
    f.api.setListeningQuestionMode(true)
    f.sentence('She will go by', false)
    await f.api.captureListeningQuestion()
    await settle()
    let finish
    const pending = f.api.captureListeningQuestion(
      () =>
        new Promise((resolve) => {
          finish = resolve
        })
    )
    f.sentence('She will go by train tomorrow.', true)
    finish(null)
    await pending
    await settle()
    assert.equal(f.calls.length, 2)
    assert.match(f.calls.at(-1).messages[0].content[1].text, /train tomorrow/)
  } finally {
    f.close()
  }
})

test('capture failures are visible and unsupported vision profiles never receive images', async () => {
  const f = fixture()
  try {
    f.api.setListeningQuestionMode(true)
    f.capture(async () => undefined)
    await f.api.captureListeningQuestion()
    assert(
      f.events.some(
        ([channel, text]) => channel === 'conversation-notice' && text.includes('未能截取')
      )
    )
    f.capture(async () => 'question-image')
    f.profiles.screenshot.vision = false
    await f.api.captureListeningQuestion()
    f.sentence('She will take the train.')
    await settle()
    assert.equal(f.calls.length, 0)
    assert.equal(f.snapshot().hints[0].status, 'error')
    assert.match(f.snapshot().hints[0].error, /截图模式/)
  } finally {
    f.close()
  }
})

test('turning listening questions off restores ordinary text hints', async () => {
  const f = fixture()
  try {
    f.api.setListeningQuestionMode(true)
    await f.api.captureListeningQuestion()
    f.sentence('By train.')
    await settle()
    f.api.setListeningQuestionMode(false)
    f.sentence('Tell me about yourself.')
    await settle()
    assert.equal(f.calls.at(-1).mode, 'conversation')
    assert.equal(f.snapshot().question.image, null)
    assert.equal(f.snapshot().hints.length, 1)
  } finally {
    f.close()
  }
})

test('spoken topics generate preparation notes and a two-minute answer without an image', async () => {
  const f = fixture()
  try {
    f.api.setListeningQuestionMode(true)
    f.invoke('conversation:set-question-type', 'speaking', speakingPrompt)
    f.sentence('Describe a place you would like to visit and explain why.')
    await settle()
    assert.equal(f.calls.length, 1)
    assert.equal(f.calls[0].mode, 'screenshot')
    const content = f.calls[0].messages[0].content
    assert.equal(content.length, 1)
    assert.equal(content[0].type, 'text')
    assert.match(f.calls[0].systemPrompt, /60 秒/)
    assert.match(f.calls[0].systemPrompt, /220–260/)
    assert.match(f.calls[0].systemPrompt, /完整英文回答/)
    assert.match(content[0].text, /place you would like to visit/)
    assert.equal(f.snapshot().question.image, null)
  } finally {
    f.close()
  }
})

test('a speaking topic screenshot can generate an answer before any speech is heard', async () => {
  const f = fixture()
  try {
    f.api.setListeningQuestionMode(true)
    f.api.setAudioQuestionType('speaking', speakingPrompt)
    await f.api.captureListeningQuestion()
    await settle()
    assert.equal(f.calls.length, 1)
    assert.equal(f.calls[0].messages[0].content[0].type, 'image')
    assert.match(f.calls[0].messages[0].content[1].text, /暂无语音转录/)
    assert.equal(f.snapshot().hints[0].status, 'done')
    f.sentence('Explain why you remember this person.')
    await settle()
    assert.equal(f.snapshot().hints.length, 2)
    assert.match(f.calls.at(-1).messages[0].content[1].text, /remember this person/)
  } finally {
    f.close()
  }
})

test('manual speaking mode waits for an explicit request and requires topic input', async () => {
  const f = fixture()
  try {
    f.settings.conversationHintMode = 'manual'
    f.api.setListeningQuestionMode(true)
    f.api.setAudioQuestionType('speaking', speakingPrompt)
    f.api.requestHint()
    assert.equal(f.calls.length, 0)
    assert(
      f.events.some(
        ([name, message]) => name === 'conversation-notice' && message.includes('还没有话题')
      )
    )
    f.sentence('Should students learn practical skills at school?')
    assert.equal(f.calls.length, 0)
    f.api.requestHint()
    await settle()
    assert.match(f.calls[0].systemPrompt, /明确立场、理由、具体例子/)
  } finally {
    f.close()
  }
})

test('switching question types stops stale answers and reuses the current topic input', async () => {
  const f = fixture()
  try {
    f.api.setListeningQuestionMode(true)
    await f.api.captureListeningQuestion()
    f.stream(async function* (signal) {
      await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }))
      yield { kind: 'text', delta: 'stale listening answer' }
    })
    f.sentence('Describe your favourite journey.')
    const previous = f.calls.at(-1)
    f.stream(async function* () {
      yield { kind: 'text', delta: 'Speaking answer' }
    })
    f.api.setAudioQuestionType('speaking', speakingPrompt)
    await settle()
    assert.equal(previous.signal.aborted, true)
    assert.equal(f.snapshot().hints.at(-1).text, 'Speaking answer')
    assert.match(f.calls.at(-1).messages[0].content[1].text, /favourite journey/)
    assert.equal(f.snapshot().question.image, 'question-image')
    f.invoke('conversation:set-question-type', 'invalid')
    assert.equal(f.snapshot().question.type, 'speaking')
  } finally {
    f.close()
  }
})

test('next audio-only speaking question keeps listening and waits for the new topic', async () => {
  const f = fixture()
  try {
    f.api.setListeningQuestionMode(true)
    f.api.setAudioQuestionType('speaking', speakingPrompt)
    f.sentence('Describe an old journey.')
    await settle()
    f.capture(async () => {
      throw new Error('Audio-only next question should not capture')
    })
    await f.invoke('conversation:next-question')
    assert.equal(f.snapshot().question.type, 'speaking')
    assert.equal(f.snapshot().question.image, null)
    assert.equal(f.snapshot().listening, true)
    assert.equal(f.calls.length, 1)
    f.sentence('Describe a person who helped you.')
    await settle()
    const prompt = f.calls.at(-1).messages[0].content[0].text
    assert.match(prompt, /person who helped you/)
    assert.doesNotMatch(prompt, /old journey/)
  } finally {
    f.close()
  }
})

test('question-type hotkey enables oral tasks from ordinary conversation and preserves listening', async () => {
  const f = fixture()
  try {
    f.sentence('Earlier ordinary conversation.')
    await settle()
    const type = f.invoke('conversation:toggle-question-type', speakingPrompt)
    assert.equal(type, 'speaking')
    assert.equal(f.snapshot().question.enabled, true)
    assert.equal(f.snapshot().utterances.length, 0)
    assert.equal(f.snapshot().listening, true)
    f.sentence('Describe a city you enjoyed visiting.')
    await settle()
    assert.match(f.calls.at(-1).systemPrompt, /完整英文回答/)
  } finally {
    f.close()
  }
})

test('question-type hotkey toggles using main state and keeps the current question input', async () => {
  const f = fixture()
  try {
    f.api.setListeningQuestionMode(true)
    await f.api.captureListeningQuestion()
    f.sentence('Describe your favourite train journey.')
    await settle()
    assert.equal(f.invoke('conversation:toggle-question-type', speakingPrompt), 'speaking')
    await settle()
    assert.match(f.calls.at(-1).systemPrompt, /完整英文回答/)
    assert.match(f.calls.at(-1).messages[0].content[1].text, /favourite train journey/)
    assert.equal(f.invoke('conversation:toggle-question-type', speakingPrompt), 'listening')
    await settle()
    assert.equal(f.snapshot().question.image, 'question-image')
    assert.equal(f.snapshot().utterances.length, 1)
    assert.equal(f.calls.at(-1).systemPrompt, undefined)
    assert(
      f.events.some(
        ([name, message]) =>
          name === 'conversation-notice' && message.includes('已切换到听力选择题')
      )
    )
  } finally {
    f.close()
  }
})

test('manual question-type hotkey waits for the generate action', async () => {
  const f = fixture()
  try {
    f.settings.conversationHintMode = 'manual'
    f.api.setListeningQuestionMode(true)
    f.sentence('Describe a skill you would like to learn.')
    f.invoke('conversation:toggle-question-type', speakingPrompt)
    assert.equal(f.calls.length, 0)
    f.api.requestHint()
    await settle()
    assert.match(f.calls[0].systemPrompt, /220–260/)
    assert.match(f.calls[0].messages[0].content[0].text, /skill you would like to learn/)
  } finally {
    f.close()
  }
})

test('switching from speaking to listening requests capture when transcription is stopped', () => {
  const f = fixture()
  try {
    f.settings.conversationHintMode = 'manual'
    f.api.setListeningQuestionMode(true)
    f.api.setAudioQuestionType('speaking', speakingPrompt)
    f.end()
    f.api.setAudioQuestionType('listening')
    assert.equal(f.events.filter(([name]) => name === 'conversation-start-listening').length, 1)
    f.api.setAudioQuestionType('listening')
    assert.equal(f.events.filter(([name]) => name === 'conversation-start-listening').length, 1)
  } finally {
    f.close()
  }
})

test('question-type hotkey requests listening on the same transition but leaves active ASR running', () => {
  const f = fixture()
  try {
    f.api.setListeningQuestionMode(true)
    f.api.setAudioQuestionType('speaking', speakingPrompt)
    f.invoke('conversation:toggle-question-type', speakingPrompt)
    assert.equal(f.events.filter(([name]) => name === 'conversation-start-listening').length, 0)
    f.api.setAudioQuestionType('speaking', speakingPrompt)
    f.end()
    f.invoke('conversation:toggle-question-type', speakingPrompt)
    assert.equal(f.events.filter(([name]) => name === 'conversation-start-listening').length, 1)
  } finally {
    f.close()
  }
})

test('entering speaking by dropdown or first hotkey starts ASR for audio-only topics', async () => {
  for (const viaHotkey of [false, true]) {
    const f = fixture()
    try {
      f.end()
      if (viaHotkey) f.invoke('conversation:toggle-question-type', speakingPrompt)
      else {
        f.api.setListeningQuestionMode(true)
        f.api.setAudioQuestionType('speaking', speakingPrompt)
      }
      assert.equal(f.events.filter(([name]) => name === 'conversation-start-listening').length, 1)
      f.sentence('Describe a person who taught you something important.')
      await settle()
      assert.equal(f.calls.at(-1).messages[0].content.length, 1)
      assert.match(f.calls.at(-1).messages[0].content[0].text, /taught you something important/)
      assert.match(f.calls.at(-1).systemPrompt, /完整英文回答/)
    } finally {
      f.close()
    }
  }
})

test('reenabling a selected speaking type resumes listening once', () => {
  const f = fixture()
  try {
    f.api.setListeningQuestionMode(true)
    f.api.setAudioQuestionType('speaking', speakingPrompt)
    f.api.setListeningQuestionMode(false)
    f.end()
    f.api.setListeningQuestionMode(true)
    assert.equal(f.snapshot().question.type, 'speaking')
    assert.equal(f.events.filter(([name]) => name === 'conversation-start-listening').length, 1)
    f.api.setListeningQuestionMode(true)
    assert.equal(f.events.filter(([name]) => name === 'conversation-start-listening').length, 1)
  } finally {
    f.close()
  }
})

test('Chinese and English exam-control speech keeps the completed oral answer intact', async () => {
  const f = fixture()
  try {
    f.api.setListeningQuestionMode(true)
    f.api.setAudioQuestionType('speaking', speakingPrompt)
    f.sentence('Describe your favourite city.')
    await settle()
    const original = { ...f.snapshot().hints[0] }
    for (const cue of [
      '现在可以开始作答了。',
      'You may begin speaking now.',
      'Your preparation time is over. Please start your answer.'
    ]) {
      f.sentence(cue, false)
      f.sentence(cue, true)
      await settle()
    }
    assert.equal(f.calls.length, 1)
    assert.deepEqual(f.snapshot().hints[0], original)
    assert.equal(f.snapshot().utterances.length, 4)
    f.sentence('Explain why you like this city.')
    await settle()
    assert.equal(f.snapshot().hints.length, 2)
    assert.deepEqual(f.snapshot().hints[0], original)
    const input = f.calls.at(-1).messages[0].content[0].text
    assert.match(input, /favourite city/)
    assert.match(input, /Explain why/)
    assert.doesNotMatch(input, /可以开始|begin speaking|preparation time/)
    assert.doesNotMatch(f.calls.at(-1).query, /begin speaking/)
  } finally {
    f.close()
  }
})

test('later oral speech appends an independent answer without withdrawing a streaming answer', async () => {
  const f = fixture()
  try {
    let finish
    f.api.setListeningQuestionMode(true)
    f.api.setAudioQuestionType('speaking', speakingPrompt)
    f.stream(async function* () {
      yield { kind: 'text', delta: 'Original oral answer' }
      await new Promise((resolve) => {
        finish = resolve
      })
      yield { kind: 'text', delta: ' finished.' }
    })
    f.sentence('Describe an important experience.')
    await settle()
    f.sentence('You may begin speaking now.', false)
    f.sentence('You may begin speaking now.', true)
    assert.equal(f.snapshot().hints[0].text, 'Original oral answer')
    assert.equal(f.snapshot().hints[0].status, 'streaming')
    f.stream(async function* () {
      yield { kind: 'text', delta: 'New oral answer' }
    })
    f.sentence('Include what you learned from the experience.')
    await settle()
    assert.equal(f.snapshot().hints.length, 2)
    assert.equal(f.snapshot().hints[0].text, 'Original oral answer')
    assert.equal(f.snapshot().hints[1].text, 'New oral answer')
    finish()
    await settle()
    assert.equal(f.snapshot().hints[0].text, 'Original oral answer finished.')
  } finally {
    f.close()
  }
})

test('oral history survives next question while old transcript stays out of the new request', async () => {
  const f = fixture()
  try {
    f.api.setListeningQuestionMode(true)
    f.api.setAudioQuestionType('speaking', speakingPrompt)
    f.sentence('Describe an old journey.')
    await settle()
    const old = { ...f.snapshot().hints[0] }
    await f.api.nextAudioQuestion()
    assert.deepEqual(f.snapshot().hints[0], old)
    f.sentence('Describe a helpful teacher.')
    await settle()
    assert.equal(f.snapshot().hints.length, 2)
    assert.deepEqual(f.snapshot().hints[0], old)
    assert.match(f.calls.at(-1).messages[0].content[0].text, /helpful teacher/)
    assert.doesNotMatch(f.calls.at(-1).messages[0].content[0].text, /old journey/)
    assert.doesNotMatch(f.calls.at(-1).query, /old journey/)
    assert.equal(f.snapshot().listening, true)
    f.api.clearConversation()
    assert.equal(f.snapshot().hints.length, 0)
  } finally {
    f.close()
  }
})

test('next oral question during a partial sentence keeps old IDs closed and hears the new topic', async () => {
  const f = fixture()
  try {
    f.api.setListeningQuestionMode(true)
    f.api.setAudioQuestionType('speaking', speakingPrompt)
    f.sentence('Describe an old journey.')
    await settle()
    f.sentence('Old transition still in progress', false)
    await f.api.nextAudioQuestion()
    assert.equal(f.snapshot().utterances.at(-1).final, true)
    f.sentence('Old transition finished', true)
    f.sentence('Describe a teacher you admire.')
    await settle()
    assert.equal(f.calls.length, 2)
    assert.match(f.calls.at(-1).messages[0].content[0].text, /teacher you admire/)
    assert.doesNotMatch(f.calls.at(-1).messages[0].content[0].text, /old journey|Old transition/)
    assert.equal(f.snapshot().hints.length, 2)
  } finally {
    f.close()
  }
})

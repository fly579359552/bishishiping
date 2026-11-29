const assert = require('node:assert/strict')
const test = require('node:test')
const fs = require('node:fs')
const path = require('node:path')
const load = require('./load-source.cjs')

test('oral requests use the screenshot profile and speaking system prompt without the screenshot scene', async () => {
  const requests = []
  const modes = []
  const speakingPrompt = fs.readFileSync(
    path.join(__dirname, '../src/renderer/src/lib/store/prompts/speaking-task.md'),
    'utf8'
  )
  const ai = load('src/main/ai.ts', {
    './settings': {
      settings: {
        customPrompt: 'Only write TypeScript code.',
        conversationPrompt: 'Only write Chinese hints.'
      },
      getModeProfile: (mode) => {
        modes.push(mode)
        return {
          apiKey: 'fixture-only',
          apiBaseURL: 'https://example.com/v1',
          model: 'fixture-vision'
        }
      }
    },
    './knowledge': { getKnowledgePrompt: () => 'User reference material.' },
    './external-knowledge': {
      getExternalReference: async () => '',
      withReference: (messages) => messages
    },
    './api-fetch': {
      apiFetch: () => {
        throw new Error('Fixture must not send network requests')
      }
    },
    '@ai-sdk/openai-compatible': { createOpenAICompatible: () => ({ chatModel: (id) => id }) },
    ai: {
      streamText: (options) => {
        requests.push(options)
        return { fullStream: [] }
      }
    }
  })
  for await (const chunk of ai.getSpeakingStream([], speakingPrompt)) void chunk
  assert.equal(modes.at(-1), 'screenshot')
  assert.match(requests[0].system, /完整英文回答/)
  assert.match(requests[0].system, /220–260/)
  assert.match(requests[0].system, /User reference material/)
  assert.doesNotMatch(requests[0].system, /Only write/)
  for await (const chunk of ai.getSolutionStream([])) void chunk
  assert.match(requests[1].system, /Only write TypeScript code/)
})

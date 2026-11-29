const assert = require('node:assert/strict')
const test = require('node:test')
const load = require('./load-source.cjs')
const { isSpeakingCue } = load('src/shared/speaking-cues.ts')

for (const text of [
  '可以开始作答。',
  '您现在可以开始回答了。',
  '准备时间结束，现在可以开始作答。',
  '请开始你的回答',
  '请在提示音后开始作答',
  '您有两分钟的作答时间。',
  '录音已经开始。',
  '请停止作答。',
  'You may begin speaking now.',
  'Now, you may begin speaking.',
  'Your preparation time is over. Now please start speaking.',
  'You may now speak.',
  '准备时间结束。You may now begin your response.',
  'You can now start your answer.',
  'Your preparation time is over. Please start speaking now.',
  'Your preparation time has now ended. You may begin your response.',
  'You have one minute to prepare.',
  'You have two minutes to answer the question.',
  'Please begin after the beep.',
  'Your time starts now.',
  'Please stop speaking now.'
]) {
  test(`recognizes a spoken exam-control cue: ${text}`, () =>
    assert.equal(isSpeakingCue(text), true))
}

for (const text of [
  'Describe a person you admire.',
  'You may begin by describing a journey you enjoyed.',
  'Please start your answer by explaining why education matters.',
  'Now please start your answer by discussing a teacher you admire.',
  'You have two minutes to describe a place you enjoy visiting.',
  'Your preparation time is over. Describe a person who taught you a skill.',
  '谈谈你第一次开始作答时的感受。',
  '请开始描述你最喜欢的城市。',
  '可以开始作答。请谈谈一次难忘的经历。',
  '',
  '   '
]) {
  test(`keeps topic-bearing or empty text: ${text}`, () => assert.equal(isSpeakingCue(text), false))
}

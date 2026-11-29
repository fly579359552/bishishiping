/** Match complete exam-control announcements; topic-bearing text must remain available. */
const CUE_PREFIXES = [
  /^(?:好的?)?(?:现在|接下来|下面)?(?:请)?(?:你|您)?(?:现在)?(?:可以)?开始(?:你|您)?的?(?:作答|回答|答题|说话|发言|陈述)(?:了|吧)?/,
  /^(?:请)?(?:在)?提示音后开始(?:作答|回答|答题|说话)/,
  /^(?:你|您)?的?(?:准备|思考)(?:时间)?(?:已|已经)?(?:结束|到了|用完)(?:了)?/,
  /^(?:你|您)?有(?:(?:一|1)分钟|(?:两|二|2)分钟|(?:六十|60|一百二十|120)秒)的?(?:准备|作答|回答|答题|陈述|说话)(?:时间)?/,
  /^(?:录音|作答|回答)(?:即将|现在|已经|已)?开始(?:了)?/,
  /^(?:请)?(?:停止|结束)(?:作答|回答|答题|说话|陈述|录音)/,
  /^(?:作答|回答|录音)(?:时间)?(?:已经|已)?结束(?:了)?/,
  /^(?:(?:now|please)\s+)*(?:you\s+(?:may|can|should)\s+)?(?:(?:now|please)\s+)*(?:start|begin)(?:\s+(?:your\s+)?(?:answer|response|speaking|answering|responding|talking))?(?:\s+now)?(?:\s+after\s+(?:the\s+)?(?:beep|tone))?\b/,
  /^(?:(?:now|please)\s+)*you\s+(?:may|can|should)\s+(?:(?:now|please)\s+)*(?:answer|respond|speak)(?:\s+now)?\b/,
  /^please\s+(?:answer|respond|speak)(?:\s+now)?\b/,
  /^(?:your|the)\s+(?:preparation|thinking|prep|answer|response|speaking)\s+time\s+(?:is\s+(?:now\s+)?(?:up|over|finished)|has\s+(?:now\s+)?(?:ended|finished))\b/,
  /^you\s+(?:have|will\s+have)\s+(?:(?:one|two|1|2)\s+minutes?|(?:sixty|60|120)\s+seconds?)\s+(?:to\s+(?:prepare|think|answer|respond|speak)(?:\s+(?:the|this)\s+question)?|(?:for|of)\s+(?:preparation|your\s+answer|your\s+response|speaking))\b/,
  /^(?:your|the)\s+(?:(?:answer|response|preparation)\s+)?time\s+(?:starts?|begins?)\s+now\b/,
  /^(?:please\s+)?stop\s+(?:speaking|answering|responding|recording)(?:\s+now)?\b/,
  /^(?:your\s+)?time\s+is\s+up\b/
]

export function isSpeakingCue(text: string): boolean {
  let remaining = text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[。！？.!?，,；;：:\n]/g, ' ')
    .replace(/([\u3400-\u9fff])\s+(?=[\u3400-\u9fff])/g, '$1')
    .replace(/\s+/g, ' ')
    .trim()
  if (!remaining) return false
  while (remaining) {
    const prefix = CUE_PREFIXES.find((pattern) => pattern.test(remaining))
    if (!prefix) return false
    remaining = remaining.replace(prefix, '').trim()
  }
  return true
}

import { contentMetadata, handwritingWordsPerMinute } from "./contentMeta"

// reading-time tests Unicode character ranges several times per character.
// When none of its standalone-word scripts occur, only its four separators
// matter. Keep its original tokenizer for mixed-script text, including
// punctuation after ideographs. Do not treat other Unicode spaces as breaks.
function noteStats(text: string) {
  if (/[\u3040-\u309f\u4e00-\u9fff\uac00-\ud7a3\ud840-\ud87a]/.test(text)) {
    const { words, readingTimeMs } = contentMetadata([text])
    return { words, time: readingTimeMs }
  }
  let words = 0
  let inside = false
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    if (code === 32 || code === 10 || code === 13 || code === 9) {
      inside = false
    } else if (!inside) {
      words++
      inside = true
    }
  }
  // Default reading speed is 200 wpm. Round per note before aggregation.
  return { words, time: Math.round((words / 200) * 60 * 1000) }
}

export function publicationMetadata(texts: Iterable<string>) {
  let time = 0
  let words = 0
  for (const text of texts) {
    const stats = noteStats(text)
    time += stats.time
    words += stats.words
  }
  return {
    words,
    readingTimeMs: time,
    readingMinutes: Math.ceil(time / 60_000),
    handwritingMinutes: Math.ceil(words / handwritingWordsPerMinute),
  }
}

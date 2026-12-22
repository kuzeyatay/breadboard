import { test } from "node:test"
import assert from "node:assert/strict"
import readingTime from "reading-time/lib/reading-time.js"
import { publicationMetadata } from "./publicationMeta"
import { handwritingWordsPerMinute } from "./contentMeta"

function reference(texts: string[]) {
  let words = 0
  let readingTimeMs = 0
  for (const text of texts) {
    const stats = readingTime(text)
    words += stats.words
    readingTimeMs += stats.time
  }
  return {
    words,
    readingTimeMs,
    readingMinutes: Math.ceil(readingTimeMs / 60_000),
    handwritingMinutes: Math.ceil(words / handwritingWordsPerMinute),
  }
}

test("word and time totals match reading-time for character boundaries and mixed scripts", () => {
  const values = [
    "", " \t\r\n ", "A.B. 2.0\n x\t\t y", "a\u00a0b\u2009c\u000bd",
    "學習，世界。 見， :) test", "하나! 둘 !!", "ひらがなカタカナ", "😀🧪 𠀀 a⟶b",
    "math $F=ma$\n" + "an example ".repeat(1200), "\ud800 \udc00",
  ]
  for (const text of values) assert.deepEqual(publicationMetadata([text]), reference([text]))
  for (let group = 0; group <= 0xff; group++) {
    const cases = Array.from({ length: 256 }, (_, i) => {
      const c = String.fromCharCode(group * 256 + i)
      return "a" + c + "b " + c + " .!?"
    })
    assert.deepEqual(publicationMetadata(cases), reference(cases))
  }
  assert.deepEqual(publicationMetadata(values), reference(values))
  assert.deepEqual(publicationMetadata([]), reference([]))
})

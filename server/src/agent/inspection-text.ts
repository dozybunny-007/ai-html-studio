export function tokens(text: string) {
  const words = text.normalize('NFKC').toLowerCase().match(/\p{Script=Han}+|[a-z0-9]+/gu) ?? []
  return new Set(words.flatMap(word => {
    if (!/^\p{Script=Han}/u.test(word)) return [word]
    const chars = Array.from(word)
    return chars.length === 1 ? chars : chars.slice(1).map((char, index) => chars[index] + char)
  }))
}

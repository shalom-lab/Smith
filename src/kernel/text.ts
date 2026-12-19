/** Whether a UTF-16 offset falls between the two code units of a single character. */
export function splitsCharacter(text: string, index: number) {
  const unit = text.charCodeAt(index)
  const previous = text.charCodeAt(index - 1)
  return unit >= 0xdc00 && unit <= 0xdfff && previous >= 0xd800 && previous <= 0xdbff
}

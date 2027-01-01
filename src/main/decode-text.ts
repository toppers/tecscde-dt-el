/** UTF-8を第一候補とし、レガシーCDL用にShift_JIS/EUC-JPへのフォールバックを試行する。どれでも読めなければ例外。 */
export function decodeBuffer(buf: Buffer): { readonly content: string; readonly legacyEncoding?: "Shift_JIS" | "EUC-JP" } {
  const decode = (encoding: string): string => new TextDecoder(encoding, { fatal: true }).decode(buf);
  try {
    return { content: decode("utf-8") };
  } catch {
    try {
      return { content: decode("shift_jis"), legacyEncoding: "Shift_JIS" };
    } catch {
      return { content: decode("euc-jp"), legacyEncoding: "EUC-JP" };
    }
  }
}

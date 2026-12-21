export const SOURCE_LANGUAGES = [
  "Auto Detect",
  "English",
  "Chinese (Traditional)",
  "Chinese (Simplified)",
  "Indonesian",
  "Japanese",
  "Korean",
] as const;

export const TARGET_LANGUAGES = [
  "Indonesian",
  "English",
  "Chinese (Traditional, Taiwan standard)",
  "Japanese",
  "Korean",
] as const;

export type SourceLanguage = (typeof SOURCE_LANGUAGES)[number];
export type TargetLanguage = (typeof TARGET_LANGUAGES)[number];

export function isChineseSource(lang: string) {
  return lang.startsWith("Chinese");
}

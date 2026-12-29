// TECSCDE-TS内部仕様 2.2 / [[TECSCDE-DT-EL内部仕様]] 04B — __tool_info__ ブロックの抽出とスキーマ検証（ToolInfoValidator）。
//
// 外部仕様5.1.1: __tool_info__ の中身は「JSON形式」で記述される。
// `__tool_info__("name")` の直後にある波括弧のバランスを文字列リテラルを考慮して数え、
// その範囲をそのまま JSON.parse する。CDL本体の構文解析(CdlDocumentBuilder)にJSON構文
// （コロン等）を覚えさせないための前処理として、抽出した範囲は空白に置換してから
// 本体のトークナイズに渡す（行番号・桁番号を保つため改行は残す）。

import { W_CODES, layoutDiscarded } from "./messages";
import type { PaperOrientation, PaperSize } from "../model/paper";
import { CDE_FORMAT_VERSION, type ToolInfoTecsgen } from "../model/tool-info-types";
import type { Diagnostic } from "../diagnostics/types";

export interface RawToolInfoBlock {
  readonly toolName: string;
  readonly json: string;
  readonly line: number;
  readonly column: number;
  readonly startIndex: number;
  readonly endIndex: number;
}

export interface ExtractResult {
  readonly blocks: RawToolInfoBlock[];
  readonly sourceWithBlanks: string;
}

export interface PortLayout {
  readonly edge: "TOP" | "BOTTOM" | "LEFT" | "RIGHT";
  readonly offset: number;
  readonly [key: string]: unknown;
}

export interface CellLayout {
  readonly location: readonly [number, number, number, number];
  readonly region?: string;
  readonly ports?: Readonly<Record<string, PortLayout>>;
  readonly [key: string]: unknown;
}

export interface BarLayout {
  readonly dir: "H" | "V";
  readonly fixed: number;
  readonly from: number;
  readonly to: number;
  readonly [key: string]: unknown;
}

export interface JoinLayout {
  readonly cell: string;
  readonly cport: string;
  readonly targetCell: string;
  readonly eport: string;
  readonly bars: readonly BarLayout[];
  readonly [key: string]: unknown;
}

export interface ArrayElementRecord {
  readonly cell: string;
  readonly direction: "call" | "entry";
  readonly port: string;
  readonly element_count: number;
}

export interface ToolInfoTecscdeParsed {
  readonly paper?: { size: PaperSize; orientation?: PaperOrientation };
  readonly cellList: Readonly<Record<string, CellLayout>>;
  readonly joinList: Readonly<Record<string, JoinLayout>>;
  readonly arrayElements?: readonly ArrayElementRecord[];
  readonly unknownFields: Readonly<Record<string, unknown>>;
}

interface ToolInfoTecsgenJson {
  tecscde_version?: string;
  cde_format_version?: string;
  saved_at?: string;
  base_dir?: string;
  define_macro?: string[];
  import_path?: string[];
  direct_import?: string[];
  cpp?: string;
  [key: string]: unknown;
}

const VALID_PAPER_SIZES: readonly PaperSize[] = ["A4", "A3", "A2"];
const VALID_ORIENTATIONS: readonly PaperOrientation[] = ["LANDSCAPE", "PORTRAIT"];
const VALID_EDGES = ["TOP", "BOTTOM", "LEFT", "RIGHT"];
const BAR_CONNECT_EPS = 1e-3;

function lineColAt(source: string, index: number): { line: number; column: number } {
  let line = 1;
  let column = 1;
  for (let i = 0; i < index; i += 1) {
    if (source[i] === "\n") {
      line += 1;
      column = 1;
    } else {
      column += 1;
    }
  }
  return { line, column };
}

function blank(source: string, start: number, end: number): string {
  let out = "";
  for (let i = start; i < end; i += 1) {
    out += source[i] === "\n" ? "\n" : " ";
  }
  return source.slice(0, start) + out + source.slice(end);
}

function isValidCellLayout(value: unknown): value is CellLayout {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Record<string, unknown>;
  if (!Array.isArray(v.location) || v.location.length !== 4) return false;
  if (!v.location.every((n) => typeof n === "number" && Number.isFinite(n))) return false;
  if (v.ports !== undefined) {
    if (typeof v.ports !== "object" || v.ports === null) return false;
    for (const p of Object.values(v.ports as Record<string, unknown>)) {
      if (typeof p !== "object" || p === null) return false;
      const port = p as Record<string, unknown>;
      if (!VALID_EDGES.includes(port.edge as string)) return false;
      if (typeof port.offset !== "number") return false;
    }
  }
  return true;
}

function isValidBarLayout(value: unknown): value is BarLayout {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const b = value as Record<string, unknown>;
  if (b.dir !== "H" && b.dir !== "V") return false;
  if (typeof b.fixed !== "number" || !Number.isFinite(b.fixed)) return false;
  if (typeof b.from !== "number" || !Number.isFinite(b.from)) return false;
  if (typeof b.to !== "number" || !Number.isFinite(b.to)) return false;
  return true;
}

/** 三者相違一覧4-7（監査#32）: 保存済み結合経路の bar 型・有限数・向き・端点連続性を保守的に検証する。 */
function isValidJoinBars(value: unknown): value is readonly BarLayout[] {
  if (!Array.isArray(value) || value.length === 0) return false;
  if (!value.every(isValidBarLayout)) return false;
  for (let i = 1; i < value.length; i += 1) {
    const prev = value[i - 1]!;
    const next = value[i]!;
    const prevEndX = prev.dir === "H" ? prev.to : prev.fixed;
    const prevEndY = prev.dir === "H" ? prev.fixed : prev.to;
    const nextStartX = next.dir === "H" ? next.from : next.fixed;
    const nextStartY = next.dir === "H" ? next.fixed : next.from;
    if (Math.abs(prevEndX - nextStartX) > BAR_CONNECT_EPS || Math.abs(prevEndY - nextStartY) > BAR_CONNECT_EPS) {
      return false;
    }
  }
  return true;
}

/** 外部仕様2.5.5: `.` で区切った各部分を数として左から比べる。足りない部分は 0、数字でない部分は差なしとみなす。 */
function isNewerVersion(version: string, base: string): boolean {
  const [a, b] = [version, base].map((v) => String(v).split(".").map(Number)) as [number[], number[]];
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
    const difference = (a[i] ?? 0) - (b[i] ?? 0);
    if (difference) return difference > 0;
  }
  return false;
}

/** __tool_info__ ブロックの抽出・スキーマ検証を担う。副作用なし・状態を持たない（2.2節）。 */
export class ToolInfoValidator {
  static extractBlocks(source: string): ExtractResult {
    const blocks: RawToolInfoBlock[] = [];
    let working = source;
    const KEYWORD = "__tool_info__";
    let searchFrom = 0;

    for (;;) {
      const kwIndex = working.indexOf(KEYWORD, searchFrom);
      if (kwIndex === -1) break;

      let cursor = kwIndex + KEYWORD.length;
      while (/\s/.test(working[cursor] ?? "")) cursor += 1;
      if (working[cursor] !== "(") {
        searchFrom = kwIndex + KEYWORD.length;
        continue;
      }
      cursor += 1;
      while (/\s/.test(working[cursor] ?? "")) cursor += 1;
      if (working[cursor] !== '"') {
        searchFrom = kwIndex + KEYWORD.length;
        continue;
      }
      cursor += 1;
      let toolName = "";
      while (working[cursor] !== '"' && cursor < working.length) {
        toolName += working[cursor];
        cursor += 1;
      }
      cursor += 1; // closing quote
      while (/\s/.test(working[cursor] ?? "")) cursor += 1;
      if (working[cursor] !== ")") {
        searchFrom = kwIndex + KEYWORD.length;
        continue;
      }
      cursor += 1;
      while (/\s/.test(working[cursor] ?? "")) cursor += 1;
      if (working[cursor] !== "{") {
        searchFrom = kwIndex + KEYWORD.length;
        continue;
      }

      const jsonStart = cursor;
      let depth = 0;
      let inString = false;
      let escaped = false;
      let end = -1;
      for (let i = jsonStart; i < working.length; i += 1) {
        const c = working[i];
        if (inString) {
          if (escaped) {
            escaped = false;
          } else if (c === "\\") {
            escaped = true;
          } else if (c === '"') {
            inString = false;
          }
          continue;
        }
        if (c === '"') {
          inString = true;
          continue;
        }
        if (c === "{") depth += 1;
        if (c === "}") {
          depth -= 1;
          if (depth === 0) {
            end = i + 1;
            break;
          }
        }
      }

      if (end === -1) break;

      const json = working.slice(jsonStart, end);
      const { line, column } = lineColAt(source, kwIndex);
      blocks.push({ toolName, json, line, column, startIndex: kwIndex, endIndex: end });

      working = blank(working, kwIndex, end);
      searchFrom = end;
    }

    return { blocks, sourceWithBlanks: ToolInfoValidator.blankLocationInformation(working) };
  }

  /**
   * 旧世代のtecscdeが書いた`__location_information__ { … }`ブロックを空白で潰す（読み込んで無視する）。
   * 現行のtecsgen文法はこの構文を持たないため、潰さないと構文エラーになる。行番号・位置は変えない。
   * ブロックの中身は文字列を含まないので、波括弧の対応だけで終端を決める。閉じない場合は触らない。
   */
  private static blankLocationInformation(source: string): string {
    const KEYWORD = "__location_information__";
    let working = source;
    let searchFrom = 0;
    for (;;) {
      const kwIndex = working.indexOf(KEYWORD, searchFrom);
      if (kwIndex === -1) return working;
      let cursor = kwIndex + KEYWORD.length;
      while (/\s/.test(working[cursor] ?? "")) cursor += 1;
      if (working[cursor] !== "{") {
        searchFrom = kwIndex + KEYWORD.length;
        continue;
      }
      let depth = 0;
      let end = -1;
      for (let i = cursor; i < working.length; i += 1) {
        if (working[i] === "{") depth += 1;
        if (working[i] === "}") {
          depth -= 1;
          if (depth === 0) {
            end = i + 1;
            break;
          }
        }
      }
      if (end === -1) return working;
      working = blank(working, kwIndex, end);
      searchFrom = end;
    }
  }

  /** 5.1.2: JS版は解釈せず往復保持するだけ。 */
  static parseTecsgen(json: string): ToolInfoTecsgen {
    let obj: ToolInfoTecsgenJson;
    try {
      obj = JSON.parse(json) as ToolInfoTecsgenJson;
    } catch {
      return { unknownFields: {} };
    }
    const {
      tecscde_version,
      cde_format_version,
      saved_at,
      base_dir,
      define_macro,
      import_path,
      direct_import,
      cpp,
      ...rest
    } = obj;
    return {
      tecscdeVersion: tecscde_version,
      cdeFormatVersion: cde_format_version,
      savedAt: saved_at,
      baseDir: base_dir,
      defineMacro: define_macro,
      importPath: import_path,
      directImport: direct_import,
      cpp,
      unknownFields: rest,
    };
  }

  static serializeTecsgen(info: ToolInfoTecsgen): string {
    const obj: ToolInfoTecsgenJson = {
      ...info.unknownFields,
      tecscde_version: info.tecscdeVersion,
      cde_format_version: info.cdeFormatVersion,
      saved_at: info.savedAt,
      base_dir: info.baseDir,
      define_macro: info.defineMacro ? [...info.defineMacro] : undefined,
      import_path: info.importPath ? [...info.importPath] : undefined,
      direct_import: info.directImport ? [...info.directImport] : undefined,
      cpp: info.cpp,
    };
    for (const key of Object.keys(obj) as (keyof ToolInfoTecsgenJson)[]) {
      if (obj[key] === undefined) delete obj[key];
    }
    return JSON.stringify(obj, null, 2);
  }

  /** 5.1.2: 保存された形式版数が本ツールの対応版数より新しい場合は警告するが読み込みは続行する。 */
  static checkFormatVersion(info: ToolInfoTecsgen): Diagnostic | undefined {
    if (!info.cdeFormatVersion) return undefined;
    if (isNewerVersion(info.cdeFormatVersion, CDE_FORMAT_VERSION)) {
      return {
        severity: "warning",
        code: W_CODES.NEWER_FORMAT,
        message: `保存された形式版数 (${info.cdeFormatVersion}) は本ツールの対応版数 (${CDE_FORMAT_VERSION}) より新しいため、一部の情報が正しく解釈されない場合があります`,
      };
    }
    return undefined;
  }

  /** __tool_info__("tecscde") のJSONを要素単位で検証する（5.5.2）。無効な要素は破棄し警告を出す。 */
  static parseTecscde(json: string): { parsed: ToolInfoTecscdeParsed; diagnostics: Diagnostic[] } {
    const diagnostics: Diagnostic[] = [];
    let obj: Record<string, unknown>;
    try {
      obj = JSON.parse(json) as Record<string, unknown>;
    } catch {
      diagnostics.push({
        severity: "warning",
        code: W_CODES.LAYOUT_PARSE_ERROR,
        message: '__tool_info__("tecscde") のJSONを解析できませんでした。レイアウトなしで続行します',
      });
      return { parsed: { cellList: {}, joinList: {}, unknownFields: {} }, diagnostics };
    }

    const { paper, cell_list, join_list, array_elements, ...unknownFields } = obj as {
      paper?: unknown;
      cell_list?: unknown;
      join_list?: unknown;
      array_elements?: unknown;
    };

    let paperOut: ToolInfoTecscdeParsed["paper"];
    if (paper && typeof paper === "object") {
      const p = paper as Record<string, unknown>;
      const size = VALID_PAPER_SIZES.includes(p.size as PaperSize) ? (p.size as PaperSize) : undefined;
      const orientation = VALID_ORIENTATIONS.includes(p.orientation as PaperOrientation)
        ? (p.orientation as PaperOrientation)
        : undefined;
      if (size) {
        paperOut = orientation ? { size, orientation } : { size };
      }
    }

    const cellList: Record<string, CellLayout> = {};
    if (cell_list && typeof cell_list === "object") {
      for (const [name, value] of Object.entries(cell_list as Record<string, unknown>)) {
        if (isValidCellLayout(value)) {
          cellList[name] = value;
        } else {
          diagnostics.push({
            severity: "warning",
            code: W_CODES.LAYOUT_DISCARDED,
            message: `セル \`${name}\` の保存済みレイアウトは形式が不正なため破棄し、自動配置しました`,
          });
        }
      }
    }

    const joinList: Record<string, JoinLayout> = {};
    if (join_list && typeof join_list === "object") {
      for (const [key, value] of Object.entries(join_list as Record<string, unknown>)) {
        const v = value as Partial<JoinLayout> | undefined;
        if (
          v &&
          typeof v.cell === "string" &&
          typeof v.cport === "string" &&
          typeof v.targetCell === "string" &&
          typeof v.eport === "string" &&
          isValidJoinBars(v.bars)
        ) {
          joinList[key] = v as JoinLayout;
        } else {
          diagnostics.push({
            severity: "warning",
            code: W_CODES.LAYOUT_DISCARDED,
            message: `結合 \`${key}\` の保存済み経路は形式が不正なため破棄し、自動生成しました`,
          });
        }
      }
    }

    let arrayElementsOut: ArrayElementRecord[] | undefined;
    if (array_elements !== undefined) {
      if (!Array.isArray(array_elements)) {
        diagnostics.push({
          severity: "warning",
          code: W_CODES.LAYOUT_DISCARDED,
          message: layoutDiscarded("array_elements (配列ではありません)"),
        });
      } else {
        const rawElements: ArrayElementRecord[] = [];
        const keyCounts = new Map<string, number>();

        for (let idx = 0; idx < array_elements.length; idx += 1) {
          const item = array_elements[idx];
          if (
            typeof item === "object" &&
            item !== null &&
            typeof (item as Record<string, unknown>).cell === "string" &&
            ((item as Record<string, unknown>).cell as string).trim().length > 0 &&
            ((item as Record<string, unknown>).direction === "call" ||
              (item as Record<string, unknown>).direction === "entry") &&
            typeof (item as Record<string, unknown>).port === "string" &&
            ((item as Record<string, unknown>).port as string).trim().length > 0 &&
            typeof (item as Record<string, unknown>).element_count === "number" &&
            Number.isSafeInteger((item as Record<string, unknown>).element_count) &&
            ((item as Record<string, unknown>).element_count as number) >= 1 &&
            ((item as Record<string, unknown>).element_count as number) <= 1000
          ) {
            const rec: ArrayElementRecord = {
              cell: (item as Record<string, unknown>).cell as string,
              direction: (item as Record<string, unknown>).direction as "call" | "entry",
              port: (item as Record<string, unknown>).port as string,
              element_count: (item as Record<string, unknown>).element_count as number,
            };
            const key = `${rec.cell}\0${rec.direction}\0${rec.port}`;
            keyCounts.set(key, (keyCounts.get(key) ?? 0) + 1);
            rawElements.push(rec);
          } else {
            diagnostics.push({
              severity: "warning",
              code: W_CODES.LAYOUT_DISCARDED,
              message: layoutDiscarded(`array_elements[${idx}]`),
            });
          }
        }

        const duplicatedKeys = new Set<string>();
        for (const [key, count] of keyCounts.entries()) {
          if (count > 1) {
            duplicatedKeys.add(key);
            const [cell, direction, port] = key.split("\0");
            diagnostics.push({
              severity: "warning",
              code: W_CODES.LAYOUT_DISCARDED,
              message: `セル \`${cell}\` のポート \`${port}\` (${direction}) に対する array_elements 定義が重複しているため、該当キーの個数情報を除外しました`,
            });
          }
        }

        const validElements = rawElements.filter(
          (e) => !duplicatedKeys.has(`${e.cell}\0${e.direction}\0${e.port}`),
        );
        if (validElements.length > 0) {
          arrayElementsOut = validElements;
        }
      }
    }

    return {
      parsed: {
        paper: paperOut,
        cellList,
        joinList,
        ...(arrayElementsOut ? { arrayElements: arrayElementsOut } : {}),
        unknownFields,
      },
      diagnostics,
    };
  }

  static serializeTecscde(
    paperOrInfo:
      | { size: PaperSize; orientation: PaperOrientation }
      | {
          paper?: { size: PaperSize; orientation?: PaperOrientation };
          cellList?: Readonly<Record<string, CellLayout>>;
          joinList?: Readonly<Record<string, JoinLayout>>;
          unknownFields?: Readonly<Record<string, unknown>>;
          arrayElements?: readonly ArrayElementRecord[];
        },
    cellListArg?: Readonly<Record<string, CellLayout>>,
    joinListArg?: Readonly<Record<string, JoinLayout>>,
    unknownFieldsArg?: Readonly<Record<string, unknown>>,
    arrayElementsArg?: readonly ArrayElementRecord[],
  ): string {
    let paper: { size: PaperSize; orientation?: PaperOrientation } | undefined;
    let cellList: Readonly<Record<string, CellLayout>>;
    let joinList: Readonly<Record<string, JoinLayout>>;
    let unknownFields: Readonly<Record<string, unknown>>;
    let arrayElements: readonly ArrayElementRecord[] | undefined;

    if (cellListArg !== undefined) {
      paper = paperOrInfo as { size: PaperSize; orientation: PaperOrientation };
      cellList = cellListArg;
      joinList = joinListArg ?? {};
      unknownFields = unknownFieldsArg ?? {};
      arrayElements = arrayElementsArg;
    } else {
      const info = paperOrInfo as {
        paper?: { size: PaperSize; orientation?: PaperOrientation };
        cellList?: Readonly<Record<string, CellLayout>>;
        joinList?: Readonly<Record<string, JoinLayout>>;
        unknownFields?: Readonly<Record<string, unknown>>;
        arrayElements?: readonly ArrayElementRecord[];
      };
      paper = info.paper;
      cellList = info.cellList ?? {};
      joinList = info.joinList ?? {};
      unknownFields = info.unknownFields ?? {};
      arrayElements = info.arrayElements;
    }

    // tecsgen は __tool_info__ 内の空オブジェクト `{}` を構文エラー（G1016）にする
    // （tecsgen 1.9.1 で確認）。空のときはキーごと省くが、読み込み側は欠落を空として扱う。
    const obj = {
      ...unknownFields,
      ...(paper ? { paper } : {}),
      ...(Object.keys(cellList).length > 0 ? { cell_list: cellList } : {}),
      ...(Object.keys(joinList).length > 0 ? { join_list: joinList } : {}),
      ...(arrayElements && arrayElements.length > 0
        ? {
            array_elements: arrayElements.map((e) => ({
              cell: e.cell,
              direction: e.direction,
              port: e.port,
              element_count: e.element_count,
            })),
          }
        : {}),
    };
    return JSON.stringify(obj, null, 2);
  }
}

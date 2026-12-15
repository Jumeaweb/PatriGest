import type { LocatedText, PointBox } from "./types";

export type TextLine = { position: number; items: LocatedText[]; text: string };

export function fold(text: string) {
  return text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
}

export function collapse(text: string) {
  return text.replace(/\s+/gu, " ").trim();
}

export function groupLines(items: LocatedText[], tolerance: number): TextLine[] {
  const groups: { position: number; items: LocatedText[] }[] = [];
  const linePosition = (item: LocatedText) => item.line ?? item.top;
  for (const item of items.filter((word) => word.text.trim()).sort((a, b) => linePosition(a) - linePosition(b))) {
    const line = groups.at(-1);
    if (!line || linePosition(item) - line.position > tolerance) groups.push({ position: linePosition(item), items: [item] });
    else line.items.push(item);
  }
  return groups.map(({ position, items }) => {
    items.sort((a, b) => a.left - b.left);
    return { position, items, text: collapse(items.map((item) => item.text).join(" ")) };
  });
}

export function bounds(items: PointBox[]): PointBox {
  return {
    left: Math.max(0, Math.min(...items.map((item) => item.left))),
    top: Math.max(0, Math.min(...items.map((item) => item.top))),
    right: Math.min(1, Math.max(...items.map((item) => item.right))),
    bottom: Math.min(1, Math.max(...items.map((item) => item.bottom))),
  };
}

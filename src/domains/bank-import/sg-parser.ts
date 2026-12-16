import { bounds, collapse, fold, groupLines, type TextLine } from "./geometry";
import { amountPattern, dateFrom, detectInstitution, extractReferences, findDates, parseCents, readHeader, simplifyLabel } from "./sg-fields";
import type { BankStatementParser, Evidence, LocatedText, Operation, ParsedStatement, ReviewIssue, StatementBalance, StatementPage } from "./types";

function linesFor(page: StatementPage) {
  return groupLines(page.text, page.source === "native" ? 0.0045 : 0.005);
}

function marker(text: string) {
  const value = fold(text);
  if (/\b(?:total|totaux)\b.*\b(?:mouvements?|operations?)\b/u.test(value)) return "total";
  if (!/\bsolde\b/u.test(value)) return null;
  if (/\b(?:precedent|ancien|initial)\b/u.test(value)) return "opening";
  if (/\b(?:nouveau|final|cloture)\b/u.test(value)) return "closing";
  if (/\b(?:crediteur|debiteur|au|intermediaire)\b/u.test(value)) return "intermediate";
  return null;
}

function table(lines: TextLine[]) {
  for (const [index, line] of lines.entries()) {
    const words = fold(line.text);
    if (!/\bvaleur\b/u.test(words) || !/\bdebit\b/u.test(words) || !/\bcredit\b/u.test(words)) continue;
    const adjacent = lines.slice(Math.max(0, index - 1), index + 2).filter((other) => Math.abs(other.position - line.position) <= 0.008);
    const dateLine = adjacent.find((other) => /\bdate\b/u.test(fold(other.text)));
    if (!dateLine && !/\bnature\b/u.test(words)) continue;
    const find = (name: string) => line.items.find((item) => fold(item.text).includes(name));
    const debit = find("debit");
    const credit = find("credit");
    if (!debit || !credit || debit.right >= credit.right) continue;
    const debitCenter = (debit.left + debit.right) / 2;
    const creditCenter = (credit.left + credit.right) / 2;
    return {
      after: Math.max(line.position, dateLine?.position ?? 0),
      amountStart: Math.max(0.55, debitCenter - 0.18),
      splitAmount: (debitCenter + creditCenter) / 2,
      debitLeft: debit.left,
      valueStart: (find("valeur")?.left ?? 0.14) - 0.025,
      dateEnd: Math.min(0.24, (find("valeur")?.right ?? 0.2) + 0.012),
    };
  }
  return null;
}

function hasSgText(page: StatementPage) {
  const lines = linesFor(page);
  return Boolean(table(lines)) || lines.some((line) => marker(line.text) !== null && new RegExp(amountPattern).test(line.text))
    && lines.some((line) => findDates(line.text).length > 0 && new RegExp(amountPattern).test(line.text));
}

function metadata(lines: TextLine[]) {
  const full = lines.map((line) => readHeader(line.text, line.position < 0.25));
  const nonEmpty = <T>(values: (T | null)[]) => values.find((value) => value !== null) ?? null;
  const nearby = lines.map((line, index) => readHeader([line.text, lines[index + 1]?.text].filter(Boolean).join(" ")));
  return {
    identifiers: [...new Set(full.map((line) => line.accountIdentifier).filter((x) => x !== null))],
    accountType: nonEmpty(full.map((line) => line.accountType)),
    number: nonEmpty(full.map((line) => line.statementNumber)),
    period: nonEmpty(full.map((line) => line.period)) ?? nonEmpty(nearby.map((line) => line.period)),
    page: full.find((line) => line.expectedPages !== null),
  };
}

function amounts(line: TextLine, start: number, split: number, controlSource?: StatementPage["source"]) {
  return (["debit", "credit"] as const).flatMap((direction) => {
    const items = line.items.filter((item) => item.left >= start && (item.left < split) === (direction === "debit"));
    const matches = controlSource ? printedAmounts(controlText(items, controlSource))
      : [...items.map((item) => item.text).join(" ").matchAll(new RegExp(amountPattern, "gu"))];
    return matches.map((match) => ({
      direction, cents: parseCents(match[0]), signed: /^[+-]/u.test(match[0]),
    }));
  });
}


function controlText(items: LocatedText[], source: StatementPage["source"]) {
  if (source !== "ocr") return items.map(({ text }) => text).join(" ");
  const tokens = items.map((item) => ({ ...item, text: collapse(item.text.replace(/[_|]+/gu, " ").replace(/−/gu, "-")) }))
    .filter(({ text }) => text);
  return tokens.map(({ text, right }, index) => {
    const next = tokens[index + 1];
    if (next && /^[+-]$/u.test(text) && /^\d/u.test(next.text) && next.left - right <= 0.025) return text;
    return text.replace(/^[+-]\s+(?=\d)/u, (sign) => sign.trim()) + " ";
  }).join("").replace(/(?<![\p{L}\d.,:])(\d{1,3}):(?=\d{3},\d{2}(?![\d.,:]))/gu, "$1 ");
}

function printedAmounts(text: string) {
  // Do not accept the suffix of a malformed amount, such as 12:34,56.
  return [...text.matchAll(new RegExp(amountPattern, "gu"))].filter((match) => text[match.index! - 1] !== ":");
}

function operationDates(items: LocatedText[], dateEnd: number, valueStart: number) {
  const columns = items.filter((item) => item.left < dateEnd);
  const primary = findDates(columns.filter((item) => item.left < valueStart).map((item) => item.text).join(" "));
  const value = findDates(columns.filter((item) => item.left >= valueStart).map((item) => item.text).join(" "));
  return { primary, value };
}

function joinOcrRows(lines: TextLine[], amountStart: number, splitAmount: number, dateEnd: number, valueStart: number) {
  const shapes = lines.map((line) => {
    const dates = operationDates(line.items, dateEnd, valueStart);
    return { dates, values: amounts(line, amountStart, splitAmount), control: Boolean(marker(line.text)) || isFooter(line.text) };
  });
  const neighbours = shapes.map((shape, index) => {
    if (shape.control || shape.values.length > 1 || shape.dates.primary.length > 1 || shape.dates.value.length > 1) return [];
    return [index - 1, index + 1].filter((other) => {
      const next = shapes[other];
      if (!next || next.control || Math.abs(lines[index].position - lines[other].position) > 0.008) return false;
      const count = (column: "primary" | "value") => shape.dates[column].length + next.dates[column].length;
      return shape.values.length + next.values.length === 1 && count("primary") <= 1 && count("value") <= 1
        && (count("primary") + count("value") > 0)
        && ((shape.values.length === 0 && shape.dates.primary.length + shape.dates.value.length > 0)
          || (next.values.length === 0 && next.dates.primary.length + next.dates.value.length > 0));
    });
  });
  const joined: TextLine[] = [];
  let ambiguous = false;
  for (const [index, line] of lines.entries()) {
    const [other] = neighbours[index];
    if (other !== undefined && neighbours[index].length === 1 && neighbours[other].length === 1) {
      if (other > index) {
        const items = [...line.items, ...lines[other].items].sort((a, b) => a.left - b.left);
        joined.push({ items, position: line.position, text: collapse(items.map((item) => item.text).join(" ")) });
      }
    } else {
      if (other !== undefined) ambiguous = true;
      joined.push(line);
    }
  }
  return { lines: joined, ambiguous };
}

function origin(items: LocatedText[], page: StatementPage): Evidence {
  return { ...bounds(items), page: page.number, source: page.source };
}

function isFooter(text: string) {
  return /\b(?:page\s+\d+\s*(?:\/|sur)|garantie des depots|conditions generales|documents contractuels|societe generale sa)\b/u.test(fold(text));
}

function parseSg(pages: StatementPage[]): ParsedStatement {
  const ready = pages.map((page) => {
    const lines = linesFor(page);
    return { page, lines, header: table(lines), meta: metadata(lines) };
  });
  const issues: ReviewIssue[] = [];
  const issue = (severity: ReviewIssue["severity"], code: string, page?: number, lineId?: string) =>
    issues.push({ severity, code, page, lineId });

  const institution = detectInstitution(ready.map((entry) => entry.lines.map((line) => line.text).join(" ")).join(" ")) ?? "SG";
  const expectedPages = ready.find(({ meta }) => meta.page)?.meta.page?.expectedPages ?? null;
  if (expectedPages === null) issue("confirmation", "PAGE_COUNT_UNAVAILABLE");
  if (expectedPages !== null && expectedPages !== pages.length) issue("blocking", "PAGE_COUNT_MISMATCH");
  for (const { page, meta } of ready) {
    if (meta.page && (meta.page.pageNumber !== page.number || meta.page.expectedPages !== expectedPages)) {
      issue("blocking", "PAGE_NUMBER_MISMATCH", page.number);
    }
  }

  const accountIdentifiers = [...new Set(ready.flatMap(({ meta }) => meta.identifiers))];
  const ibans = accountIdentifiers.filter((identifier) => identifier.startsWith("FR"));
  const domestic = accountIdentifiers.filter((identifier) => !identifier.startsWith("FR"));
  const accountConflict = ibans.length > 1 || domestic.length > 1
    || ibans.length === 1 && domestic.length === 1 && !ibans[0].includes(domestic[0]);
  if (accountConflict) issue("blocking", "ACCOUNT_MISMATCH");
  if (!accountIdentifiers.length) issue("confirmation", "ACCOUNT_UNAVAILABLE");

  const explicitPeriods = ready.flatMap(({ meta }) => meta.period ? [meta.period] : []);
  let period = explicitPeriods[0] ?? null;
  if (period && (period.start > period.end || explicitPeriods.some((item) => item.start !== period?.start || item.end !== period?.end))) {
    issue("blocking", "PERIOD_MISMATCH");
  }

  const operations: Operation[] = [];
  const pendingDates: { operation: Operation; rawDate?: string; rawValue?: string }[] = [];
  const intermediate: StatementBalance[] = [];
  const balances: { balance: StatementBalance; index: number }[] = [];
  let opening: StatementBalance | null = null;
  let closing: StatementBalance | null = null;
  let printedDebit: number | null = null;
  let printedCredit: number | null = null;
  for (const { page, lines, header } of ready) {
    let active = Boolean(header);
    let afterTotal = false;
    let current: Operation | null = null;
    let labelStart = 0.2;
    const amountStart = header?.amountStart ?? 0.6;
    const splitAmount = header?.splitAmount ?? 0.85;
    const dateEnd = header?.dateEnd ?? 0.2;
    const inlineBalanceEnd = (header?.debitLeft ?? 0.7) - 0.02;
    const valueStart = header?.valueStart ?? 0.115;
    const body = header ? lines.filter((line) => line.position > header.after) : lines;
    const reading = page.source === "ocr" ? joinOcrRows(body, amountStart, splitAmount, dateEnd, valueStart) : { lines: body, ambiguous: false };
    if (reading.ambiguous) issue("confirmation", "AMBIGUOUS_OPERATION_ATTACHMENT", page.number);
    for (const line of reading.lines) {
      if (isFooter(line.text)) {
        current = null;
        continue;
      }
      const kind = marker(line.text);
      const values = amounts(line, amountStart, splitAmount, kind ? page.source : undefined);
      if (kind) {
        current = null;
        if (kind === "total") {
          if (!active || operations.length === 0 || !values.length) continue;
          if (printedDebit !== null || printedCredit !== null) {
            issue("warning", "MULTIPLE_TOTALS", page.number);
            continue;
          }
          if (values.length > 2 || new Set(values.map((value) => value.direction)).size !== values.length
            || values.some((value) => value.cents === null || value.cents < 0)) {
            issue("blocking", "INVALID_PRINTED_TOTALS", page.number);
            continue;
          }
          printedDebit = values.find((value) => value.direction === "debit")?.cents ?? null;
          printedCredit = values.find((value) => value.direction === "credit")?.cents ?? null;
          afterTotal = true;
        } else {
          const inlineItems = line.items.filter((item) => item.right < inlineBalanceEnd);
          const inlinePrint = kind === "intermediate" ? printedAmounts(controlText(inlineItems, page.source)) : [];
          const value = inlinePrint.length === 1 && values.length <= 1
            ? { cents: parseCents(inlinePrint[0][0]), direction: "credit", signed: /^[+-]/u.test(inlinePrint[0][0]) }
            : values.length === 1 ? values[0] : null;
          if (!value || value.cents === null) {
            if (active) issue("confirmation", "BALANCE_AMOUNT_UNCERTAIN", page.number);
            continue;
          }
          const cents = value.cents;
          const label = fold(line.text);
          const sign = /\bdebiteur\b/u.test(label) || (!/\bcrediteur\b/u.test(label) && value.direction === "debit") ? -1 : 1;
          const balance = { cents: value.signed ? cents : sign * cents, date: dateFrom(findDates(line.text)[0], period), origin: origin(line.items, page) };
          if (kind === "opening" || kind === "intermediate" && !opening && !operations.length && !afterTotal) {
            if (opening) issue("blocking", "MULTIPLE_OPENING_BALANCES", page.number);
            else opening = balance;
            active = true;
          } else if (kind === "closing") {
            closing = balance;
            break;
          } else {
            intermediate.push(balance);
            balances.push({ balance, index: operations.length });
          }
        }
        continue;
      }
      if (!active || afterTotal) continue;

      const dateItems = line.items.filter((item) => item.left < dateEnd && findDates(item.text).length > 0);
      const { primary, value } = operationDates(line.items, dateEnd, valueStart);
      const rawDate = primary.length === 1 ? primary[0] : undefined;
      const rawValue = value.length === 1 ? value[0] : undefined;
      const hasDates = primary.length + value.length > 0;
      if (primary.length > 1 || value.length > 1) {
        current = null;
        issue("confirmation", "AMBIGUOUS_OPERATION_ATTACHMENT", page.number);
      } else if (hasDates && values.length === 1 && values[0].cents !== null && values[0].cents >= 0) {
        labelStart = Math.min(0.225, Math.max(dateEnd, 0.185, ...dateItems.map((item) => item.right)) + 0.002);
        const description = line.items.filter((item) => item.left >= labelStart && item.left < amountStart).map((item) => item.text);
        current = {
          id: "p" + page.number + "-" + (operations.length + 1), date: null, valueDate: null,
          label: collapse(description.join(" ")), simplifiedLabel: null, cents: values[0].cents,
          direction: values[0].direction, references: [], origin: origin(line.items, page), review: [],
        };
        pendingDates.push({ operation: current, rawDate, rawValue });
        operations.push(current);
      } else if (hasDates && line.items.length > 1) {
        current = null;
        issue("blocking", "UNRESOLVED_OPERATION_ROW", page.number);
      } else if (current && !values.length) {
        const content = page.source === "ocr" ? line.items.filter((item) => !/^[|_]+$/u.test(item.text.trim())) : line.items;
        const nearby = page.source !== "ocr" || line.position - current.origin.bottom <= 0.025;
        if (content.length && nearby && content.every((item) => item.left >= labelStart - 0.02 && item.left < amountStart)) {
          current.label = collapse(current.label + " " + content.map((item) => item.text).join(" "));
          current.origin = { ...current.origin, ...bounds([current.origin, ...content]) };
        } else if (content.length) current = null;
      } else {
        current = null;
      }
    }
  }

  if (!period && opening?.date && closing?.date && opening.date <= closing.date) {
    period = { start: opening.date, end: closing.date };
    issue("confirmation", "PERIOD_FROM_BALANCES");
  }
  if (!period) issue("confirmation", "PERIOD_UNAVAILABLE");
  for (const { operation, rawDate, rawValue } of pendingDates) {
    operation.date = dateFrom(rawDate, period);
    operation.valueDate = dateFrom(rawValue, period, operation.date);
    const review = (severity: ReviewIssue["severity"], code: string) => {
      issue(severity, code, operation.origin.page, operation.id);
      operation.review.push(code);
    };
    if (!operation.date) review("blocking", "OPERATION_DATE_UNCERTAIN");
    if (operation.date && period && (operation.date < period.start || operation.date > period.end)) review("blocking", "OPERATION_OUTSIDE_PERIOD");
    if (!operation.valueDate) review("confirmation", "VALUE_DATE_UNCERTAIN");
    if (!operation.label) review("confirmation", "LABEL_MISSING");
    if (operation.origin.source === "ocr") operation.review.push("OCR_SOURCE");
    operation.references = extractReferences(operation.label);
    operation.simplifiedLabel = simplifyLabel(operation.label);
  }

  let debit = 0;
  let credit = 0;
  const cumulative = [0];
  for (const operation of operations) {
    if (operation.direction === "debit") debit += operation.cents;
    else credit += operation.cents;
    cumulative.push(credit - debit);
  }
  if (!Number.isSafeInteger(debit) || !Number.isSafeInteger(credit)) issue("blocking", "UNSAFE_TOTAL");
  if (printedDebit !== null && printedDebit !== debit) issue("blocking", "DEBIT_TOTAL_MISMATCH");
  if (printedCredit !== null && printedCredit !== credit) issue("blocking", "CREDIT_TOTAL_MISMATCH");
  if (printedDebit === null && printedCredit === null || printedDebit === null && debit !== 0 || printedCredit === null && credit !== 0) {
    issue("confirmation", "PRINTED_TOTAL_UNAVAILABLE");
  }
  if (!opening || !closing) issue("blocking", "BALANCE_UNAVAILABLE");
  const difference = opening && closing ? opening.cents + credit - debit - closing.cents : null;
  if (difference !== null && (!Number.isSafeInteger(difference) || difference !== 0)) issue("blocking", "CLOSING_BALANCE_MISMATCH");
  if (opening) {
    for (const { balance, index } of balances) {
      if (opening.cents + cumulative[index] !== balance.cents) issue("blocking", "INTERMEDIATE_BALANCE_MISMATCH", balance.origin.page);
    }
  }
  if (!operations.length) issue("confirmation", "NO_OPERATIONS_DETECTED");

  return {
    institution, accountIdentifier: accountConflict ? null : ibans[0] ?? domestic[0] ?? null,
    accountType: ready.find(({ meta }) => meta.accountType)?.meta.accountType ?? null,
    statementNumber: ready.find(({ meta }) => meta.number)?.meta.number ?? null,
    period, expectedPages, pages: pages.map(({ number, source }) => ({ number, source })),
    opening, closing, intermediate, operations, issues,
    totals: { printedDebit, printedCredit, debit, credit, closingDifference: difference },
  };
}

export const sgStatementParser: BankStatementParser = {
  hasUsableText: hasSgText,
  recognizes(pages) {
    return pages.some((page) => hasSgText(page)) && pages.some((page) => detectInstitution(groupLines(page.text, 0.006).map((line) => line.text).join(" ")) !== null);
  },
  parse: parseSg,
};

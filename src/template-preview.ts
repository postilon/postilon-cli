// Works out a template for `postilon templates preview`: the blocks and layouts as the dashboard's preview
// shows them (web/src/lib/template-logic.ts and template-layout.ts). The server renders emails itself.

// path is the block's variable, or for a comparison its two arguments as written.
type Block = { kind: string; path: string; body: Node[]; orElse: Node[] };
type Node = string | Block;

const TAG =
  /\{\{\s*([#/])\s*(if|unless|each|equals?|notEquals|greaterThan|lessThan|and|or)(?:\s+([^{}]*?))?\s*\}\}|\{\{\s*else(?:\s+(if|unless|equals?|notEquals|greaterThan|lessThan|and|or)\s+([^{}]*?))?\s*\}\}/g;

const isTest = (kind: string) => kind === "if" || kind === "unless" || kind === "each";

/** The two sides of a comparison: a variable, its length, or a value written in the template. */
function operands(args: string) {
  return [...args.matchAll(/"([^"]*)"|'([^']*)'|\(\s*length\s+([^\s()"']+)\s*\)|([^\s()"']+)/g)].map((m) => {
    const word = m[4];
    if (m[3]) return { path: m[3], length: true };
    if (word === undefined || word === "true" || word === "false" || !isNaN(Number(word))) return { literal: m[1] ?? m[2] ?? word };
    return { path: word };
  });
}

function compare(kind: string, a: string, b: string) {
  const yes = (s: string) => !["", "0", "false"].includes(s);
  const numbers = a.trim() !== "" && b.trim() !== "" && !isNaN(Number(a)) && !isNaN(Number(b));
  const equal = numbers ? Number(a) === Number(b) : a === b;
  const less = (x: string, y: string) => (numbers ? Number(x) < Number(y) : x !== "" && y !== "" && isNaN(Number(x)) && isNaN(Number(y)) && x < y);
  switch (kind) {
    case "and":
      return yes(a) && yes(b);
    case "or":
      return yes(a) || yes(b);
    case "greaterThan":
      return less(b, a);
    case "lessThan":
      return less(a, b);
  }
  return equal === (kind !== "notEquals");
}

/** The content's blocks, or null when they are not valid; publishing then says what is wrong. */
function parse(content: string): Node[] | null {
  const root: Node[] = [];
  // Each open block, the list its content goes to, and how many {{else if}} its end tag also closes.
  const open: { block: Block; into: Node[]; nested: number }[] = [];
  let at = 0;
  for (const m of content.matchAll(TAG)) {
    const top = open.at(-1);
    const into = top?.into ?? root;
    into.push(content.slice(at, m.index));
    at = m.index + m[0].length;
    if (m[1] === "#") {
      const block: Block = { kind: m[2]!, path: m[3] ?? "", body: [], orElse: [] };
      into.push(block);
      open.push({ block, into: block.body, nested: 0 });
    } else if (m[1] === "/") {
      if (!top) return null;
      let closed = open.pop()!;
      while (closed.nested) closed = open.pop()!;
      if (closed.block.kind !== m[2]) return null;
    } else if (!top) {
      into.push(m[0]);
    } else if (m[4]) {
      const block: Block = { kind: m[4], path: m[5]!, body: [], orElse: [] };
      top.block.orElse.push(block);
      open.push({ block, into: block.body, nested: 1 });
    } else {
      top.into = top.block.orElse;
    }
  }
  if (open.length) return null;
  root.push(content.slice(at));
  return root;
}

/**
 * Content with its blocks worked out for a preview: test says whether a variable has a value, and a
 * list has two items. A comparison holds unless the samples say otherwise. Placeholders stay for the
 * caller to fill.
 */
export function previewBlocks(content: string, test: (path: string) => boolean, samples: Record<string, string> = {}): string {
  const holds = (n: Block, index: number) => {
    if (n.path === "@first") return index === 0;
    if (n.path === "@last") return index === 1;
    if (isTest(n.kind)) return test(n.path);
    const [a, b] = operands(n.path).map((o) => o.literal ?? (o.path === "@index" ? String(index) : o.length ? undefined : samples[o.path!]));
    return a === undefined || b === undefined || compare(n.kind, a, b);
  };
  const render = (nodes: Node[], index: number): string =>
    nodes
      .map((n) => {
        if (typeof n === "string") return n.replace(/\{\{\s*@index\s*\}\}/g, String(index));
        if (n.kind === "each") return [0, 1].map((i) => render(n.body, i)).join("");
        return render(holds(n, index) === (n.kind !== "unless") ? n.body : n.orElse, index);
      })
      .join("");
  const nodes = parse(content);
  return nodes ? render(nodes, 0) : content;
}

const CONTENT = /\{\{\{\s*@content\s*\}\}\}|\{\{\s*@content\s*\}\}/;

/** The content in the layout. An empty side leaves the other as it is. */
export const inLayout = (layout: string, content: string) => (content && CONTENT.test(layout) ? layout.replace(CONTENT, () => content) : content);

/** inLayout for HTML: of a whole document only the body goes in, and its styles into the layout's head. */
export function inHtmlLayout(layout: string, content: string) {
  const body = content.match(/<body\b[^>]*>([\s\S]*)<\/body\s*>/i);
  if (!body) return inLayout(layout, content);
  const styles = (content.slice(0, body.index).match(/<style\b[\s\S]*?<\/style\s*>/gi) ?? []).join("\n");
  return /<\/head\s*>/i.test(layout)
    ? inLayout(layout.replace(/<\/head\s*>/i, (end) => styles + end), body[1]!)
    : inLayout(layout, styles + body[1]!);
}

/** Content as an email shows it, its variables filled with samples, their own fallbacks, or their names. */
export function fill(content: string, samples: Record<string, string>): string {
  return previewBlocks(content, () => true, samples).replace(
    /\{\{\{?\s*(?:\.\.\/)*([A-Za-z0-9_.]+)\s*(?:\|\s*"([^"]*)"\s*)?\}?\}\}/g,
    (_, name: string, fallback?: string) => samples[name] ?? fallback ?? name,
  );
}

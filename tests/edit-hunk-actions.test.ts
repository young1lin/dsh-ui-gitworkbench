import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { transform } from 'lightningcss'
import * as ts from 'typescript'

const text = readFileSync(fileURLToPath(new URL('../src/client/DiffViews.tsx', import.meta.url)), 'utf8')
const ast = ts.createSourceFile('DiffViews.tsx', text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
const changesCss = readFileSync(fileURLToPath(new URL('../src/client/styles/changes.css', import.meta.url)))
const builtCss = transform({ filename: 'changes.css', code: changesCss, minify: true }).code.toString()

function collect<T extends ts.Node>(matches: (node: ts.Node) => node is T): T[] {
  const out: T[] = []
  const visit = (node: ts.Node): void => {
    if (matches(node)) out.push(node)
    ts.forEachChild(node, visit)
  }
  visit(ast)
  return out
}

function variable(name: string): ts.VariableDeclaration {
  const found = collect((node): node is ts.VariableDeclaration =>
    ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === name)
  expect(found.length, 'variable ' + name + ' should have one declaration').toBe(1)
  return found[0]!
}

function call(name: string): ts.CallExpression {
  const found = collect((node): node is ts.CallExpression =>
    ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === name)
  expect(found.length, 'call ' + name + ' should appear once').toBe(1)
  return found[0]!
}

function ancestor<T extends ts.Node>(node: ts.Node, matches: (parent: ts.Node) => parent is T): T | null {
  let at = node.parent
  while (at !== undefined) {
    if (matches(at)) return at
    at = at.parent
  }
  return null
}

describe('persistent hunk toolbar wiring', () => {
  it('targets the selected block for every non-empty layer', () => {
    const selected = call('currentActionBlock')
    expect(selected.arguments.map(argument => argument.getText(ast))).toEqual([
      'totalBlocks',
      "bodyState.kind !== 'empty'",
      'selectedBlock',
    ])

    expect(variable('selectedBlock').initializer?.getText(ast))
      .toBe('blockSelection.key === rowWindowKey ? blockSelection.block : 0')

    const changes = collect((node): node is ts.VariableDeclaration =>
      ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === 'changes'
      && node.initializer?.getText(ast).includes('bodyState.kind') === true)[0]
    expect(changes, 'the side pane should derive one edit-aware change count').toBeDefined()
    expect(changes!.initializer?.getText(ast)).toBe("bodyState.kind === 'empty' ? 0 : totalBlocks")
  })

  it('mounts current-block actions in the fixed pane header', () => {
    const buttons = collect((node): node is ts.CallExpression =>
      ts.isCallExpression(node) && ts.isIdentifier(node.expression)
      && node.expression.text === 'blockButtons' && node.arguments[0]?.getText(ast) === 'currentBlock')[0]
    expect(buttons, 'the fixed header should render blockButtons(currentBlock)').toBeDefined()

    const span = ancestor(buttons!, ts.isJsxElement)
    expect(span, 'blockButtons(currentBlock) should be inside a JSX element').not.toBeNull()
    const classAttr = span?.openingElement.attributes.properties.find(property =>
      ts.isJsxAttribute(property) && property.name.getText(ast) === 'className')
    expect(classAttr?.getText(ast)).toContain('sideCurrentBlockActions')
    const header = ancestor(span!, (node): node is ts.JsxElement => {
      if (!ts.isJsxElement(node)) return false
      return node.openingElement.attributes.properties.some(property =>
        ts.isJsxAttribute(property) && property.name.getText(ast) === 'className'
        && property.getText(ast).includes('sideTabs'))
    })
    expect(header, 'current-block actions must stay in the fixed sideTabs header').not.toBeNull()

    const gates: string[] = []
    let at: ts.Node | undefined = buttons!.parent
    while (at !== undefined) {
      if (ts.isConditionalExpression(at)) gates.push(at.condition.getText(ast))
      at = at.parent
    }
    expect(gates).toContain('currentBlock !== null')
  })

  it('keeps dirty state in the disabled rule rather than the visibility rule', () => {
    expect(variable('barDisabled').initializer?.getText(ast)).toBe('patchPending || blockActionsDisabled(dirty, pendingBlock)')
    expect(call('currentActionBlock').arguments.map(argument => argument.getText(ast))).not.toContain('dirty')
  })

  it('keeps the destructive target identical to the persistent outline', () => {
    // One predicate, handed to all three columns — the two sides of the aligned
    // diff and the dense index column beside the editor. It reaches them as the
    // `current` prop of `SideCells` since the three row loops were folded into
    // one component; what it must never become is three predicates that can
    // drift, which is how an action comes to target a block other than the one
    // the reader sees outlined.
    const outlines = collect((node): node is ts.JsxAttribute =>
      ts.isJsxAttribute(node) && node.name.getText(ast) === 'current'
      && node.initializer?.getText(ast).includes('row.block') === true)
    expect(outlines).toHaveLength(3)
    for (const outline of outlines) {
      expect(outline.initializer?.getText(ast)).toBe('{row.block >= 0 && row.block === currentBlock}')
    }
  })

  it('offers a fixed whole-file exit from the staged layer', () => {
    const unstageAll = collect((node): node is ts.CallExpression =>
      ts.isCallExpression(node) && ts.isIdentifier(node.expression)
      && node.expression.text === 'runAllBlocks' && node.arguments[0]?.getText(ast) === "'unstage'")[0]
    expect(unstageAll, 'the Staged header should call runAllBlocks(unstage)').toBeDefined()
    const button = ancestor(unstageAll!, ts.isJsxSelfClosingElement)
    expect(button?.tagName.getText(ast)).toBe('IconActionButton')
    expect(button?.getText(ast)).toContain("t('fileUnstage')")
    expect(button?.attributes.getText(ast)).toContain('disabled={barDisabled}')
    const gates: string[] = []
    let at: ts.Node | undefined = unstageAll!.parent
    while (at !== undefined) {
      if (ts.isConditionalExpression(at)) gates.push(at.condition.getText(ast))
      at = at.parent
    }
    expect(gates).toContain("layer === 'staged'")
  })

  it('wraps fixed recovery actions instead of pushing them out of a narrow pane', () => {
    expect(builtCss).toMatch(/\.sideTabs\{[^}]*flex-wrap:wrap/)
    expect(builtCss).toMatch(/\.sideCurrentBlockActions\{[^}]*flex-wrap:wrap/)
  })
})
